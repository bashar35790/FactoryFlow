import { describe, expect, it } from "vitest";
import {
  TelemetryValidationError,
  processTelemetryEvent,
} from "../src/domain/telemetry";
import type {
  Direction,
  QueueBucket,
  TelemetryEvent,
  VehicleSequenceState,
  VehicleType,
} from "../src/domain/types";
import { makeAllRedSnapshot } from "./domainFixtures";

const JUNCTION_ID = "junction-test";

function makeBucket(
  direction: Direction,
  vehicleType: VehicleType,
  count: number,
  oldestArrivalAt: number | null = null,
): QueueBucket {
  return {
    junction_id: JUNCTION_ID,
    direction,
    vehicle_type: vehicleType,
    count,
    oldest_arrival_at: oldestArrivalAt,
    last_served_at: null,
  };
}

function makeEvent(overrides: Partial<TelemetryEvent> = {}): TelemetryEvent {
  return {
    event_id: "evt-1",
    junction_id: JUNCTION_ID,
    direction: "NORTH",
    vehicle_id: "TRK-1",
    vehicle_type: "TRUCK",
    event_type: "VEHICLE_ARRIVED",
    sequence_no: 1,
    timestamp: 10_000,
    ...overrides,
  };
}

function makeVehicleState(
  overrides: Partial<VehicleSequenceState> = {},
): VehicleSequenceState {
  return {
    junction_id: JUNCTION_ID,
    vehicle_id: "TRK-1",
    last_sequence_no: 1,
    is_in_queue: true,
    current_direction: "NORTH",
    updated_at: 10_000,
    ...overrides,
  };
}

function findBucket(
  state: ReturnType<typeof makeAllRedSnapshot>,
  direction: Direction,
  vehicleType: VehicleType,
): QueueBucket | undefined {
  return state.queue_buckets.find(
    (bucket) =>
      bucket.direction === direction && bucket.vehicle_type === vehicleType,
  );
}

