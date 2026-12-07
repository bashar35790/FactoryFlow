import type {
  AuditEntry,
  ControllerCommandRecord,
  Corridor,
  Direction,
  EpochMs,
  JunctionSnapshot,
} from "./types";
import {
  CORRIDOR_DIRECTIONS,
  CORRIDORS,
  directionToCorridor,
} from "./types";
import {
  assertSafetyInvariants,
  isFaultMode,
  validateTransition,
} from "./safety";
import {
  createControllerIntent,
  pairForCorridor,
  startCorridorSwitch,
} from "./stateMachine";
import type { StateMachineDeadlines } from "./stateMachine";

export interface EmergencyResult {
  nextState: JunctionSnapshot;
  deadlines: StateMachineDeadlines;
  controllerIntents: ControllerCommandRecord[];
  auditEntries: AuditEntry[];
  emergency_corridor: Corridor | null;
  blocked_by_fault: boolean;
}

export function onEmergencyArrival(
  state: JunctionSnapshot,
  direction: Direction,
  now: EpochMs,
): EmergencyResult {
  assertSafetyInvariants(state);

  const corridor = directionToCorridor[direction];

  if (isFaultMode(state)) {
    const nextState: JunctionSnapshot = {
      ...state,
      emergency_corridor: corridor,
      updated_at: now,
    };

    return {
      nextState,
      deadlines: deadlinesFor(nextState, []),
      controllerIntents: [],
      auditEntries: [
        makeAuditEntry(
          nextState,
          "EMERGENCY_BLOCKED_BY_FAULT",
          corridor,
          `Emergency on ${corridor} blocked by ${state.mode}; no GREEN granted`,
          {
            action: "BLOCKED_BY_FAULT",
            fault_mode: state.mode,
            emergency_corridor: corridor,
            direction,
          },
          now,
          "TELEMETRY",
        ),
      ],
      emergency_corridor: corridor,
      blocked_by_fault: true,
    };
  }

  const previousMode = state.mode;
  const preemptedManual = previousMode === "MANUAL";

  const withMode: JunctionSnapshot = {
    ...state,
    mode: "EMERGENCY",
    emergency_corridor: corridor,
    manual_expires_at: preemptedManual ? null : state.manual_expires_at,
    updated_at: now,
  };

  const auditEntries: AuditEntry[] = [
    makeAuditEntry(
      withMode,
      "EMERGENCY_PREEMPTION",
      corridor,
      previousMode === "EMERGENCY"
        ? `Emergency already active; confirming ${corridor}`
        : `Emergency on ${corridor} preempts ${previousMode}`,
      {
        action:
          previousMode === "EMERGENCY"
            ? "EMERGENCY_ALREADY_ACTIVE"
            : "MODE_PREEMPTED",
        previous_mode: previousMode,
        emergency_corridor: corridor,
        direction,
      },
      now,
      "TELEMETRY",
    ),
  ];

  if (preemptedManual) {
    auditEntries.push(
      makeAuditEntry(
        withMode,
        "MANUAL_PREEMPTED_BY_EMERGENCY",
        corridor,
        `Manual override on ${state.manual_corridor ?? "unknown"} preempted by emergency on ${corridor}`,
        {
          action: "MANUAL_PREEMPTED",
          manual_corridor: state.manual_corridor,
          emergency_corridor: corridor,
          direction,
        },
        now,
        "SYSTEM",
      ),
    );
  }

  return activateEmergencyCorridor(withMode, corridor, now, auditEntries);
}

