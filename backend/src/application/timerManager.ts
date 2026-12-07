import type {
  EpochMs,
  JunctionSnapshot,
  Mode,
  TransitionState,
} from "../domain/types";
import type { JunctionCoordinator } from "./junctionCoordinator";

export type TimerKind =
  | "TRANSITION"
  | "MANUAL_EXPIRY"
  | "ACK_TIMEOUT"
  | "DELAYED_ACK";

export interface TimerDriver {
  now: () => EpochMs;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface TimerRegistration {
  junction_id: string;
  kind: TimerKind;
  /** In-memory monotonic token; never persisted. */
  timer_token: number;
  deadline_at: EpochMs;
  expected_transition_state: TransitionState | null;
  expected_mode: Mode | null;
}

export interface TimerFireContext {
  registration: TimerRegistration;
  snapshot: JunctionSnapshot;
  now: EpochMs;
}

export interface ScheduleTimerInput {
  junction_id: string;
  kind: TimerKind;
  deadline_at: EpochMs;
  /** If set, the timer is stale unless the loaded state still matches. */
  expected_transition_state?: TransitionState | null;
  /** Optional extra guard (for example MANUAL for the TTL timer). */
  expected_mode?: Mode | null;
  run: (context: TimerFireContext) => void | Promise<void>;
}

export interface TimerManagerOptions {
  coordinator: JunctionCoordinator;
  loadSnapshot: (junctionId: string) => Promise<JunctionSnapshot | null>;
  driver?: Partial<TimerDriver>;
  onError?: (error: unknown, registration: TimerRegistration) => void;
}

interface StoredTimer {
  registration: TimerRegistration;
  run: (context: TimerFireContext) => void | Promise<void>;
  handle: unknown;
}

export class TimerManager {
  private readonly timers = new Map<string, StoredTimer>();
  private readonly coordinator: JunctionCoordinator;
  private readonly loadSnapshot: (
    junctionId: string,
  ) => Promise<JunctionSnapshot | null>;
  private readonly driver: TimerDriver;
  private readonly onError?: (
    error: unknown,
    registration: TimerRegistration,
  ) => void;
  private nextTimerToken = 1;

  constructor(options: TimerManagerOptions) {
    this.coordinator = options.coordinator;
    this.loadSnapshot = options.loadSnapshot;
    this.driver = {
      now: options.driver?.now ?? (() => Date.now()),
      setTimeout:
        options.driver?.setTimeout ??
        ((callback, delayMs) => globalThis.setTimeout(callback, delayMs)),
      clearTimeout:
        options.driver?.clearTimeout ??
        ((handle) =>
          globalThis.clearTimeout(
            handle as ReturnType<typeof globalThis.setTimeout>,
          )),
    };
    this.onError = options.onError;
  }

  schedule(input: ScheduleTimerInput): TimerRegistration {
    const key = timerKey(input.junction_id, input.kind);
    this.cancel(input.junction_id, input.kind);

    const registration: TimerRegistration = {
      junction_id: input.junction_id,
      kind: input.kind,
      timer_token: this.nextTimerToken++,
      deadline_at: input.deadline_at,
      expected_transition_state: input.expected_transition_state ?? null,
      expected_mode: input.expected_mode ?? null,
    };

    const delayMs = Math.max(0, input.deadline_at - this.driver.now());
    const handle = this.driver.setTimeout(() => {
      this.handleTimerFired(key, registration.timer_token);
    }, delayMs);

    this.timers.set(key, {
      registration,
      run: input.run,
      handle,
    });

    return registration;
  }

  cancel(junctionId: string, kind: TimerKind): boolean {
    const key = timerKey(junctionId, kind);
    const stored = this.timers.get(key);
    if (!stored) {
      return false;
    }

    this.driver.clearTimeout(stored.handle);
    this.timers.delete(key);
    return true;
  }

  cancelAll(junctionId: string): number {
    let cancelled = 0;
    for (const [key, stored] of this.timers) {
      if (stored.registration.junction_id !== junctionId) {
        continue;
      }
      this.driver.clearTimeout(stored.handle);
      this.timers.delete(key);
      cancelled += 1;
    }
    return cancelled;
  }

  isScheduled(junctionId: string, kind: TimerKind): boolean {
    return this.timers.has(timerKey(junctionId, kind));
  }

  pendingCount(): number {
    return this.timers.size;
  }

  dispose(): void {
    for (const stored of this.timers.values()) {
      this.driver.clearTimeout(stored.handle);
    }
    this.timers.clear();
  }

  private handleTimerFired(key: string, timerToken: number): void {
    const stored = this.timers.get(key);
    if (!stored || stored.registration.timer_token !== timerToken) {
      return;
    }
    void this.dispatch(key, stored);
  }

  private async dispatch(key: string, stored: StoredTimer): Promise<void> {
    const registration = stored.registration;

    try {
      await this.coordinator.enqueue(registration.junction_id, async () => {
        const current = this.timers.get(key);
        if (
          !current ||
          current.registration.timer_token !== registration.timer_token
        ) {
          return;
        }

        try {
          const snapshot = await this.loadSnapshot(registration.junction_id);
          if (!snapshot) {
            return;
          }
          if (
            this.timers.get(key)?.registration.timer_token !==
            registration.timer_token
          ) {
            return;
          }

          if (
            registration.expected_transition_state !== null &&
            snapshot.transition_state !==
              registration.expected_transition_state
          ) {
            return;
          }

          if (
            registration.expected_mode !== null &&
            snapshot.mode !== registration.expected_mode
          ) {
            return;
          }

          await stored.run({
            registration,
            snapshot,
            now: this.driver.now(),
          });
        } finally {
          this.clearIfCurrent(key, registration.timer_token);
        }
      });
    } catch (error) {
      this.onError?.(error, registration);
    }
  }

  private clearIfCurrent(key: string, timerToken: number): void {
    const stored = this.timers.get(key);
    if (!stored || stored.registration.timer_token !== timerToken) {
      return;
    }
    this.driver.clearTimeout(stored.handle);
    this.timers.delete(key);
  }
}

function timerKey(junctionId: string, kind: TimerKind): string {
  return `${junctionId}\u0000${kind}`;
}
