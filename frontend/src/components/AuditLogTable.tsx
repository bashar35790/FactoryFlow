"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveAuditItem } from "@/hooks/useJunctionStream";
import { ApiClientError, apiClient } from "@/lib/api";
import type {
  AuditDirection,
  AuditEventType,
  AuditHistoryItem,
  Mode,
} from "@/lib/types";

export interface AuditLogTableProps {
  junctionId: string | null;
  liveAuditEvents: LiveAuditItem[];
}

const EVENT_TYPE_OPTIONS: AuditEventType[] = [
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
];

const DIRECTION_OPTIONS: AuditDirection[] = [
  "NORTH",
  "SOUTH",
  "EAST",
  "WEST",
  "NORTH_SOUTH",
  "EAST_WEST",
  "ALL",
];

const MODE_OPTIONS: Mode[] = [
  "AUTOMATIC",
  "MANUAL",
  "EMERGENCY",
  "DEGRADED",
  "FAIL_SAFE",
];

type DisplayAuditRow = AuditHistoryItem & { rowKey: string };

export function AuditLogTable({
  junctionId,
  liveAuditEvents,
}: AuditLogTableProps) {
  const [eventTypeFilter, setEventTypeFilter] = useState<"" | AuditEventType>(
    "",
  );
  const [directionFilter, setDirectionFilter] = useState<"" | AuditDirection>(
    "",
  );
  const [modeFilter, setModeFilter] = useState<"" | Mode>("");

  const [table, setTable] = useState<{
    rows: DisplayAuditRow[];
    total: number;
  }>({ rows: [], total: 0 });
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const lastSeenUidRef = useRef(0);
  const liveSeqRef = useRef(0);

  const fetchHistory = useCallback(async () => {
    if (!junctionId) {
      setTable({ rows: [], total: 0 });
      return;
    }

    setLoading(true);
    setErrorText(null);
    lastSeenUidRef.current = liveAuditEvents[0]?.uid ?? 0;

    try {
      const response = await apiClient.getHistory(junctionId, {
        event_type: eventTypeFilter || undefined,
        direction: directionFilter || undefined,
        mode: modeFilter || undefined,
        limit: 50,
        offset: 0,
      });
      setTable({
        rows: response.items.map((item) => ({
          ...item,
          rowKey: `db-${item.id}`,
        })),
        total: response.total,
      });
    } catch (error: unknown) {
      if (error instanceof ApiClientError) {
        setErrorText(`HTTP ${error.status} [${error.code}]: ${error.message}`);
      } else {
        setErrorText(
          error instanceof Error
            ? `Failed to load audit history: ${error.message}`
            : "Failed to load audit history",
        );
      }
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [junctionId, eventTypeFilter, directionFilter, modeFilter]);

  useEffect(() => {
    void fetchHistory();
  }, [fetchHistory]);

  // Append newly arrived SSE audit entries that match active filters.
  useEffect(() => {
    if (!junctionId || liveAuditEvents.length === 0) {
      return;
    }

    const unseen = liveAuditEvents
      .filter((item) => item.uid > lastSeenUidRef.current)
      .sort((a, b) => a.uid - b.uid);

    if (unseen.length === 0) {
      return;
    }

    lastSeenUidRef.current = unseen[unseen.length - 1]!.uid;

    const matching = unseen.filter(({ audit }) => {
      return (
        (!eventTypeFilter || audit.event_type === eventTypeFilter) &&
        (!directionFilter || audit.direction === directionFilter) &&
        (!modeFilter || audit.mode === modeFilter)
      );
    });

    if (matching.length === 0) {
      return;
    }

    setTable((prev) => {
      const next = [...prev.rows];
      let added = 0;

      for (const { uid, audit } of matching) {
        const alreadyShown = next.some(
          (existing) =>
            existing.created_at === audit.created_at &&
            existing.event_type === audit.event_type &&
            existing.summary === audit.summary,
        );
        if (alreadyShown) {
          continue;
        }
        liveSeqRef.current += 1;
        next.unshift({
          ...audit,
          id: -liveSeqRef.current,
          rowKey: `sse-${uid}-${audit.created_at}`,
        });
        added += 1;
      }

      if (added === 0) {
        return prev;
      }

      return {
        rows: next.slice(0, 50),
        total: prev.total + added,
      };
    });
  }, [
    junctionId,
    liveAuditEvents,
    eventTypeFilter,
    directionFilter,
    modeFilter,
  ]);

  function clearFilters() {
    setEventTypeFilter("");
    setDirectionFilter("");
    setModeFilter("");
  }

  return (
    <section className="console-panel">
      <div className="panel-top">
        <div>
          <h2>Audit &amp; Event History</h2>
          <p className="muted">
            Showing {table.rows.length} of {table.total} immutable audit record(s)
            {junctionId ? ` for ${junctionId}` : ""}.
          </p>
        </div>

        <div className="filter-row">
          <label className="field-inline">
            <span className="field-label">Event Type</span>
            <select
              aria-label="Filter by Event Type"
              value={eventTypeFilter}
              disabled={!junctionId || loading}
              onChange={(e) =>
                setEventTypeFilter(e.target.value as "" | AuditEventType)
              }
            >
              <option value="">All</option>
              {EVENT_TYPE_OPTIONS.map((evt) => (
                <option key={evt} value={evt}>
                  {evt}
                </option>
              ))}
            </select>
          </label>

          <label className="field-inline">
            <span className="field-label">Direction</span>
            <select
              aria-label="Filter by Direction"
              value={directionFilter}
              disabled={!junctionId || loading}
              onChange={(e) =>
                setDirectionFilter(e.target.value as "" | AuditDirection)
              }
            >
              <option value="">All</option>
              {DIRECTION_OPTIONS.map((dir) => (
                <option key={dir} value={dir}>
                  {dir}
                </option>
              ))}
            </select>
          </label>

          <label className="field-inline">
            <span className="field-label">Mode</span>
            <select
              aria-label="Filter by Mode"
              value={modeFilter}
              disabled={!junctionId || loading}
              onChange={(e) => setModeFilter(e.target.value as "" | Mode)}
            >
              <option value="">All</option>
              {MODE_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>

          {(eventTypeFilter || directionFilter || modeFilter) && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={clearFilters}
            >
              Reset Filters
            </button>
          )}
        </div>
      </div>

      {errorText && (
        <div className="error-banner control-alert" role="alert">
          <span>{errorText}</span>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void fetchHistory()}
          >
            Retry
          </button>
        </div>
      )}

      {loading && table.rows.length === 0 ? (
        <p className="muted">Loading audit history...</p>
      ) : table.rows.length === 0 ? (
        <p className="muted">No audit events match the selected filters.</p>
      ) : (
        <div className="table-wrap">
          <table className="audit-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Event Type</th>
                <th>Mode</th>
                <th>Direction</th>
                <th>Actor</th>
                <th>Summary</th>
                <th>Metadata</th>
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row) => (
                <tr key={row.rowKey}>
                  <td className="mono-cell">
                    {new Date(row.created_at).toLocaleTimeString()}
                  </td>
                  <td>
                    <code>{row.event_type}</code>
                  </td>
                  <td>{row.mode}</td>
                  <td>{row.direction ?? "-"}</td>
                  <td>{row.actor}</td>
                  <td>{row.summary}</td>
                  <td>
                    <details>
                      <summary>JSON</summary>
                      <pre className="meta-pre">
                        {JSON.stringify(row.metadata, null, 2)}
                      </pre>
                    </details>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
