import type { JunctionSnapshot } from "../src/domain/types";
import {
  ACK_TIMEOUT_MS,
  ALL_RED_MS,
  MANUAL_OVERRIDE_TTL_MS,
  YELLOW_MS,
} from "../src/domain/types";

export function makeJunctionSnapshot(
  overrides: Partial<JunctionSnapshot> = {},
): JunctionSnapshot {
  const base: JunctionSnapshot = {
    id: "junction-test",
    name: "Junction Test",
    location_description: null,
    mode: "AUTOMATIC",
    desired_ns_signal: "GREEN",
    desired_ew_signal: "RED",
    actual_ns_signal: "GREEN",
    actual_ew_signal: "RED",
    transition_state: "IDLE",
    active_corridor: "NORTH_SOUTH",
    target_corridor: null,
    transition_deadline_at: null,
    manual_corridor: null,
    manual_expires_at: null,
    emergency_corridor: null,
    controller_status: "ONLINE",
    auto_ack: true,
    ns_skipped_cycles: 0,
    ew_skipped_cycles: 0,
    yellow_duration_ms: YELLOW_MS,
    all_red_duration_ms: ALL_RED_MS,
    ack_timeout_ms: ACK_TIMEOUT_MS,
    manual_override_ttl_ms: MANUAL_OVERRIDE_TTL_MS,
    version: 1,
    created_at: 1_000,
    updated_at: 1_000,
    queue_buckets: [],
    pending_command: null,
  };

  return { ...base, ...overrides };
}
export function makeAllRedSnapshot(
  overrides: Partial<JunctionSnapshot> = {},
): JunctionSnapshot {
  return makeJunctionSnapshot({
    desired_ns_signal: "RED",
    desired_ew_signal: "RED",
    actual_ns_signal: "RED",
    actual_ew_signal: "RED",
    active_corridor: null,
    target_corridor: null,
    transition_state: "IDLE",
    transition_deadline_at: null,
    ...overrides,
  });
}
