"use client";

import { useEffect, useState } from "react";
import type {
  Direction,
  JunctionSnapshot,
  QueueBucket,
  Signal,
  VehicleType,
} from "@/lib/types";

export interface IntersectionCanvasProps {
  snapshot: JunctionSnapshot | null;
  loading: boolean;
}

const VEHICLE_BADGES: ReadonlyArray<{
  type: VehicleType;
  code: string;
  label: string;
}> = [
  { type: "EMERGENCY", code: "E", label: "Emergency" },
  { type: "TRUCK", code: "T", label: "Truck" },
  { type: "FORKLIFT", code: "F", label: "Forklift" },
  { type: "EMPLOYEE_VEHICLE", code: "V", label: "Employee" },
];

export function IntersectionCanvas({
  snapshot,
  loading,
}: IntersectionCanvasProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasActiveCountdown =
    snapshot !== null &&
    (snapshot.transition_deadline_at !== null ||
      snapshot.manual_expires_at !== null ||
      snapshot.pending_command !== null);

  useEffect(() => {
    if (!hasActiveCountdown) {
      return;
    }
    setNowMs(Date.now());
    const interval = setInterval(() => {
      setNowMs(Date.now());
    }, 250);
    return () => clearInterval(interval);
  }, [hasActiveCountdown]);

  if (loading && snapshot === null) {
    return (
      <section className="console-panel">
        <h2>Live Intersection &amp; Telemetry</h2>
        <p className="muted">Loading junction state...</p>
      </section>
    );
  }

  if (snapshot === null) {
    return (
      <section className="console-panel">
        <h2>Live Intersection &amp; Telemetry</h2>
        <p className="muted">No junction selected or backend unavailable.</p>
      </section>
    );
  }

  const nsDiverged = snapshot.desired_ns_signal !== snapshot.actual_ns_signal;
  const ewDiverged = snapshot.desired_ew_signal !== snapshot.actual_ew_signal;
  const anyDiverged = nsDiverged || ewDiverged;

  const transitionRemainingSec = formatRemainingSeconds(
    snapshot.transition_deadline_at,
    nowMs,
  );
  const manualRemainingSec = formatRemainingSeconds(
    snapshot.manual_expires_at,
    nowMs,
  );
  const ackRemainingSec = formatRemainingSeconds(
    snapshot.pending_command?.ack_deadline_at ?? null,
    nowMs,
  );

  return (
    <section className="console-panel">
      <div className="panel-top">
        <div>
          <h2>Live Intersection - {snapshot.name}</h2>
          <p className="muted">
            Version {snapshot.version} &middot; Auto-ACK:{" "}
            <strong>{snapshot.auto_ack ? "ON" : "OFF"}</strong> &middot; Skipped
            cycles NS/EW: {snapshot.ns_skipped_cycles}/
            {snapshot.ew_skipped_cycles}
          </p>
        </div>

        <div className="badge-row">
          <span className={`badge mode-${snapshot.mode.toLowerCase()}`}>
            Mode: {snapshot.mode}
          </span>
          <span
            className={`badge ctrl-${snapshot.controller_status.toLowerCase()}`}
          >
            Controller: {snapshot.controller_status}
          </span>
          <span
            className={`badge ${anyDiverged ? "badge-divergence" : "badge-synced"}`}
          >
            {anyDiverged
              ? "DIVERGENCE: Desired ≠ Actual"
              : "Signals Synced (Desired = Actual)"}
          </span>
        </div>
      </div>

      <div className="status-strip">
        <div>
          <strong>Transition:</strong> {snapshot.transition_state}
          {snapshot.active_corridor && (
            <span> &middot; Active: {snapshot.active_corridor}</span>
          )}
          {snapshot.target_corridor && (
            <span> &rarr; Target: {snapshot.target_corridor}</span>
          )}
        </div>
        <div className="countdown-group">
          {transitionRemainingSec !== null && (
            <span className="countdown-pill">
              Phase Timer: {transitionRemainingSec}s
            </span>
          )}
          {manualRemainingSec !== null && (
            <span className="countdown-pill">
              Manual TTL: {manualRemainingSec}s
            </span>
          )}
          {snapshot.pending_command && (
            <span className="countdown-pill countdown-warn">
              Pending ACK ({snapshot.pending_command.command_id.slice(0, 12)}):{" "}
              {ackRemainingSec ?? "0.0"}s
            </span>
          )}
        </div>
      </div>

      <div className="corridor-compare-grid">
        <CorridorSignalCard
          title="NORTH / SOUTH Corridor"
          desired={snapshot.desired_ns_signal}
          actual={snapshot.actual_ns_signal}
          diverged={nsDiverged}
        />
        <CorridorSignalCard
          title="EAST / WEST Corridor"
          desired={snapshot.desired_ew_signal}
          actual={snapshot.actual_ew_signal}
          diverged={ewDiverged}
        />
      </div>

      <div className="intersection-grid" aria-label="4-way intersection">
        <div className="intersection-slot slot-north">
          <DirectionBay
            direction="NORTH"
            desired={snapshot.desired_ns_signal}
            actual={snapshot.actual_ns_signal}
            buckets={snapshot.queue_buckets}
          />
        </div>

        <div className="intersection-slot slot-west">
          <DirectionBay
            direction="WEST"
            desired={snapshot.desired_ew_signal}
            actual={snapshot.actual_ew_signal}
            buckets={snapshot.queue_buckets}
          />
        </div>

        <div className="intersection-center">
          <div className="center-title">{snapshot.name}</div>
          <div className="center-meta">
            <span>{snapshot.mode}</span>
            <span>{snapshot.transition_state}</span>
            {transitionRemainingSec !== null && (
              <strong>{transitionRemainingSec}s</strong>
            )}
          </div>
        </div>

        <div className="intersection-slot slot-east">
          <DirectionBay
            direction="EAST"
            desired={snapshot.desired_ew_signal}
            actual={snapshot.actual_ew_signal}
            buckets={snapshot.queue_buckets}
          />
        </div>

        <div className="intersection-slot slot-south">
          <DirectionBay
            direction="SOUTH"
            desired={snapshot.desired_ns_signal}
            actual={snapshot.actual_ns_signal}
            buckets={snapshot.queue_buckets}
          />
        </div>
      </div>
    </section>
  );
}

