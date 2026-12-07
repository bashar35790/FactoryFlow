import type {
  AuditEntry,
  EpochMs,
  JunctionSnapshot,
} from "../domain/types";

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

export interface JunctionEventSink {
  emit(event: JunctionRealtimeEvent): void;
}
