import { describe, expect, it } from "vitest";
import {
  InvalidTransitionError,
  PrematureTransitionError,
  SafetyInvariantError,
  assertSafetyInvariants,
  validateTransition,
} from "../src/domain/safety";
import {
  onAllRedElapsed,
  onControllerAck,
  onYellowElapsed,
  startCorridorSwitch,
} from "../src/domain/stateMachine";
import { ACK_TIMEOUT_MS, ALL_RED_MS, YELLOW_MS } from "../src/domain/types";
import { makeAllRedSnapshot, makeJunctionSnapshot } from "./domainFixtures";

describe("safety invariants", () => {
  it("rejects conflicting desired GREEN signals", () => {
    const state = makeJunctionSnapshot({ desired_ew_signal: "GREEN" });

    expect(() => assertSafetyInvariants(state)).toThrow(SafetyInvariantError);
    expect(() => assertSafetyInvariants(state)).toThrow(/desired GREEN/);
  });

  it("rejects conflicting actual GREEN signals", () => {
    const state = makeAllRedSnapshot({
      actual_ns_signal: "GREEN",
      actual_ew_signal: "GREEN",
    });

    expect(() => assertSafetyInvariants(state)).toThrow(SafetyInvariantError);
    expect(() => assertSafetyInvariants(state)).toThrow(/actual GREEN/);
  });

  it("rejects negative queue counts", () => {
    const state = makeJunctionSnapshot({
      queue_buckets: [
        {
          junction_id: "junction-test",
          direction: "NORTH",
          vehicle_type: "TRUCK",
          count: -1,
          oldest_arrival_at: null,
          last_served_at: null,
        },
      ],
    });

    expect(() => assertSafetyInvariants(state)).toThrow(
      /non-negative integer/,
    );
  });

  it("rejects a direct GREEN -> GREEN corridor change", () => {
    const from = makeJunctionSnapshot();
    const to = makeJunctionSnapshot({
      desired_ns_signal: "RED",
      actual_ns_signal: "RED",
      desired_ew_signal: "GREEN",
      actual_ew_signal: "GREEN",
      active_corridor: "EAST_WEST",
      updated_at: 2_000,
    });

    expect(() => validateTransition(from, to)).toThrow(InvalidTransitionError);
    expect(() => validateTransition(from, to)).toThrow(
      /Direct green change/,
    );
  });
});

