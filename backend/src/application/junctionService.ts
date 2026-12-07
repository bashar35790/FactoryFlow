import type {
  AuditEntry,
  Corridor,
  Direction,
  EpochMs,
  JunctionSnapshot,
  Mode,
  QueueCounts,
  Signal,
  TelemetryEvent,
  TelemetryEventStatus,
  TransitionState,
  VehicleSequenceState,
} from "../domain/types";
import { DIRECTIONS } from "../domain/types";
import {
  ControllerConflictError,
  onResetDegraded,
} from "../domain/controller";
import {
  ManualOverrideConflictError,
  onManualGreenRequest,
  onManualOverrideExpired,
  onReturnToAutomatic,
} from "../domain/manual";
import {
  onEmergencyArrival,
  onEmergencyCleared,
} from "../domain/emergency";
import { selectNextCorridor } from "../domain/scheduler";
import { greenCorridor } from "../domain/safety";
import {
  onAllRedElapsed,
  onYellowElapsed,
  startCorridorSwitch,
} from "../domain/stateMachine";
import { processTelemetryEvent } from "../domain/telemetry";
import type { TelemetryOutcome } from "../domain/telemetry";
import type { JunctionMutation } from "./junctionActor";
import type { JunctionActor } from "./junctionActor";
import type { ControllerService } from "./controllerService";
import type { TimerManager } from "./timerManager";
import {
  JunctionNotFoundError,
} from "../persistence/junctionRepository";
import type {
  AuditHistoryItem,
  AuditHistoryPage,
  AuditHistoryQuery,
  CreateJunctionInput,
  PersistedTelemetryEvent,
} from "../persistence/junctionRepository";

/** Persistence surface used by the application service (fakeable in tests). */
export interface JunctionServiceStore {
  createJunction(input: CreateJunctionInput): Promise<JunctionSnapshot>;
  getJunctionSnapshot(junctionId: string): Promise<JunctionSnapshot | null>;
  listJunctions(): Promise<JunctionSnapshot[]>;
  queryAuditHistory(
    junctionId: string,
    query?: AuditHistoryQuery,
  ): Promise<AuditHistoryPage>;
  findTelemetryByEventId(eventId: string): Promise<PersistedTelemetryEvent | null>;
  getVehicleSequenceState(
    junctionId: string,
    vehicleId: string,
  ): Promise<VehicleSequenceState | null>;
}

export interface OperatorCommandRequest {
  command: "MANUAL_GREEN_REQUEST" | "RETURN_TO_AUTOMATIC" | "RESET_DEGRADED";
  direction?: Direction;
  operator_id?: string;
  reason?: string;
}

export interface OperatorCommandOutcome {
  accepted: true;
  junction_id: string;
  mode: Mode;
  transition_state: TransitionState;
  target_corridor: Corridor | null;
  manual_expires_at: EpochMs | null;
  snapshot: JunctionSnapshot;
}

export interface TelemetryIngestResult {
  status: TelemetryOutcome;
  duplicate: boolean;
  event_id: string;
  junction_id: string;
  queue_counts: QueueCounts;
  mode: Mode;
}

export interface ControllerActionResult {
  junction_id: string;
  controller_status: JunctionSnapshot["controller_status"];
  mode: Mode;
  desired_signals: { NORTH_SOUTH: Signal; EAST_WEST: Signal };
  actual_signals: { NORTH_SOUTH: Signal; EAST_WEST: Signal };
  command_id: string | null;
  scheduled_deadline_at: EpochMs | null;
}

export interface JunctionServiceOptions {
  store: JunctionServiceStore;
  actor: JunctionActor;
  controller: ControllerService;
  timers: TimerManager;
  onError?: (error: unknown) => void;
}

export class JunctionService {
  private readonly store: JunctionServiceStore;
  private readonly actor: JunctionActor;
  private readonly controller: ControllerService;
  private readonly timers: TimerManager;
  private readonly onError?: (error: unknown) => void;

  constructor(options: JunctionServiceOptions) {
    this.store = options.store;
    this.actor = options.actor;
    this.controller = options.controller;
    this.timers = options.timers;
    this.onError = options.onError;
  }

  listJunctions(): Promise<JunctionSnapshot[]> {
    return this.store.listJunctions();
  }

  getJunction(junctionId: string): Promise<JunctionSnapshot | null> {
    return this.store.getJunctionSnapshot(junctionId);
  }

