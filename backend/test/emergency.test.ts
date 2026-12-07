import { describe, expect, it } from "vitest";
import {
  onEmergencyArrival,
  onEmergencyCleared,
} from "../src/domain/emergency";
import { assertSafetyInvariants } from "../src/domain/safety";
import {
  onAllRedElapsed,
  onControllerAck,
  onYellowElapsed,
  startCorridorSwitch,
} from "../src/domain/stateMachine";
import type {
  Direction,
  JunctionSnapshot,
  Mode,
  QueueBucket,
  VehicleType,
} from "../src/domain/types";
import {
  ACK_TIMEOUT_MS,
  ALL_RED_MS,
  MANUAL_OVERRIDE_TTL_MS,
  YELLOW_MS,
} from "../src/domain/types";
import { makeAllRedSnapshot, makeJunctionSnapshot } from "./domainFixtures";

const NOW = 2_000_000;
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

function emergencyQueue(
  direction: Direction,
  count = 1,
  ageMs = 0,
): QueueBucket[] {
  return [makeBucket(direction, "EMERGENCY", count, ageMs)];
}

function withBuckets(
  state: JunctionSnapshot,
  buckets: QueueBucket[],
): JunctionSnapshot {
  return { ...state, queue_buckets: buckets };
}

describe("onEmergencyArrival", () => {
  it("starts a safe switch when the opposite corridor is GREEN", () => {
    const state = withBuckets(
      makeJunctionSnapshot(),
      emergencyQueue("EAST"),
    );

    const result = onEmergencyArrival(state, "EAST", NOW);

    expect(result.nextState.mode).toBe("EMERGENCY");
    expect(result.nextState.emergency_corridor).toBe("EAST_WEST");
    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("EAST_WEST");
    expect(result.nextState.desired_ns_signal).toBe("YELLOW");
    expect(result.nextState.desired_ew_signal).toBe("RED");
    expect(result.nextState.actual_ns_signal).toBe("GREEN");
    expect(result.nextState.actual_ew_signal).toBe("RED");
    expect(result.deadlines.transition_deadline_at).toBe(NOW + YELLOW_MS);
    expect(result.blocked_by_fault).toBe(false);

    expect(result.controllerIntents).toHaveLength(1);
    expect(result.controllerIntents[0]).toMatchObject({
      desired_ns_signal: "YELLOW",
      desired_ew_signal: "RED",
    });

    expect(result.auditEntries.map((entry) => entry.event_type)).toEqual(
      expect.arrayContaining(["EMERGENCY_PREEMPTION", "SIGNAL_TRANSITION"]),
    );
    assertSafetyInvariants(result.nextState);
  });

  it("stays GREEN when the emergency corridor is already green and IDLE", () => {
    const state = withBuckets(
      makeJunctionSnapshot(),
      emergencyQueue("NORTH"),
    );

    const result = onEmergencyArrival(state, "NORTH", NOW);

    expect(result.nextState.mode).toBe("EMERGENCY");
    expect(result.nextState.emergency_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.transition_state).toBe("IDLE");
    expect(result.nextState.desired_ns_signal).toBe("GREEN");
    expect(result.nextState.actual_ns_signal).toBe("GREEN");
    expect(result.controllerIntents).toHaveLength(0);
    expect(result.auditEntries[0]?.event_type).toBe("EMERGENCY_PREEMPTION");
    assertSafetyInvariants(result.nextState);
  });

  it("keeps the existing target when emergency matches it mid-YELLOW", () => {
    const yellow = startCorridorSwitch(
      makeJunctionSnapshot(),
      "EAST_WEST",
      NOW,
    ).nextState;

    const result = onEmergencyArrival(
      withBuckets(yellow, emergencyQueue("EAST")),
      "EAST",
      NOW + 1_000,
    );

    expect(result.nextState.mode).toBe("EMERGENCY");
    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("EAST_WEST");
    expect(result.nextState.transition_deadline_at).toBe(NOW + YELLOW_MS);
    expect(result.controllerIntents).toHaveLength(0);
    assertSafetyInvariants(result.nextState);
  });

  it("retargets mid-YELLOW toward the outgoing emergency corridor without shortening clearance", () => {
    const yellow = startCorridorSwitch(
      makeJunctionSnapshot(),
      "EAST_WEST",
      NOW,
    ).nextState;

    const result = onEmergencyArrival(
      withBuckets(yellow, emergencyQueue("NORTH")),
      "NORTH",
      NOW + 1_000,
    );

    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.desired_ns_signal).toBe("YELLOW");
    expect(result.nextState.desired_ew_signal).toBe("RED");
    expect(result.nextState.transition_deadline_at).toBe(NOW + YELLOW_MS);
    expect(result.controllerIntents).toHaveLength(0);
    assertSafetyInvariants(result.nextState);

    const allRed = onYellowElapsed(result.nextState, NOW + YELLOW_MS);
    expect(allRed.nextState.transition_state).toBe("ALL_RED_CLEARANCE");
    expect(allRed.nextState.target_corridor).toBe("NORTH_SOUTH");
    assertSafetyInvariants(allRed.nextState);

    const awaiting = onAllRedElapsed(
      allRed.nextState,
      NOW + YELLOW_MS + ALL_RED_MS,
    );
    expect(awaiting.nextState.transition_state).toBe("AWAITING_GREEN_ACK");

    const completed = onControllerAck(
      awaiting.nextState,
      NOW + YELLOW_MS + ALL_RED_MS + 100,
    );
    expect(completed.nextState.mode).toBe("EMERGENCY");
    expect(completed.nextState.active_corridor).toBe("NORTH_SOUTH");
    expect(completed.nextState.actual_ns_signal).toBe("GREEN");
    expect(completed.nextState.actual_ew_signal).toBe("RED");
    assertSafetyInvariants(completed.nextState);
  });

  it("retargets mid-ALL_RED without shortening the 2s clearance", () => {
    const yellow = startCorridorSwitch(
      makeJunctionSnapshot(),
      "EAST_WEST",
      NOW,
    ).nextState;
    const allRed = onYellowElapsed(yellow, NOW + YELLOW_MS).nextState;

    const result = onEmergencyArrival(
      withBuckets(allRed, emergencyQueue("NORTH")),
      "NORTH",
      NOW + YELLOW_MS + 500,
    );

    expect(result.nextState.transition_state).toBe("ALL_RED_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.actual_ns_signal).toBe("RED");
    expect(result.nextState.actual_ew_signal).toBe("RED");
    expect(result.nextState.transition_deadline_at).toBe(
      NOW + YELLOW_MS + ALL_RED_MS,
    );
    expect(result.controllerIntents).toHaveLength(0);
    assertSafetyInvariants(result.nextState);

    const awaiting = onAllRedElapsed(
      result.nextState,
      NOW + YELLOW_MS + ALL_RED_MS,
    );
    expect(awaiting.nextState.target_corridor).toBe("NORTH_SOUTH");
    expect(awaiting.nextState.desired_ns_signal).toBe("GREEN");
    assertSafetyInvariants(awaiting.nextState);
  });

  it("retargets an awaiting GREEN ACK and requests a fresh ACK deadline", () => {
    const yellow = startCorridorSwitch(
      makeJunctionSnapshot(),
      "EAST_WEST",
      NOW,
    ).nextState;
    const allRed = onYellowElapsed(yellow, NOW + YELLOW_MS).nextState;
    const awaiting = onAllRedElapsed(
      allRed,
      NOW + YELLOW_MS + ALL_RED_MS,
    ).nextState;

    const retargetAt = NOW + YELLOW_MS + ALL_RED_MS + 500;
    const result = onEmergencyArrival(
      withBuckets(awaiting, emergencyQueue("NORTH")),
      "NORTH",
      retargetAt,
    );

    expect(result.nextState.transition_state).toBe("AWAITING_GREEN_ACK");
    expect(result.nextState.mode).toBe("EMERGENCY");
    expect(result.nextState.target_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.desired_ns_signal).toBe("GREEN");
    expect(result.nextState.desired_ew_signal).toBe("RED");
    expect(result.nextState.actual_ns_signal).toBe("RED");
    expect(result.nextState.actual_ew_signal).toBe("RED");
    expect(result.nextState.transition_deadline_at).toBe(
      retargetAt + ACK_TIMEOUT_MS,
    );
    expect(result.controllerIntents).toHaveLength(1);
    expect(result.controllerIntents[0]).toMatchObject({
      desired_ns_signal: "GREEN",
      desired_ew_signal: "RED",
      status: "PENDING",
    });
    assertSafetyInvariants(result.nextState);

    const completed = onControllerAck(result.nextState, retargetAt + 100);
    expect(completed.nextState.active_corridor).toBe("NORTH_SOUTH");
    expect(completed.nextState.actual_ns_signal).toBe("GREEN");
    assertSafetyInvariants(completed.nextState);
  });

  it("preempts MANUAL mode, clears the TTL, and audits the preemption", () => {
    const manualState = makeJunctionSnapshot({
      mode: "MANUAL",
      desired_ns_signal: "RED",
      actual_ns_signal: "RED",
      desired_ew_signal: "GREEN",
      actual_ew_signal: "GREEN",
      active_corridor: "EAST_WEST",
      manual_corridor: "EAST_WEST",
      manual_expires_at: NOW + MANUAL_OVERRIDE_TTL_MS,
      queue_buckets: emergencyQueue("NORTH"),
    });

    const result = onEmergencyArrival(manualState, "NORTH", NOW);

    expect(result.nextState.mode).toBe("EMERGENCY");
    expect(result.nextState.emergency_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.manual_expires_at).toBeNull();
    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.desired_ew_signal).toBe("YELLOW");

    expect(result.auditEntries.map((entry) => entry.event_type)).toEqual(
      expect.arrayContaining([
        "EMERGENCY_PREEMPTION",
        "MANUAL_PREEMPTED_BY_EMERGENCY",
      ]),
    );
    assertSafetyInvariants(result.nextState);
  });

  it.each<Mode>(["DEGRADED", "FAIL_SAFE"])(
    "counts the vehicle but blocks GREEN in %s mode",
    (mode) => {
      const state = withBuckets(
        makeAllRedSnapshot({ mode }),
        emergencyQueue("EAST"),
      );

      const result = onEmergencyArrival(state, "EAST", NOW);

      expect(result.nextState.mode).toBe(mode);
      expect(result.nextState.emergency_corridor).toBe("EAST_WEST");
      expect(result.nextState.transition_state).toBe("IDLE");
      expect(result.nextState.desired_ns_signal).toBe("RED");
      expect(result.nextState.desired_ew_signal).toBe("RED");
      expect(result.controllerIntents).toHaveLength(0);
      expect(result.blocked_by_fault).toBe(true);
      expect(result.auditEntries[0]?.event_type).toBe(
        "EMERGENCY_BLOCKED_BY_FAULT",
      );
      assertSafetyInvariants(result.nextState);
    },
  );
});