function CorridorSignalCard({
  title,
  desired,
  actual,
  diverged,
}: {
  title: string;
  desired: Signal;
  actual: Signal;
  diverged: boolean;
}) {
  return (
    <div className={`corridor-card ${diverged ? "corridor-diverged" : ""}`}>
      <div className="corridor-card-header">
        <strong>{title}</strong>
        {diverged && <span className="diverged-tag">Diverged</span>}
      </div>
      <div className="signal-pair-row">
        <div className="signal-box">
          <span className="signal-role">Desired</span>
          <span className={`signal-lamp signal-${desired.toLowerCase()}`}>
            {desired}
          </span>
        </div>
        <div className="signal-box">
          <span className="signal-role">Actual</span>
          <span className={`signal-lamp signal-${actual.toLowerCase()}`}>
            {actual}
          </span>
        </div>
      </div>
    </div>
  );
}

function DirectionBay({
  direction,
  desired,
  actual,
  buckets,
}: {
  direction: Direction;
  desired: Signal;
  actual: Signal;
  buckets: QueueBucket[];
}) {
  const dirBuckets = buckets.filter((b) => b.direction === direction);
  const total = dirBuckets.reduce((sum, b) => sum + Math.max(0, b.count), 0);

  return (
    <div className="direction-bay">
      <div className="bay-header">
        <strong>{direction}</strong>
        <span className="queue-total">Queue: {total}</span>
      </div>

      <div className="bay-signals">
        <span className="bay-signal-item">
          D:{" "}
          <span className={`mini-lamp signal-${desired.toLowerCase()}`}>
            {desired}
          </span>
        </span>
        <span className="bay-signal-item">
          A:{" "}
          <span className={`mini-lamp signal-${actual.toLowerCase()}`}>
            {actual}
          </span>
        </span>
      </div>

      <div className="vehicle-breakdown">
        {VEHICLE_BADGES.map((item) => {
          const count =
            dirBuckets.find((b) => b.vehicle_type === item.type)?.count ?? 0;
          return (
            <span
              key={item.type}
              title={item.label}
              className={`veh-chip ${count > 0 ? "veh-chip-active" : ""} ${
                item.type === "EMERGENCY" && count > 0
                  ? "veh-chip-emergency"
                  : ""
              }`}
            >
              {item.code}:{count}
            </span>
          );
        })}
      </div>
    </div>
  );
}

function formatRemainingSeconds(
  deadlineMs: number | null,
  nowMs: number,
): string | null {
  if (deadlineMs === null) {
    return null;
  }
  const remaining = Math.max(0, deadlineMs - nowMs);
  return (remaining / 1000).toFixed(1);
}