  async getHistory(
    junctionId: string,
    query: AuditHistoryQuery,
  ): Promise<{ junction_id: string; total: number; items: AuditHistoryItem[] }> {
    const snapshot = await this.store.getJunctionSnapshot(junctionId);
    if (snapshot === null) {
      throw new JunctionNotFoundError(junctionId);
    }

    const page = await this.store.queryAuditHistory(junctionId, query);
    return { junction_id: junctionId, ...page };
  }

  async createJunction(
    input: CreateJunctionInput,
  ): Promise<JunctionSnapshot> {
    const snapshot = await this.store.createJunction(input);
    this.syncTimers(snapshot);
    return snapshot;
  }

  /* ---------------------------------------------------------------------- */
  /* Telemetry                                                              */
  /* ---------------------------------------------------------------------- */

  async ingestTelemetry(event: TelemetryEvent): Promise<TelemetryIngestResult> {
    const result = await this.actor.run(event.junction_id, async (state, now) => {
      const existing = await this.store.findTelemetryByEventId(event.event_id);
      const vehicleState = await this.store.getVehicleSequenceState(
        event.junction_id,
        event.vehicle_id,
      );

      const processed = processTelemetryEvent(
        state,
        event,
        existing !== null,
        vehicleState,
        now,
      );

      const telemetryEvents =
        processed.telemetryStatus === null
          ? []
          : [
              toPersistedEvent(
                event,
                processed.telemetryStatus,
                now,
              ),
            ];

      let mutation: JunctionMutation = {
        nextState: processed.nextState,
        telemetryEvents,
        sequenceStates:
          processed.sequenceState === null ? [] : [processed.sequenceState],
        auditEntries: processed.auditEntries,
        controllerIntents: [],
      };

      if (processed.outcome === "PROCESSED") {
        mutation = applyEmergencyArrivalOrClearance(mutation, event, now);
        mutation = advanceAutomatic(mutation, now);
      }

      return mutation;
    });

    await this.dispatchAndSync(result);
    return {
      status: telemetryOutcome(result),
      duplicate: result.telemetryEvents?.length === 0,
      event_id: event.event_id,
      junction_id: event.junction_id,
      queue_counts: countQueues(result.nextState),
      mode: result.nextState.mode,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Operator commands                                                      */
  /* ---------------------------------------------------------------------- */

  async handleOperatorCommand(
    junctionId: string,
    request: OperatorCommandRequest,
  ): Promise<OperatorCommandOutcome> {
    let result: JunctionMutation;

    try {
      result = await this.actor.run(junctionId, (state, now) => {
        const applied = applyOperatorCommand(state, request, now);
        const scheduled = advanceAutomatic(applied, now);
        return scheduled;
      });
    } catch (error) {
      await this.persistRejectionAudit(junctionId, error);
      throw error;
    }

    await this.dispatchAndSync(result);

    return {
      accepted: true,
      junction_id: junctionId,
      mode: result.nextState.mode,
      transition_state: result.nextState.transition_state,
      target_corridor: result.nextState.target_corridor,
      manual_expires_at: result.nextState.manual_expires_at,
      snapshot: result.nextState,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Controller responses                                                   */
  /* ---------------------------------------------------------------------- */

  async handleControllerAction(
    junctionId: string,
    action: {
      action: "ACK" | "NACK" | "OFFLINE" | "DELAYED_ACK" | "RECOVER_ONLINE";
      command_id?: string | null;
      delay_ms?: number;
      reason?: string | null;
    },
  ): Promise<ControllerActionResult> {
    const outcome = await this.controller.handleAction(junctionId, action);
    const snapshot = await this.store.getJunctionSnapshot(junctionId);

    if (snapshot !== null) {
      this.syncTimers(snapshot);
    }

    const state = snapshot ?? outcome.result?.nextState;

    return {
      junction_id: junctionId,
      controller_status: state?.controller_status ?? "OFFLINE",
      mode: state?.mode ?? "DEGRADED",
      desired_signals: {
        NORTH_SOUTH: state?.desired_ns_signal ?? "RED",
        EAST_WEST: state?.desired_ew_signal ?? "RED",
      },
      actual_signals: {
        NORTH_SOUTH: state?.actual_ns_signal ?? "RED",
        EAST_WEST: state?.actual_ew_signal ?? "RED",
      },
      command_id: outcome.command_id,
      scheduled_deadline_at: outcome.scheduled_deadline_at,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Internals                                                              */
  /* ---------------------------------------------------------------------- */

  private async dispatchAndSync(result: JunctionMutation): Promise<void> {
    const intents = result.controllerIntents ?? [];
    if (intents.length > 0) {
      await this.controller.dispatch(result.nextState, intents);
    }

    const snapshot = await this.store.getJunctionSnapshot(result.nextState.id);
    if (snapshot !== null) {
      this.syncTimers(snapshot);
    }
  }

  /**
   * Arms the non-blocking transition and manual-expiry timers that match the
   * persisted state. Stale timers are cancelled so only one of each kind runs.
   */
  private syncTimers(state: JunctionSnapshot): void {
    this.syncTransitionTimer(state);
    this.syncManualExpiryTimer(state);
  }

  private syncTransitionTimer(state: JunctionSnapshot): void {
    const deadline = state.transition_deadline_at;

    if (
      deadline === null ||
      (state.transition_state !== "YELLOW_CLEARANCE" &&
        state.transition_state !== "ALL_RED_CLEARANCE")
    ) {
      this.timers.cancel(state.id, "TRANSITION");
      return;
    }

    const expected = state.transition_state;

    this.timers.schedule({
      junction_id: state.id,
      kind: "TRANSITION",
      deadline_at: deadline,
      expected_transition_state: expected,
      run: async ({ snapshot, now }) => {
        const transition =
          snapshot.transition_state === "YELLOW_CLEARANCE"
            ? onYellowElapsed(snapshot, now)
            : onAllRedElapsed(snapshot, now);

        const applied = await this.actor.runLocked(state.id, () => transition);
        this.syncTimers(applied.nextState);
        deferDispatch(
          () => this.controller.dispatch(applied.nextState, applied.controllerIntents),
          () => this.resyncTimers(state.id),
          this.onError,
        );
      },
    });
  }

  private syncManualExpiryTimer(state: JunctionSnapshot): void {
    if (state.mode !== "MANUAL" || state.manual_expires_at === null) {
      this.timers.cancel(state.id, "MANUAL_EXPIRY");
      return;
    }

    this.timers.schedule({
      junction_id: state.id,
      kind: "MANUAL_EXPIRY",
      deadline_at: state.manual_expires_at,
      expected_mode: "MANUAL",
      run: async () => {
        const applied = await this.actor.runLocked(state.id, (current, currentNow) =>
          advanceAutomatic(onManualOverrideExpired(current, currentNow), currentNow),
        );

        this.syncTimers(applied.nextState);
        deferDispatch(
          () => this.controller.dispatch(applied.nextState, applied.controllerIntents ?? []),
          () => this.resyncTimers(state.id),
          this.onError,
        );
      },
    });
  }

  private async resyncTimers(junctionId: string): Promise<void> {
    const snapshot = await this.store.getJunctionSnapshot(junctionId);
    if (snapshot !== null) {
      this.syncTimers(snapshot);
    }
  }

  private async persistRejectionAudit(
    junctionId: string,
    error: unknown,
  ): Promise<void> {
    const auditEntry = rejectionAudit(error);
    if (auditEntry === null) {
      return;
    }

    try {
      await this.actor.run(junctionId, (state) => ({
        nextState: state,
        auditEntries: [auditEntry],
      }));
    } catch (persistenceError) {
      this.onError?.(persistenceError);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

function applyOperatorCommand(
  state: JunctionSnapshot,
  request: OperatorCommandRequest,
  now: EpochMs,
): JunctionMutation {
  const context = { operator_id: request.operator_id, reason: request.reason };

  switch (request.command) {
    case "MANUAL_GREEN_REQUEST": {
      if (request.direction === undefined) {
        throw new TypeError("MANUAL_GREEN_REQUEST requires a direction");
      }
      const result = onManualGreenRequest(
        state,
        request.direction,
        now,
        context,
      );
      return {
        nextState: result.nextState,
        controllerIntents: result.controllerIntents,
        auditEntries: result.auditEntries,
      };
    }
    case "RETURN_TO_AUTOMATIC": {
      const result = onReturnToAutomatic(state, now, context);
      return {
        nextState: result.nextState,
        controllerIntents: result.controllerIntents,
        auditEntries: result.auditEntries,
      };
    }
    case "RESET_DEGRADED": {
      const result = onResetDegraded(state, now, context);
      return {
        nextState: result.nextState,
        controllerIntents: result.controllerIntents,
        auditEntries: result.auditEntries,
      };
    }
  }
}

function applyEmergencyArrivalOrClearance(
  mutation: JunctionMutation,
  event: TelemetryEvent,
  now: EpochMs,
): JunctionMutation {
  if (event.vehicle_type !== "EMERGENCY") {
    return mutation;
  }

  const emergency =
    event.event_type === "VEHICLE_ARRIVED"
      ? onEmergencyArrival(mutation.nextState, event.direction, now)
      : onEmergencyCleared(mutation.nextState, event.direction, now);

  return {
    ...mutation,
    nextState: emergency.nextState,
    controllerIntents: [
      ...(mutation.controllerIntents ?? []),
      ...emergency.controllerIntents,
    ],
    auditEntries: [
      ...(mutation.auditEntries ?? []),
      ...emergency.auditEntries,
    ],
  };
}

/**
 * Runs the deterministic scheduler when the junction is safely idle in
 * AUTOMATIC mode. Fault/manual/emergency modes deliberately skip this.
 */
function advanceAutomatic(
  mutation: JunctionMutation,
  now: EpochMs,
): JunctionMutation {
  const state = mutation.nextState;

  if (
    state.mode !== "AUTOMATIC" ||
    state.transition_state !== "IDLE" ||
    state.pending_command !== null
  ) {
    return mutation;
  }

  const decision = selectNextCorridor(state, now);
  const scheduledState = decision.nextState;

  if (decision.selected_corridor === null) {
    return { ...mutation, nextState: scheduledState };
  }

  if (greenCorridor(scheduledState, "actual") === decision.selected_corridor) {
    return { ...mutation, nextState: scheduledState };
  }

  const transition = startCorridorSwitch(
    scheduledState,
    decision.selected_corridor,
    now,
  );

  return {
    nextState: transition.nextState,
    controllerIntents: [
      ...(mutation.controllerIntents ?? []),
      ...transition.controllerIntents,
    ],
    auditEntries: [
      ...(mutation.auditEntries ?? []),
      ...transition.auditEntries,
    ],
    telemetryEvents: mutation.telemetryEvents,
    sequenceStates: mutation.sequenceStates,
  };
}

function telemetryOutcome(result: JunctionMutation): TelemetryOutcome {
  if (result.telemetryEvents === undefined || result.telemetryEvents.length === 0) {
    return "DUPLICATE_IGNORED";
  }

  const status = result.telemetryEvents[0]?.status;
  if (status === "IGNORED_STALE_SEQ") {
    return "IGNORED_OUT_OF_ORDER";
  }

  return "PROCESSED";
}

function toPersistedEvent(
  event: TelemetryEvent,
  status: TelemetryEventStatus,
  now: EpochMs,
): PersistedTelemetryEvent {
  return {
    event_id: event.event_id,
    junction_id: event.junction_id,
    direction: event.direction,
    vehicle_id: event.vehicle_id,
    vehicle_type: event.vehicle_type,
    event_type: event.event_type,
    sequence_no: event.sequence_no,
    event_timestamp: event.timestamp,
    status,
    received_at: now,
  };
}

function countQueues(state: JunctionSnapshot): QueueCounts {
  const counts: QueueCounts = { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 };
  for (const bucket of state.queue_buckets) {
    counts[bucket.direction] += Math.max(0, bucket.count);
  }
  for (const direction of DIRECTIONS) {
    counts[direction] = Math.max(0, counts[direction]);
  }
  return counts;
}

function rejectionAudit(error: unknown): AuditEntry | null {
  if (error instanceof ManualOverrideConflictError) {
    return error.auditEntry;
  }
  if (error instanceof ControllerConflictError) {
    return error.auditEntry;
  }
  return null;
}

/**
 * Escapes the coordinator lock held by a timer callback before re-entering the
 * actor. Calling `actor.run` while inside `TimerManager`'s enqueued task would
 * deadlock the per-junction FIFO queue.
 */
function deferDispatch(
  dispatch: () => Promise<void>,
  after: () => Promise<void>,
  onError?: (error: unknown) => void,
): void {
  globalThis.setTimeout(() => {
    void (async () => {
      try {
        await dispatch();
      } catch (error) {
        onError?.(error);
      } finally {
        try {
          await after();
        } catch (error) {
          onError?.(error);
        }
      }
    })();
  }, 0);
}

