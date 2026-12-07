"use client";

import { useCallback, useEffect, useState } from "react";
import { AuditLogTable } from "@/components/AuditLogTable";
import { ControlPanel } from "@/components/ControlPanel";
import { CreateJunctionForm } from "@/components/CreateJunctionForm";
import { IntersectionCanvas } from "@/components/IntersectionCanvas";
import { JunctionHeader } from "@/components/JunctionHeader";
import { useJunctionStream } from "@/hooks/useJunctionStream";
import { ApiClientError, apiClient } from "@/lib/api";
import type { JunctionSnapshot } from "@/lib/types";

export function OperatorConsole() {
  const [junctions, setJunctions] = useState<JunctionSnapshot[]>([]);
  const [selectedJunctionId, setSelectedJunctionId] = useState<string | null>(null);
  const [loadingJunctions, setLoadingJunctions] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);

  const loadJunctions = useCallback(async () => {
    setLoadingJunctions(true);
    setListError(null);
    try {
      const response = await apiClient.listJunctions();
      setJunctions(response.items);
      setSelectedJunctionId((current) => {
        if (current && response.items.some((j) => j.id === current)) {
          return current;
        }
        return response.items[0]?.id ?? null;
      });
    } catch (error: unknown) {
      if (error instanceof ApiClientError) {
        setListError(`Failed to load junctions (${error.status}): ${error.message}`);
      } else {
        setListError(
          `Backend Offline: unable to reach ${apiClient.baseUrl}.`,
        );
      }
    } finally {
      setLoadingJunctions(false);
    }
  }, []);

  useEffect(() => {
    void loadJunctions();
  }, [loadJunctions]);

  const {
    snapshot,
    connectionState,
    errorBanner: streamError,
    liveAuditEvents,
    reconnect,
  } = useJunctionStream(selectedJunctionId);

  // Keep the selected junction summary aligned with live SSE snapshots.
  useEffect(() => {
    if (!snapshot) {
      return;
    }
    setJunctions((prev) => {
      const exists = prev.some((item) => item.id === snapshot.id);
      if (!exists) {
        return [...prev, snapshot];
      }
      return prev.map((item) => (item.id === snapshot.id ? snapshot : item));
    });
  }, [snapshot]);

  const handleReconnect = useCallback(() => {
    void loadJunctions();
    reconnect();
  }, [loadJunctions, reconnect]);

  const handleJunctionCreated = useCallback((created: JunctionSnapshot) => {
    setJunctions((prev) =>
      prev.some((item) => item.id === created.id) ? prev : [...prev, created],
    );
    setSelectedJunctionId(created.id);
    setShowCreateForm(false);
  }, []);

  const effectiveConnectionState =
    listError !== null && junctions.length === 0 ? "OFFLINE" : connectionState;
  const combinedBanner = listError ?? streamError;
  const streamLoading =
    selectedJunctionId !== null &&
    snapshot === null &&
    connectionState === "CONNECTING";

  return (
    <main className="console-shell">
      <JunctionHeader
        junctions={junctions}
        selectedJunctionId={selectedJunctionId}
        onSelectJunction={setSelectedJunctionId}
        connectionState={effectiveConnectionState}
        errorBanner={combinedBanner}
        onReconnect={handleReconnect}
        loadingJunctions={loadingJunctions}
        showCreateForm={showCreateForm}
        onToggleCreateForm={() => setShowCreateForm((v) => !v)}
      />

      {showCreateForm && (
        <CreateJunctionForm
          onCreated={handleJunctionCreated}
          onCancel={() => setShowCreateForm(false)}
        />
      )}

      <IntersectionCanvas
        snapshot={snapshot}
        loading={loadingJunctions || streamLoading}
      />

      <ControlPanel snapshot={snapshot} />

      <AuditLogTable
        junctionId={selectedJunctionId}
        liveAuditEvents={liveAuditEvents}
      />
    </main>
  );
}
