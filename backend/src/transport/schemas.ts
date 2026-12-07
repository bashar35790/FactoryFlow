import { z } from "zod";
import type { TelemetryEvent } from "../domain/types";

const DIRECTION_VALUES = ["NORTH", "SOUTH", "EAST", "WEST"] as const;
const CORRIDOR_VALUES = ["NORTH_SOUTH", "EAST_WEST"] as const;
const MODE_VALUES = [
  "AUTOMATIC",
  "MANUAL",
  "EMERGENCY",
  "DEGRADED",
  "FAIL_SAFE",
] as const;
const VEHICLE_TYPE_VALUES = [
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
] as const;
const TELEMETRY_EVENT_TYPE_VALUES = [
  "VEHICLE_ARRIVED",
  "VEHICLE_CLEARED",
] as const;
const OPERATOR_COMMAND_VALUES = [
  "MANUAL_GREEN_REQUEST",
  "RETURN_TO_AUTOMATIC",
  "RESET_DEGRADED",
] as const;
const CONTROLLER_ACTION_VALUES = [
  "ACK",
  "NACK",
  "OFFLINE",
  "DELAYED_ACK",
  "RECOVER_ONLINE",
] as const;
const AUDIT_DIRECTION_VALUES = [
  ...DIRECTION_VALUES,
  ...CORRIDOR_VALUES,
  "ALL",
] as const;
const AUDIT_EVENT_TYPE_VALUES = [
  "TELEMETRY_PROCESSED",
  "DUPLICATE_EVENT",
  "IGNORED_STALE_SEQ",
  "UNDERFLOW_PREVENTED",
  "SIGNAL_TRANSITION",
  "EMERGENCY_PREEMPTION",
  "EMERGENCY_BLOCKED_BY_FAULT",
  "MANUAL_OVERRIDE",
  "MANUAL_OVERRIDE_REJECTED",
  "MANUAL_PREEMPTED_BY_EMERGENCY",
  "MANUAL_OVERRIDE_EXPIRED",
  "CONTROLLER_ACK",
  "CONTROLLER_NACK",
  "CONTROLLER_OFFLINE",
  "CONTROLLER_TIMEOUT",
  "CONTROLLER_ONLINE",
  "CONTROLLER_COMMAND_REJECTED",
  "MODE_CHANGE",
  "CRASH_RECOVERY",
] as const;

const nonEmptyString = z.string().trim().min(1);

export const telemetryEventSchema = z
  .strictObject({
    event_id: nonEmptyString,
    junction_id: nonEmptyString,
    direction: z.enum(DIRECTION_VALUES),
    vehicle_id: nonEmptyString,
    vehicle_type: z.enum(VEHICLE_TYPE_VALUES),
    event_type: z.enum(TELEMETRY_EVENT_TYPE_VALUES),
    sequence_no: z.number().int().min(1),
    timestamp: z.iso.datetime({ offset: true }),
  })
  .transform(
    (value): TelemetryEvent => ({
      ...value,
      timestamp: Date.parse(value.timestamp),
    }),
  );

export const operatorCommandSchema = z
  .strictObject({
    command: z.enum(OPERATOR_COMMAND_VALUES),
    direction: z.enum(DIRECTION_VALUES).optional(),
    operator_id: nonEmptyString.optional(),
    reason: nonEmptyString.optional(),
  })
  .superRefine((value, context) => {
    if (value.command === "MANUAL_GREEN_REQUEST" && value.direction === undefined) {
      context.addIssue({
        code: "custom",
        path: ["direction"],
        message: "direction is required for MANUAL_GREEN_REQUEST",
      });
    }

    if (value.command !== "MANUAL_GREEN_REQUEST" && value.direction !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["direction"],
        message: `direction is only valid for MANUAL_GREEN_REQUEST, not ${value.command}`,
      });
    }
  });

export const controllerActionSchema = z.strictObject({
  junction_id: nonEmptyString,
  action: z.enum(CONTROLLER_ACTION_VALUES),
  command_id: nonEmptyString.nullish(),
  delay_ms: z.number().int().min(0).max(30_000).optional(),
  reason: nonEmptyString.nullish(),
});

export const auditHistoryQuerySchema = z
  .object({
    event_type: z.enum(AUDIT_EVENT_TYPE_VALUES).optional(),
    direction: z.enum(AUDIT_DIRECTION_VALUES).optional(),
    mode: z.enum(MODE_VALUES).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const createJunctionSchema = z
  .strictObject({
    id: nonEmptyString,
    name: nonEmptyString,
    location_description: z.string().trim().min(1).nullish(),
    initial_corridor: z.enum(CORRIDOR_VALUES).nullish(),
    yellow_duration_ms: z.number().int().min(5000).optional(),
    all_red_duration_ms: z.number().int().min(2000).optional(),
    ack_timeout_ms: z.number().int().min(1).optional(),
    manual_override_ttl_ms: z.number().int().min(1).optional(),
    auto_ack: z.boolean().optional(),
  })
  .strict();

export type TelemetryEventBody = z.infer<typeof telemetryEventSchema>;
export type OperatorCommandBody = z.infer<typeof operatorCommandSchema>;
export type ControllerActionBody = z.infer<typeof controllerActionSchema>;
export type AuditHistoryQueryBody = z.infer<typeof auditHistoryQuerySchema>;
export type CreateJunctionBody = z.infer<typeof createJunctionSchema>;
