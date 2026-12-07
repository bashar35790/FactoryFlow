import type {
  Corridor,
  EpochMs,
  JunctionSnapshot,
} from "./types";
import {
  CORRIDOR_DIRECTIONS,
  QUEUE_SIZE_WEIGHT,
  SKIPPED_CYCLE_WEIGHT,
  STARVATION_SKIPPED_CYCLES,
  STARVATION_WAIT_SECONDS,
  VEHICLE_PRIORITY_WEIGHT,
  WAIT_TIME_CAP,
  WAIT_TIME_WEIGHT,
} from "./types";
import { greenCorridor, isFaultMode } from "./safety";

/* -------------------------------------------------------------------------- */
/* Score types                                                                */
/* -------------------------------------------------------------------------- */

export interface CorridorScore {
  corridor: Corridor;
  queue_size: number;
  max_priority_weight: number;
  max_wait_seconds: number;
  oldest_arrival_at: EpochMs | null;
  skipped_cycles: number;
  wait_score: number;
  starvation_override: boolean;
  score: number;
}

export type SchedulerReason =
  | "HIGHER_SCORE"
  | "STARVATION_OVERRIDE"
  | "ONLY_QUEUED_CORRIDOR"
  | "TIE_KEEP_GREEN"
  | "TIE_PREFER_NORTH_SOUTH"
  | "EMERGENCY_ACTIVE"
  | "NO_QUEUES"
  | "FAULT_MODE"
  | "MANUAL_MODE";

export interface SchedulerDecision {
  selected_corridor: Corridor | null;
  /**
   * Snapshot with updated starvation counters. Identical to the input state
   * when the decision does not change any counter.
   */
  nextState: JunctionSnapshot;
  scores: Record<Corridor, CorridorScore>;
  reason: SchedulerReason;
  starvation_override_corridor: Corridor | null;
}

/* -------------------------------------------------------------------------- */
/* Scoring                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Deterministic corridor score from plan.md §7.3:
 *
 *   Score = QueueSize×10 + MaxPriority + min(MaxWaitSeconds×1.5, 60)
 *           + SkippedCycles×25
 *
 * `now` must be injected; this function performs no clock reads.
 */
export function scoreCorridor(
  state: JunctionSnapshot,
  corridor: Corridor,
  now: EpochMs,
): CorridorScore {
  const directions = CORRIDOR_DIRECTIONS[corridor];
  const buckets = state.queue_buckets.filter(
    (bucket) =>
      bucket.count > 0 && directions.includes(bucket.direction),
  );

  const queueSize = buckets.reduce(
    (total, bucket) => total + Math.max(0, bucket.count),
    0,
  );

  const maxPriorityWeight = buckets.reduce((highest, bucket) => {
    const weight = VEHICLE_PRIORITY_WEIGHT[bucket.vehicle_type] ?? 0;
    return Math.max(highest, weight);
  }, 0);

  const oldestArrivalAt = buckets.reduce<EpochMs | null>((oldest, bucket) => {
    if (bucket.oldest_arrival_at === null) {
      return oldest;
    }
    return oldest === null
      ? bucket.oldest_arrival_at
      : Math.min(oldest, bucket.oldest_arrival_at);
  }, null);

  const maxWaitSeconds =
    oldestArrivalAt === null
      ? 0
      : Math.max(0, (now - oldestArrivalAt) / 1000);
  const waitScore = Math.min(
    maxWaitSeconds * WAIT_TIME_WEIGHT,
    WAIT_TIME_CAP,
  );

  const skippedCycles = skippedCyclesFor(state, corridor);
  const starvationOverride =
    queueSize > 0 &&
    (maxWaitSeconds >= STARVATION_WAIT_SECONDS ||
      skippedCycles >= STARVATION_SKIPPED_CYCLES);

  const score =
    queueSize * QUEUE_SIZE_WEIGHT +
    maxPriorityWeight +
    waitScore +
    skippedCycles * SKIPPED_CYCLE_WEIGHT;

  return {
    corridor,
    queue_size: queueSize,
    max_priority_weight: maxPriorityWeight,
    max_wait_seconds: maxWaitSeconds,
    oldest_arrival_at: oldestArrivalAt,
    skipped_cycles: skippedCycles,
    wait_score: waitScore,
    starvation_override: starvationOverride,
    score,
  };
}

/* -------------------------------------------------------------------------- */
/* Selection                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Selects the next corridor to serve and updates starvation counters.
 *
 * Hard starvation override wins over the raw score when a queued corridor has
 * waited at least 45s or has been skipped at least 3 times. Emergency mode
 * always takes precedence over starvation. Fault/manual modes return no
 * selection because scheduling must not grant GREEN there.
 */
