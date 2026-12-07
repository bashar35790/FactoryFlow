import type {
  ControllerAction,
  ControllerCommandRecord,
  EpochMs,
  JunctionSnapshot,
} from "../domain/types";
import {
  ControllerConflictError,
  onControllerAck,
  onControllerNack,
  onControllerOffline,
  onControllerTimeout,
  onRecoverOnline,
  resolvePendingCommand,
} from "../domain/controller";
import type { ControllerResult } from "../domain/controller";
import type { ControllerPort } from "../controller/controllerPort";
import { SimulatedControllerPort } from "../controller/controllerPort";
import type { JunctionActor } from "./junctionActor";
import type { TimerManager } from "./timerManager";

export interface ControllerActionRequest {
  action: ControllerAction;
  command_id?: string | null;
  delay_ms?: number;
  reason?: string | null;
}

export type LateControllerAction = ControllerAction | "ACK_TIMEOUT";

export interface LateControllerResponse {
  junction_id: string;
  action: LateControllerAction;
  command_id: string | null;
  reason: string;
  error: ControllerConflictError;
}

export interface ControllerActionOutcome {
  status: "APPLIED" | "SCHEDULED";
  command_id: string | null;
  scheduled_deadline_at: EpochMs | null;
  result: ControllerResult | null;
}

export interface ControllerServiceOptions {
  actor: JunctionActor;
  timers: TimerManager;
  controller?: ControllerPort;
  now?: () => EpochMs;
  onLateResponse?: (info: LateControllerResponse) => void;
}

export class ControllerService {
  private readonly actor: JunctionActor;
  private readonly timers: TimerManager;
  private readonly controller: ControllerPort;
  private readonly now: () => EpochMs;
  private readonly onLateResponse?: (info: LateControllerResponse) => void;

  constructor(options: ControllerServiceOptions) {
    this.actor = options.actor;
    this.timers = options.timers;
    this.controller = options.controller ?? new SimulatedControllerPort();
    this.now = options.now ?? (() => Date.now());
    this.onLateResponse = options.onLateResponse;
  }

  async handleAction(
    junctionId: string,
    request: ControllerActionRequest,
  ): Promise<ControllerActionOutcome> {
    if (request.action === "DELAYED_ACK") {
      return this.scheduleDelayedAck(junctionId, request);
    }

    let result: ControllerResult;
    try {
      result = await this.actor.run(junctionId, (state, now) =>
        this.applyAction(state, request, now),
      );
    } catch (error) {
      await this.handleDomainError(
        junctionId,
        request.action,
        request.command_id ?? null,
        error,
        false,
      );
      throw error;
    }

    this.syncTimers(result);
    result = await this.autoAckIfNeeded(junctionId, result, false);

    return {
      status: "APPLIED",
      command_id: request.command_id ?? null,
      scheduled_deadline_at: null,
      result,
    };
  }

  /** Called after a transition has committed one or more controller intents. */
  async dispatch(
    state: JunctionSnapshot,
    commands: readonly ControllerCommandRecord[],
  ): Promise<void> {
    for (const command of commands) {
      if (command.status !== "PENDING" || command.junction_id !== state.id) {
        continue;
      }

      this.scheduleAckTimeout(command);

      const response = this.controller.dispatch(command, state.auto_ack);
      if (response === null) {
        continue;
      }

      await this.handleAction(state.id, {
        action: response.action,
        command_id: response.command_id,
        reason: response.reason,
      });
    }
  }

  private applyAction(
    state: JunctionSnapshot,
    request: ControllerActionRequest,
    now: EpochMs,
  ): ControllerResult {
    switch (request.action) {
      case "ACK":
        return onControllerAck(state, request.command_id, now, {
          reason: request.reason,
        });
      case "NACK":
        return onControllerNack(state, request.command_id, now, {
          reason: request.reason,
        });
      case "OFFLINE":
        return onControllerOffline(state, request.command_id, now, {
          reason: request.reason,
        });
      case "RECOVER_ONLINE":
        return onRecoverOnline(state, now, { reason: request.reason });
      case "DELAYED_ACK":
        throw new Error("DELAYED_ACK must be scheduled, not applied");
    }
  }

