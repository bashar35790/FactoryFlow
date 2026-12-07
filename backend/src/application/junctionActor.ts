import type {
  AuditEntry,
  ControllerCommandRecord,
  EpochMs,
  JunctionSnapshot,
  VehicleSequenceState,
} from "../domain/types";
import {
  JunctionNotFoundError,
  OptimisticLockError,
} from "../persistence/junctionRepository";
import type {
  PersistedTelemetryEvent,
  SaveTransitionResultInput,
} from "../persistence/junctionRepository";
import type { JunctionCoordinator } from "./junctionCoordinator";
import type {
  JunctionEventSink,
  JunctionRealtimeEvent,
} from "./junctionEvents";

/** Pure result returned by a domain transition executed inside the actor. */
export interface JunctionMutation {
  nextState: JunctionSnapshot;
  controllerIntents?: ControllerCommandRecord[];
  telemetryEvents?: PersistedTelemetryEvent[];
  sequenceStates?: VehicleSequenceState[];
  auditEntries?: AuditEntry[];
}

/** Minimal persistence surface needed by the actor (fakeable in unit tests). */
export interface JunctionSnapshotStore {
  getJunctionSnapshot(junctionId: string): Promise<JunctionSnapshot | null>;
  saveTransitionResult(input: SaveTransitionResultInput): Promise<JunctionSnapshot>;
}

export interface JunctionActorOptions {
  coordinator: JunctionCoordinator;
  store: JunctionSnapshotStore;
  /** Injected clock; defaults to Date.now outside the pure domain layer. */
  now?: () => EpochMs;
  events?: JunctionEventSink;
  onEventError?: (error: unknown, event: JunctionRealtimeEvent) => void;
  /** Additional attempts after the first optimistic-lock failure. */
  maxOptimisticRetries?: number;
}

export class JunctionActor {
  private readonly coordinator: JunctionCoordinator;
  private readonly store: JunctionSnapshotStore;
  private readonly now: () => EpochMs;
  private readonly events?: JunctionEventSink;
  private readonly onEventError?: (
    error: unknown,
    event: JunctionRealtimeEvent,
  ) => void;
  private readonly maxOptimisticRetries: number;

  constructor(options: JunctionActorOptions) {
    this.coordinator = options.coordinator;
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    this.events = options.events;
    this.onEventError = options.onEventError;
    this.maxOptimisticRetries = Math.max(
      0,
      options.maxOptimisticRetries ?? 2,
    );
  }

  run<T extends JunctionMutation>(
    junctionId: string,
    apply: (
      snapshot: JunctionSnapshot,
      now: EpochMs,
    ) => T | Promise<T>,
  ): Promise<T> {
    return this.coordinator.enqueue(junctionId, () =>
      this.execute(junctionId, apply),
    );
  }
  runLocked<T extends JunctionMutation>(
    junctionId: string,
    apply: (
      snapshot: JunctionSnapshot,
      now: EpochMs,
    ) => T | Promise<T>,
  ): Promise<T> {
    return this.execute(junctionId, apply);
  }

  private async execute<T extends JunctionMutation>(
    junctionId: string,
    apply: (
      snapshot: JunctionSnapshot,
      now: EpochMs,
    ) => T | Promise<T>,
  ): Promise<T> {
    const maxAttempts = this.maxOptimisticRetries + 1;

    for (let attempt = 1; ; attempt += 1) {
      const snapshot = await this.store.getJunctionSnapshot(junctionId);
      if (snapshot === null) {
        throw new JunctionNotFoundError(junctionId);
      }

      const result = await apply(snapshot, this.now());

      if (!hasPersistedData(snapshot, result)) {
        return result;
      }

      try {
        const persisted = await this.store.saveTransitionResult({
          junction: result.nextState,
          controller_commands: result.controllerIntents,
          telemetry_events: result.telemetryEvents,
          vehicle_sequence_states: result.sequenceStates,
          audit_entries: result.auditEntries,
        });

        this.emitCommitted(persisted, result.auditEntries ?? []);
        return { ...result, nextState: persisted };
      } catch (error) {
        if (
          error instanceof OptimisticLockError &&
          attempt < maxAttempts
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  private emitCommitted(
    state: JunctionSnapshot,
    auditEntries: readonly AuditEntry[],
  ): void {
    if (!this.events) {
      return;
    }

    const emittedAt = state.updated_at;

    this.emitEvent({
      type: "state_snapshot",
      junction_id: state.id,
      state,
      emitted_at: emittedAt,
    });

    for (const audit of auditEntries) {
      this.emitEvent({
        type: "audit_event",
        junction_id: state.id,
        audit,
        emitted_at: emittedAt,
      });
    }
  }

  private emitEvent(event: JunctionRealtimeEvent): void {
    try {
      this.events?.emit(event);
    } catch (error) {
      this.onEventError?.(error, event);
    }
  }
}

function hasPersistedData(
  snapshot: JunctionSnapshot,
  result: JunctionMutation,
): boolean {
  return (
    result.nextState !== snapshot ||
    (result.controllerIntents?.length ?? 0) > 0 ||
    (result.telemetryEvents?.length ?? 0) > 0 ||
    (result.sequenceStates?.length ?? 0) > 0 ||
    (result.auditEntries?.length ?? 0) > 0
  );
}