describe("onEmergencyCleared", () => {
  it("returns to AUTOMATIC when all emergency vehicles are gone", () => {
    const state = makeAllRedSnapshot({
      mode: "EMERGENCY",
      emergency_corridor: "NORTH_SOUTH",
      queue_buckets: [],
    });

    const result = onEmergencyCleared(state, "NORTH", NOW);

    expect(result.nextState.mode).toBe("AUTOMATIC");
    expect(result.nextState.emergency_corridor).toBeNull();
    expect(result.nextState.transition_state).toBe("IDLE");
    expect(result.auditEntries[0]?.event_type).toBe("MODE_CHANGE");
    assertSafetyInvariants(result.nextState);
  });

  it("stays in EMERGENCY while the same corridor still has emergency traffic", () => {
    const state = makeAllRedSnapshot({
      mode: "EMERGENCY",
      emergency_corridor: "NORTH_SOUTH",
      queue_buckets: emergencyQueue("SOUTH"),
    });

    const result = onEmergencyCleared(state, "NORTH", NOW);

    expect(result.nextState.mode).toBe("EMERGENCY");
    expect(result.nextState.emergency_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState).toBe(state);
    expect(result.auditEntries).toHaveLength(0);
  });

  it("switches emergency service to the other corridor when it still has traffic", () => {
    const state = makeJunctionSnapshot({
      mode: "EMERGENCY",
      emergency_corridor: "NORTH_SOUTH",
      queue_buckets: emergencyQueue("EAST"),
    });

    const result = onEmergencyCleared(state, "NORTH", NOW);

    expect(result.nextState.mode).toBe("EMERGENCY");
    expect(result.nextState.emergency_corridor).toBe("EAST_WEST");
    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("EAST_WEST");
    expect(result.controllerIntents).toHaveLength(1);
    expect(result.auditEntries[0]?.event_type).toBe("EMERGENCY_PREEMPTION");
    expect(result.auditEntries[0]?.metadata).toMatchObject({
      action: "SWITCH_TO_REMAINING_EMERGENCY",
    });
    assertSafetyInvariants(result.nextState);
  });

  it("ignores clear events outside EMERGENCY mode", () => {
    const state = makeJunctionSnapshot();

    const result = onEmergencyCleared(state, "NORTH", NOW);

    expect(result.nextState).toBe(state);
    expect(result.controllerIntents).toHaveLength(0);
    expect(result.auditEntries).toHaveLength(0);
  });
});