  private async scheduleDelayedAck(
    junctionId: string,
    request: ControllerActionRequest,
  ): Promise<ControllerActionOutcome> {
    const delayMs = request.delay_ms ?? 0;
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30_000) {
      throw new RangeError("delay_ms must be an integer between 0 and 30000");
    }

    const read = await this.actor.run(junctionId, (state) => ({
      nextState: state,
    }));
    const target = resolvePendingCommand(
      read.nextState,
      request.command_id ?? null,
      "DELAYED_ACK",
      this.now(),
    );

    const deadlineAt = this.now() + delayMs;

    if (!this.timers.isScheduled(junctionId, "ACK_TIMEOUT")) {
      this.scheduleAckTimeout(target);
    }

    this.timers.schedule({
      junction_id: junctionId,
      kind: "DELAYED_ACK",
      deadline_at: deadlineAt,
      run: async () => {
        try {
          const result = await this.actor.runLocked(junctionId, (state, now) =>
            onControllerAck(state, target.command_id, now, {
              reason: request.reason ?? "delayed_ack",
            }),
          );
          this.syncTimers(result);
        } catch (error) {
          await this.handleDomainError(
            junctionId,
            "ACK",
            target.command_id,
            error,
            true,
          );
        }
      },
    });

    return {
      status: "SCHEDULED",
      command_id: target.command_id,
      scheduled_deadline_at: deadlineAt,
      result: null,
    };
  }

  private scheduleAckTimeout(command: ControllerCommandRecord): void {
    this.timers.schedule({
      junction_id: command.junction_id,
      kind: "ACK_TIMEOUT",
      deadline_at: command.ack_deadline_at,
      run: async () => {
        try {
          const result = await this.actor.runLocked(
            command.junction_id,
            (state, now) =>
              onControllerTimeout(state, command.command_id, now),
          );
          this.syncTimers(result);
          await this.autoAckIfNeeded(command.junction_id, result, true);
        } catch (error) {
          await this.handleDomainError(
            command.junction_id,
            "ACK_TIMEOUT",
            command.command_id,
            error,
            true,
          );
        }
      },
    });
  }

  private syncTimers(result: ControllerResult): void {
    const junctionId = result.nextState.id;

    // A scheduled DELAYED_ACK is intentionally left armed: if the ACK timeout
    // wins the race the late ACK still fires and is rejected + audited.
    this.timers.cancel(junctionId, "ACK_TIMEOUT");

    const pending = result.nextState.pending_command;
    if (pending !== null && pending.status === "PENDING") {
      this.scheduleAckTimeout(pending);
    }
  }

  private async autoAckIfNeeded(
    junctionId: string,
    result: ControllerResult,
    locked: boolean,
  ): Promise<ControllerResult> {
    const state = result.nextState;
    const pending = state.pending_command;
    if (!state.auto_ack || pending === null) {
      return result;
    }

    const response = this.controller.dispatch(pending, true);
    if (response === null) {
      return result;
    }

    const apply = (snapshot: JunctionSnapshot, now: EpochMs) =>
      onControllerAck(snapshot, response.command_id, now, {
        reason: response.reason,
      });

    const acked = locked
      ? await this.actor.runLocked(junctionId, apply)
      : await this.actor.run(junctionId, apply);
    this.syncTimers(acked);
    return acked;
  }

  private async handleDomainError(
    junctionId: string,
    action: LateControllerAction,
    commandId: string | null,
    error: unknown,
    locked: boolean,
  ): Promise<void> {
    if (!(error instanceof ControllerConflictError)) {
      return;
    }

    this.onLateResponse?.({
      junction_id: junctionId,
      action,
      command_id: commandId,
      reason: error.code,
      error,
    });

    const apply = (state: JunctionSnapshot) => ({
      nextState: state,
      auditEntries: [error.auditEntry],
    });

    try {
      if (locked) {
        await this.actor.runLocked(junctionId, apply);
      } else {
        await this.actor.run(junctionId, apply);
      }
    } catch {
    }
  }
}
