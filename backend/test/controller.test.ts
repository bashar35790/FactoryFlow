import { describe, expect, it } from "vitest";
import {
  ControllerConflictError,
  onControllerAck,
  onControllerNack,
  onControllerOffline,
  onControllerTimeout,
  onRecoverOnline,
  onResetDegraded,
  resolvePendingCommand,
} from "../src/domain/controller";
import type { ControllerConflictCode } from "../src/domain/controller";
import { assertSafetyInvariants } from "../src/domain/safety";
import {
  createControllerIntent,
  startCorridorSwitch,
} from "../src/domain/stateMachine";
import type {
  ControllerCommandRecord,
  JunctionSnapshot,
} from "../src/domain/types";
import {
  ACK_TIMEOUT_MS,
  ALL_RED_MS,
} from "../src/domain/types";
import { SimulatedControllerPort } from "../src/controller/controllerPort";
import { makeAllRedSnapshot, makeJunctionSnapshot } from "./domainFixtures";

const NOW = 6_000_000;

function withPending(
  state: JunctionSnapshot,
  command: ControllerCommandRecord,
): JunctionSnapshot {
  return { ...state, pending_command: command };
}

function makeYellowState(): {
  state: JunctionSnapshot;
  command: ControllerCommandRecord;
} {
  const start = startCorridorSwitch(makeJunctionSnapshot(), "EAST_WEST", NOW);
  const command = start.controllerIntents[0]!;
  return {
    command,
    state: withPending(start.nextState, command),
  };
}

function makeAllRedClearanceState(): {
  state: JunctionSnapshot;
  command: ControllerCommandRecord;
} {
  const base = makeAllRedSnapshot({
    transition_state: "ALL_RED_CLEARANCE",
    target_corridor: "NORTH_SOUTH",
    transition_deadline_at: NOW + ALL_RED_MS,
  });
  const command = createControllerIntent(
    base,
    "RED",
    "RED",
    "ALL_RED_CLEARANCE",
    NOW,
  );
  return { state: withPending(base, command), command };
}

function makeAwaitingGreenState(): {
  state: JunctionSnapshot;
  command: ControllerCommandRecord;
} {
  const base = makeJunctionSnapshot({
    desired_ns_signal: "GREEN",
    desired_ew_signal: "RED",
    actual_ns_signal: "RED",
    actual_ew_signal: "RED",
    transition_state: "AWAITING_GREEN_ACK",
    active_corridor: null,
    target_corridor: "NORTH_SOUTH",
    transition_deadline_at: NOW + ACK_TIMEOUT_MS,
  });
  const command = createControllerIntent(
    base,
    "GREEN",
    "RED",
    "GREEN_GRANT_REQUEST",
    NOW,
  );
  return { state: withPending(base, command), command };
}

function faultStateFromYellow(): JunctionSnapshot {
  const { state, command } = makeYellowState();
  return onControllerNack(state, command.command_id, NOW + 100).nextState;
}

function expectConflict(fn: () => void, code: ControllerConflictCode) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(ControllerConflictError);
  const conflict = caught as ControllerConflictError;
  expect(conflict.code).toBe(code);
  expect(conflict.auditEntry.event_type).toBe("CONTROLLER_COMMAND_REJECTED");
  return conflict;
}

describe("controller ACK", () => {
  it("applies desired signals and completes the GREEN transition", () => {
    const { state, command } = makeAwaitingGreenState();

    const result = onControllerAck(
      state,
      command.command_id,
      NOW + 100,
      { reason: "PLC relay engaged" },
    );

    expect(result.nextState.transition_state).toBe("IDLE");
    expect(result.nextState.active_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.actual_ns_signal).toBe("GREEN");
    expect(result.nextState.actual_ew_signal).toBe("RED");
    expect(result.nextState.target_corridor).toBeNull();
    expect(result.nextState.pending_command).toBeNull();
    expect(result.controllerIntents).toHaveLength(1);
    expect(result.controllerIntents[0]).toMatchObject({
      command_id: command.command_id,
      status: "ACKED",
      responded_at: NOW + 100,
    });
    expect(result.auditEntries.map((entry) => entry.event_type)).toContain(
      "CONTROLLER_ACK",
    );
    assertSafetyInvariants(result.nextState);
  });

  it("rejects ACK when no command is pending", () => {
    const state = makeJunctionSnapshot({ pending_command: null });

    const conflict = expectConflict(
      () => onControllerAck(state, null, NOW),
      "NO_PENDING_COMMAND",
    );
    expect(conflict.auditEntry.metadata).toMatchObject({
      action: "ACK",
      rejection_reason: "NO_PENDING_COMMAND",
    });
  });

  it("rejects ACK for a command id that no longer matches", () => {
    const { state } = makeAwaitingGreenState();

    expectConflict(
      () => onControllerAck(state, "cmd-stale", NOW),
      "COMMAND_NOT_FOUND",
    );
  });
});

