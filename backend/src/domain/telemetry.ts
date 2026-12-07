import type {
  AuditEntry,
  Direction,
  EpochMs,
  JunctionSnapshot,
  QueueBucket,
  TelemetryEvent,
  TelemetryEventStatus,
  VehicleSequenceState,
  VehicleType,
} from "./types";

export class TelemetryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelemetryValidationError";
  }
}

export type TelemetryOutcome =
  | "PROCESSED"
  | "DUPLICATE_IGNORED"
  | "IGNORED_OUT_OF_ORDER";

export interface TelemetryProcessingResult {
  nextState: JunctionSnapshot;
  outcome: TelemetryOutcome;

  telemetryStatus: TelemetryEventStatus | null;
  sequenceState: VehicleSequenceState | null;
  auditEntries: AuditEntry[];
}

export function processTelemetryEvent(
  state: JunctionSnapshot,
  event: TelemetryEvent,
  alreadyProcessed = false,
  vehicleState: VehicleSequenceState | null = null,
  now: EpochMs = event.timestamp,
): TelemetryProcessingResult {
  validateEvent(state, event, now);

  if (alreadyProcessed) {
    return {
      nextState: state,
      outcome: "DUPLICATE_IGNORED",
      telemetryStatus: null,
      sequenceState: null,
      auditEntries: [
        buildAuditEntry(
          state,
          event,
          "DUPLICATE_EVENT",
          `Duplicate telemetry event_id ignored: ${event.event_id}`,
          { duplicate: true },
          now,
        ),
      ],
    };
  }

  if (
    vehicleState !== null &&
    event.sequence_no <= vehicleState.last_sequence_no
  ) {
    return {
      nextState: state,
      outcome: "IGNORED_OUT_OF_ORDER",
      telemetryStatus: "IGNORED_STALE_SEQ",
      sequenceState: null,
      auditEntries: [
        buildAuditEntry(
          state,
          event,
          "IGNORED_STALE_SEQ",
          `Stale sequence ${event.sequence_no} ignored for vehicle ${event.vehicle_id} (last ${vehicleState.last_sequence_no})`,
          {
            sequence_no: event.sequence_no,
            last_sequence_no: vehicleState.last_sequence_no,
          },
          now,
        ),
      ],
    };
  }

  const bucketBefore = findBucket(state, event.direction, event.vehicle_type);
  const alreadyInQueue = vehicleState?.is_in_queue === true;
  const isArrival = event.event_type === "VEHICLE_ARRIVED";

  let nextBucket: QueueBucket;
  let telemetryStatus: TelemetryEventStatus = "PROCESSED";
  let underflowPrevented = false;
  let doubleCountPrevented = false;

  if (isArrival) {
    doubleCountPrevented = alreadyInQueue && bucketBefore.count > 0;
    nextBucket = {
      ...bucketBefore,
      count: doubleCountPrevented ? bucketBefore.count : bucketBefore.count + 1,
      oldest_arrival_at: doubleCountPrevented
        ? bucketBefore.oldest_arrival_at
        : earliest(bucketBefore.oldest_arrival_at, event.timestamp),
    };
  } else {
    underflowPrevented = bucketBefore.count === 0;
    const nextCount = Math.max(0, bucketBefore.count - 1);
    nextBucket = {
      ...bucketBefore,
      count: nextCount,
      oldest_arrival_at:
        nextCount === 0 ? null : bucketBefore.oldest_arrival_at,
    };
    if (underflowPrevented) {
      telemetryStatus = "REJECTED_UNDERFLOW";
    }
  }

  const nextState: JunctionSnapshot = {
    ...state,
    queue_buckets: replaceBucket(state.queue_buckets, nextBucket),
    updated_at: now,
  };

  const sequenceState: VehicleSequenceState = {
    junction_id: state.id,
    vehicle_id: event.vehicle_id,
    last_sequence_no: event.sequence_no,
    is_in_queue: isArrival,
    current_direction: event.direction,
    updated_at: now,
  };

  const auditEntries: AuditEntry[] = underflowPrevented
    ? [
        buildAuditEntry(
          nextState,
          event,
          "UNDERFLOW_PREVENTED",
          `VEHICLE_CLEARED ignored for ${event.direction}/${event.vehicle_type}; queue is already 0`,
          {
            queue_count_before: bucketBefore.count,
            queue_count_after: nextBucket.count,
            clamped: true,
          },
          now,
        ),
      ]
    : [
        buildAuditEntry(
          nextState,
          event,
          "TELEMETRY_PROCESSED",
          isArrival
            ? `${event.vehicle_type} ${event.vehicle_id} arrived on ${event.direction} (queue ${nextBucket.count})`
            : `${event.vehicle_type} ${event.vehicle_id} cleared ${event.direction} (queue ${nextBucket.count})`,
          {
            queue_count_before: bucketBefore.count,
            queue_count_after: nextBucket.count,
            double_count_prevented: doubleCountPrevented,
            underflow_prevented: underflowPrevented,
          },
          now,
        ),
      ];

  return {
    nextState,
    outcome: "PROCESSED",
    telemetryStatus,
    sequenceState,
    auditEntries,
  };
}