describe("interlock state machine", () => {
  const t0 = 1_000_000;

  it("runs the full GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN cycle", () => {
    const initial = makeJunctionSnapshot({ updated_at: t0 });

    const yellow = startCorridorSwitch(initial, "EAST_WEST", t0);

    expect(yellow.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(yellow.nextState.active_corridor).toBe("NORTH_SOUTH");
    expect(yellow.nextState.target_corridor).toBe("EAST_WEST");
    expect(yellow.nextState.desired_ns_signal).toBe("YELLOW");
    expect(yellow.nextState.desired_ew_signal).toBe("RED");
    expect(yellow.nextState.actual_ns_signal).toBe("GREEN");
    expect(yellow.nextState.actual_ew_signal).toBe("RED");
    expect(yellow.deadlines.transition_deadline_at).toBe(t0 + YELLOW_MS);
    expect(yellow.controllerIntents).toHaveLength(1);
    expect(yellow.controllerIntents[0]).toMatchObject({
      desired_ns_signal: "YELLOW",
      desired_ew_signal: "RED",
      status: "PENDING",
      issued_at: t0,
      ack_deadline_at: t0 + ACK_TIMEOUT_MS,
    });
    expect(yellow.auditEntries[0]?.event_type).toBe("SIGNAL_TRANSITION");

    // Premature yellow timer must not shorten the 5s window.
    expect(() => onYellowElapsed(yellow.nextState, t0 + YELLOW_MS - 1)).toThrow(
      PrematureTransitionError,
    );

    const allRed = onYellowElapsed(yellow.nextState, t0 + YELLOW_MS);

    expect(allRed.nextState.transition_state).toBe("ALL_RED_CLEARANCE");
    expect(allRed.nextState.active_corridor).toBe("NORTH_SOUTH");
    expect(allRed.nextState.target_corridor).toBe("EAST_WEST");
    expect(allRed.nextState.desired_ns_signal).toBe("RED");
    expect(allRed.nextState.desired_ew_signal).toBe("RED");
    expect(allRed.nextState.actual_ns_signal).toBe("RED");
    expect(allRed.nextState.actual_ew_signal).toBe("RED");
    expect(allRed.deadlines.transition_deadline_at).toBe(
      t0 + YELLOW_MS + ALL_RED_MS,
    );

    // Premature all-red timer must not grant green early.
    expect(() =>
      onAllRedElapsed(allRed.nextState, t0 + YELLOW_MS + ALL_RED_MS - 1),
    ).toThrow(PrematureTransitionError);

    const awaiting = onAllRedElapsed(
      allRed.nextState,
      t0 + YELLOW_MS + ALL_RED_MS,
    );

    expect(awaiting.nextState.transition_state).toBe("AWAITING_GREEN_ACK");
    expect(awaiting.nextState.active_corridor).toBeNull();
    expect(awaiting.nextState.target_corridor).toBe("EAST_WEST");
    expect(awaiting.nextState.desired_ns_signal).toBe("RED");
    expect(awaiting.nextState.desired_ew_signal).toBe("GREEN");
    // Actual stays ALL_RED until the controller acknowledges.
    expect(awaiting.nextState.actual_ns_signal).toBe("RED");
    expect(awaiting.nextState.actual_ew_signal).toBe("RED");
    expect(awaiting.deadlines.transition_deadline_at).toBe(
      t0 + YELLOW_MS + ALL_RED_MS + ACK_TIMEOUT_MS,
    );
    expect(awaiting.controllerIntents[0]).toMatchObject({
      desired_ns_signal: "RED",
      desired_ew_signal: "GREEN",
    });

    const completed = onControllerAck(
      awaiting.nextState,
      t0 + YELLOW_MS + ALL_RED_MS + 500,
    );

    expect(completed.nextState.transition_state).toBe("IDLE");
    expect(completed.nextState.active_corridor).toBe("EAST_WEST");
    expect(completed.nextState.target_corridor).toBeNull();
    expect(completed.nextState.transition_deadline_at).toBeNull();
    expect(completed.nextState.desired_ew_signal).toBe("GREEN");
    expect(completed.nextState.actual_ew_signal).toBe("GREEN");
    expect(completed.nextState.desired_ns_signal).toBe("RED");
    expect(completed.nextState.actual_ns_signal).toBe("RED");
    expect(completed.controllerIntents).toHaveLength(0);
    expect(completed.auditEntries[0]?.event_type).toBe("CONTROLLER_ACK");
  });

  it("is deterministic for identical inputs and injected timestamps", () => {
    const initial = makeJunctionSnapshot({ updated_at: t0 });
    const run = (): unknown => {
      const yellow = startCorridorSwitch(initial, "EAST_WEST", t0);
      const allRed = onYellowElapsed(yellow.nextState, t0 + YELLOW_MS);
      const awaiting = onAllRedElapsed(
        allRed.nextState,
        t0 + YELLOW_MS + ALL_RED_MS,
      );
      return onControllerAck(awaiting.nextState, t0 + YELLOW_MS + ALL_RED_MS);
    };

    expect(run()).toEqual(run());
  });

  it("requires a full ALL_RED clearance when starting from ALL_RED", () => {
    const allRed = makeAllRedSnapshot({ updated_at: t0 });

    const clearance = startCorridorSwitch(allRed, "NORTH_SOUTH", t0);

    expect(clearance.nextState.transition_state).toBe("ALL_RED_CLEARANCE");
    expect(clearance.nextState.active_corridor).toBeNull();
    expect(clearance.nextState.target_corridor).toBe("NORTH_SOUTH");
    expect(clearance.nextState.desired_ns_signal).toBe("RED");
    expect(clearance.nextState.desired_ew_signal).toBe("RED");
    expect(clearance.deadlines.transition_deadline_at).toBe(t0 + ALL_RED_MS);
    expect(clearance.controllerIntents).toHaveLength(1);

    // The target is not granted until the all-red window has elapsed.
    expect(() =>
      onAllRedElapsed(clearance.nextState, t0 + ALL_RED_MS - 1),
    ).toThrow(PrematureTransitionError);

    const awaiting = onAllRedElapsed(
      clearance.nextState,
      t0 + ALL_RED_MS,
    );
    expect(awaiting.nextState.transition_state).toBe("AWAITING_GREEN_ACK");

    const completed = onControllerAck(
      awaiting.nextState,
      t0 + ALL_RED_MS + 100,
    );
    expect(completed.nextState.transition_state).toBe("IDLE");
    expect(completed.nextState.active_corridor).toBe("NORTH_SOUTH");
    expect(completed.nextState.actual_ns_signal).toBe("GREEN");
    expect(completed.nextState.actual_ew_signal).toBe("RED");
  });

  it("treats a switch request to the already-green corridor as a no-op", () => {
    const state = makeJunctionSnapshot();

    const result = startCorridorSwitch(state, "NORTH_SOUTH", t0);

    expect(result.nextState).toBe(state);
    expect(result.controllerIntents).toHaveLength(0);
    expect(result.auditEntries).toHaveLength(0);
  });

  it("rejects starting a corridor switch in a fault mode", () => {
    const state = makeAllRedSnapshot({ mode: "DEGRADED" });

    expect(() => startCorridorSwitch(state, "NORTH_SOUTH", t0)).toThrow(
      InvalidTransitionError,
    );
  });

  it("rejects a timer callback for the wrong phase", () => {
    const state = makeJunctionSnapshot();

    expect(() => onYellowElapsed(state, t0)).toThrow(InvalidTransitionError);
    expect(() => onAllRedElapsed(state, t0)).toThrow(InvalidTransitionError);
  });
});