export function onEmergencyCleared(
  state: JunctionSnapshot,
  direction: Direction,
  now: EpochMs,
): EmergencyResult {
  assertSafetyInvariants(state);

  if (state.mode !== "EMERGENCY") {
    return unchangedResult(state);
  }

  const clearedCorridor = directionToCorridor[direction];
  const corridorsWithEmergency = CORRIDORS.filter(
    (corridor) => emergencyQueueCount(state, corridor) > 0,
  );

  if (corridorsWithEmergency.length === 0) {
    const nextState: JunctionSnapshot = {
      ...state,
      mode: "AUTOMATIC",
      emergency_corridor: null,
      updated_at: now,
    };

    return {
      nextState,
      deadlines: deadlinesFor(nextState, []),
      controllerIntents: [],
      auditEntries: [
        makeAuditEntry(
          nextState,
          "MODE_CHANGE",
          clearedCorridor,
          "All emergency vehicles cleared; returning to AUTOMATIC",
          {
            action: "EMERGENCY_CLEARED",
            previous_mode: "EMERGENCY",
            new_mode: "AUTOMATIC",
            cleared_corridor: clearedCorridor,
            direction,
          },
          now,
          "SYSTEM",
        ),
      ],
      emergency_corridor: null,
      blocked_by_fault: false,
    };
  }

  const current = state.emergency_corridor;
  const nextCorridor =
    current !== null && emergencyQueueCount(state, current) > 0
      ? current
      : corridorsWithEmergency[0]!;

  if (nextCorridor === current) {
    return unchangedResult(state);
  }

  const withMode: JunctionSnapshot = {
    ...state,
    mode: "EMERGENCY",
    emergency_corridor: nextCorridor,
    updated_at: now,
  };

  return activateEmergencyCorridor(withMode, nextCorridor, now, [
    makeAuditEntry(
      withMode,
      "EMERGENCY_PREEMPTION",
      nextCorridor,
      `Emergency traffic remains on ${nextCorridor}; retargeting emergency service`,
      {
        action: "SWITCH_TO_REMAINING_EMERGENCY",
        previous_emergency_corridor: current,
        emergency_corridor: nextCorridor,
        cleared_corridor: clearedCorridor,
        direction,
      },
      now,
      "SYSTEM",
    ),
  ]);
}

function activateEmergencyCorridor(
  state: JunctionSnapshot,
  corridor: Corridor,
  now: EpochMs,
  auditEntries: AuditEntry[],
): EmergencyResult {
  if (state.transition_state === "IDLE") {
    const transition = startCorridorSwitch(state, corridor, now);
    return {
      nextState: transition.nextState,
      deadlines: transition.deadlines,
      controllerIntents: transition.controllerIntents,
      auditEntries: [...auditEntries, ...transition.auditEntries],
      emergency_corridor: corridor,
      blocked_by_fault: false,
    };
  }

  return retargetInProgress(state, corridor, now, auditEntries);
}

