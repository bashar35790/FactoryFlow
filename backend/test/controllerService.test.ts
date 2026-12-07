import { describe, expect, it } from "vitest";
import { ControllerService } from "../src/application/controllerService";
import { JunctionActor } from "../src/application/junctionActor";
import type { JunctionSnapshotStore } from "../src/application/junctionActor";
import { JunctionCoordinator } from "../src/application/junctionCoordinator";
import { TimerManager } from "../src/application/timerManager";
import { createControllerIntent, startCorridorSwitch } from "../src/domain/stateMachine";
import type {
  ControllerCommandRecord,
  JunctionSnapshot,
} from "../src/domain/types";
import { ACK_TIMEOUT_MS, ALL_RED_MS } from "../src/domain/types";
import type { SaveTransitionResultInput } from "../src/persistence/junctionRepository";
import { makeAllRedSnapshot, makeJunctionSnapshot } from "./domainFixtures";

const NOW = 7_000_000;

class FakeTimerDriver {
  current = NOW;
  private nextHandle = 1;
  private readonly pending = new Map<
    number,
    { at: number; callback: () => void }
  >();

  now = (): number => this.current;

  setTimeout = (callback: () => void, delayMs: number): unknown => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.pending.set(handle, { at: this.current + delayMs, callback });
    return handle;
  };

  clearTimeout = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };

  fireAt(time: number): void {
    this.current = time;
    for (const [handle, timer] of [...this.pending]) {
      if (timer.at > time) {
        continue;
      }
      this.pending.delete(handle);
      timer.callback();
    }
  }

  pendingCount(): number {
    return this.pending.size;
  }
}

interface FakeStore {
  store: JunctionSnapshotStore;
  saveCalls: SaveTransitionResultInput[];
  current(): JunctionSnapshot;
}

function createFakeStore(initial: JunctionSnapshot): FakeStore {
  let current = initial;
  const saveCalls: SaveTransitionResultInput[] = [];

  return {
    saveCalls,
    current: () => current,
    store: {
      async getJunctionSnapshot(junctionId) {
        return current.id === junctionId ? current : null;
      },
      async saveTransitionResult(input) {
        saveCalls.push(input);
        current = { ...input.junction, version: input.junction.version + 1 };
        return current;
      },
    },
  };
}

function makeYellowState(autoAck = true): {
  state: JunctionSnapshot;
  command: ControllerCommandRecord;
} {
  const start = startCorridorSwitch(
    makeJunctionSnapshot({ auto_ack: autoAck }),
    "EAST_WEST",
    NOW,
  );
  const command = start.controllerIntents[0]!;
  return {
    command,
    state: { ...start.nextState, pending_command: command },
  };
}

