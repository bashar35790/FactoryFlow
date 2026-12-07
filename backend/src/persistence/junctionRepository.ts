import { Prisma } from "@prisma/client";
import type {
  AuditLog as PrismaAuditLog,
  ControllerCommand as PrismaControllerCommand,
  PrismaClient,
  QueueBucket as PrismaQueueBucket,
  TelemetryEvent as PrismaTelemetryEvent,
} from "@prisma/client";
import type {
  AuditActor,
  AuditDirection,
  AuditEntry,
  AuditEventType,
  ControllerCommandRecord,
  Corridor,
  Direction,
  EpochMs,
  JunctionSnapshot,
  Mode,
  QueueBucket,
  Signal,
  TelemetryEventStatus,
  TelemetryEventType,
  TransitionState,
  VehicleSequenceState,
  VehicleType,
} from "../domain/types";
import {
  ACK_TIMEOUT_MS,
  ALL_RED_MS,
  DIRECTIONS,
  MANUAL_OVERRIDE_TTL_MS,
  MIN_ALL_RED_MS,
  MIN_YELLOW_MS,
  VEHICLE_TYPES,
  YELLOW_MS,
} from "../domain/types";
import { prisma as defaultPrisma } from "./client";

export class JunctionNotFoundError extends Error {
  constructor(public readonly junctionId: string) {
    super(`Junction not found: ${junctionId}`);
    this.name = "JunctionNotFoundError";
  }
}

export class DuplicateJunctionError extends Error {
  constructor(public readonly junctionId: string) {
    super(`Junction already exists: ${junctionId}`);
    this.name = "DuplicateJunctionError";
  }
}

export class OptimisticLockError extends Error {
  constructor(
    public readonly junctionId: string,
    public readonly expectedVersion: number,
  ) {
    super(
      `Junction ${junctionId} was modified concurrently (expected version ${expectedVersion})`,
    );
    this.name = "OptimisticLockError";
  }
}

export class UnsafeStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeStateError";
  }
}

export interface CreateJunctionInput {
  id: string;
  name: string;
  location_description?: string | null;
  initial_corridor?: Corridor | null;
  yellow_duration_ms?: number;
  all_red_duration_ms?: number;
  ack_timeout_ms?: number;
  manual_override_ttl_ms?: number;
  auto_ack?: boolean;
}
export interface PersistedTelemetryEvent {
  event_id: string;
  junction_id: string;
  direction: Direction;
  vehicle_id: string;
  vehicle_type: VehicleType;
  event_type: TelemetryEventType;
  sequence_no: number;
  event_timestamp: EpochMs;
  status: TelemetryEventStatus;
  received_at: EpochMs;
}

export interface SaveTransitionResultInput {
  junction: JunctionSnapshot;
  controller_commands?: ControllerCommandRecord[];
  telemetry_events?: PersistedTelemetryEvent[];
  vehicle_sequence_states?: VehicleSequenceState[];
  audit_entries?: AuditEntry[];
}

export interface AuditHistoryQuery {
  event_type?: string;
  direction?: AuditDirection;
  mode?: Mode;
  limit?: number;
  offset?: number;
}

export interface AuditHistoryItem {
  id: number;
  event_type: AuditEventType;
  direction: AuditDirection | null;
  mode: Mode;
  actor: AuditActor;
  summary: string;
  metadata: Record<string, unknown>;
  created_at: EpochMs;
}

export interface AuditHistoryPage {
  total: number;
  items: AuditHistoryItem[];
}

type DbClient = PrismaClient | Prisma.TransactionClient;

type JunctionRow = Prisma.JunctionGetPayload<{
  include: {
    queue_buckets: true;
    controller_commands: true;
  };
}>;

const pendingCommandRelation = {
  where: { status: "PENDING" },
  orderBy: { issued_at: "desc" },
  take: 1,
} as const;

export const DEFAULT_JUNCTION_ID = "junction-a";
export const DEFAULT_JUNCTION_NAME = "Junction A";

export class JunctionRepository {
  constructor(private readonly client: PrismaClient = defaultPrisma) {}

  async countJunctions(): Promise<number> {
    return this.client.junction.count();
  }

