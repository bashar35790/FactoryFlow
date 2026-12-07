import type {
  AuditEntry,
  ControllerCommandRecord,
  Corridor,
  EpochMs,
  JunctionSnapshot,
  Signal,
} from "./types";
import {
  MIN_ALL_RED_MS,
  MIN_YELLOW_MS,
} from "./types";
import {
  InvalidTransitionError,
  PrematureTransitionError,
  SafetyInvariantError,
  assertSafetyInvariants,
  greenCorridor,
  isFaultMode,
  otherCorridor,
  validateTransition,
} from "./safety";


/** Non-blocking timer deadlines that the caller should (re-)arm. */
export interface StateMachineDeadlines {
  transition_deadline_at: EpochMs | null;
  manual_expires_at: EpochMs | null;
  ack_deadline_at: EpochMs | null;
}

export interface StateMachineResult {
  nextState: JunctionSnapshot;
  deadlines: StateMachineDeadlines;
  controllerIntents: ControllerCommandRecord[];
  auditEntries: AuditEntry[];
}


export function startCorridorSwitch(
  state: JunctionSnapshot,
  targetCorridor: Corridor,
  now: EpochMs,
): StateMachineResult {
  assertSafetyInvariants(state);
  assertDuration(state.yellow_duration_ms, MIN_YELLOW_MS, "yellow_duration_ms");
  assertDuration(state.all_red_duration_ms, MIN_ALL_RED_MS, "all_red_duration_ms");

  if (isFaultMode(state)) {
    throw new InvalidTransitionError(
      `Cannot grant GREEN while junction ${state.id} is in ${state.mode}`,
    );
  }

  if (state.transition_state !== "IDLE") {
    if (state.target_corridor === targetCorridor) {
      return noOpResult(state);
    }
    throw new InvalidTransitionError(
      `Transition already in progress to ${state.target_corridor ?? "unknown"}; cannot switch to ${targetCorridor}`,
    );
  }

  const actualGreen = greenCorridor(state, "actual");
  if (actualGreen === targetCorridor) {
    // Already safely serving the requested corridor; nothing to change.
    return noOpResult(state);
  }

  if (actualGreen === null) {
    return startAllRedClearance(state, targetCorridor, now);
  }

  return startYellowClearance(state, targetCorridor, now, actualGreen);
}

export function onYellowElapsed(
  state: JunctionSnapshot,
  now: EpochMs,
): StateMachineResult {
  assertSafetyInvariants(state);

  if (state.transition_state !== "YELLOW_CLEARANCE") {
    throw new InvalidTransitionError(
      `onYellowElapsed requires YELLOW_CLEARANCE (received ${state.transition_state})`,
    );
  }

  const deadline = state.transition_deadline_at;
  if (deadline === null) {
    throw new SafetyInvariantError(
      "YELLOW_CLEARANCE requires a transition deadline",
    );
  }
  if (now < deadline) {
    throw new PrematureTransitionError("YELLOW_CLEARANCE", deadline, now);
  }

  const target = state.target_corridor;
  if (target === null || state.active_corridor === null) {
    throw new SafetyInvariantError(
      "YELLOW_CLEARANCE requires an active corridor and a target corridor",
    );
  }

  const nextState: JunctionSnapshot = {
    ...state,
    transition_state: "ALL_RED_CLEARANCE",
    desired_ns_signal: "RED",
    desired_ew_signal: "RED",
    actual_ns_signal: "RED",
    actual_ew_signal: "RED",
    transition_deadline_at: now + state.all_red_duration_ms,
    updated_at: now,
  };

  validateTransition(state, nextState);

  const intent = createControllerIntent(
    state,
    "RED",
    "RED",
    "ALL_RED_CLEARANCE",
    now,
  );

  return {
    nextState,
    deadlines: {
      transition_deadline_at: nextState.transition_deadline_at,
      manual_expires_at: nextState.manual_expires_at,
      ack_deadline_at: intent.ack_deadline_at,
    },
    controllerIntents: [intent],
    auditEntries: [
      buildAuditEntry(
        nextState,
        "SIGNAL_TRANSITION",
        state.active_corridor,
        `YELLOW clearance elapsed; ALL_RED for ${state.all_red_duration_ms}ms before granting ${target}`,
        {
          target_corridor: target,
          previous_corridor: state.active_corridor,
          all_red_duration_ms: state.all_red_duration_ms,
        },
        now,
      ),
    ],
  };
}

