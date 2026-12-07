"use client";

import type { ConnectionState } from "@/hooks/useJunctionStream";
import type { JunctionSnapshot } from "@/lib/types";

export interface JunctionHeaderProps {
  junctions: JunctionSnapshot[];
  selectedJunctionId: string | null;
  onSelectJunction: (junctionId: string) => void;
  connectionState: ConnectionState;
  errorBanner: string | null;
  onReconnect: () => void;
  loadingJunctions: boolean;
  showCreateForm: boolean;
  onToggleCreateForm: () => void;
}

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  CONNECTING: "Connecting...",
  CONNECTED: "SSE Connected",
  RECONNECTING: "Reconnecting",
  OFFLINE: "Backend Offline",
};

export function JunctionHeader({
  junctions,
  selectedJunctionId,
  onSelectJunction,
  connectionState,
  errorBanner,
  onReconnect,
  loadingJunctions,
  showCreateForm,
  onToggleCreateForm,
}: JunctionHeaderProps) {
  const selected = junctions.find((j) => j.id === selectedJunctionId) ?? null;

  return (
    <header className="header-wrap">
      <div className="console-header">
        <div>
          <h1 className="console-title">FactoryFlow Operator Console</h1>
          <p className="muted">
            Factory Floor Traffic &amp; Bay Interlock System
            {selected?.location_description
              ? ` - ${selected.location_description}`
              : ""}
          </p>
        </div>

        <div className="header-controls">
          <label className="field-inline">
            <span className="field-label">Junction</span>
            <select
              aria-label="Active Junction"
              value={selectedJunctionId ?? ""}
              disabled={loadingJunctions || junctions.length === 0}
              onChange={(event) => onSelectJunction(event.target.value)}
            >
              {junctions.length === 0 ? (
                <option value="">No junctions</option>
              ) : (
                junctions.map((junction) => (
                  <option key={junction.id} value={junction.id}>
                    {junction.name} ({junction.id})
                  </option>
                ))
              )}
            </select>
          </label>

          <button
            type="button"
            className="btn btn-primary"
            onClick={onToggleCreateForm}
          >
            {showCreateForm ? "Hide Form" : "New Junction"}
          </button>

          <span
            className={`status-pill conn-${connectionState.toLowerCase()}`}
            data-testid="connection-status"
          >
            {CONNECTION_LABELS[connectionState]}
          </span>

          {(connectionState === "OFFLINE" ||
            connectionState === "RECONNECTING") && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onReconnect}
            >
              Reconnect
            </button>
          )}
        </div>
      </div>

      {errorBanner && (
        <div className="error-banner" role="alert">
          <span>{errorBanner}</span>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onReconnect}
          >
            Retry
          </button>
        </div>
      )}
    </header>
  );
}