  async createJunction(input: CreateJunctionInput): Promise<JunctionSnapshot> {
    const yellowDurationMs = input.yellow_duration_ms ?? YELLOW_MS;
    const allRedDurationMs = input.all_red_duration_ms ?? ALL_RED_MS;

    if (yellowDurationMs < MIN_YELLOW_MS) {
      throw new RangeError(
        `yellow_duration_ms must be >= ${MIN_YELLOW_MS} (received ${yellowDurationMs})`,
      );
    }
    if (allRedDurationMs < MIN_ALL_RED_MS) {
      throw new RangeError(
        `all_red_duration_ms must be >= ${MIN_ALL_RED_MS} (received ${allRedDurationMs})`,
      );
    }

    const now = new Date();
    const initialCorridor = input.initial_corridor ?? null;

    try {
      return await this.client.$transaction(async (tx) => {
        await tx.junction.create({
          data: {
            id: input.id,
            name: input.name,
            location_description: input.location_description ?? null,
            mode: "AUTOMATIC",
            desired_ns_signal: "RED",
            desired_ew_signal: "RED",
            actual_ns_signal: "RED",
            actual_ew_signal: "RED",
            transition_state: initialCorridor ? "ALL_RED_CLEARANCE" : "IDLE",
            active_corridor: null,
            target_corridor: initialCorridor,
            transition_deadline_at: initialCorridor
              ? new Date(now.getTime() + allRedDurationMs)
              : null,
            manual_corridor: null,
            manual_expires_at: null,
            emergency_corridor: null,
            controller_status: "ONLINE",
            auto_ack: input.auto_ack ?? true,
            ns_skipped_cycles: 0,
            ew_skipped_cycles: 0,
            yellow_duration_ms: yellowDurationMs,
            all_red_duration_ms: allRedDurationMs,
            ack_timeout_ms: input.ack_timeout_ms ?? ACK_TIMEOUT_MS,
            manual_override_ttl_ms:
              input.manual_override_ttl_ms ?? MANUAL_OVERRIDE_TTL_MS,
            version: 1,
            queue_buckets: {
              create: buildInitialQueueBuckets(input.id),
            },
          },
        });

        const snapshot = await this.getJunctionSnapshotWith(tx, input.id);
        if (!snapshot) {
          throw new JunctionNotFoundError(input.id);
        }
        return snapshot;
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new DuplicateJunctionError(input.id);
      }
      throw error;
    }
  }

  async getJunctionSnapshot(
    junctionId: string,
  ): Promise<JunctionSnapshot | null> {
    return this.getJunctionSnapshotWith(this.client, junctionId);
  }

  async listJunctions(): Promise<JunctionSnapshot[]> {
    const rows = await this.client.junction.findMany({
      include: {
        queue_buckets: true,
        controller_commands: pendingCommandRelation,
      },
      orderBy: { name: "asc" },
    });

    return rows.map((row) => mapJunctionRow(row));
  }

  /** All unacknowledged commands, oldest first (startup recovery needs every one). */
  async listPendingControllerCommands(
    junctionId: string,
  ): Promise<ControllerCommandRecord[]> {
    const rows = await this.client.controllerCommand.findMany({
      where: { junction_id: junctionId, status: "PENDING" },
      orderBy: { issued_at: "asc" },
    });

    return rows.map((row) => mapControllerCommandRow(row));
  }

  async getControllerCommand(
    commandId: string,
  ): Promise<ControllerCommandRecord | null> {
    const row = await this.client.controllerCommand.findUnique({
      where: { command_id: commandId },
    });
    return row ? mapControllerCommandRow(row) : null;
  }

  async getVehicleSequenceState(
    junctionId: string,
    vehicleId: string,
  ): Promise<VehicleSequenceState | null> {
    const row = await this.client.vehicleSequenceState.findUnique({
      where: {
        junction_id_vehicle_id: { junction_id: junctionId, vehicle_id: vehicleId },
      },
    });

    if (!row) {
      return null;
    }

    return {
      junction_id: row.junction_id,
      vehicle_id: row.vehicle_id,
      last_sequence_no: row.last_sequence_no,
      is_in_queue: row.is_in_queue,
      current_direction: row.current_direction as Direction | null,
      updated_at: row.updated_at.getTime(),
    };
  }
  async saveTransitionResult(
    input: SaveTransitionResultInput,
  ): Promise<JunctionSnapshot> {
    const { junction } = input;
    assertSafeSnapshot(junction);

    const snapshot = await this.client.$transaction(async (tx) => {
      const existing = await tx.junction.findUnique({
        where: { id: junction.id },
        select: { version: true },
      });

      if (!existing) {
        throw new JunctionNotFoundError(junction.id);
      }
      if (existing.version !== junction.version) {
        throw new OptimisticLockError(junction.id, junction.version);
      }

      const updated = await tx.junction.updateMany({
        where: { id: junction.id, version: junction.version },
        data: {
          name: junction.name,
          location_description: junction.location_description,
          mode: junction.mode,
          desired_ns_signal: junction.desired_ns_signal,
          desired_ew_signal: junction.desired_ew_signal,
          actual_ns_signal: junction.actual_ns_signal,
          actual_ew_signal: junction.actual_ew_signal,
          transition_state: junction.transition_state,
          active_corridor: junction.active_corridor,
          target_corridor: junction.target_corridor,
          transition_deadline_at: toDate(junction.transition_deadline_at),
          manual_corridor: junction.manual_corridor,
          manual_expires_at: toDate(junction.manual_expires_at),
          emergency_corridor: junction.emergency_corridor,
          controller_status: junction.controller_status,
          auto_ack: junction.auto_ack,
          ns_skipped_cycles: junction.ns_skipped_cycles,
          ew_skipped_cycles: junction.ew_skipped_cycles,
          yellow_duration_ms: junction.yellow_duration_ms,
          all_red_duration_ms: junction.all_red_duration_ms,
          ack_timeout_ms: junction.ack_timeout_ms,
          manual_override_ttl_ms: junction.manual_override_ttl_ms,
          version: { increment: 1 },
        },
      });

      if (updated.count === 0) {
        throw new OptimisticLockError(junction.id, junction.version);
      }

      for (const bucket of junction.queue_buckets) {
        await tx.queueBucket.upsert({
          where: {
            junction_id_direction_vehicle_type: {
              junction_id: junction.id,
              direction: bucket.direction,
              vehicle_type: bucket.vehicle_type,
            },
          },
          create: {
            id: queueBucketId(junction.id, bucket.direction, bucket.vehicle_type),
            junction_id: junction.id,
            direction: bucket.direction,
            vehicle_type: bucket.vehicle_type,
            count: bucket.count,
            oldest_arrival_at: toDate(bucket.oldest_arrival_at),
            last_served_at: toDate(bucket.last_served_at),
          },
          update: {
            count: bucket.count,
            oldest_arrival_at: toDate(bucket.oldest_arrival_at),
            last_served_at: toDate(bucket.last_served_at),
          },
        });
      }

      if (junction.pending_command) {
        await upsertControllerCommand(tx, junction.id, junction.pending_command);
      }
      for (const command of input.controller_commands ?? []) {
        await upsertControllerCommand(tx, junction.id, command);
      }

      for (const event of input.telemetry_events ?? []) {
        await tx.telemetryEvent.create({
          data: {
            event_id: event.event_id,
            junction_id: junction.id,
            direction: event.direction,
            vehicle_id: event.vehicle_id,
            vehicle_type: event.vehicle_type,
            event_type: event.event_type,
            sequence_no: event.sequence_no,
            event_timestamp: new Date(event.event_timestamp),
            status: event.status,
            received_at: new Date(event.received_at),
          },
        });
      }

      for (const sequenceState of input.vehicle_sequence_states ?? []) {
        await tx.vehicleSequenceState.upsert({
          where: {
            junction_id_vehicle_id: {
              junction_id: junction.id,
              vehicle_id: sequenceState.vehicle_id,
            },
          },
          create: {
            id: `${junction.id}:${sequenceState.vehicle_id}`,
            junction_id: junction.id,
            vehicle_id: sequenceState.vehicle_id,
            last_sequence_no: sequenceState.last_sequence_no,
            is_in_queue: sequenceState.is_in_queue,
            current_direction: sequenceState.current_direction,
            updated_at: new Date(sequenceState.updated_at),
          },
          update: {
            last_sequence_no: sequenceState.last_sequence_no,
            is_in_queue: sequenceState.is_in_queue,
            current_direction: sequenceState.current_direction,
            updated_at: new Date(sequenceState.updated_at),
          },
        });
      }

      // Audit logs are append-only: insert only, never update or delete.
      for (const audit of input.audit_entries ?? []) {
        await tx.auditLog.create({
          data: {
            junction_id: junction.id,
            event_type: audit.event_type,
            direction: audit.direction,
            mode: audit.mode,
            actor: audit.actor,
            summary: audit.summary,
            metadata_json: JSON.stringify(audit.metadata),
            created_at: new Date(audit.created_at),
          },
        });
      }

      const next = await this.getJunctionSnapshotWith(tx, junction.id);
      if (!next) {
        throw new JunctionNotFoundError(junction.id);
      }
      return next;
    });

    return snapshot;
  }

  async queryAuditHistory(
    junctionId: string,
    query: AuditHistoryQuery = {},
  ): Promise<AuditHistoryPage> {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);

    const where: Prisma.AuditLogWhereInput = { junction_id: junctionId };
    if (query.event_type !== undefined) {
      where.event_type = query.event_type;
    }
    if (query.direction !== undefined) {
      where.direction = query.direction;
    }
    if (query.mode !== undefined) {
      where.mode = query.mode;
    }

    const [total, rows] = await this.client.$transaction([
      this.client.auditLog.count({ where }),
      this.client.auditLog.findMany({
        where,
        orderBy: [{ created_at: "desc" }, { id: "desc" }],
        take: limit,
        skip: offset,
      }),
    ]);

    return {
      total,
      items: rows.map((row) => mapAuditLogRow(row)),
    };
  }