export function onAllRedElapsed(
  state: JunctionSnapshot,
  now: EpochMs,
): StateMachineResult {
  assertSafetyInvariants(state);

  if (state.transition_state !== "ALL_RED_CLEARANCE") {
    throw new InvalidTransitionError(
      `onAllRedElapsed requires ALL_RED_CLEARANCE (received ${state.transition_state})`,
    );
  }

  const deadline = state.transition_deadline_at;
  if (deadline === null) {
    throw new SafetyInvariantError(
      "ALL_RED_CLEARANCE requires a transition deadline",
    );
  }
  if (now < deadline) {
    throw new PrematureTransitionError("ALL_RED_CLEARANCE", deadline, now);
  }

  const target = state.target_corridor;
  if (target === null) {
    throw new SafetyInvariantError(
      "ALL_RED_CLEARANCE requires a target corridor",
    );
  }

  if (
    state.actual_ns_signal === "GREEN" ||
    state.actual_ew_signal === "GREEN"
  ) {
    throw new SafetyInvariantError(
      "ALL_RED_CLEARANCE cannot request GREEN while an actual GREEN remains",
    );
  }
  if (state.actual_ns_signal !== "RED" || state.actual_ew_signal !== "RED") {
    throw new SafetyInvariantError(
      "The all-red window must complete with both actual signals RED",
    );
  }

  const desired = pairForCorridor(target, "GREEN", "RED");
  const nextState: JunctionSnapshot = {
    ...state,
    transition_state: "AWAITING_GREEN_ACK",
    desired_ns_signal: desired.ns,
    desired_ew_signal: desired.ew,
    active_corridor: null,
    transition_deadline_at: now + state.ack_timeout_ms,
    updated_at: now,
  };

  validateTransition(state, nextState);

  const intent = createControllerIntent(
    state,
    desired.ns,
    desired.ew,
    "GREEN_GRANT_REQUEST",
    now,
  );

  return {
    nextState,
    deadlines: {
      transition_deadline_at: nextState.transition_deadline_at,
      manual_expires_at: nextState.manual_expires_at,
      ack_deadline_at: intent.ack_deadline_at,
    },
    controllerIntents: [intent],
    auditEntries: [
      buildAuditEntry(
        nextState,
        "SIGNAL_TRANSITION",
        target,
        `ALL_RED clearance elapsed; requesting GREEN for ${target}`,
        {
          target_corridor: target,
          ack_deadline_at: intent.ack_deadline_at,
        },
        now,
      ),
    ],
  };
}

export function onControllerAck(
  state: JunctionSnapshot,
  now: EpochMs,
): StateMachineResult {
  assertSafetyInvariants(state);

  switch (state.transition_state) {
    case "AWAITING_GREEN_ACK": {
      const target = state.target_corridor;
      if (target === null) {
        throw new SafetyInvariantError(
          "AWAITING_GREEN_ACK requires a target corridor",
        );
      }

      const nextState: JunctionSnapshot = {
        ...state,
        actual_ns_signal: state.desired_ns_signal,
        actual_ew_signal: state.desired_ew_signal,
        transition_state: "IDLE",
        active_corridor: target,
        target_corridor: null,
        transition_deadline_at: null,
        updated_at: now,
      };

      validateTransition(state, nextState);

      return {
        nextState,
        deadlines: {
          transition_deadline_at: null,
          manual_expires_at: nextState.manual_expires_at,
          ack_deadline_at: null,
        },
        controllerIntents: [],
        auditEntries: [
          buildAuditEntry(
            nextState,
            "CONTROLLER_ACK",
            target,
            `Controller acknowledged GREEN for ${target}`,
            { target_corridor: target },
            now,
          ),
        ],
      };
    }

    case "YELLOW_CLEARANCE":
    case "ALL_RED_CLEARANCE": {
      const nextState: JunctionSnapshot = {
        ...state,
        actual_ns_signal: state.desired_ns_signal,
        actual_ew_signal: state.desired_ew_signal,
        updated_at: now,
      };

      validateTransition(state, nextState);

      return {
        nextState,
        deadlines: {
          transition_deadline_at: nextState.transition_deadline_at,
          manual_expires_at: nextState.manual_expires_at,
          ack_deadline_at: null,
        },
        controllerIntents: [],
        auditEntries: [
          buildAuditEntry(
            nextState,
            "CONTROLLER_ACK",
            nextState.target_corridor,
            `Controller applied desired ${state.transition_state} signals`,
            {
              desired_ns_signal: state.desired_ns_signal,
              desired_ew_signal: state.desired_ew_signal,
            },
            now,
          ),
        ],
      };
    }

    case "IDLE":
      throw new InvalidTransitionError(
        "No pending controller command to acknowledge while IDLE",
      );
  }
}

