// Core value unions                                           
export type Direction = "NORTH" | "SOUTH" | "EAST" | "WEST";

export type Corridor = "NORTH_SOUTH" | "EAST_WEST";

export type Signal = "RED" | "YELLOW" | "GREEN";

export type Mode =
  | "AUTOMATIC"
  | "MANUAL"
  | "EMERGENCY"
  | "DEGRADED"
  | "FAIL_SAFE";

export type TransitionState =
  | "IDLE"
  | "YELLOW_CLEARANCE"
  | "ALL_RED_CLEARANCE"
  | "AWAITING_GREEN_ACK";

export type VehicleType =
  | "EMERGENCY"
  | "TRUCK"
  | "FORKLIFT"
  | "EMPLOYEE_VEHICLE";

export type TelemetryEventType = "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";

export type OperatorCommand =
  | "MANUAL_GREEN_REQUEST"
  | "RETURN_TO_AUTOMATIC"
  | "RESET_DEGRADED";

export type ControllerAction =
  | "ACK"
  | "NACK"
  | "OFFLINE"
  | "DELAYED_ACK"
  | "RECOVER_ONLINE";

export type ControllerStatus = "ONLINE" | "OFFLINE" | "NACK_ERROR" | "TIMEOUT";

export type ControllerCommandStatus =
  | "PENDING"
  | "ACKED"
  | "NACKED"
  | "TIMED_OUT"
  | "SUPERSEDED";

export type TelemetryEventStatus =
  | "PROCESSED"
  | "IGNORED_STALE_SEQ"
  | "REJECTED_UNDERFLOW";

export type AuditActor = "SYSTEM" | "OPERATOR" | "CONTROLLER" | "TELEMETRY";

export type AuditDirection = Direction | Corridor | "ALL";

export type AuditEventType =
  | "TELEMETRY_PROCESSED"
  | "DUPLICATE_EVENT"
  | "IGNORED_STALE_SEQ"
  | "UNDERFLOW_PREVENTED"
  | "SIGNAL_TRANSITION"
  | "EMERGENCY_PREEMPTION"
  | "EMERGENCY_BLOCKED_BY_FAULT"
  | "MANUAL_OVERRIDE"
  | "MANUAL_OVERRIDE_REJECTED"
  | "MANUAL_PREEMPTED_BY_EMERGENCY"
  | "MANUAL_OVERRIDE_EXPIRED"
  | "CONTROLLER_ACK"
  | "CONTROLLER_NACK"
  | "CONTROLLER_OFFLINE"
  | "CONTROLLER_TIMEOUT"
  | "CONTROLLER_ONLINE"
  | "CONTROLLER_COMMAND_REJECTED"
  | "MODE_CHANGE"
  | "CRASH_RECOVERY";

//  Shared aliases

export type EpochMs = number;
export type QueueCounts = Record<Direction, number>;

export interface SignalPair {
  NORTH_SOUTH: Signal;
  EAST_WEST: Signal;
}


export interface TelemetryEvent {
  event_id: string;
  junction_id: string;
  direction: Direction;
  vehicle_id: string;
  vehicle_type: VehicleType;
  event_type: TelemetryEventType;
  sequence_no: number;
  timestamp: EpochMs;
}

/** Highest processed sequence number for a (junction, vehicle) stream. */
export interface VehicleSequenceState {
  junction_id: string;
  vehicle_id: string;
  last_sequence_no: number;
  is_in_queue: boolean;
  current_direction: Direction | null;
  updated_at: EpochMs;
}


// Junction state   

export interface QueueBucket {
  junction_id: string;
  direction: Direction;
  vehicle_type: VehicleType;
  count: number;
  oldest_arrival_at: EpochMs | null;
  last_served_at: EpochMs | null;
}

export interface ControllerCommandRecord {
  command_id: string;
  junction_id: string;
  desired_ns_signal: Signal;
  desired_ew_signal: Signal;
  reason: string;
  status: ControllerCommandStatus;
  issued_at: EpochMs;
  ack_deadline_at: EpochMs;
  responded_at: EpochMs | null;
  response_detail: string | null;
}

export interface JunctionSnapshot {
  id: string;
  name: string;
  location_description: string | null;
  mode: Mode;
  desired_ns_signal: Signal;
  desired_ew_signal: Signal;
  actual_ns_signal: Signal;
  actual_ew_signal: Signal;
  transition_state: TransitionState;
  active_corridor: Corridor | null;
  target_corridor: Corridor | null;
  transition_deadline_at: EpochMs | null;
  manual_corridor: Corridor | null;
  manual_expires_at: EpochMs | null;
  emergency_corridor: Corridor | null;
  controller_status: ControllerStatus;
  auto_ack: boolean;
  ns_skipped_cycles: number;
  ew_skipped_cycles: number;
  yellow_duration_ms: number;
  all_red_duration_ms: number;
  ack_timeout_ms: number;
  manual_override_ttl_ms: number;
  version: number;
  created_at: EpochMs;
  updated_at: EpochMs;
  queue_buckets: QueueBucket[];
  pending_command: ControllerCommandRecord | null;
}

export interface AuditEntry {
  event_type: AuditEventType;
  direction: AuditDirection | null;
  mode: Mode;
  actor: AuditActor;
  summary: string;
  metadata: Record<string, unknown>;
  created_at: EpochMs;
}

export const YELLOW_MS = 5000;
export const ALL_RED_MS = 2000;
export const ACK_TIMEOUT_MS = 3000;
export const MANUAL_OVERRIDE_TTL_MS = 30_000;
export const MIN_YELLOW_MS = YELLOW_MS;
export const MIN_ALL_RED_MS = ALL_RED_MS;

export const VEHICLE_PRIORITY_WEIGHT: Readonly<Record<VehicleType, number>> = {
  EMERGENCY: 1000,
  TRUCK: 30,
  FORKLIFT: 20,
  EMPLOYEE_VEHICLE: 10,
};

export const QUEUE_SIZE_WEIGHT = 10;
export const WAIT_TIME_WEIGHT = 1.5;
export const WAIT_TIME_CAP = 60;
export const SKIPPED_CYCLE_WEIGHT = 25;
export const STARVATION_WAIT_SECONDS = 45;
export const STARVATION_SKIPPED_CYCLES = 3;

export const DIRECTIONS: readonly Direction[] = [
  "NORTH",
  "SOUTH",
  "EAST",
  "WEST",
];

export const VEHICLE_TYPES: readonly VehicleType[] = [
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
];

export const CORRIDORS: readonly Corridor[] = ["NORTH_SOUTH", "EAST_WEST"];

export const directionToCorridor: Readonly<Record<Direction, Corridor>> = {
  NORTH: "NORTH_SOUTH",
  SOUTH: "NORTH_SOUTH",
  EAST: "EAST_WEST",
  WEST: "EAST_WEST",
};

export const CORRIDOR_DIRECTIONS: Readonly<
  Record<Corridor, readonly [Direction, Direction]>
> = {
  NORTH_SOUTH: ["NORTH", "SOUTH"],
  EAST_WEST: ["EAST", "WEST"],
};
