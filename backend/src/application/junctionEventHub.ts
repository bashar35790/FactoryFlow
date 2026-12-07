import type { ServerResponse } from "node:http";
import type { JunctionSnapshot } from "../domain/types";
import type {
  JunctionEventSink,
  JunctionRealtimeEvent,
} from "./junctionEvents";

export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

interface Subscriber {
  response: ServerResponse;
  unsubscribe: () => void;
}

export interface JunctionEventHubOptions {
  /** Comment-frame interval; 15s in production, shorter in tests. */
  heartbeat_ms?: number;
  onError?: (error: unknown) => void;
}

export class JunctionEventHub implements JunctionEventSink {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly heartbeatMs: number;
  private readonly onError?: (error: unknown) => void;
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(options: JunctionEventHubOptions = {}) {
    this.heartbeatMs = Math.max(1, options.heartbeat_ms ?? DEFAULT_SSE_HEARTBEAT_MS);
    this.onError = options.onError;
  }

  subscribe(
    junctionId: string,
    response: ServerResponse,
    initialSnapshot: JunctionSnapshot,
  ): () => void {
    let active = true;

    const unsubscribe = (): void => {
      if (!active) {
        return;
      }
      active = false;

      const subscribers = this.subscribers.get(junctionId);
      if (subscribers === undefined) {
        return;
      }

      subscribers.delete(subscriber);
      if (subscribers.size === 0) {
        this.subscribers.delete(junctionId);
      }
      if (this.subscribers.size === 0) {
        this.stopHeartbeat();
      }
    };

    const subscriber: Subscriber = { response, unsubscribe };

    let subscribers = this.subscribers.get(junctionId);
    if (subscribers === undefined) {
      subscribers = new Set<Subscriber>();
      this.subscribers.set(junctionId, subscribers);
    }
    subscribers.add(subscriber);

    this.write(
      response,
      formatSseEvent({
        type: "state_snapshot",
        junction_id: initialSnapshot.id,
        state: initialSnapshot,
        emitted_at: initialSnapshot.updated_at,
      }),
    );

    this.startHeartbeat();
    return unsubscribe;
  }

  emit(event: JunctionRealtimeEvent): void {
    const subscribers = this.subscribers.get(event.junction_id);
    if (subscribers === undefined || subscribers.size === 0) {
      return;
    }

    const frame = formatSseEvent(event);

    for (const subscriber of [...subscribers]) {
      this.write(subscriber.response, frame, subscriber.unsubscribe);
    }
  }

  subscriberCount(junctionId: string): number {
    return this.subscribers.get(junctionId)?.size ?? 0;
  }

  totalSubscribers(): number {
    let total = 0;
    for (const subscribers of this.subscribers.values()) {
      total += subscribers.size;
    }
    return total;
  }

  /** Ends every open stream and stops the heartbeat (test/shutdown helper). */
  dispose(): void {
    this.stopHeartbeat();

    for (const subscribers of [...this.subscribers.values()]) {
      for (const subscriber of [...subscribers]) {
        subscriber.unsubscribe();
        try {
          subscriber.response.end();
        } catch {
        }
      }
    }

    this.subscribers.clear();
  }

  private write(
    response: ServerResponse,
    frame: string,
    onFailure?: () => void,
  ): void {
    try {
      if (response.writableEnded || response.destroyed) {
        onFailure?.();
        return;
      }
      response.write(frame);
    } catch (error) {
      onFailure?.();
      this.onError?.(error);
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeat !== null) {
      return;
    }

    this.heartbeat = setInterval(() => {
      for (const subscribers of [...this.subscribers.values()]) {
        for (const subscriber of [...subscribers]) {
          this.write(
            subscriber.response,
            ": keep-alive\n\n",
            subscriber.unsubscribe,
          );
        }
      }
    }, this.heartbeatMs);

    // Never keep the process alive solely for comment frames.
    const timer = this.heartbeat as { unref?: () => void };
    timer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat === null) {
      return;
    }
    clearInterval(this.heartbeat);
    this.heartbeat = null;
  }
}

export function formatSseEvent(event: JunctionRealtimeEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}
