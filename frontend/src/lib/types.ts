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

export type EpochMs = number;
export type QueueCounts = Record<Direction, number>;

export interface SignalPair {
  NORTH_SOUTH: Signal;
  EAST_WEST: Signal;
}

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

export interface AuditHistoryItem extends AuditEntry {
  id: number;
}

export interface AuditHistoryResponse {
  junction_id: string;
  total: number;
  items: AuditHistoryItem[];
}

export interface AuditHistoryFilter {
  event_type?: AuditEventType;
  direction?: AuditDirection;
  mode?: Mode;
  limit?: number;
  offset?: number;
}

export interface TelemetryEventRequest {
  event_id: string;
  junction_id: string;
  direction: Direction;
  vehicle_id: string;
  vehicle_type: VehicleType;
  event_type: TelemetryEventType;
  sequence_no: number;
  timestamp: string;
}

export interface TelemetryIngestResponse {
  status: "PROCESSED" | "DUPLICATE_IGNORED" | "IGNORED_OUT_OF_ORDER";
  duplicate: boolean;
  event_id: string;
  junction_id: string;
  queue_counts: QueueCounts;
  mode: Mode;
}

export interface OperatorCommandRequest {
  command: OperatorCommand;
  direction?: Direction;
  operator_id?: string;
  reason?: string;
}

export interface OperatorCommandResponse {
  accepted: true;
  junction_id: string;
  mode: Mode;
  transition_state: TransitionState;
  target_corridor: Corridor | null;
  manual_expires_at: EpochMs | null;
}

export interface ControllerActionRequest {
  junction_id: string;
  action: ControllerAction;
  command_id?: string | null;
  delay_ms?: number;
  reason?: string | null;
}

export interface ControllerActionResponse {
  junction_id: string;
  controller_status: ControllerStatus;
  mode: Mode;
  desired_signals: SignalPair;
  actual_signals: SignalPair;
  command_id: string | null;
  scheduled_deadline_at: EpochMs | null;
}

export interface CreateJunctionRequest {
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

export interface ListJunctionsResponse {
  items: JunctionSnapshot[];
}

export type JunctionRealtimeEvent =
  | {
      type: "state_snapshot";
      junction_id: string;
      state: JunctionSnapshot;
      emitted_at: EpochMs;
    }
  | {
      type: "audit_event";
      junction_id: string;
      audit: AuditEntry;
      emitted_at: EpochMs;
    };

export interface ApiErrorPayload {
  error: string;
  message: string;
  issues?: Array<{
    path: string;
    message: string;
    code: string;
  }>;
}
