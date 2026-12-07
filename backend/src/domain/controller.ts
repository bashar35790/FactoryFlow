import type {
  AuditEntry,
  ControllerCommandRecord,
  ControllerCommandStatus,
  ControllerStatus,
  EpochMs,
  JunctionSnapshot,
} from "./types";
import {
  assertSafetyInvariants,
  greenCorridor,
  isFaultMode,
  validateTransition,
} from "./safety";
import {
  createControllerIntent,
  onControllerAck as advanceOnControllerAck,
} from "./stateMachine";
import type { StateMachineDeadlines } from "./stateMachine";

export interface ControllerResult {
  nextState: JunctionSnapshot;
  controllerIntents: ControllerCommandRecord[];
  auditEntries: AuditEntry[];
  deadlines: StateMachineDeadlines;
}

export type ControllerConflictCode =
  | "NO_PENDING_COMMAND"
  | "COMMAND_NOT_FOUND"
  | "COMMAND_ALREADY_TERMINAL"
  | "CONTROLLER_NOT_ONLINE"
  | "NOT_FAULT_MODE"
  | "PENDING_ACK_REQUIRED"
  | "ACTUAL_NOT_ALL_RED"
  | "UNSAFE_COMMAND"
  | "INVALID_STATE";

export class ControllerConflictError extends Error {
  constructor(
    public readonly code: ControllerConflictCode,
    message: string,
    public readonly auditEntry: AuditEntry,
  ) {
    super(message);
    this.name = "ControllerConflictError";
  }
}

export interface ControllerCommandContext {
  reason?: string | null;
}

export interface ResetDegradedContext {
  operator_id?: string | null;
  reason?: string | null;
}

export function resolvePendingCommand(
  state: JunctionSnapshot,
  commandId: string | null | undefined,
  action: string,
  now: EpochMs,
): ControllerCommandRecord {
  const pending = state.pending_command;

  if (pending === null) {
    throw makeConflict(
      state,
      "NO_PENDING_COMMAND",
      action,
      commandId ?? null,
      "No pending controller command to respond to",
      now,
    );
  }
  if (pending.status !== "PENDING") {
    throw makeConflict(
      state,
      "COMMAND_ALREADY_TERMINAL",
      action,
      commandId ?? pending.command_id,
      `Command ${pending.command_id} is already ${pending.status}`,
      now,
    );
  }
  if (
    commandId !== null &&
    commandId !== undefined &&
    commandId !== pending.command_id
  ) {
    throw makeConflict(
      state,
      "COMMAND_NOT_FOUND",
      action,
      commandId,
      `Command ${commandId} is not the pending command (${pending.command_id})`,
      now,
    );
  }

  return pending;
}

export function onControllerAck(
  state: JunctionSnapshot,
  commandId: string | null | undefined,
  now: EpochMs,
  context: ControllerCommandContext = {},
): ControllerResult {
  assertSafetyInvariants(state);

  const command = resolvePendingCommand(state, commandId, "ACK", now);

  if (isFaultMode(state)) {
    return acknowledgeRecovery(state, command, now, context);
  }

  if (state.controller_status !== "ONLINE") {
    throw makeConflict(
      state,
      "CONTROLLER_NOT_ONLINE",
      "ACK",
      command.command_id,
      `Controller is ${state.controller_status}; ACK is not accepted`,
      now,
    );
  }

  const acked: ControllerCommandRecord = {
    ...command,
    status: "ACKED",
    responded_at: now,
    response_detail: context.reason ?? "ACK",
  };

  try {
    const advanced = advanceOnControllerAck(state, now);
    const nextState: JunctionSnapshot = {
      ...advanced.nextState,
      pending_command: null,
      updated_at: now,
    };

    validateTransition(state, nextState);

    return {
      nextState,
      controllerIntents: [acked],
      auditEntries: [
        makeAudit(
          nextState,
          "CONTROLLER_ACK",
          "ALL",
          `Controller ACKed ${command.command_id}`,
          {
            action: "ACK",
            command_id: command.command_id,
            desired_ns_signal: command.desired_ns_signal,
            desired_ew_signal: command.desired_ew_signal,
            reason: context.reason ?? null,
          },
          now,
          "CONTROLLER",
        ),
        ...advanced.auditEntries,
      ],
      deadlines: advanced.deadlines,
    };
  } catch (error) {
    if (error instanceof ControllerConflictError) {
      throw error;
    }
    throw makeConflict(
      state,
      "INVALID_STATE",
      "ACK",
      command.command_id,
      error instanceof Error ? error.message : "ACK is not valid in this state",
      now,
    );
  }
}