describe("controller faults", () => {
  it("enters FAIL_SAFE on NACK during a GREEN phase and forces ALL_RED", () => {
    const { state, command } = makeYellowState();

    const result = onControllerNack(state, command.command_id, NOW + 100, {
      reason: "relay jam",
    });

    expect(result.nextState.mode).toBe("FAIL_SAFE");
    expect(result.nextState.controller_status).toBe("NACK_ERROR");
    expect(result.nextState.desired_ns_signal).toBe("RED");
    expect(result.nextState.desired_ew_signal).toBe("RED");
    expect(result.nextState.transition_state).toBe("IDLE");
    expect(result.nextState.pending_command?.status).toBe("PENDING");
    expect(
      result.controllerIntents.find(
        (entry) => entry.command_id === command.command_id,
      )?.status,
    ).toBe("NACKED");
    expect(result.auditEntries[0]?.event_type).toBe("CONTROLLER_NACK");
    assertSafetyInvariants(result.nextState);
  });

  it("enters DEGRADED on OFFLINE while safely ALL_RED", () => {
    const { state, command } = makeAllRedClearanceState();

    const result = onControllerOffline(state, command.command_id, NOW + 100, {
      reason: "PLC lost power",
    });

    expect(result.nextState.mode).toBe("DEGRADED");
    expect(result.nextState.controller_status).toBe("OFFLINE");
    expect(result.nextState.desired_ns_signal).toBe("RED");
    expect(result.nextState.desired_ew_signal).toBe("RED");
    expect(result.nextState.pending_command?.desired_ns_signal).toBe("RED");
    expect(result.nextState.pending_command?.desired_ew_signal).toBe("RED");
    expect(
      result.controllerIntents.find(
        (entry) => entry.command_id === command.command_id,
      )?.status,
    ).toBe("SUPERSEDED");
    expect(result.auditEntries[0]?.event_type).toBe("CONTROLLER_OFFLINE");
    assertSafetyInvariants(result.nextState);
  });

  it("enters FAIL_SAFE on timeout while awaiting a GREEN ACK", () => {
    const { state, command } = makeAwaitingGreenState();

    const result = onControllerTimeout(
      state,
      command.command_id,
      NOW + ACK_TIMEOUT_MS,
    );

    expect(result.nextState.mode).toBe("FAIL_SAFE");
    expect(result.nextState.controller_status).toBe("TIMEOUT");
    expect(
      result.controllerIntents.find(
        (entry) => entry.command_id === command.command_id,
      )?.status,
    ).toBe("TIMED_OUT");
    expect(result.auditEntries[0]?.event_type).toBe("CONTROLLER_TIMEOUT");
    expect(result.deadlines.ack_deadline_at).toBe(
      result.nextState.pending_command?.ack_deadline_at,
    );
    assertSafetyInvariants(result.nextState);
  });
});

