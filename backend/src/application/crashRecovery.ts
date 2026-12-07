import type {
  AuditEntry,
  ControllerCommandRecord,
  EpochMs,
  JunctionSnapshot,
} from "../domain/types";
import { greenCorridor, validateTransition } from "../domain/safety";
import type { JunctionActor } from "./junctionActor";

export interface CrashRecoveryStore {
  listJunctions(): Promise<JunctionSnapshot[]>;
  listPendingControllerCommands(
    junctionId: string,
  ): Promise<ControllerCommandRecord[]>;
}

export interface CrashRecoveryOptions {
  store: CrashRecoveryStore;
  actor: JunctionActor;
}

export interface CrashRecoveryResult {
  junction_id: string;
  recovered: boolean;
  timed_out_command_ids: string[];
  snapshot: JunctionSnapshot;
}

/**
 * T6.3a Basic Startup Recovery.
 *
 * Runs before HTTP starts listening. Any junction that was mid-transition or
 * had an unacknowledged controller command is forced into a safe `DEGRADED`
 * state with `desired = ALL_RED`; every pending command is marked
 * `TIMED_OUT`, and one `CRASH_RECOVERY` audit entry is appended.
 *
 * The controller is marked `OFFLINE` because its physical state cannot be
 * trusted after an outage. This deliberately forces the full recovery path
 * (`RECOVER_ONLINE` -> `ACK` of ALL_RED -> `RESET_DEGRADED`) and means an
 * operator can never skip straight to `RESET_DEGRADED` after a crash.
 *
 * Remaining-timer re-arming / elapsed-clearance advancement is T6.3b
 * (Roadmap B) and is intentionally not performed here. No GREEN is ever
 * granted during recovery.
 */
export class CrashRecoveryService {
  private readonly store: CrashRecoveryStore;
  private readonly actor: JunctionActor;

  constructor(options: CrashRecoveryOptions) {
    this.store = options.store;
    this.actor = options.actor;
  }

  async run(): Promise<CrashRecoveryResult[]> {
    const junctions = await this.store.listJunctions();
    const results: CrashRecoveryResult[] = [];

    for (const junction of junctions) {
      if (
        junction.transition_state === "IDLE" &&
        junction.pending_command === null
      ) {
        continue;
      }

      let recovered = false;
      const timedOutCommandIds: string[] = [];

      const result = await this.actor.run(junction.id, async (state, now) => {
        // The actor may retry this callback after an optimistic-lock conflict;
        // reset per attempt so the captured result reflects the commit.
        recovered = false;
        timedOutCommandIds.length = 0;

        const pending = await this.store.listPendingControllerCommands(
          junction.id,
        );

        if (state.transition_state === "IDLE" && pending.length === 0) {
          return { nextState: state };
        }

        const nextState = buildRecoveredState(state, now);
        validateTransition(state, nextState);

        const timedOutCommands = pending.map((command) =>
          timeoutCommand(command, now),
        );
        timedOutCommandIds.push(
          ...timedOutCommands.map((command) => command.command_id),
        );
        recovered = true;

        return {
          nextState,
          controllerIntents: timedOutCommands,
          auditEntries: [
            buildAuditEntry(state, nextState, timedOutCommandIds, now),
          ],
        };
      });

      results.push({
        junction_id: junction.id,
        recovered,
        timed_out_command_ids: [...timedOutCommandIds],
        snapshot: result.nextState,
      });
    }

    return results;
  }
}

function buildRecoveredState(
  state: JunctionSnapshot,
  now: EpochMs,
): JunctionSnapshot {
  return {
    ...state,
    mode: "DEGRADED",
    desired_ns_signal: "RED",
    desired_ew_signal: "RED",
    transition_state: "IDLE",
    active_corridor: greenCorridor(state, "actual"),
    target_corridor: null,
    transition_deadline_at: null,
    manual_corridor: null,
    manual_expires_at: null,
    emergency_corridor: null,
    controller_status: "OFFLINE",
    pending_command: null,
    updated_at: now,
  };
}

function timeoutCommand(
  command: ControllerCommandRecord,
  now: EpochMs,
): ControllerCommandRecord {
  return {
    ...command,
    status: "TIMED_OUT",
    responded_at: now,
    response_detail: "Crash recovery: command was PENDING at startup",
  };
}

function buildAuditEntry(
  previous: JunctionSnapshot,
  next: JunctionSnapshot,
  timedOutCommandIds: readonly string[],
  now: EpochMs,
): AuditEntry {
  return {
    event_type: "CRASH_RECOVERY",
    direction: "ALL",
    mode: next.mode,
    actor: "SYSTEM",
    summary: `Crash recovery forced ${previous.id} to DEGRADED with ALL_RED desired signals`,
    metadata: {
      previous_mode: previous.mode,
      previous_transition_state: previous.transition_state,
      previous_active_corridor: previous.active_corridor,
      previous_target_corridor: previous.target_corridor,
      previous_transition_deadline_at: previous.transition_deadline_at,
      previous_desired_ns_signal: previous.desired_ns_signal,
      previous_desired_ew_signal: previous.desired_ew_signal,
      actual_ns_signal: previous.actual_ns_signal,
      actual_ew_signal: previous.actual_ew_signal,
      controller_status: next.controller_status,
      timed_out_command_ids: [...timedOutCommandIds],
    },
    created_at: now,
  };
}
