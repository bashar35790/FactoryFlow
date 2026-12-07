import { describe, expect, it, vi } from "vitest";
import { JunctionCoordinator } from "../src/application/junctionCoordinator";
import { TimerManager } from "../src/application/timerManager";
import type {
  TimerRegistration,
  TimerKind,
} from "../src/application/timerManager";
import type { JunctionSnapshot } from "../src/domain/types";
import { makeJunctionSnapshot } from "./domainFixtures";

const NOW = 5_000_000;

class FakeTimerDriver {
  current = NOW;
  private nextHandle = 1;
  private readonly pending = new Map<
    number,
    { at: number; callback: () => void }
  >();
  readonly created = new Map<number, { at: number; callback: () => void }>();

  now = (): number => this.current;

  setTimeout = (callback: () => void, delayMs: number): unknown => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    const timer = { at: this.current + delayMs, callback };
    this.created.set(handle, timer);
    this.pending.set(handle, timer);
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

  /** Invokes a callback even if clearTimeout was called (stale-timer race). */
  fireRaw(handle: number): void {
    const timer = this.created.get(handle);
    if (!timer) {
      return;
    }
    this.pending.delete(handle);
    timer.callback();
  }

  pendingCount(): number {
    return this.pending.size;
  }

  firstHandle(): number {
    const handle = this.created.keys().next().value;
    if (handle === undefined) {
      throw new Error("no timer was created");
    }
    return handle;
  }
}

interface Harness {
  coordinator: JunctionCoordinator;
  driver: FakeTimerDriver;
  manager: TimerManager;
  state: { current: JunctionSnapshot };
}

function makeHarness(initial: JunctionSnapshot): Harness {
  const coordinator = new JunctionCoordinator();
  const driver = new FakeTimerDriver();
  const state = { current: initial };
  const manager = new TimerManager({
    coordinator,
    driver,
    loadSnapshot: async (junctionId) =>
      state.current.id === junctionId ? state.current : null,
  });

  return { coordinator, driver, manager, state };
}

async function settle(
  coordinator: JunctionCoordinator,
  junctionId: string,
): Promise<void> {
  await Promise.resolve();
  await coordinator.whenIdle(junctionId);
  await Promise.resolve();
}

function schedule(
  harness: Harness,
  overrides: {
    kind?: TimerKind;
    deadline_at?: number;
    expected_transition_state?: JunctionSnapshot["transition_state"] | null;
    expected_mode?: JunctionSnapshot["mode"];
    run: (registration: TimerRegistration) => void;
  },
): TimerRegistration {
  const expectedTransitionState =
    "expected_transition_state" in overrides
      ? overrides.expected_transition_state ?? null
      : "YELLOW_CLEARANCE";

  return harness.manager.schedule({
    junction_id: harness.state.current.id,
    kind: overrides.kind ?? "TRANSITION",
    deadline_at: overrides.deadline_at ?? NOW + 5_000,
    expected_transition_state: expectedTransitionState,
    expected_mode: overrides.expected_mode,
    run: (context) => overrides.run(context.registration),
  });
}