describe("processTelemetryEvent", () => {
  it("increments the matching queue bucket and sets oldest_arrival_at", () => {
    const state = makeAllRedSnapshot({
      queue_buckets: [makeBucket("NORTH", "TRUCK", 2, 5_000)],
    });

    const result = processTelemetryEvent(
      state,
      makeEvent(),
      false,
      null,
      12_000,
    );

    expect(result.outcome).toBe("PROCESSED");
    expect(result.telemetryStatus).toBe("PROCESSED");
    expect(result.nextState.updated_at).toBe(12_000);
    expect(result.nextState.version).toBe(state.version);

    const bucket = findBucket(result.nextState, "NORTH", "TRUCK");
    expect(bucket?.count).toBe(3);
    // Older arrival time is preserved.
    expect(bucket?.oldest_arrival_at).toBe(5_000);

    expect(result.sequenceState).toEqual({
      junction_id: JUNCTION_ID,
      vehicle_id: "TRK-1",
      last_sequence_no: 1,
      is_in_queue: true,
      current_direction: "NORTH",
      updated_at: 12_000,
    });

    expect(result.auditEntries).toHaveLength(1);
    expect(result.auditEntries[0]).toMatchObject({
      event_type: "TELEMETRY_PROCESSED",
      direction: "NORTH",
      actor: "TELEMETRY",
      mode: "AUTOMATIC",
    });
  });

  it("sets oldest_arrival_at on an empty bucket", () => {
    const state = makeAllRedSnapshot({
      queue_buckets: [makeBucket("EAST", "FORKLIFT", 0)],
    });

    const result = processTelemetryEvent(
      state,
      makeEvent({
        direction: "EAST",
        vehicle_type: "FORKLIFT",
        vehicle_id: "FL-1",
        timestamp: 20_000,
      }),
      false,
      null,
      21_000,
    );

    const bucket = findBucket(result.nextState, "EAST", "FORKLIFT");
    expect(bucket?.count).toBe(1);
    expect(bucket?.oldest_arrival_at).toBe(20_000);
  });

  it("creates a missing bucket defensively", () => {
    const state = makeAllRedSnapshot({ queue_buckets: [] });

    const result = processTelemetryEvent(
      state,
      makeEvent({
        direction: "WEST",
        vehicle_type: "EMERGENCY",
        vehicle_id: "EM-1",
      }),
      false,
    );

    const bucket = findBucket(result.nextState, "WEST", "EMERGENCY");
    expect(bucket).toMatchObject({
      count: 1,
      oldest_arrival_at: 10_000,
    });
    expect(result.nextState.queue_buckets).toHaveLength(1);
  });

  it("ignores a duplicate event_id without mutating state", () => {
    const state = makeAllRedSnapshot({
      queue_buckets: [makeBucket("NORTH", "TRUCK", 1)],
    });

    const result = processTelemetryEvent(
      state,
      makeEvent(),
      true,
      makeVehicleState(),
      30_000,
    );

    expect(result.outcome).toBe("DUPLICATE_IGNORED");
    expect(result.telemetryStatus).toBeNull();
    expect(result.sequenceState).toBeNull();
    expect(result.nextState).toBe(state);
    expect(result.auditEntries[0]?.event_type).toBe("DUPLICATE_EVENT");
  });

  it("duplicate event_id wins over a stale sequence check", () => {
    const state = makeAllRedSnapshot();

    const result = processTelemetryEvent(
      state,
      makeEvent({ sequence_no: 1 }),
      true,
      makeVehicleState({ last_sequence_no: 5 }),
    );

    expect(result.outcome).toBe("DUPLICATE_IGNORED");
    expect(result.auditEntries[0]?.event_type).toBe("DUPLICATE_EVENT");
  });

  it("ignores an out-of-order sequence without mutating queues", () => {
    const state = makeAllRedSnapshot({
      queue_buckets: [makeBucket("NORTH", "TRUCK", 2, 1_000)],
    });

    const result = processTelemetryEvent(
      state,
      makeEvent({ sequence_no: 4 }),
      false,
      makeVehicleState({ last_sequence_no: 5 }),
      40_000,
    );

    expect(result.outcome).toBe("IGNORED_OUT_OF_ORDER");
    expect(result.telemetryStatus).toBe("IGNORED_STALE_SEQ");
    expect(result.sequenceState).toBeNull();
    expect(result.nextState).toBe(state);
    expect(result.auditEntries[0]?.event_type).toBe("IGNORED_STALE_SEQ");
    expect(result.auditEntries[0]?.metadata).toMatchObject({
      sequence_no: 4,
      last_sequence_no: 5,
    });
  });

  it("decrements a queue on VEHICLE_CLEARED and clears oldest at zero", () => {
    const state = makeAllRedSnapshot({
      queue_buckets: [makeBucket("NORTH", "TRUCK", 2, 5_000)],
    });

    const firstClear = processTelemetryEvent(
      state,
      makeEvent({
        event_id: "evt-cleared-1",
        event_type: "VEHICLE_CLEARED",
        sequence_no: 2,
      }),
      false,
      makeVehicleState({ is_in_queue: false, last_sequence_no: 1 }),
      50_000,
    );

    let bucket = findBucket(firstClear.nextState, "NORTH", "TRUCK");
    expect(bucket?.count).toBe(1);
    expect(bucket?.oldest_arrival_at).toBe(5_000);
    expect(firstClear.sequenceState?.is_in_queue).toBe(false);

    const secondClear = processTelemetryEvent(
      firstClear.nextState,
      makeEvent({
        event_id: "evt-cleared-2",
        event_type: "VEHICLE_CLEARED",
        sequence_no: 3,
      }),
      false,
      firstClear.sequenceState,
      51_000,
    );

    bucket = findBucket(secondClear.nextState, "NORTH", "TRUCK");
    expect(bucket?.count).toBe(0);
    expect(bucket?.oldest_arrival_at).toBeNull();
    expect(secondClear.outcome).toBe("PROCESSED");
  });

  it("clamps an underflow at zero and audits UNDERFLOW_PREVENTED", () => {
    const state = makeAllRedSnapshot({
      queue_buckets: [makeBucket("SOUTH", "EMPLOYEE_VEHICLE", 0)],
    });

    const result = processTelemetryEvent(
      state,
      makeEvent({
        direction: "SOUTH",
        vehicle_type: "EMPLOYEE_VEHICLE",
        vehicle_id: "EMP-1",
        event_type: "VEHICLE_CLEARED",
        sequence_no: 2,
      }),
      false,
      makeVehicleState({
        vehicle_id: "EMP-1",
        is_in_queue: false,
        last_sequence_no: 1,
      }),
      60_000,
    );

    const bucket = findBucket(result.nextState, "SOUTH", "EMPLOYEE_VEHICLE");
    expect(bucket?.count).toBe(0);
    expect(result.outcome).toBe("PROCESSED");
    expect(result.telemetryStatus).toBe("REJECTED_UNDERFLOW");
    expect(result.auditEntries[0]?.event_type).toBe(
      "UNDERFLOW_PREVENTED",
    );
    expect(result.sequenceState?.last_sequence_no).toBe(2);
  });

  it("avoids double-counting an arrival for a vehicle already in queue", () => {
    const state = makeAllRedSnapshot({
      queue_buckets: [makeBucket("NORTH", "TRUCK", 1, 9_000)],
    });

    const result = processTelemetryEvent(
      state,
      makeEvent({ event_id: "evt-arrival-2", sequence_no: 2 }),
      false,
      makeVehicleState({ is_in_queue: true, last_sequence_no: 1 }),
      70_000,
    );

    const bucket = findBucket(result.nextState, "NORTH", "TRUCK");
    expect(bucket?.count).toBe(1);
    expect(bucket?.oldest_arrival_at).toBe(9_000);
    expect(result.sequenceState?.last_sequence_no).toBe(2);
    expect(result.auditEntries[0]?.metadata).toMatchObject({
      double_count_prevented: true,
    });
  });

  it("recovers an inconsistent in-queue flag when the bucket count is zero", () => {
    const state = makeAllRedSnapshot({
      queue_buckets: [makeBucket("NORTH", "TRUCK", 0)],
    });

    const result = processTelemetryEvent(
      state,
      makeEvent({ sequence_no: 2 }),
      false,
      makeVehicleState({ is_in_queue: true, last_sequence_no: 1 }),
      71_000,
    );

    expect(findBucket(result.nextState, "NORTH", "TRUCK")?.count).toBe(1);
    expect(result.auditEntries[0]?.metadata).toMatchObject({
      double_count_prevented: false,
    });
  });

  it("rejects telemetry for a different junction", () => {
    const state = makeAllRedSnapshot();

    expect(() =>
      processTelemetryEvent(
        state,
        makeEvent({ junction_id: "junction-other" }),
      ),
    ).toThrow(TelemetryValidationError);
  });

  it("rejects an invalid sequence number", () => {
    const state = makeAllRedSnapshot();

    expect(() =>
      processTelemetryEvent(state, makeEvent({ sequence_no: 0 })),
    ).toThrow(/sequence_no/);
    expect(() =>
      processTelemetryEvent(state, makeEvent({ sequence_no: 1.5 })),
    ).toThrow(/sequence_no/);
  });
});
