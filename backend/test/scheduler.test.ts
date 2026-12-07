import { describe, expect, it } from "vitest";
import { scoreCorridor, selectNextCorridor } from "../src/domain/scheduler";
import type {
  Direction,
  JunctionSnapshot,
  QueueBucket,
  VehicleType,
} from "../src/domain/types";
import {
  STARVATION_SKIPPED_CYCLES,
  STARVATION_WAIT_SECONDS,
  VEHICLE_PRIORITY_WEIGHT,
} from "../src/domain/types";
import { makeAllRedSnapshot, makeJunctionSnapshot } from "./domainFixtures";

const NOW = 1_000_000;
const JUNCTION_ID = "junction-test";

function makeBucket(
  direction: Direction,
  vehicleType: VehicleType,
  count: number,
  ageMs = 0,
): QueueBucket {
  return {
    junction_id: JUNCTION_ID,
    direction,
    vehicle_type: vehicleType,
    count,
    oldest_arrival_at: NOW - ageMs,
    last_served_at: null,
  };
}

function withQueues(
  buckets: QueueBucket[],
  overrides: Partial<JunctionSnapshot> = {},
): JunctionSnapshot {
  return makeAllRedSnapshot({
    queue_buckets: buckets,
    ...overrides,
  });
}

describe("scoreCorridor", () => {
  it("matches the worked example from plan §7.3", () => {
    const state = withQueues(
      [
        makeBucket("NORTH", "EMPLOYEE_VEHICLE", 1, 5_000),
        makeBucket("EAST", "TRUCK", 2, 20_000),
      ],
      { ew_skipped_cycles: 1 },
    );

    const ns = scoreCorridor(state, "NORTH_SOUTH", NOW);
    const ew = scoreCorridor(state, "EAST_WEST", NOW);

    expect(ns).toMatchObject({
      queue_size: 1,
      max_priority_weight: 10,
      max_wait_seconds: 5,
      skipped_cycles: 0,
      wait_score: 7.5,
      score: 27.5,
    });

    expect(ew).toMatchObject({
      queue_size: 2,
      max_priority_weight: 30,
      max_wait_seconds: 20,
      skipped_cycles: 1,
      wait_score: 30,
      score: 105,
    });
  });

  it("aggregates both directions of a corridor", () => {
    const state = withQueues([
      makeBucket("NORTH", "TRUCK", 1, 0),
      makeBucket("SOUTH", "EMPLOYEE_VEHICLE", 2, 0),
      makeBucket("EAST", "TRUCK", 5, 0),
    ]);

    const ns = scoreCorridor(state, "NORTH_SOUTH", NOW);

    expect(ns.queue_size).toBe(3);
    expect(ns.max_priority_weight).toBe(VEHICLE_PRIORITY_WEIGHT.TRUCK);
    expect(ns.score).toBe(3 * 10 + 30);
  });

  it("uses the highest priority vehicle weight in the corridor", () => {
    const expected: Record<VehicleType, number> = {
      EMERGENCY: 1000,
      TRUCK: 30,
      FORKLIFT: 20,
      EMPLOYEE_VEHICLE: 10,
    };

    for (const [vehicleType, weight] of Object.entries(expected) as [
      VehicleType,
      number,
    ][]) {
      const state = withQueues([makeBucket("NORTH", vehicleType, 1, 0)]);
      const score = scoreCorridor(state, "NORTH_SOUTH", NOW);

      expect(score.max_priority_weight).toBe(weight);
      expect(score.score).toBe(10 + weight);
    }
  });

  it("adds the wait-time boost and caps it at 60 points", () => {
    const shortWait = scoreCorridor(
      withQueues([makeBucket("NORTH", "TRUCK", 1, 5_000)]),
      "NORTH_SOUTH",
      NOW,
    );
    const capped = scoreCorridor(
      withQueues([makeBucket("NORTH", "TRUCK", 1, 100_000)]),
      "NORTH_SOUTH",
      NOW,
    );

    expect(shortWait.wait_score).toBe(7.5);
    expect(capped.max_wait_seconds).toBe(100);
    expect(capped.wait_score).toBe(60);
    expect(capped.score).toBe(10 + 30 + 60);
  });

  it("ignores empty buckets for priority and wait time", () => {
    const state = withQueues([
      makeBucket("NORTH", "EMERGENCY", 0, 100_000),
      makeBucket("NORTH", "EMPLOYEE_VEHICLE", 1, 1_000),
    ]);

    const score = scoreCorridor(state, "NORTH_SOUTH", NOW);

    expect(score.queue_size).toBe(1);
    expect(score.max_priority_weight).toBe(10);
    expect(score.max_wait_seconds).toBe(1);
  });
});

