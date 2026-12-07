"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError, apiClient } from "@/lib/api";
import type {
  AuditEntry,
  JunctionRealtimeEvent,
  JunctionSnapshot,
} from "@/lib/types";

export type ConnectionState = "CONNECTING" | "CONNECTED" | "RECONNECTING" | "OFFLINE";

export interface LiveAuditItem {
  uid: number;
  audit: AuditEntry;
}

export interface UseJunctionStreamResult {
  snapshot: JunctionSnapshot | null;
  connectionState: ConnectionState;
  errorBanner: string | null;
  liveAuditEvents: LiveAuditItem[];
  reconnect: () => void;
}

export function useJunctionStream(
  junctionId: string | null,
): UseJunctionStreamResult {
  const [snapshot, setSnapshot] = useState<JunctionSnapshot | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>("CONNECTING");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [liveAuditEvents, setLiveAuditEvents] = useState<LiveAuditItem[]>([]);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const errorCountRef = useRef(0);
  const auditUidRef = useRef(0);

  const reconnect = useCallback(() => {
    errorCountRef.current = 0;
    setConnectionState("RECONNECTING");
    setErrorBanner(null);
    setReconnectNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!junctionId) {
      setSnapshot(null);
      setLiveAuditEvents([]);
      setConnectionState("CONNECTING");
      setErrorBanner(null);
      return;
    }

    let cancelled = false;
    let source: EventSource | null = null;
    let closedRetryTimer: ReturnType<typeof setTimeout> | null = null;

    errorCountRef.current = 0;
    setSnapshot(null);
    setConnectionState("CONNECTING");
    setErrorBanner(null);
    setLiveAuditEvents([]);

    const connect = () => {
      if (cancelled) {
        return;
      }

      const streamUrl = apiClient.getJunctionStreamUrl(junctionId);
      source = new EventSource(streamUrl);

      source.onopen = () => {
        if (cancelled) {
          return;
        }
        errorCountRef.current = 0;
        setConnectionState("CONNECTED");
        setErrorBanner(null);
      };

      source.addEventListener("state_snapshot", (rawEvent) => {
        if (cancelled) {
          return;
        }
        try {
          const parsed = JSON.parse(
            (rawEvent as MessageEvent<string>).data,
          ) as Extract<JunctionRealtimeEvent, { type: "state_snapshot" }>;
          errorCountRef.current = 0;
          setSnapshot(parsed.state);
          setConnectionState("CONNECTED");
          setErrorBanner(null);
        } catch {
          setErrorBanner("Received malformed state_snapshot frame from SSE stream.");
        }
      });

      source.addEventListener("audit_event", (rawEvent) => {
        if (cancelled) {
          return;
        }
        try {
          const parsed = JSON.parse(
            (rawEvent as MessageEvent<string>).data,
          ) as Extract<JunctionRealtimeEvent, { type: "audit_event" }>;
          auditUidRef.current += 1;
          const item: LiveAuditItem = {
            uid: auditUidRef.current,
            audit: parsed.audit,
          };
          setLiveAuditEvents((prev) => [item, ...prev].slice(0, 100));
        } catch {
          // Ignore malformed audit event frame without dropping stream.
        }
      });

      source.onerror = () => {
        if (cancelled || !source) {
          return;
        }
        errorCountRef.current += 1;

        if (source.readyState === EventSource.CLOSED || errorCountRef.current >= 2) {
          setConnectionState("OFFLINE");
          setErrorBanner(
            `Backend Offline: SSE stream to ${apiClient.baseUrl} disconnected. Retrying...`,
          );
          if (source.readyState === EventSource.CLOSED && closedRetryTimer === null) {
            source.close();
            closedRetryTimer = setTimeout(() => {
              closedRetryTimer = null;
              connect();
            }, 3000);
          }
          return;
        }

        setConnectionState("RECONNECTING");
        setErrorBanner(
          `SSE connection interrupted for ${junctionId}. Reconnecting...`,
        );
      };
    };

    // Fetch initial snapshot once so HTTP errors (e.g. 404 or offline) surface immediately.
    void apiClient
      .getJunction(junctionId)
      .then((initial) => {
        if (cancelled) {
          return;
        }
        setSnapshot(initial);
        connect();
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setConnectionState("OFFLINE");
        if (error instanceof ApiClientError) {
          setErrorBanner(`API error (${error.status}): ${error.message}`);
        } else {
          setErrorBanner(
            `Backend Offline: unable to reach ${apiClient.baseUrl}.`,
          );
        }
      });

    return () => {
      cancelled = true;
      if (closedRetryTimer !== null) {
        clearTimeout(closedRetryTimer);
      }
      source?.close();
    };
  }, [junctionId, reconnectNonce]);

  return {
    snapshot,
    connectionState,
    errorBanner,
    liveAuditEvents,
    reconnect,
  };
}