function acknowledgeRecovery(
  state: JunctionSnapshot,
  command: ControllerCommandRecord,
  now: EpochMs,
  context: ControllerCommandContext,
): ControllerResult {
  if (state.controller_status !== "ONLINE") {
    throw makeConflict(
      state,
      "CONTROLLER_NOT_ONLINE",
      "ACK",
      command.command_id,
      `Controller is ${state.controller_status}; call RECOVER_ONLINE first`,
      now,
    );
  }
  if (
    command.desired_ns_signal !== "RED" ||
    command.desired_ew_signal !== "RED"
  ) {
    throw makeConflict(
      state,
      "UNSAFE_COMMAND",
      "ACK",
      command.command_id,
      "Recovery ACK only accepts an ALL_RED command",
      now,
    );
  }

  const acked: ControllerCommandRecord = {
    ...command,
    status: "ACKED",
    responded_at: now,
    response_detail: context.reason ?? "Recovery ACK",
  };

  const nextState: JunctionSnapshot = {
    ...state,
    desired_ns_signal: "RED",
    desired_ew_signal: "RED",
    actual_ns_signal: "RED",
    actual_ew_signal: "RED",
    transition_state: "IDLE",
    active_corridor: null,
    target_corridor: null,
    transition_deadline_at: null,
    pending_command: null,
    controller_status: "ONLINE",
    updated_at: now,
  };

  validateTransition(state, nextState);

  return {
    nextState,
    controllerIntents: [acked],
    auditEntries: [
      makeAudit(
        nextState,
        "CONTROLLER_ACK",
        "ALL",
        `Controller confirmed ALL_RED during recovery of ${state.mode}`,
        {
          action: "RECOVERY_ACK",
          command_id: command.command_id,
          previous_mode: state.mode,
          controller_status: "ONLINE",
          reason: context.reason ?? null,
        },
        now,
        "CONTROLLER",
      ),
    ],
    deadlines: {
      transition_deadline_at: null,
      manual_expires_at: null,
      ack_deadline_at: null,
    },
  };
}

export function onControllerNack(
  state: JunctionSnapshot,
  commandId: string | null | undefined,
  now: EpochMs,
  context: ControllerCommandContext = {},
): ControllerResult {
  assertSafetyInvariants(state);
  const command = resolvePendingCommand(state, commandId, "NACK", now);

  return enterFaultMode(state, command, now, {
    controllerStatus: "NACK_ERROR",
    commandStatus: "NACKED",
    auditEventType: "CONTROLLER_NACK",
    action: "NACK",
    responseDetail: context.reason ?? "Controller NACK",
    summary: `Controller NACKed ${command.command_id}; forcing safe ALL_RED`,
  });
}

export function onControllerOffline(
  state: JunctionSnapshot,
  commandId: string | null | undefined,
  now: EpochMs,
  context: ControllerCommandContext = {},
): ControllerResult {
  assertSafetyInvariants(state);

  // OFFLINE is not necessarily a response to a specific command: the PLC can
  // drop while the junction is IDLE, so a pending command is optional.
  const pending = state.pending_command;
  if (
    commandId !== null &&
    commandId !== undefined &&
    pending?.command_id !== commandId
  ) {
    throw makeConflict(
      state,
      "COMMAND_NOT_FOUND",
      "OFFLINE",
      commandId,
      `Command ${commandId} is not the pending command (${pending?.command_id ?? "none"})`,
      now,
    );
  }
  if (pending !== null && pending.status !== "PENDING") {
    throw makeConflict(
      state,
      "COMMAND_ALREADY_TERMINAL",
      "OFFLINE",
      pending.command_id,
      `Command ${pending.command_id} is already ${pending.status}`,
      now,
    );
  }

  return enterFaultMode(state, pending, now, {
    controllerStatus: "OFFLINE",
    // The unacknowledged command is replaced by the safe ALL_RED command.
    commandStatus: "SUPERSEDED",
    auditEventType: "CONTROLLER_OFFLINE",
    action: "OFFLINE",
    responseDetail: context.reason ?? "Controller OFFLINE",
    summary: pending
      ? `Controller went OFFLINE during ${pending.command_id}; forcing safe ALL_RED`
      : "Controller went OFFLINE while IDLE; forcing safe ALL_RED",
  });
}

export function onControllerTimeout(
  state: JunctionSnapshot,
  commandId: string | null | undefined,
  now: EpochMs,
): ControllerResult {
  assertSafetyInvariants(state);
  const command = resolvePendingCommand(state, commandId, "TIMEOUT", now);

  return enterFaultMode(state, command, now, {
    controllerStatus: "TIMEOUT",
    commandStatus: "TIMED_OUT",
    auditEventType: "CONTROLLER_TIMEOUT",
    action: "TIMEOUT",
    responseDetail: "ACK deadline exceeded",
    summary: `Controller ACK timeout for ${command.command_id}; forcing safe ALL_RED`,
  });
}