describe("TimerManager", () => {
  it("fires a current timer through the actor with the injected deadline", async () => {
    const state = makeJunctionSnapshot({
      transition_state: "YELLOW_CLEARANCE",
      transition_deadline_at: NOW + 5_000,
    });
    const harness = makeHarness(state);
    const observed: Array<{ now: number; registration: TimerRegistration }> = [];

    schedule(harness, {
      run: (registration) => {
        observed.push({ now: harness.driver.current, registration });
      },
    });

    harness.driver.fireAt(NOW + 5_000);
    await settle(harness.coordinator, state.id);

    expect(observed).toHaveLength(1);
    expect(observed[0]?.now).toBe(NOW + 5_000);
    expect(observed[0]?.registration.timer_token).toBeGreaterThan(0);
    expect(harness.manager.isScheduled(state.id, "TRANSITION")).toBe(false);
  });

  it("ignores a stale timer whose token was replaced", async () => {
    const state = makeJunctionSnapshot({
      transition_state: "YELLOW_CLEARANCE",
      transition_deadline_at: NOW + 5_000,
    });
    const harness = makeHarness(state);
    const runs: number[] = [];

    const first = schedule(harness, {
      deadline_at: NOW + 5_000,
      run: (registration) => runs.push(registration.timer_token),
    });
    const second = schedule(harness, {
      deadline_at: NOW + 7_000,
      run: (registration) => runs.push(registration.timer_token),
    });
    const staleHandle = harness.driver.firstHandle();

    expect(second.timer_token).toBeGreaterThan(first.timer_token);

    harness.driver.fireRaw(staleHandle);
    await settle(harness.coordinator, state.id);

    expect(runs).toHaveLength(0);
    expect(harness.manager.isScheduled(state.id, "TRANSITION")).toBe(true);

    harness.driver.fireAt(NOW + 7_000);
    await settle(harness.coordinator, state.id);

    expect(runs).toEqual([second.timer_token]);
    expect(harness.manager.isScheduled(state.id, "TRANSITION")).toBe(false);
  });

  it("ignores a timer when the transition state no longer matches", async () => {
    const state = makeJunctionSnapshot({
      transition_state: "YELLOW_CLEARANCE",
      transition_deadline_at: NOW + 5_000,
    });
    const harness = makeHarness(state);
    const runs: number[] = [];

    schedule(harness, { run: () => runs.push(1) });
    harness.state.current = { ...state, transition_state: "IDLE" };

    harness.driver.fireAt(NOW + 5_000);
    await settle(harness.coordinator, state.id);

    expect(runs).toHaveLength(0);
    expect(harness.manager.isScheduled(state.id, "TRANSITION")).toBe(false);
  });

  it("ignores a manual-expiry timer outside MANUAL mode", async () => {
    const state = makeJunctionSnapshot({
      mode: "MANUAL",
      manual_corridor: "NORTH_SOUTH",
      manual_expires_at: NOW + 30_000,
    });
    const harness = makeHarness(state);
    const runs: number[] = [];

    schedule(harness, {
      kind: "MANUAL_EXPIRY",
      deadline_at: NOW + 30_000,
      expected_transition_state: null,
      expected_mode: "MANUAL",
      run: () => runs.push(1),
    });
    harness.state.current = { ...state, mode: "AUTOMATIC", manual_expires_at: null };

    harness.driver.fireAt(NOW + 30_000);
    await settle(harness.coordinator, state.id);

    expect(runs).toHaveLength(0);
    expect(harness.manager.isScheduled(state.id, "MANUAL_EXPIRY")).toBe(false);
  });

  it("waits behind work already queued on the same junction", async () => {
    const state = makeJunctionSnapshot({
      transition_state: "YELLOW_CLEARANCE",
      transition_deadline_at: NOW + 5_000,
    });
    const harness = makeHarness(state);
    const runs: number[] = [];

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocking = harness.coordinator.enqueue(state.id, async () => {
      await gate;
    });

    schedule(harness, { run: () => runs.push(1) });
    harness.driver.fireAt(NOW + 5_000);
    await Promise.resolve();

    expect(runs).toHaveLength(0);

    release();
    await blocking;
    await settle(harness.coordinator, state.id);

    expect(runs).toEqual([1]);
  });

  it("routes timer failures to onError and removes the timer", async () => {
    const state = makeJunctionSnapshot({
      transition_state: "YELLOW_CLEARANCE",
      transition_deadline_at: NOW + 5_000,
    });
    const coordinator = new JunctionCoordinator();
    const driver = new FakeTimerDriver();
    const onError = vi.fn();
    const manager = new TimerManager({
      coordinator,
      driver,
      loadSnapshot: async () => state,
      onError,
    });

    manager.schedule({
      junction_id: state.id,
      kind: "TRANSITION",
      deadline_at: NOW + 5_000,
      expected_transition_state: "YELLOW_CLEARANCE",
      run: () => {
        throw new Error("handler-failed");
      },
    });

    driver.fireAt(NOW + 5_000);
    await settle(coordinator, state.id);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(manager.isScheduled(state.id, "TRANSITION")).toBe(false);
  });

  it("cancels and replaces timers of the same kind per junction", () => {
    const state = makeJunctionSnapshot({
      transition_state: "YELLOW_CLEARANCE",
    });
    const harness = makeHarness(state);

    const first = schedule(harness, { run: () => undefined });
    const second = schedule(harness, { run: () => undefined });

    expect(first.timer_token).not.toBe(second.timer_token);
    expect(harness.manager.pendingCount()).toBe(1);
    expect(harness.driver.pendingCount()).toBe(1);
  });
});
