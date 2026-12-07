import type {
  AuditEntry,
  ControllerCommandRecord,
  Corridor,
  Direction,
  EpochMs,
  JunctionSnapshot,
} from "./types";
import { directionToCorridor } from "./types";
import {
  assertSafetyInvariants,
  greenCorridor,
  isFaultMode,
} from "./safety";
import { startCorridorSwitch } from "./stateMachine";
import type { StateMachineDeadlines } from "./stateMachine";

export interface ManualCommandContext {
  operator_id?: string;
  reason?: string;
}

export type ManualOverrideRejectionCode =
  | "TRANSITION_IN_PROGRESS"
  | "EMERGENCY_ACTIVE"
  | "FAULT_MODE";

export class ManualOverrideConflictError extends Error {
  constructor(
    public readonly code: ManualOverrideRejectionCode,
    message: string,
    public readonly auditEntry: AuditEntry,
  ) {
    super(message);
    this.name = "ManualOverrideConflictError";
  }
}

export interface ManualOverrideResult {
  nextState: JunctionSnapshot;
  deadlines: StateMachineDeadlines;
  controllerIntents: ControllerCommandRecord[];
  auditEntries: AuditEntry[];
}

export function onManualGreenRequest(
  state: JunctionSnapshot,
  direction: Direction,
  now: EpochMs,
  context: ManualCommandContext = {},
): ManualOverrideResult {
  assertSafetyInvariants(state);

  const corridor = directionToCorridor[direction];

  if (state.mode === "EMERGENCY") {
    rejectManualRequest(
      state,
      "EMERGENCY_ACTIVE",
      "Manual GREEN request rejected: EMERGENCY mode is active",
      corridor,
      direction,
      now,
      context,
    );
  }

  if (isFaultMode(state)) {
    rejectManualRequest(
      state,
      "FAULT_MODE",
      `Manual GREEN request rejected: junction is ${state.mode}`,
      corridor,
      direction,
      now,
      context,
    );
  }

  if (state.transition_state !== "IDLE") {
    rejectManualRequest(
      state,
      "TRANSITION_IN_PROGRESS",
      "Transition in progress; wait for clearance completion",
      corridor,
      direction,
      now,
      context,
    );
  }

  const manualExpiresAt = now + state.manual_override_ttl_ms;
  const withManual: JunctionSnapshot = {
    ...state,
    mode: "MANUAL",
    manual_corridor: corridor,
    manual_expires_at: manualExpiresAt,
    emergency_corridor: null,
    updated_at: now,
  };

  const actualGreen = greenCorridor(state, "actual");
  const refreshing = actualGreen === corridor;

  const auditEntry = makeAuditEntry(
    withManual,
    "MANUAL_OVERRIDE",
    corridor,
    refreshing
      ? `Manual GREEN refreshed for ${corridor}`
      : `Manual GREEN requested for ${corridor}`,
    {
      action: refreshing
        ? "MANUAL_GREEN_REFRESH"
        : "MANUAL_GREEN_REQUEST",
      command: "MANUAL_GREEN_REQUEST",
      requested_direction: direction,
      requested_corridor: corridor,
      previous_mode: state.mode,
      manual_corridor: corridor,
      manual_expires_at: manualExpiresAt,
      operator_id: context.operator_id ?? null,
      reason: context.reason ?? null,
    },
    now,
    "OPERATOR",
  );

  if (refreshing) {
    return {
      nextState: withManual,
      deadlines: deadlinesFor(withManual, []),
      controllerIntents: [],
      auditEntries: [auditEntry],
    };
  }

  const transition = startCorridorSwitch(withManual, corridor, now);

  return {
    nextState: transition.nextState,
    deadlines: transition.deadlines,
    controllerIntents: transition.controllerIntents,
    auditEntries: [auditEntry, ...transition.auditEntries],
  };
}

export function onReturnToAutomatic(
  state: JunctionSnapshot,
  now: EpochMs,
  context: ManualCommandContext = {},
): ManualOverrideResult {
  assertSafetyInvariants(state);

  if (state.mode === "EMERGENCY") {
    rejectManualRequest(
      state,
      "EMERGENCY_ACTIVE",
      "RETURN_TO_AUTOMATIC rejected: EMERGENCY mode is active",
      state.emergency_corridor,
      null,
      now,
      context,
    );
  }

  if (isFaultMode(state)) {
    rejectManualRequest(
      state,
      "FAULT_MODE",
      `RETURN_TO_AUTOMATIC rejected: junction is ${state.mode}; use RESET_DEGRADED`,
      null,
      null,
      now,
      context,
    );
  }

  if (state.mode !== "MANUAL") {
    return unchangedResult(state);
  }

  const nextState: JunctionSnapshot = {
    ...state,
    mode: "AUTOMATIC",
    manual_corridor: null,
    manual_expires_at: null,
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
        state.manual_corridor,
        `Manual override ended by operator; returning to AUTOMATIC`,
        {
          action: "RETURN_TO_AUTOMATIC",
          command: "RETURN_TO_AUTOMATIC",
          previous_mode: "MANUAL",
          new_mode: "AUTOMATIC",
          manual_corridor: state.manual_corridor,
          transition_state: state.transition_state,
          operator_id: context.operator_id ?? null,
          reason: context.reason ?? null,
        },
        now,
        "OPERATOR",
      ),
    ],
  };
}
export function onManualOverrideExpired(
  state: JunctionSnapshot,
  now: EpochMs,
): ManualOverrideResult {
  assertSafetyInvariants(state);

  if (state.mode !== "MANUAL" || state.manual_expires_at === null) {
    return unchangedResult(state);
  }

  if (now < state.manual_expires_at) {
    return unchangedResult(state);
  }

  const nextState: JunctionSnapshot = {
    ...state,
    mode: "AUTOMATIC",
    manual_corridor: null,
    manual_expires_at: null,
    updated_at: now,
  };

  return {
    nextState,
    deadlines: deadlinesFor(nextState, []),
    controllerIntents: [],
    auditEntries: [
      makeAuditEntry(
        nextState,
        "MANUAL_OVERRIDE_EXPIRED",
        state.manual_corridor,
        `Manual override for ${state.manual_corridor ?? "unknown"} expired; returning to AUTOMATIC`,
        {
          action: "MANUAL_OVERRIDE_EXPIRED",
          previous_mode: "MANUAL",
          new_mode: "AUTOMATIC",
          manual_corridor: state.manual_corridor,
          expired_at: state.manual_expires_at,
          transition_state: state.transition_state,
        },
        now,
        "SYSTEM",
      ),
    ],
  };
}

function rejectManualRequest(
  state: JunctionSnapshot,
  code: ManualOverrideRejectionCode,
  message: string,
  corridor: Corridor | null,
  direction: Direction | null,
  now: EpochMs,
  context: ManualCommandContext,
): never {
  const auditEntry = makeAuditEntry(
    state,
    "MANUAL_OVERRIDE_REJECTED",
    corridor,
    message,
    {
      action: "MANUAL_OVERRIDE_REJECTED",
      rejection_reason: code,
      requested_direction: direction,
      requested_corridor: corridor,
      mode: state.mode,
      transition_state: state.transition_state,
      operator_id: context.operator_id ?? null,
      reason: context.reason ?? null,
    },
    now,
    "OPERATOR",
  );

  throw new ManualOverrideConflictError(code, message, auditEntry);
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

function unchangedResult(state: JunctionSnapshot): ManualOverrideResult {
  return {
    nextState: state,
    deadlines: deadlinesFor(state, []),
    controllerIntents: [],
    auditEntries: [],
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