  async findTelemetryByEventId(
    eventId: string,
  ): Promise<PersistedTelemetryEvent | null> {
    const row = await this.client.telemetryEvent.findUnique({
      where: { event_id: eventId },
    });
    return row ? mapTelemetryRow(row) : null;
  }

  private async getJunctionSnapshotWith(
    client: DbClient,
    junctionId: string,
  ): Promise<JunctionSnapshot | null> {
    const row = await client.junction.findUnique({
      where: { id: junctionId },
      include: {
        queue_buckets: true,
        controller_commands: pendingCommandRelation,
      },
    });

    return row ? mapJunctionRow(row) : null;
  }
}

export async function seedJunctionA(
  repository: JunctionRepository = new JunctionRepository(),
): Promise<JunctionSnapshot | null> {
  if ((await repository.countJunctions()) > 0) {
    return null;
  }

  try {
    return await repository.createJunction({
      id: DEFAULT_JUNCTION_ID,
      name: DEFAULT_JUNCTION_NAME,
      location_description: "Primary factory floor junction",
    });
  } catch (error) {
    if (error instanceof DuplicateJunctionError) {
      return null;
    }
    throw error;
  }
}

function buildInitialQueueBuckets(
  junctionId: string,
): Prisma.QueueBucketCreateWithoutJunctionInput[] {
  return DIRECTIONS.flatMap((direction) =>
    VEHICLE_TYPES.map((vehicleType) => ({
      id: queueBucketId(junctionId, direction, vehicleType),
      direction,
      vehicle_type: vehicleType,
      count: 0,
    })),
  );
}

