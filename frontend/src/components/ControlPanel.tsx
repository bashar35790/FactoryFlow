"use client";

import { useRef, useState } from "react";
import { ApiClientError, apiClient } from "@/lib/api";
import type {
  ControllerAction,
  Direction,
  JunctionSnapshot,
  TelemetryEventType,
  VehicleType,
} from "@/lib/types";

export interface ControlPanelProps {
  snapshot: JunctionSnapshot | null;
}

interface StressResultRow {
  label: string;
  outcome: "SUCCESS" | "REJECTED" | "ERROR";
  statusCode: number | null;
  detail: string;
}

const DIRECTIONS: Direction[] = ["NORTH", "SOUTH", "EAST", "WEST"];
const VEHICLE_TYPES: VehicleType[] = [
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
  "EMERGENCY",
];

const DEFAULT_VEHICLE_PREFIX: Record<VehicleType, string> = {
  EMERGENCY: "EMG-1",
  TRUCK: "TRK-1",
  FORKLIFT: "FL-1",
  EMPLOYEE_VEHICLE: "EMP-1",
};

export function ControlPanel({ snapshot }: ControlPanelProps) {
  const [telemDirection, setTelemDirection] = useState<Direction>("NORTH");
  const [telemVehicleType, setTelemVehicleType] = useState<VehicleType>("TRUCK");
  const [vehicleId, setVehicleId] = useState<string>("TRK-1");
  const [manualDirection, setManualDirection] = useState<Direction>("NORTH");
  const [delayMsInput, setDelayMsInput] = useState<string>("1500");

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [rejectionBanner, setRejectionBanner] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [stressResults, setStressResults] = useState<StressResultRow[]>([]);

  const eventCounterRef = useRef(1);
  const seqByVehicleRef = useRef<Map<string, number>>(new Map());

  const junctionId = snapshot?.id ?? null;
  const isSubmitting = busyAction !== null;

  const isTransitioning =
    snapshot !== null && snapshot.transition_state !== "IDLE";
  const isFaultMode =
    snapshot !== null &&
    (snapshot.mode === "DEGRADED" || snapshot.mode === "FAIL_SAFE");
  const isEmergency = snapshot !== null && snapshot.mode === "EMERGENCY";
  const isManual = snapshot !== null && snapshot.mode === "MANUAL";

  const manualGreenDisabled =
    snapshot === null ||
    isSubmitting ||
    isTransitioning ||
    isEmergency ||
    isFaultMode;
  const returnAutoDisabled = snapshot === null || isSubmitting || !isManual;
  const resetDegradedDisabled =
    snapshot === null || isSubmitting || !isFaultMode;

  function nextEventId(prefix: string): string {
    const seq = eventCounterRef.current;
    eventCounterRef.current += 1;
    return `${prefix}-${Date.now()}-${seq}`;
  }

  function nextSequenceNo(jId: string, vId: string): number {
    const key = `${jId}:${vId}`;
    const next = (seqByVehicleRef.current.get(key) ?? 0) + 1;
    seqByVehicleRef.current.set(key, next);
    return next;
  }

  function formatApiError(error: unknown): {
    statusCode: number | null;
    message: string;
  } {
    if (error instanceof ApiClientError) {
      return {
        statusCode: error.status,
        message: `HTTP ${error.status} [${error.code}]: ${error.message}`,
      };
    }
    return {
      statusCode: null,
      message:
        error instanceof Error
          ? `Backend Offline: ${error.message}`
          : "Backend Offline: request failed",
    };
  }

  async function runAction(label: string, fn: () => Promise<string>) {
    setBusyAction(label);
    setRejectionBanner(null);
    setActionFeedback(null);
    try {
      const summary = await fn();
      setActionFeedback(summary);
    } catch (error: unknown) {
      const formatted = formatApiError(error);
      setRejectionBanner(formatted.message);
    } finally {
      setBusyAction(null);
    }
  }

  function handleVehicleTypeChange(nextType: VehicleType) {
    setTelemVehicleType(nextType);
    const isDefaultValue = Object.values(DEFAULT_VEHICLE_PREFIX).includes(
      vehicleId.trim(),
    );
    if (isDefaultValue || vehicleId.trim() === "") {
      setVehicleId(DEFAULT_VEHICLE_PREFIX[nextType]);
    }
  }

  async function triggerTelemetry(
    direction: Direction,
    vehicleType: VehicleType,
    vId: string,
    eventType: TelemetryEventType,
  ) {
    if (!junctionId) {
      return;
    }
    const cleanVehicleId = vId.trim() || DEFAULT_VEHICLE_PREFIX[vehicleType];
    await runAction(`${eventType}:${direction}`, async () => {
      const result = await apiClient.ingestTelemetry({
        event_id: nextEventId("evt-ui"),
        junction_id: junctionId,
        direction,
        vehicle_id: cleanVehicleId,
        vehicle_type: vehicleType,
        event_type: eventType,
        sequence_no: nextSequenceNo(junctionId, cleanVehicleId),
        timestamp: new Date().toISOString(),
      });
      return `${eventType} (${vehicleType} ${cleanVehicleId} @ ${direction}) -> ${result.status}`;
    });
  }

  async function triggerOperatorCommand(
    command: "MANUAL_GREEN_REQUEST" | "RETURN_TO_AUTOMATIC" | "RESET_DEGRADED",
    direction?: Direction,
  ) {
    if (!junctionId) {
      return;
    }
    await runAction(command, async () => {
      const result = await apiClient.sendOperatorCommand(junctionId, {
        command,
        direction,
        operator_id: "console-op",
      });
      return `${command}${direction ? ` (${direction})` : ""} -> mode ${result.mode}, state ${result.transition_state}`;
    });
  }

  async function triggerController(action: ControllerAction) {
    if (!junctionId) {
      return;
    }
    const parsedDelay = Number.parseInt(delayMsInput, 10);
    const delayMs =
      action === "DELAYED_ACK"
        ? Number.isFinite(parsedDelay)
          ? Math.max(0, Math.min(30000, parsedDelay))
          : 1500
        : undefined;

    await runAction(`CTRL:${action}`, async () => {
      const result = await apiClient.sendControllerAction({
        junction_id: junctionId,
        action,
        command_id: snapshot?.pending_command?.command_id ?? undefined,
        delay_ms: delayMs,
        reason: `Operator console ${action}`,
      });
      return `Controller ${action} -> status ${result.controller_status}, mode ${result.mode}`;
    });
  }

  async function runConcurrentStressTest() {
    if (!junctionId) {
      return;
    }

    setBusyAction("STRESS_TEST");
    setRejectionBanner(null);
    setActionFeedback(null);
    setStressResults([]);

    const nowIso = new Date().toISOString();
    const truckId = `STRESS-TRK-${Date.now()}`;
    const forkliftId = `STRESS-FL-${Date.now()}`;
    const emergencyId = `STRESS-EMG-${Date.now()}`;

    const tasks: Array<{ label: string; run: () => Promise<string> }> = [
      {
        label: "1. Truck Arrived (NORTH)",
        run: async () => {
          const res = await apiClient.ingestTelemetry({
            event_id: nextEventId("stress-trk"),
            junction_id: junctionId,
            direction: "NORTH",
            vehicle_id: truckId,
            vehicle_type: "TRUCK",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: nextSequenceNo(junctionId, truckId),
            timestamp: nowIso,
          });
          return `200 ${res.status} (N=${res.queue_counts.NORTH})`;
        },
      },
      {
        label: "2. Forklift Arrived (EAST)",
        run: async () => {
          const res = await apiClient.ingestTelemetry({
            event_id: nextEventId("stress-fl"),
            junction_id: junctionId,
            direction: "EAST",
            vehicle_id: forkliftId,
            vehicle_type: "FORKLIFT",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: nextSequenceNo(junctionId, forkliftId),
            timestamp: nowIso,
          });
          return `200 ${res.status} (E=${res.queue_counts.EAST})`;
        },
      },
      {
        label: "3. Emergency Arrived (WEST)",
        run: async () => {
          const res = await apiClient.ingestTelemetry({
            event_id: nextEventId("stress-emg"),
            junction_id: junctionId,
            direction: "WEST",
            vehicle_id: emergencyId,
            vehicle_type: "EMERGENCY",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: nextSequenceNo(junctionId, emergencyId),
            timestamp: nowIso,
          });
          return `200 ${res.status} (mode=${res.mode})`;
        },
      },
      {
        label: "4. Manual Green Request (SOUTH)",
        run: async () => {
          const res = await apiClient.sendOperatorCommand(junctionId, {
            command: "MANUAL_GREEN_REQUEST",
            direction: "SOUTH",
            operator_id: "stress-test",
          });
          return `202 Accepted (mode=${res.mode}, state=${res.transition_state})`;
        },
      },
      {
        label: "5. Truck Cleared (NORTH)",
        run: async () => {
          const res = await apiClient.ingestTelemetry({
            event_id: nextEventId("stress-clr"),
            junction_id: junctionId,
            direction: "NORTH",
            vehicle_id: truckId,
            vehicle_type: "TRUCK",
            event_type: "VEHICLE_CLEARED",
            sequence_no: nextSequenceNo(junctionId, truckId),
            timestamp: nowIso,
          });
          return `200 ${res.status} (N=${res.queue_counts.NORTH})`;
        },
      },
    ];

    const settled = await Promise.allSettled(tasks.map((t) => t.run()));
    const rows: StressResultRow[] = settled.map((result, index) => {
      const label = tasks[index]?.label ?? `Request ${index + 1}`;
      if (result.status === "fulfilled") {
        return {
          label,
          outcome: "SUCCESS",
          statusCode: label.includes("Manual") ? 202 : 200,
          detail: result.value,
        };
      }
      const formatted = formatApiError(result.reason);
      return {
        label,
        outcome: formatted.statusCode !== null ? "REJECTED" : "ERROR",
        statusCode: formatted.statusCode,
        detail: formatted.message,
      };
    });

    setStressResults(rows);
    setActionFeedback(
      `Concurrent Stress Test finished (${rows.filter((r) => r.outcome === "SUCCESS").length}/5 accepted, ${rows.filter((r) => r.outcome === "REJECTED").length} rejected safely).`,
    );
    setBusyAction(null);
  }

  return (
    <section className="console-panel">
      <div className="panel-top">
        <div>
          <h2>Operator Control &amp; Simulation Panel</h2>
          <p className="muted">
            Submit telemetry, emergency dispatches, operator intents, PLC
            responses, or run the 5-event concurrent burst.
          </p>
        </div>
        {busyAction && (
          <span className="badge" role="status">
            Running: {busyAction}...
          </span>
        )}
      </div>

      {rejectionBanner && (
        <div className="error-banner control-alert" role="alert">
          <span>Command Rejected: {rejectionBanner}</span>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setRejectionBanner(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {actionFeedback && (
        <div className="success-banner control-alert" role="status">
          <span>{actionFeedback}</span>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setActionFeedback(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="control-grid">
        {/* 1. Telemetry Simulator */}
        <div className="control-card">
          <h3>Telemetry Simulator</h3>
          <div className="form-stack">
            <label className="field-row">
              <span className="field-label">Direction</span>
              <select
                value={telemDirection}
                disabled={snapshot === null || isSubmitting}
                onChange={(e) => setTelemDirection(e.target.value as Direction)}
              >
                {DIRECTIONS.map((dir) => (
                  <option key={dir} value={dir}>
                    {dir}
                  </option>
                ))}
              </select>
            </label>

            <label className="field-row">
              <span className="field-label">Vehicle Type</span>
              <select
                value={telemVehicleType}
                disabled={snapshot === null || isSubmitting}
                onChange={(e) =>
                  handleVehicleTypeChange(e.target.value as VehicleType)
                }
              >
                {VEHICLE_TYPES.map((vt) => (
                  <option key={vt} value={vt}>
                    {vt}
                  </option>
                ))}
              </select>
            </label>

            <label className="field-row">
              <span className="field-label">Vehicle ID</span>
              <input
                type="text"
                value={vehicleId}
                disabled={snapshot === null || isSubmitting}
                onChange={(e) => setVehicleId(e.target.value)}
                placeholder="e.g. TRK-1"
              />
            </label>

            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={snapshot === null || isSubmitting}
                onClick={() =>
                  void triggerTelemetry(
                    telemDirection,
                    telemVehicleType,
                    vehicleId,
                    "VEHICLE_ARRIVED",
                  )
                }
              >
                VEHICLE_ARRIVED
              </button>
              <button
                type="button"
                className="btn"
                disabled={snapshot === null || isSubmitting}
                onClick={() =>
                  void triggerTelemetry(
                    telemDirection,
                    telemVehicleType,
                    vehicleId,
                    "VEHICLE_CLEARED",
                  )
                }
              >
                VEHICLE_CLEARED
              </button>
            </div>
          </div>
        </div>

        {/* 2. Emergency Quick-Trigger */}
        <div className="control-card">
          <h3>Emergency Quick-Trigger</h3>
          <p className="muted">
            Immediately preempts AUTOMATIC or MANUAL mode via safe clearance.
          </p>
          <div className="emergency-grid">
            {DIRECTIONS.map((dir) => (
              <div key={dir} className="emergency-pair">
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={snapshot === null || isSubmitting}
                  onClick={() =>
                    void triggerTelemetry(
                      dir,
                      "EMERGENCY",
                      `EMG-${dir}`,
                      "VEHICLE_ARRIVED",
                    )
                  }
                >
                  Emergency {dir}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={snapshot === null || isSubmitting}
                  onClick={() =>
                    void triggerTelemetry(
                      dir,
                      "EMERGENCY",
                      `EMG-${dir}`,
                      "VEHICLE_CLEARED",
                    )
                  }
                >
                  Clear {dir}
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* 3. Manual Override Controls */}
        <div className="control-card">
          <h3>Manual Override Controls</h3>
          <div className="form-stack">
            <label className="field-row">
              <span className="field-label">Target Direction</span>
              <select
                value={manualDirection}
                disabled={snapshot === null || isSubmitting}
                onChange={(e) => setManualDirection(e.target.value as Direction)}
              >
                {DIRECTIONS.map((dir) => (
                  <option key={dir} value={dir}>
                    {dir}
                  </option>
                ))}
              </select>
            </label>

            <div className="btn-col">
              <button
                type="button"
                className="btn btn-primary"
                disabled={manualGreenDisabled}
                onClick={() =>
                  void triggerOperatorCommand(
                    "MANUAL_GREEN_REQUEST",
                    manualDirection,
                  )
                }
              >
                MANUAL_GREEN_REQUEST ({manualDirection})
              </button>

              <button
                type="button"
                className="btn"
                disabled={returnAutoDisabled}
                onClick={() =>
                  void triggerOperatorCommand("RETURN_TO_AUTOMATIC")
                }
              >
                RETURN_TO_AUTOMATIC
              </button>

              <button
                type="button"
                className="btn btn-warn"
                disabled={resetDegradedDisabled}
                onClick={() => void triggerOperatorCommand("RESET_DEGRADED")}
              >
                RESET_DEGRADED
              </button>
            </div>

            <p className="muted">
              {isTransitioning && "Manual green disabled during transition. "}
              {isEmergency && "Manual green disabled during EMERGENCY. "}
              {!isFaultMode &&
                snapshot !== null &&
                "RESET_DEGRADED enabled only in DEGRADED or FAIL_SAFE."}
            </p>
          </div>
        </div>

        {/* 4. Controller Simulator */}
        <div className="control-card">
          <h3>Controller Simulator (PLC)</h3>
          <p className="muted">
            Pending:{" "}
            <strong>
              {snapshot?.pending_command?.command_id ?? "None"}
            </strong>{" "}
            &middot; Auto-ACK: <strong>{snapshot?.auto_ack ? "ON" : "OFF"}</strong>
          </p>
          <div className="form-stack">
            <label className="field-row">
              <span className="field-label">Delayed ACK (ms)</span>
              <input
                type="number"
                min={0}
                max={30000}
                step={250}
                value={delayMsInput}
                disabled={snapshot === null || isSubmitting}
                onChange={(e) => setDelayMsInput(e.target.value)}
              />
            </label>

            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={snapshot === null || isSubmitting}
                onClick={() => void triggerController("ACK")}
              >
                ACK
              </button>
              <button
                type="button"
                className="btn"
                disabled={snapshot === null || isSubmitting}
                onClick={() => void triggerController("DELAYED_ACK")}
              >
                DELAYED_ACK
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={snapshot === null || isSubmitting}
                onClick={() => void triggerController("NACK")}
              >
                NACK
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={snapshot === null || isSubmitting}
                onClick={() => void triggerController("OFFLINE")}
              >
                OFFLINE
              </button>
              <button
                type="button"
                className="btn"
                disabled={snapshot === null || isSubmitting}
                onClick={() => void triggerController("RECOVER_ONLINE")}
              >
                RECOVER_ONLINE
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 5. Concurrent Stress Test */}
      <div className="stress-box">
        <div className="stress-header">
          <div>
            <h3>Concurrent Stress Test (5 Parallel Events)</h3>
            <p className="muted">
              Fires Truck N, Forklift E, Emergency W, Manual S, and Clear N
              simultaneously via <code>Promise.allSettled</code>.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-danger"
            disabled={snapshot === null || isSubmitting}
            onClick={() => void runConcurrentStressTest()}
          >
            {busyAction === "STRESS_TEST"
              ? "Running Stress Test..."
              : "Run Concurrent Stress Test"}
          </button>
        </div>

        {stressResults.length > 0 && (
          <ul className="stress-results">
            {stressResults.map((row) => (
              <li
                key={row.label}
                className={`stress-row stress-${row.outcome.toLowerCase()}`}
              >
                <strong>{row.label}</strong>
                <span>{row.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