describe("selectNextCorridor", () => {
  it("selects the higher-scoring corridor and updates starvation counters", () => {
    const state = withQueues(
      [
        makeBucket("NORTH", "EMPLOYEE_VEHICLE", 1, 5_000),
        makeBucket("EAST", "TRUCK", 2, 20_000),
      ],
      { ew_skipped_cycles: 1 },
    );

    const decision = selectNextCorridor(state, NOW);

    expect(decision.selected_corridor).toBe("EAST_WEST");
    expect(decision.reason).toBe("HIGHER_SCORE");
    expect(decision.starvation_override_corridor).toBeNull();
    expect(decision.scores.NORTH_SOUTH.score).toBe(27.5);
    expect(decision.scores.EAST_WEST.score).toBe(105);
    expect(decision.nextState.ew_skipped_cycles).toBe(0);
    expect(decision.nextState.ns_skipped_cycles).toBe(1);
    expect(decision.nextState.updated_at).toBe(NOW);
  });

  it("serves the only queued corridor and does not increment an empty loser", () => {
    const state = withQueues(
      [makeBucket("NORTH", "TRUCK", 1, 0)],
      { ns_skipped_cycles: 2, ew_skipped_cycles: 4 },
    );

    const decision = selectNextCorridor(state, NOW);

    expect(decision.selected_corridor).toBe("NORTH_SOUTH");
    expect(decision.reason).toBe("ONLY_QUEUED_CORRIDOR");
    expect(decision.nextState.ns_skipped_cycles).toBe(0);
    expect(decision.nextState.ew_skipped_cycles).toBe(4);
  });

  it("applies the hard wait-time starvation override over a higher raw score", () => {
    const state = withQueues([
      makeBucket(
        "NORTH",
        "EMPLOYEE_VEHICLE",
        1,
        STARVATION_WAIT_SECONDS * 1000,
      ),
      makeBucket("EAST", "TRUCK", 10, 0),
    ]);

    const decision = selectNextCorridor(state, NOW);

    expect(decision.scores.NORTH_SOUTH.score).toBe(80);
    expect(decision.scores.EAST_WEST.score).toBe(130);
    expect(decision.scores.NORTH_SOUTH.starvation_override).toBe(true);
    expect(decision.selected_corridor).toBe("NORTH_SOUTH");
    expect(decision.reason).toBe("STARVATION_OVERRIDE");
    expect(decision.starvation_override_corridor).toBe("NORTH_SOUTH");
  });

  it("applies the hard skipped-cycle starvation override", () => {
    const state = withQueues(
      [
        makeBucket("NORTH", "EMPLOYEE_VEHICLE", 1, 0),
        makeBucket("EAST", "TRUCK", 5, 20_000),
      ],
      { ns_skipped_cycles: STARVATION_SKIPPED_CYCLES },
    );

    const decision = selectNextCorridor(state, NOW);

    expect(decision.scores.NORTH_SOUTH.score).toBe(95);
    expect(decision.scores.EAST_WEST.score).toBe(110);
    expect(decision.selected_corridor).toBe("NORTH_SOUTH");
    expect(decision.reason).toBe("STARVATION_OVERRIDE");
  });

  it("keeps the current GREEN corridor on a score tie", () => {
    const state = makeJunctionSnapshot({
      queue_buckets: [
        makeBucket("NORTH", "EMPLOYEE_VEHICLE", 1, 5_000),
        makeBucket("EAST", "EMPLOYEE_VEHICLE", 1, 5_000),
      ],
    });

    const decision = selectNextCorridor(state, NOW);

    expect(decision.scores.NORTH_SOUTH.score).toBe(
      decision.scores.EAST_WEST.score,
    );
    expect(decision.selected_corridor).toBe("NORTH_SOUTH");
    expect(decision.reason).toBe("TIE_KEEP_GREEN");
  });

  it("keeps an EAST_WEST green on a score tie", () => {
    const state = makeJunctionSnapshot({
      desired_ns_signal: "RED",
      actual_ns_signal: "RED",
      desired_ew_signal: "GREEN",
      actual_ew_signal: "GREEN",
      active_corridor: "EAST_WEST",
      queue_buckets: [
        makeBucket("NORTH", "EMPLOYEE_VEHICLE", 1, 5_000),
        makeBucket("EAST", "EMPLOYEE_VEHICLE", 1, 5_000),
      ],
    });

    const decision = selectNextCorridor(state, NOW);

    expect(decision.selected_corridor).toBe("EAST_WEST");
    expect(decision.reason).toBe("TIE_KEEP_GREEN");
  });

  it("prefers NORTH_SOUTH on an ALL_RED score tie", () => {
    const state = withQueues([
      makeBucket("NORTH", "EMPLOYEE_VEHICLE", 1, 5_000),
      makeBucket("EAST", "EMPLOYEE_VEHICLE", 1, 5_000),
    ]);

    const decision = selectNextCorridor(state, NOW);

    expect(decision.selected_corridor).toBe("NORTH_SOUTH");
    expect(decision.reason).toBe("TIE_PREFER_NORTH_SOUTH");
  });

  it("returns no selection when both queues are empty", () => {
    const state = withQueues([]);

    const decision = selectNextCorridor(state, NOW);

    expect(decision.selected_corridor).toBeNull();
    expect(decision.reason).toBe("NO_QUEUES");
    expect(decision.nextState).toBe(state);
  });

  it("does not auto-select in fault modes", () => {
    const state = withQueues([makeBucket("NORTH", "TRUCK", 3, 10_000)], {
      mode: "DEGRADED",
    });

    const decision = selectNextCorridor(state, NOW);

    expect(decision.selected_corridor).toBeNull();
    expect(decision.reason).toBe("FAULT_MODE");
    expect(decision.nextState).toBe(state);
  });

  it("does not auto-select in MANUAL mode", () => {
    const state = withQueues([makeBucket("NORTH", "TRUCK", 3, 10_000)], {
      mode: "MANUAL",
      manual_corridor: "EAST_WEST",
      manual_expires_at: NOW + 30_000,
    });

    const decision = selectNextCorridor(state, NOW);

    expect(decision.selected_corridor).toBeNull();
    expect(decision.reason).toBe("MANUAL_MODE");
  });

  it("prioritizes the emergency corridor over starvation", () => {
    const state = withQueues(
      [
        makeBucket("NORTH", "EMPLOYEE_VEHICLE", 1, 60_000),
        makeBucket("EAST", "EMERGENCY", 1, 0),
      ],
      {
        mode: "EMERGENCY",
        emergency_corridor: "EAST_WEST",
        ns_skipped_cycles: 5,
      },
    );

    const decision = selectNextCorridor(state, NOW);

    expect(decision.selected_corridor).toBe("EAST_WEST");
    expect(decision.reason).toBe("EMERGENCY_ACTIVE");
    expect(decision.starvation_override_corridor).toBeNull();
  });

  it("increments the loser only when its queue is non-empty", () => {
    const nsWins = withQueues([
      makeBucket("NORTH", "TRUCK", 1, 0),
      makeBucket("EAST", "EMPLOYEE_VEHICLE", 1, 0),
    ]);

    expect(selectNextCorridor(nsWins, NOW).selected_corridor).toBe(
      "NORTH_SOUTH",
    );

    const next = selectNextCorridor(
      withQueues([makeBucket("NORTH", "TRUCK", 1, 0)], {
        ns_skipped_cycles: 0,
        ew_skipped_cycles: 2,
      }),
      NOW,
    );

    expect(next.selected_corridor).toBe("NORTH_SOUTH");
    expect(next.nextState.ew_skipped_cycles).toBe(2);
  });
});