export function selectNextCorridor(
  state: JunctionSnapshot,
  now: EpochMs,
): SchedulerDecision {
  const scores: Record<Corridor, CorridorScore> = {
    NORTH_SOUTH: scoreCorridor(state, "NORTH_SOUTH", now),
    EAST_WEST: scoreCorridor(state, "EAST_WEST", now),
  };

  if (state.mode === "EMERGENCY" && state.emergency_corridor !== null) {
    return buildDecision(
      state,
      scores,
      state.emergency_corridor,
      "EMERGENCY_ACTIVE",
      null,
      now,
    );
  }

  if (isFaultMode(state)) {
    return buildDecision(state, scores, null, "FAULT_MODE", null, now);
  }

  if (state.mode === "MANUAL") {
    return buildDecision(state, scores, null, "MANUAL_MODE", null, now);
  }

  const ns = scores.NORTH_SOUTH;
  const ew = scores.EAST_WEST;

  if (ns.queue_size === 0 && ew.queue_size === 0) {
    return buildDecision(state, scores, null, "NO_QUEUES", null, now);
  }

  if (ns.queue_size === 0) {
    return buildDecision(
      state,
      scores,
      "EAST_WEST",
      "ONLY_QUEUED_CORRIDOR",
      null,
      now,
    );
  }
  if (ew.queue_size === 0) {
    return buildDecision(
      state,
      scores,
      "NORTH_SOUTH",
      "ONLY_QUEUED_CORRIDOR",
      null,
      now,
    );
  }

  const overrideCandidates: Corridor[] = [];
  if (ns.starvation_override) {
    overrideCandidates.push("NORTH_SOUTH");
  }
  if (ew.starvation_override) {
    overrideCandidates.push("EAST_WEST");
  }

  if (overrideCandidates.length === 1) {
    const selected = overrideCandidates[0]!;
    return buildDecision(
      state,
      scores,
      selected,
      "STARVATION_OVERRIDE",
      selected,
      now,
    );
  }

  if (overrideCandidates.length === 2) {
    const selected = higherScoreOrTieBreak(state, scores);
    return buildDecision(
      state,
      scores,
      selected,
      "STARVATION_OVERRIDE",
      selected,
      now,
    );
  }

  if (ns.score > ew.score) {
    return buildDecision(
      state,
      scores,
      "NORTH_SOUTH",
      "HIGHER_SCORE",
      null,
      now,
    );
  }
  if (ew.score > ns.score) {
    return buildDecision(
      state,
      scores,
      "EAST_WEST",
      "HIGHER_SCORE",
      null,
      now,
    );
  }

  const currentGreen = greenCorridor(state, "actual");
  if (currentGreen !== null) {
    return buildDecision(
      state,
      scores,
      currentGreen,
      "TIE_KEEP_GREEN",
      null,
      now,
    );
  }

  return buildDecision(
    state,
    scores,
    "NORTH_SOUTH",
    "TIE_PREFER_NORTH_SOUTH",
    null,
    now,
  );
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function buildDecision(
  state: JunctionSnapshot,
  scores: Record<Corridor, CorridorScore>,
  selected: Corridor | null,
  reason: SchedulerReason,
  starvationOverrideCorridor: Corridor | null,
  now: EpochMs,
): SchedulerDecision {
  let nsSkipped = state.ns_skipped_cycles;
  let ewSkipped = state.ew_skipped_cycles;

  if (selected !== null) {
    if (selected === "NORTH_SOUTH") {
      nsSkipped = 0;
      if (scores.EAST_WEST.queue_size > 0) {
        ewSkipped += 1;
      }
    } else {
      ewSkipped = 0;
      if (scores.NORTH_SOUTH.queue_size > 0) {
        nsSkipped += 1;
      }
    }
  }

  const countersChanged =
    nsSkipped !== state.ns_skipped_cycles ||
    ewSkipped !== state.ew_skipped_cycles;

  const nextState: JunctionSnapshot = countersChanged
    ? {
        ...state,
        ns_skipped_cycles: nsSkipped,
        ew_skipped_cycles: ewSkipped,
        updated_at: now,
      }
    : state;

  return {
    selected_corridor: selected,
    nextState,
    scores,
    reason,
    starvation_override_corridor: starvationOverrideCorridor,
  };
}

function higherScoreOrTieBreak(
  state: JunctionSnapshot,
  scores: Record<Corridor, CorridorScore>,
): Corridor {
  const ns = scores.NORTH_SOUTH;
  const ew = scores.EAST_WEST;

  if (ns.score !== ew.score) {
    return ns.score > ew.score ? "NORTH_SOUTH" : "EAST_WEST";
  }

  const currentGreen = greenCorridor(state, "actual");
  if (currentGreen !== null) {
    return currentGreen;
  }
  return "NORTH_SOUTH";
}

function skippedCyclesFor(
  state: JunctionSnapshot,
  corridor: Corridor,
): number {
  return corridor === "NORTH_SOUTH"
    ? state.ns_skipped_cycles
    : state.ew_skipped_cycles;
}