describe("controller recovery", () => {
  it("runs RECOVER_ONLINE -> ACK ALL_RED -> RESET_DEGRADED", () => {
    const faulted = faultStateFromYellow();
    expect(faulted.mode).toBe("FAIL_SAFE");

    const recovered = onRecoverOnline(faulted, NOW + 200, {
      reason: "PLC back online",
    });
    expect(recovered.nextState.mode).toBe("FAIL_SAFE");
    expect(recovered.nextState.controller_status).toBe("ONLINE");
    expect(recovered.nextState.pending_command?.status).toBe("PENDING");
    expect(recovered.auditEntries[0]?.event_type).toBe("CONTROLLER_ONLINE");
    assertSafetyInvariants(recovered.nextState);

    expectConflict(
      () =>
        onResetDegraded(recovered.nextState, NOW + 250, {
          operator_id: "op-1",
        }),
      "PENDING_ACK_REQUIRED",
    );

    const safeCommand = recovered.nextState.pending_command!;
    const acked = onControllerAck(
      recovered.nextState,
      safeCommand.command_id,
      NOW + 300,
      { reason: "ALL_RED confirmed" },
    );
    expect(acked.nextState.mode).toBe("FAIL_SAFE");
    expect(acked.nextState.actual_ns_signal).toBe("RED");
    expect(acked.nextState.actual_ew_signal).toBe("RED");
    expect(acked.nextState.pending_command).toBeNull();
    assertSafetyInvariants(acked.nextState);

    const reset = onResetDegraded(acked.nextState, NOW + 400, {
      operator_id: "op-1",
      reason: "cleared",
    });
    expect(reset.nextState.mode).toBe("AUTOMATIC");
    expect(reset.nextState.desired_ns_signal).toBe("RED");
    expect(reset.nextState.actual_ns_signal).toBe("RED");
    expect(reset.nextState.transition_state).toBe("IDLE");
    expect(reset.nextState.active_corridor).toBeNull();
    expect(reset.nextState.pending_command).toBeNull();
    expect(reset.auditEntries[0]?.event_type).toBe("MODE_CHANGE");
    expect(reset.auditEntries[0]?.actor).toBe("OPERATOR");
    assertSafetyInvariants(reset.nextState);
  });

  it("runs NACK -> DEGRADED -> RECOVER_ONLINE -> ACK -> RESET_DEGRADED", () => {
    const { state, command } = makeAllRedClearanceState();

    const faulted = onControllerNack(state, command.command_id, NOW + 100, {
      reason: "relay fault",
    }).nextState;
    expect(faulted.mode).toBe("DEGRADED");
    expect(faulted.controller_status).toBe("NACK_ERROR");
    assertSafetyInvariants(faulted);

    const recovered = onRecoverOnline(faulted, NOW + 200).nextState;
    expect(recovered.controller_status).toBe("ONLINE");
    const safeCommand = recovered.pending_command!;
    expect(safeCommand.status).toBe("PENDING");

    const acked = onControllerAck(
      recovered,
      safeCommand.command_id,
      NOW + 300,
    ).nextState;
    expect(acked.actual_ns_signal).toBe("RED");
    expect(acked.actual_ew_signal).toBe("RED");
    expect(acked.pending_command).toBeNull();
    assertSafetyInvariants(acked);

    const reset = onResetDegraded(acked, NOW + 400, {
      operator_id: "op-1",
    }).nextState;
    expect(reset.mode).toBe("AUTOMATIC");
    expect(reset.pending_command).toBeNull();
    assertSafetyInvariants(reset);
  });

  it("rejects RESET_DEGRADED outside a fault mode", () => {
    expectConflict(
      () => onResetDegraded(makeJunctionSnapshot(), NOW),
      "NOT_FAULT_MODE",
    );
  });

  it("rejects RESET_DEGRADED before RECOVER_ONLINE", () => {
    const faulted = faultStateFromYellow();
    expectConflict(
      () => onResetDegraded(faulted, NOW + 200),
      "CONTROLLER_NOT_ONLINE",
    );
  });

  it("rejects RESET_DEGRADED while actual signals are not ALL_RED", () => {
    const faulted = faultStateFromYellow();
    const state: JunctionSnapshot = {
      ...faulted,
      controller_status: "ONLINE",
      pending_command: null,
    };

    expectConflict(
      () => onResetDegraded(state, NOW + 200),
      "ACTUAL_NOT_ALL_RED",
    );
  });

  it("rejects RECOVER_ONLINE outside a fault mode without changing signals", () => {
    const state = makeJunctionSnapshot();

    const result = onRecoverOnline(state, NOW);

    expect(result.nextState.mode).toBe("AUTOMATIC");
    expect(result.nextState.controller_status).toBe("ONLINE");
    expect(result.nextState.actual_ns_signal).toBe("GREEN");
    expect(result.controllerIntents).toHaveLength(0);
    expect(result.auditEntries[0]?.event_type).toBe("CONTROLLER_ONLINE");
  });
});

describe("pending command resolution", () => {
  it("returns the latest pending command", () => {
    const { state, command } = makeAwaitingGreenState();

    expect(resolvePendingCommand(state, command.command_id, "ACK", NOW)).toBe(
      command,
    );
  });

  it("rejects missing and mismatched commands", () => {
    const { state } = makeAwaitingGreenState();

    expectConflict(
      () => resolvePendingCommand(state, "nope", "ACK", NOW),
      "COMMAND_NOT_FOUND",
    );
    expectConflict(
      () =>
        resolvePendingCommand(
          { ...state, pending_command: null },
          null,
          "ACK",
          NOW,
        ),
      "NO_PENDING_COMMAND",
    );
  });
});

describe("SimulatedControllerPort", () => {
  const port = new SimulatedControllerPort();

  it("auto-acknowledges when auto_ack is enabled", () => {
    const { command } = makeAwaitingGreenState();

    expect(port.dispatch(command, true)).toMatchObject({
      action: "ACK",
      command_id: command.command_id,
      automatic: true,
    });
  });

  it("leaves the command pending when auto_ack is disabled", () => {
    const { command } = makeAwaitingGreenState();

    expect(port.dispatch(command, false)).toBeNull();
  });

  it("maps DELAYED_ACK to an ACK response", () => {
    expect(port.respond("DELAYED_ACK", "cmd-1", "slow relay")).toMatchObject({
      action: "ACK",
      command_id: "cmd-1",
      reason: "slow relay",
      automatic: false,
    });
  });
});