function startYellowClearance(
  state: JunctionSnapshot,
  targetCorridor: Corridor,
  now: EpochMs,
  activeCorridor: Corridor,
): StateMachineResult {
  if (targetCorridor === activeCorridor) {
    throw new InvalidTransitionError(
      `Cannot start YELLOW clearance toward the already-active ${activeCorridor}`,
    );
  }

  const desired = pairForCorridor(activeCorridor, "YELLOW", "RED");
  const nextState: JunctionSnapshot = {
    ...state,
    transition_state: "YELLOW_CLEARANCE",
    desired_ns_signal: desired.ns,
    desired_ew_signal: desired.ew,
    target_corridor: targetCorridor,
    transition_deadline_at: now + state.yellow_duration_ms,
    updated_at: now,
  };

  validateTransition(state, nextState);

  const intent = createControllerIntent(
    state,
    desired.ns,
    desired.ew,
    "YELLOW_CLEARANCE",
    now,
  );

  return {
    nextState,
    deadlines: {
      transition_deadline_at: nextState.transition_deadline_at,
      manual_expires_at: nextState.manual_expires_at,
      ack_deadline_at: intent.ack_deadline_at,
    },
    controllerIntents: [intent],
    auditEntries: [
      buildAuditEntry(
        nextState,
        "SIGNAL_TRANSITION",
        activeCorridor,
        `Starting YELLOW clearance on ${activeCorridor} toward ${targetCorridor}`,
        {
          active_corridor: activeCorridor,
          target_corridor: targetCorridor,
          yellow_duration_ms: state.yellow_duration_ms,
        },
        now,
      ),
    ],
  };
}

function startAllRedClearance(
  state: JunctionSnapshot,
  targetCorridor: Corridor,
  now: EpochMs,
): StateMachineResult {
  if (
    state.actual_ns_signal !== "RED" ||
    state.actual_ew_signal !== "RED"
  ) {
    throw new SafetyInvariantError(
      "Cannot begin ALL_RED clearance from a non-RED actual state",
    );
  }
  if (
    state.desired_ns_signal === "GREEN" ||
    state.desired_ew_signal === "GREEN"
  ) {
    throw new SafetyInvariantError(
      "Cannot begin ALL_RED clearance from a desired GREEN state",
    );
  }

  const nextState: JunctionSnapshot = {
    ...state,
    transition_state: "ALL_RED_CLEARANCE",
    desired_ns_signal: "RED",
    desired_ew_signal: "RED",
    active_corridor: null,
    target_corridor: targetCorridor,
    transition_deadline_at: now + state.all_red_duration_ms,
    updated_at: now,
  };

  validateTransition(state, nextState);

  const intent = createControllerIntent(
    state,
    "RED",
    "RED",
    "ALL_RED_CLEARANCE",
    now,
  );

  return {
    nextState,
    deadlines: {
      transition_deadline_at: nextState.transition_deadline_at,
      manual_expires_at: nextState.manual_expires_at,
      ack_deadline_at: intent.ack_deadline_at,
    },
    controllerIntents: [intent],
    auditEntries: [
      buildAuditEntry(
        nextState,
        "SIGNAL_TRANSITION",
        targetCorridor,
        `Starting ALL_RED clearance before granting ${targetCorridor}`,
        {
          target_corridor: targetCorridor,
          all_red_duration_ms: state.all_red_duration_ms,
          from_all_red: true,
        },
        now,
      ),
    ],
  };
}

function noOpResult(state: JunctionSnapshot): StateMachineResult {
  return {
    nextState: state,
    deadlines: {
      transition_deadline_at: state.transition_deadline_at,
      manual_expires_at: state.manual_expires_at,
      ack_deadline_at: null,
    },
    controllerIntents: [],
    auditEntries: [],
  };
}

export function pairForCorridor(
  corridor: Corridor,
  corridorSignal: Signal,
  otherSignal: Signal,
): { ns: Signal; ew: Signal } {
  if (corridor === "NORTH_SOUTH") {
    return { ns: corridorSignal, ew: otherSignal };
  }
  return { ns: otherSignal, ew: corridorSignal };
}

export function createControllerIntent(
  state: JunctionSnapshot,
  desiredNsSignal: Signal,
  desiredEwSignal: Signal,
  reason: string,
  now: EpochMs,
): ControllerCommandRecord {
  return {
    command_id: `${state.id}:${reason}:${now}:${desiredNsSignal}:${desiredEwSignal}`,
    junction_id: state.id,
    desired_ns_signal: desiredNsSignal,
    desired_ew_signal: desiredEwSignal,
    reason,
    status: "PENDING",
    issued_at: now,
    ack_deadline_at: now + state.ack_timeout_ms,
    responded_at: null,
    response_detail: null,
  };
}

function buildAuditEntry(
  state: JunctionSnapshot,
  eventType: AuditEntry["event_type"],
  direction: AuditEntry["direction"],
  summary: string,
  metadata: Record<string, unknown>,
  now: EpochMs,
): AuditEntry {
  return {
    event_type: eventType,
    direction,
    mode: state.mode,
    actor: "SYSTEM",
    summary,
    metadata,
    created_at: now,
  };
}

function assertDuration(
  value: number,
  minimum: number,
  field: string,
): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw new SafetyInvariantError(
      `${field} must be an integer >= ${minimum} (received ${value})`,
    );
  }
}

/** Re-exported for callers implementing forced-safe/fault transitions. */
export { otherCorridor };