function makeAwaitingGreenState(autoAck = false): {
  state: JunctionSnapshot;
  command: ControllerCommandRecord;
} {
  const base = makeAllRedSnapshot({
    auto_ack: autoAck,
    desired_ns_signal: "GREEN",
    desired_ew_signal: "RED",
    transition_state: "AWAITING_GREEN_ACK",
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
  return { command, state: { ...base, pending_command: command } };
}

function makeAllRedPendingState(autoAck: boolean): {
  state: JunctionSnapshot;
  command: ControllerCommandRecord;
} {
  const base = makeAllRedSnapshot({
    auto_ack: autoAck,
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
  return { command, state: { ...base, pending_command: command } };
}

interface Harness {
  coordinator: JunctionCoordinator;
  driver: FakeTimerDriver;
  fake: FakeStore;
  timers: TimerManager;
  service: ControllerService;
  lateResponses: Array<{ action: string; reason: string }>;
}

function makeHarness(state: JunctionSnapshot): Harness {
  const coordinator = new JunctionCoordinator();
  const driver = new FakeTimerDriver();
  const fake = createFakeStore(state);
  const lateResponses: Array<{ action: string; reason: string }> = [];

  const timers = new TimerManager({
    coordinator,
    driver,
    loadSnapshot: async (junctionId) =>
      fake.current().id === junctionId ? fake.current() : null,
  });
  const actor = new JunctionActor({
    coordinator,
    store: fake.store,
    now: () => driver.now(),
  });
  const service = new ControllerService({
    actor,
    timers,
    now: () => driver.now(),
    onLateResponse: (info) =>
      lateResponses.push({ action: info.action, reason: info.reason }),
  });

  return { coordinator, driver, fake, timers, service, lateResponses };
}

async function settle(harness: Harness, junctionId: string): Promise<void> {
  await Promise.resolve();
  await harness.coordinator.whenIdle(junctionId);
  await Promise.resolve();
  await harness.coordinator.whenIdle(junctionId);
}

function savedCommand(
  fake: FakeStore,
  commandId: string,
): ControllerCommandRecord | undefined {
  return fake
    .saveCalls.flatMap((call) => call.controller_commands ?? [])
    .find((command) => command.command_id === commandId);
}

describe("ControllerService auto_ack", () => {
  it("auto-ACKs a dispatched command when auto_ack is enabled", async () => {
    const { state, command } = makeYellowState(true);
    const harness = makeHarness(state);

    await harness.service.dispatch(harness.fake.current(), [command]);

    const after = harness.fake.current();
    expect(after.actual_ns_signal).toBe("YELLOW");
    expect(after.actual_ew_signal).toBe("RED");
    expect(after.pending_command).toBeNull();
    expect(savedCommand(harness.fake, command.command_id)?.status).toBe(
      "ACKED",
    );
    expect(harness.timers.isScheduled(state.id, "ACK_TIMEOUT")).toBe(false);
  });

  it("leaves the command PENDING and arms the ACK timeout when auto_ack is off", async () => {
    const { state, command } = makeYellowState(false);
    const harness = makeHarness(state);

    await harness.service.dispatch(harness.fake.current(), [command]);

    const after = harness.fake.current();
    expect(after.actual_ns_signal).toBe("GREEN");
    expect(after.desired_ns_signal).toBe("YELLOW");
    expect(after.pending_command?.command_id).toBe(command.command_id);
    expect(after.pending_command?.status).toBe("PENDING");
    expect(harness.fake.saveCalls).toHaveLength(0);
    expect(harness.timers.isScheduled(state.id, "ACK_TIMEOUT")).toBe(true);
  });

  it("times out a PENDING command into a safe fault mode", async () => {
    const { state, command } = makeAllRedPendingState(false);
    const harness = makeHarness(state);

    await harness.service.dispatch(harness.fake.current(), [command]);
    harness.driver.fireAt(command.ack_deadline_at);
    await settle(harness, state.id);

    const after = harness.fake.current();
    expect(after.mode).toBe("DEGRADED");
    expect(after.controller_status).toBe("TIMEOUT");
    expect(after.desired_ns_signal).toBe("RED");
    expect(after.desired_ew_signal).toBe("RED");
    expect(savedCommand(harness.fake, command.command_id)?.status).toBe(
      "TIMED_OUT",
    );
    expect(after.pending_command?.reason).toContain("DEGRADED_ALL_RED");
  });
});

describe("ControllerService DELAYED_ACK", () => {
  it("ACKs within the timeout and advances the transition", async () => {
    const { state, command } = makeAwaitingGreenState();
    const harness = makeHarness(state);

    const outcome = await harness.service.handleAction(state.id, {
      action: "DELAYED_ACK",
      command_id: command.command_id,
      delay_ms: 1_000,
      reason: "slow relay",
    });

    expect(outcome.status).toBe("SCHEDULED");
    expect(outcome.scheduled_deadline_at).toBe(NOW + 1_000);
    expect(harness.timers.isScheduled(state.id, "ACK_TIMEOUT")).toBe(true);
    expect(harness.timers.isScheduled(state.id, "DELAYED_ACK")).toBe(true);

    harness.driver.fireAt(NOW + 1_000);
    await settle(harness, state.id);

    const after = harness.fake.current();
    expect(after.transition_state).toBe("IDLE");
    expect(after.active_corridor).toBe("NORTH_SOUTH");
    expect(after.actual_ns_signal).toBe("GREEN");
    expect(after.actual_ew_signal).toBe("RED");
    expect(after.pending_command).toBeNull();
    expect(savedCommand(harness.fake, command.command_id)?.status).toBe(
      "ACKED",
    );
    expect(harness.timers.isScheduled(state.id, "ACK_TIMEOUT")).toBe(false);
    expect(harness.timers.isScheduled(state.id, "DELAYED_ACK")).toBe(false);
  });

  it("rejects and audits a late ACK after the timeout won the race", async () => {
    const { state, command } = makeAwaitingGreenState();
    const harness = makeHarness(state);

    await harness.service.handleAction(state.id, {
      action: "DELAYED_ACK",
      command_id: command.command_id,
      delay_ms: 5_000,
      reason: "too slow",
    });

    harness.driver.fireAt(command.ack_deadline_at);
    await settle(harness, state.id);

    const faulted = harness.fake.current();
    expect(faulted.mode).toBe("FAIL_SAFE");
    expect(faulted.controller_status).toBe("TIMEOUT");
    expect(savedCommand(harness.fake, command.command_id)?.status).toBe(
      "TIMED_OUT",
    );
    const safeCommandId = faulted.pending_command?.command_id;
    expect(safeCommandId).toContain("FAIL_SAFE_ALL_RED");

    harness.driver.fireAt(NOW + 5_000);
    await settle(harness, state.id);

    const afterLate = harness.fake.current();
    expect(afterLate.mode).toBe("FAIL_SAFE");
    expect(afterLate.pending_command?.command_id).toBe(safeCommandId);
    expect(afterLate.actual_ns_signal).toBe("RED");
    expect(harness.lateResponses).toContainEqual({
      action: "ACK",
      reason: "COMMAND_NOT_FOUND",
    });
    const audits = harness.fake.saveCalls.flatMap(
      (call) => call.audit_entries ?? [],
    );
    expect(
      audits.some(
        (entry) =>
          entry.event_type === "CONTROLLER_COMMAND_REJECTED" &&
          entry.metadata.command_id === command.command_id,
      ),
    ).toBe(true);
  });

  it("rejects DELAYED_ACK when there is no pending command", async () => {
    const state = makeAllRedSnapshot();
    const harness = makeHarness(state);

    await expect(
      harness.service.handleAction(state.id, {
        action: "DELAYED_ACK",
        delay_ms: 500,
      }),
    ).rejects.toMatchObject({ code: "NO_PENDING_COMMAND" });
  });
});

describe("ControllerService OFFLINE", () => {
  it("enters FAIL_SAFE without a pending command while GREEN is active", async () => {
    const state = makeJunctionSnapshot({ auto_ack: false });
    const harness = makeHarness(state);

    await harness.service.handleAction(state.id, {
      action: "OFFLINE",
      reason: "PLC lost power",
    });

    const after = harness.fake.current();
    expect(after.mode).toBe("FAIL_SAFE");
    expect(after.controller_status).toBe("OFFLINE");
    expect(after.desired_ns_signal).toBe("RED");
    expect(after.desired_ew_signal).toBe("RED");
    expect(after.actual_ns_signal).toBe("GREEN");
    expect(after.pending_command?.desired_ns_signal).toBe("RED");
    expect(after.pending_command?.desired_ew_signal).toBe("RED");
    expect(harness.timers.isScheduled(state.id, "ACK_TIMEOUT")).toBe(true);
  });
});