function queueBucketId(
  junctionId: string,
  direction: Direction,
  vehicleType: VehicleType,
): string {
  return `${junctionId}:${direction}:${vehicleType}`;
}

function assertSafeSnapshot(junction: JunctionSnapshot): void {
  if (
    junction.desired_ns_signal === "GREEN" &&
    junction.desired_ew_signal === "GREEN"
  ) {
    throw new UnsafeStateError(
      "Refusing to persist desired state with both corridors GREEN",
    );
  }
  if (
    junction.actual_ns_signal === "GREEN" &&
    junction.actual_ew_signal === "GREEN"
  ) {
    throw new UnsafeStateError(
      "Refusing to persist actual state with both corridors GREEN",
    );
  }
  for (const bucket of junction.queue_buckets) {
    if (bucket.count < 0) {
      throw new UnsafeStateError(
        `Refusing to persist negative queue count for ${bucket.direction}/${bucket.vehicle_type}`,
      );
    }
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

async function upsertControllerCommand(
  tx: Prisma.TransactionClient,
  junctionId: string,
  command: ControllerCommandRecord,
): Promise<void> {
  await tx.controllerCommand.upsert({
    where: { command_id: command.command_id },
    create: {
      command_id: command.command_id,
      junction_id: junctionId,
      desired_ns_signal: command.desired_ns_signal,
      desired_ew_signal: command.desired_ew_signal,
      reason: command.reason,
      status: command.status,
      issued_at: new Date(command.issued_at),
      ack_deadline_at: new Date(command.ack_deadline_at),
      responded_at: toDate(command.responded_at),
      response_detail: command.response_detail,
    },
    update: {
      desired_ns_signal: command.desired_ns_signal,
      desired_ew_signal: command.desired_ew_signal,
      reason: command.reason,
      status: command.status,
      ack_deadline_at: new Date(command.ack_deadline_at),
      responded_at: toDate(command.responded_at),
      response_detail: command.response_detail,
    },
  });
}

function toDate(value: EpochMs | null): Date | null {
  return value === null ? null : new Date(value);
}

function toEpoch(value: Date | null): EpochMs | null {
  return value === null ? null : value.getTime();
}

function mapJunctionRow(row: JunctionRow): JunctionSnapshot {
  return {
    id: row.id,
    name: row.name,
    location_description: row.location_description,
    mode: row.mode as Mode,
    desired_ns_signal: row.desired_ns_signal as Signal,
    desired_ew_signal: row.desired_ew_signal as Signal,
    actual_ns_signal: row.actual_ns_signal as Signal,
    actual_ew_signal: row.actual_ew_signal as Signal,
    transition_state: row.transition_state as TransitionState,
    active_corridor: row.active_corridor as Corridor | null,
    target_corridor: row.target_corridor as Corridor | null,
    transition_deadline_at: toEpoch(row.transition_deadline_at),
    manual_corridor: row.manual_corridor as Corridor | null,
    manual_expires_at: toEpoch(row.manual_expires_at),
    emergency_corridor: row.emergency_corridor as Corridor | null,
    controller_status: row.controller_status as JunctionSnapshot["controller_status"],
    auto_ack: row.auto_ack,
    ns_skipped_cycles: row.ns_skipped_cycles,
    ew_skipped_cycles: row.ew_skipped_cycles,
    yellow_duration_ms: row.yellow_duration_ms,
    all_red_duration_ms: row.all_red_duration_ms,
    ack_timeout_ms: row.ack_timeout_ms,
    manual_override_ttl_ms: row.manual_override_ttl_ms,
    version: row.version,
    created_at: row.created_at.getTime(),
    updated_at: row.updated_at.getTime(),
    queue_buckets: [...row.queue_buckets]
      .sort(compareQueueBuckets)
      .map((bucket) => mapQueueBucketRow(bucket)),
    pending_command:
      row.controller_commands.length > 0
        ? mapControllerCommandRow(row.controller_commands[0]!)
        : null,
  };
}

function compareQueueBuckets(a: PrismaQueueBucket, b: PrismaQueueBucket): number {
  const directionOrder =
    DIRECTIONS.indexOf(a.direction as Direction) -
    DIRECTIONS.indexOf(b.direction as Direction);
  if (directionOrder !== 0) {
    return directionOrder;
  }
  return (
    VEHICLE_TYPES.indexOf(a.vehicle_type as VehicleType) -
    VEHICLE_TYPES.indexOf(b.vehicle_type as VehicleType)
  );
}

function mapQueueBucketRow(row: PrismaQueueBucket): QueueBucket {
  return {
    junction_id: row.junction_id,
    direction: row.direction as Direction,
    vehicle_type: row.vehicle_type as VehicleType,
    count: row.count,
    oldest_arrival_at: toEpoch(row.oldest_arrival_at),
    last_served_at: toEpoch(row.last_served_at),
  };
}

function mapControllerCommandRow(
  row: PrismaControllerCommand,
): ControllerCommandRecord {
  return {
    command_id: row.command_id,
    junction_id: row.junction_id,
    desired_ns_signal: row.desired_ns_signal as Signal,
    desired_ew_signal: row.desired_ew_signal as Signal,
    reason: row.reason,
    status: row.status as ControllerCommandRecord["status"],
    issued_at: row.issued_at.getTime(),
    ack_deadline_at: row.ack_deadline_at.getTime(),
    responded_at: toEpoch(row.responded_at),
    response_detail: row.response_detail,
  };
}

function mapTelemetryRow(row: PrismaTelemetryEvent): PersistedTelemetryEvent {
  return {
    event_id: row.event_id,
    junction_id: row.junction_id,
    direction: row.direction as Direction,
    vehicle_id: row.vehicle_id,
    vehicle_type: row.vehicle_type as VehicleType,
    event_type: row.event_type as TelemetryEventType,
    sequence_no: row.sequence_no,
    event_timestamp: row.event_timestamp.getTime(),
    status: row.status as TelemetryEventStatus,
    received_at: row.received_at.getTime(),
  };
}

function mapAuditLogRow(row: PrismaAuditLog): AuditHistoryItem {
  return {
    id: row.id,
    event_type: row.event_type as AuditEventType,
    direction: row.direction as AuditDirection | null,
    mode: row.mode as Mode,
    actor: row.actor as AuditActor,
    summary: row.summary,
    metadata: parseMetadataJson(row.metadata_json),
    created_at: row.created_at.getTime(),
  };
}

function parseMetadataJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}
