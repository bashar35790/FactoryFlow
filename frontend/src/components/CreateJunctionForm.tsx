"use client";

import { useState, type FormEvent } from "react";
import { ApiClientError, apiClient } from "@/lib/api";
import type { Corridor, JunctionSnapshot } from "@/lib/types";

export interface CreateJunctionFormProps {
  onCreated: (junction: JunctionSnapshot) => void;
  onCancel: () => void;
}

export function CreateJunctionForm({
  onCreated,
  onCancel,
}: CreateJunctionFormProps) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [locationDescription, setLocationDescription] = useState("");
  const [initialCorridor, setInitialCorridor] = useState<"" | Corridor>("");
  const [ackTimeoutMs, setAckTimeoutMs] = useState("3000");
  const [manualTtlMs, setManualTtlMs] = useState("30000");
  const [autoAck, setAutoAck] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setErrorText(null);

    try {
      const created = await apiClient.createJunction({
        id: id.trim(),
        name: name.trim(),
        location_description: locationDescription.trim() || null,
        initial_corridor: initialCorridor === "" ? null : initialCorridor,
        ack_timeout_ms: Number.parseInt(ackTimeoutMs, 10) || 3000,
        manual_override_ttl_ms: Number.parseInt(manualTtlMs, 10) || 30000,
        auto_ack: autoAck,
      });
      onCreated(created);
    } catch (error: unknown) {
      if (error instanceof ApiClientError) {
        setErrorText(`HTTP ${error.status} [${error.code}]: ${error.message}`);
      } else {
        setErrorText(
          error instanceof Error
            ? `Failed to create junction: ${error.message}`
            : "Failed to create junction",
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="console-panel" aria-label="Create Junction">
      <div className="panel-top">
        <div>
          <h2>Create New Junction</h2>
          <p className="muted">
            Add and configure a junction dynamically via POST /api/junctions.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={submitting}
          onClick={onCancel}
        >
          Close
        </button>
      </div>

      {errorText && (
        <div className="error-banner control-alert" role="alert">
          <span>{errorText}</span>
        </div>
      )}

      <form className="create-junction-form" onSubmit={(e) => void handleSubmit(e)}>
        <label className="form-field">
          <span className="field-label">Junction ID *</span>
          <input
            type="text"
            required
            value={id}
            disabled={submitting}
            onChange={(e) => setId(e.target.value)}
            placeholder="junction-b"
          />
        </label>

        <label className="form-field">
          <span className="field-label">Name *</span>
          <input
            type="text"
            required
            value={name}
            disabled={submitting}
            onChange={(e) => setName(e.target.value)}
            placeholder="Junction B"
          />
        </label>

        <label className="form-field">
          <span className="field-label">Location</span>
          <input
            type="text"
            value={locationDescription}
            disabled={submitting}
            onChange={(e) => setLocationDescription(e.target.value)}
            placeholder="Assembly Bay 2 Corridor"
          />
        </label>

        <label className="form-field">
          <span className="field-label">Initial Corridor</span>
          <select
            value={initialCorridor}
            disabled={submitting}
            onChange={(e) => setInitialCorridor(e.target.value as "" | Corridor)}
          >
            <option value="">None (ALL_RED)</option>
            <option value="NORTH_SOUTH">NORTH_SOUTH</option>
            <option value="EAST_WEST">EAST_WEST</option>
          </select>
        </label>

        <label className="form-field">
          <span className="field-label">ACK Timeout (ms)</span>
          <input
            type="number"
            min={1}
            value={ackTimeoutMs}
            disabled={submitting}
            onChange={(e) => setAckTimeoutMs(e.target.value)}
          />
        </label>

        <label className="form-field">
          <span className="field-label">Manual TTL (ms)</span>
          <input
            type="number"
            min={1}
            value={manualTtlMs}
            disabled={submitting}
            onChange={(e) => setManualTtlMs(e.target.value)}
          />
        </label>

        <label className="checkbox-field">
          <input
            type="checkbox"
            checked={autoAck}
            disabled={submitting}
            onChange={(e) => setAutoAck(e.target.checked)}
          />
          <span>Enable Auto-ACK for PLC commands</span>
        </label>

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? "Creating..." : "Create Junction"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={submitting}
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
}