interface FaultOptions {
  controllerStatus: ControllerStatus;
  commandStatus: ControllerCommandStatus;
  auditEventType: AuditEntry["event_type"];
  action: string;
  responseDetail: string;
  summary: string;
}

function enterFaultMode(
  state: JunctionSnapshot,
  command: ControllerCommandRecord | null,
  now: EpochMs,
  options: FaultOptions,
): ControllerResult {
  const faultMode = isGreenPhase(state) ? "FAIL_SAFE" : "DEGRADED";
  const updatedCommand: ControllerCommandRecord | null =
    command === null
      ? null
      : {
          ...command,
          status: options.commandStatus,
          responded_at: now,
          response_detail: options.responseDetail,
        };

  const safeCommand = createControllerIntent(
    state,
    "RED",
    "RED",
    faultMode === "FAIL_SAFE" ? "FAIL_SAFE_ALL_RED" : "DEGRADED_ALL_RED",
    now,
  );

  const nextState: JunctionSnapshot = {
    ...state,
    mode: faultMode,
    controller_status: options.controllerStatus,
    desired_ns_signal: "RED",
    desired_ew_signal: "RED",
    transition_state: "IDLE",
    target_corridor: null,
    transition_deadline_at: null,
    active_corridor: greenCorridor(state, "actual"),
    manual_corridor: null,
    manual_expires_at: null,
    pending_command: safeCommand,
    updated_at: now,
  };

  validateTransition(state, nextState);

  return {
    nextState,
    controllerIntents:
      updatedCommand === null ? [safeCommand] : [updatedCommand, safeCommand],
    auditEntries: [
      makeAudit(
        nextState,
        options.auditEventType,
        "ALL",
        options.summary,
        {
          action: options.action,
          command_id: command?.command_id ?? null,
          command_status: options.commandStatus,
          controller_status: options.controllerStatus,
          fault_mode: faultMode,
          safe_command_id: safeCommand.command_id,
          safe_ack_deadline_at: safeCommand.ack_deadline_at,
          desired_ns_signal: command?.desired_ns_signal ?? null,
          desired_ew_signal: command?.desired_ew_signal ?? null,
          actual_ns_signal: state.actual_ns_signal,
          actual_ew_signal: state.actual_ew_signal,
        },
        now,
        "CONTROLLER",
      ),
    ],
    deadlines: {
      transition_deadline_at: null,
      manual_expires_at: null,
      ack_deadline_at: safeCommand.ack_deadline_at,
    },
  };
}

export function onRecoverOnline(
  state: JunctionSnapshot,
  now: EpochMs,
  context: ControllerCommandContext = {},
): ControllerResult {
  assertSafetyInvariants(state);

  if (!isFaultMode(state)) {
    const nextState: JunctionSnapshot = {
      ...state,
      controller_status: "ONLINE",
      updated_at: now,
    };
    return {
      nextState,
      controllerIntents: [],
      auditEntries: [
        makeAudit(
          nextState,
          "CONTROLLER_ONLINE",
          "ALL",
          "Controller reported ONLINE",
          {
            action: "RECOVER_ONLINE",
            previous_mode: state.mode,
            controller_status: "ONLINE",
            reason: context.reason ?? null,
          },
          now,
          "CONTROLLER",
        ),
      ],
      deadlines: deadlinesFor(nextState),
    };
  }

  const alreadyRecovered =
    state.controller_status === "ONLINE" &&
    state.actual_ns_signal === "RED" &&
    state.actual_ew_signal === "RED" &&
    state.pending_command === null;

  if (alreadyRecovered) {
    const nextState: JunctionSnapshot = {
      ...state,
      controller_status: "ONLINE",
      updated_at: now,
    };
    return {
      nextState,
      controllerIntents: [],
      auditEntries: [
        makeAudit(
          nextState,
          "CONTROLLER_ONLINE",
          "ALL",
          `Controller already ONLINE and ALL_RED in ${state.mode}`,
          {
            action: "RECOVER_ONLINE",
            already_recovered: true,
            previous_mode: state.mode,
            reason: context.reason ?? null,
          },
          now,
          "CONTROLLER",
        ),
      ],
      deadlines: deadlinesFor(nextState),
    };
  }

  const commands: ControllerCommandRecord[] = [];
  if (state.pending_command !== null) {
    commands.push({
      ...state.pending_command,
      status: "SUPERSEDED",
      responded_at: now,
      response_detail: "Superseded by RECOVER_ONLINE",
    });
  }

  const safeCommand = createControllerIntent(
    state,
    "RED",
    "RED",
    "CONTROLLER_RECOVERY_ALL_RED",
    now,
  );
  commands.push(safeCommand);

  const nextState: JunctionSnapshot = {
    ...state,
    controller_status: "ONLINE",
    desired_ns_signal: "RED",
    desired_ew_signal: "RED",
    transition_state: "IDLE",
    target_corridor: null,
    transition_deadline_at: null,
    active_corridor: greenCorridor(state, "actual"),
    pending_command: safeCommand,
    updated_at: now,
  };

  validateTransition(state, nextState);

  return {
    nextState,
    controllerIntents: commands,
    auditEntries: [
      makeAudit(
        nextState,
        "CONTROLLER_ONLINE",
        "ALL",
        `Controller recovered ONLINE in ${state.mode}; ALL_RED acknowledgement required`,
        {
          action: "RECOVER_ONLINE",
          previous_mode: state.mode,
          previous_controller_status: state.controller_status,
          controller_status: "ONLINE",
          safe_command_id: safeCommand.command_id,
          safe_ack_deadline_at: safeCommand.ack_deadline_at,
          reason: context.reason ?? null,
        },
        now,
        "CONTROLLER",
      ),
    ],
    deadlines: {
      transition_deadline_at: null,
      manual_expires_at: null,
      ack_deadline_at: safeCommand.ack_deadline_at,
    },
  };
}