function retargetInProgress(
  state: JunctionSnapshot,
  corridor: Corridor,
  now: EpochMs,
  auditEntries: AuditEntry[],
): EmergencyResult {
  if (state.target_corridor === corridor) {
    return {
      nextState: state,
      deadlines: deadlinesFor(state, []),
      controllerIntents: [],
      auditEntries: [
        ...auditEntries,
        makeAuditEntry(
          state,
          "EMERGENCY_PREEMPTION",
          corridor,
          `Emergency clearance already targets ${corridor}`,
          {
            action: "CLEARANCE_ALREADY_TARGETS_EMERGENCY",
            transition_state: state.transition_state,
            emergency_corridor: corridor,
          },
          now,
          "SYSTEM",
        ),
      ],
      emergency_corridor: corridor,
      blocked_by_fault: false,
    };
  }

  switch (state.transition_state) {
    case "YELLOW_CLEARANCE": {
      const nextState: JunctionSnapshot = {
        ...state,
        target_corridor: corridor,
        updated_at: now,
      };
      validateTransition(state, nextState);

      return {
        nextState,
        // The outgoing corridor stays YELLOW; the existing 5s timer is kept.
        deadlines: deadlinesFor(nextState, []),
        controllerIntents: [],
        auditEntries: [
          ...auditEntries,
          makeAuditEntry(
            nextState,
            "EMERGENCY_PREEMPTION",
            corridor,
            `Retargeting YELLOW clearance to ${corridor} without shortening the timer`,
            {
              action: "RETARGETED_MID_YELLOW",
              transition_state: "YELLOW_CLEARANCE",
              emergency_corridor: corridor,
              transition_deadline_at: nextState.transition_deadline_at,
            },
            now,
            "SYSTEM",
          ),
        ],
        emergency_corridor: corridor,
        blocked_by_fault: false,
      };
    }

    case "ALL_RED_CLEARANCE": {
      const nextState: JunctionSnapshot = {
        ...state,
        target_corridor: corridor,
        updated_at: now,
      };
      validateTransition(state, nextState);

      return {
        nextState,
        // Both corridors remain ALL_RED; the existing 2s timer is kept.
        deadlines: deadlinesFor(nextState, []),
        controllerIntents: [],
        auditEntries: [
          ...auditEntries,
          makeAuditEntry(
            nextState,
            "EMERGENCY_PREEMPTION",
            corridor,
            `Retargeting ALL_RED clearance to ${corridor} without shortening the timer`,
            {
              action: "RETARGETED_MID_ALL_RED",
              transition_state: "ALL_RED_CLEARANCE",
              emergency_corridor: corridor,
              transition_deadline_at: nextState.transition_deadline_at,
            },
            now,
            "SYSTEM",
          ),
        ],
        emergency_corridor: corridor,
        blocked_by_fault: false,
      };
    }

    case "AWAITING_GREEN_ACK": {
      const desired = pairForCorridor(corridor, "GREEN", "RED");
      const intent = createControllerIntent(
        state,
        desired.ns,
        desired.ew,
        "EMERGENCY_GREEN_GRANT_REQUEST",
        now,
      );

      const nextState: JunctionSnapshot = {
        ...state,
        desired_ns_signal: desired.ns,
        desired_ew_signal: desired.ew,
        target_corridor: corridor,
        active_corridor:
          state.active_corridor === corridor ? null : state.active_corridor,
        transition_deadline_at: intent.ack_deadline_at,
        updated_at: now,
      };
      validateTransition(state, nextState);

      return {
        nextState,
        deadlines: {
          transition_deadline_at: nextState.transition_deadline_at,
          manual_expires_at: nextState.manual_expires_at,
          ack_deadline_at: intent.ack_deadline_at,
        },
        controllerIntents: [intent],
        auditEntries: [
          ...auditEntries,
          makeAuditEntry(
            nextState,
            "EMERGENCY_PREEMPTION",
            corridor,
            `Emergency retargeted the awaited GREEN grant to ${corridor}`,
            {
              action: "RETARGETED_MID_AWAITING_ACK",
              transition_state: "AWAITING_GREEN_ACK",
              emergency_corridor: corridor,
              ack_deadline_at: intent.ack_deadline_at,
            },
            now,
            "SYSTEM",
          ),
        ],
        emergency_corridor: corridor,
        blocked_by_fault: false,
      };
    }

    case "IDLE":
      // Handled by activateEmergencyCorridor before this function.
      return unchangedResult(state);
  }
}

function emergencyQueueCount(
  state: JunctionSnapshot,
  corridor: Corridor,
): number {
  const directions = CORRIDOR_DIRECTIONS[corridor];
  return state.queue_buckets.reduce((total, bucket) => {
    if (
      bucket.vehicle_type !== "EMERGENCY" ||
      !directions.includes(bucket.direction)
    ) {
      return total;
    }
    return total + Math.max(0, bucket.count);
  }, 0);
}

function deadlinesFor(
  state: JunctionSnapshot,
  intents: readonly ControllerCommandRecord[],
): StateMachineDeadlines {
  return {
    transition_deadline_at: state.transition_deadline_at,
    manual_expires_at: state.manual_expires_at,
    ack_deadline_at:
      intents[0]?.ack_deadline_at ??
      state.pending_command?.ack_deadline_at ??
      null,
  };
}

function unchangedResult(state: JunctionSnapshot): EmergencyResult {
  return {
    nextState: state,
    deadlines: deadlinesFor(state, []),
    controllerIntents: [],
    auditEntries: [],
    emergency_corridor: state.emergency_corridor,
    blocked_by_fault: false,
  };
}

function makeAuditEntry(
  state: JunctionSnapshot,
  eventType: AuditEntry["event_type"],
  direction: AuditEntry["direction"],
  summary: string,
  metadata: Record<string, unknown>,
  now: EpochMs,
  actor: AuditEntry["actor"],
): AuditEntry {
  return {
    event_type: eventType,
    direction,
    mode: state.mode,
    actor,
    summary,
    metadata,
    created_at: now,
  };
}