const DIRECTIONS: ReadonlySet<Direction> = new Set([
  "NORTH",
  "SOUTH",
  "EAST",
  "WEST",
]);

const VEHICLE_TYPES: ReadonlySet<VehicleType> = new Set([
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
]);

function validateEvent(
  state: JunctionSnapshot,
  event: TelemetryEvent,
  now: EpochMs,
): void {
  if (event.junction_id !== state.id) {
    throw new TelemetryValidationError(
      `Telemetry junction_id ${event.junction_id} does not match snapshot ${state.id}`,
    );
  }
  if (event.event_id.trim().length === 0) {
    throw new TelemetryValidationError("event_id must be a non-empty string");
  }
  if (event.vehicle_id.trim().length === 0) {
    throw new TelemetryValidationError("vehicle_id must be a non-empty string");
  }
  if (!DIRECTIONS.has(event.direction)) {
    throw new TelemetryValidationError(
      `Unsupported direction: ${String(event.direction)}`,
    );
  }
  if (!VEHICLE_TYPES.has(event.vehicle_type)) {
    throw new TelemetryValidationError(
      `Unsupported vehicle_type: ${String(event.vehicle_type)}`,
    );
  }
  if (
    event.event_type !== "VEHICLE_ARRIVED" &&
    event.event_type !== "VEHICLE_CLEARED"
  ) {
    throw new TelemetryValidationError(
      `Unsupported event_type: ${String(event.event_type)}`,
    );
  }
  if (!Number.isInteger(event.sequence_no) || event.sequence_no < 1) {
    throw new TelemetryValidationError(
      `sequence_no must be an integer >= 1 (received ${event.sequence_no})`,
    );
  }
  if (!Number.isFinite(event.timestamp)) {
    throw new TelemetryValidationError("timestamp must be a finite epoch value");
  }
  if (!Number.isFinite(now)) {
    throw new TelemetryValidationError("now must be a finite epoch value");
  }
}

function findBucket(
  state: JunctionSnapshot,
  direction: Direction,
  vehicleType: VehicleType,
): QueueBucket {
  const existing = state.queue_buckets.find(
    (bucket) =>
      bucket.direction === direction && bucket.vehicle_type === vehicleType,
  );

  return (
    existing ?? {
      junction_id: state.id,
      direction,
      vehicle_type: vehicleType,
      count: 0,
      oldest_arrival_at: null,
      last_served_at: null,
    }
  );
}

function replaceBucket(
  buckets: readonly QueueBucket[],
  nextBucket: QueueBucket,
): QueueBucket[] {
  const index = buckets.findIndex(
    (bucket) =>
      bucket.direction === nextBucket.direction &&
      bucket.vehicle_type === nextBucket.vehicle_type,
  );

  if (index === -1) {
    return [...buckets, nextBucket];
  }

  return buckets.map((bucket, bucketIndex) =>
    bucketIndex === index ? nextBucket : bucket,
  );
}

function earliest(a: EpochMs | null, b: EpochMs): EpochMs {
  return a === null ? b : Math.min(a, b);
}

function buildAuditEntry(
  state: JunctionSnapshot,
  event: TelemetryEvent,
  eventType: AuditEntry["event_type"],
  summary: string,
  metadata: Record<string, unknown>,
  now: EpochMs,
): AuditEntry {
  return {
    event_type: eventType,
    direction: event.direction,
    mode: state.mode,
    actor: "TELEMETRY",
    summary,
    metadata: {
      event_id: event.event_id,
      vehicle_id: event.vehicle_id,
      vehicle_type: event.vehicle_type,
      event_type: event.event_type,
      sequence_no: event.sequence_no,
      event_timestamp: event.timestamp,
      ...metadata,
    },
    created_at: now,
  };
}