export function onResetDegraded(
  state: JunctionSnapshot,
  now: EpochMs,
  context: ResetDegradedContext = {},
): ControllerResult {
  assertSafetyInvariants(state);

  if (!isFaultMode(state)) {
    throw makeConflict(
      state,
      "NOT_FAULT_MODE",
      "RESET_DEGRADED",
      null,
      `RESET_DEGRADED is only valid in DEGRADED or FAIL_SAFE (current ${state.mode})`,
      now,
    );
  }
  if (state.controller_status !== "ONLINE") {
    throw makeConflict(
      state,
      "CONTROLLER_NOT_ONLINE",
      "RESET_DEGRADED",
      null,
      "RECOVER_ONLINE is required before RESET_DEGRADED",
      now,
    );
  }
  if (state.pending_command !== null) {
    throw makeConflict(
      state,
      "PENDING_ACK_REQUIRED",
      "RESET_DEGRADED",
      state.pending_command.command_id,
      "Controller must ACK the pending ALL_RED command before reset",
      now,
    );
  }
  if (
    state.actual_ns_signal !== "RED" ||
    state.actual_ew_signal !== "RED"
  ) {
    throw makeConflict(
      state,
      "ACTUAL_NOT_ALL_RED",
      "RESET_DEGRADED",
      null,
      "Controller must be physically ALL_RED before reset",
      now,
    );
  }

  const nextState: JunctionSnapshot = {
    ...state,
    mode: "AUTOMATIC",
    desired_ns_signal: "RED",
    desired_ew_signal: "RED",
    actual_ns_signal: "RED",
    actual_ew_signal: "RED",
    transition_state: "IDLE",
    active_corridor: null,
    target_corridor: null,
    transition_deadline_at: null,
    manual_corridor: null,
    manual_expires_at: null,
    emergency_corridor: null,
    pending_command: null,
    controller_status: "ONLINE",
    updated_at: now,
  };

  validateTransition(state, nextState);

  return {
    nextState,
    controllerIntents: [],
    auditEntries: [
      makeAudit(
        nextState,
        "MODE_CHANGE",
        "ALL",
        `RESET_DEGRADED recovered ${state.mode} to AUTOMATIC`,
        {
          action: "RESET_DEGRADED",
          previous_mode: state.mode,
          new_mode: "AUTOMATIC",
          controller_status: "ONLINE",
          operator_id: context.operator_id ?? null,
          reason: context.reason ?? null,
        },
        now,
        "OPERATOR",
      ),
    ],
    deadlines: {
      transition_deadline_at: null,
      manual_expires_at: null,
      ack_deadline_at: null,
    },
  };
}

function isGreenPhase(state: JunctionSnapshot): boolean {
  return (
    greenCorridor(state, "desired") !== null ||
    greenCorridor(state, "actual") !== null
  );
}

function deadlinesFor(state: JunctionSnapshot): StateMachineDeadlines {
  return {
    transition_deadline_at: state.transition_deadline_at,
    manual_expires_at: state.manual_expires_at,
    ack_deadline_at: state.pending_command?.ack_deadline_at ?? null,
  };
}

function makeConflict(
  state: JunctionSnapshot,
  code: ControllerConflictCode,
  action: string,
  commandId: string | null,
  message: string,
  now: EpochMs,
): ControllerConflictError {
  return new ControllerConflictError(
    code,
    message,
    makeAudit(
      state,
      "CONTROLLER_COMMAND_REJECTED",
      "ALL",
      message,
      {
        action,
        rejection_reason: code,
        command_id: commandId,
        pending_command_id: state.pending_command?.command_id ?? null,
        mode: state.mode,
        controller_status: state.controller_status,
      },
      now,
      "CONTROLLER",
    ),
  );
}

function makeAudit(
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
