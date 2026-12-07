import { describe, expect, it } from "vitest";
import { JunctionActor } from "../src/application/junctionActor";
import type { JunctionSnapshotStore } from "../src/application/junctionActor";
import { JunctionCoordinator } from "../src/application/junctionCoordinator";
import type { JunctionRealtimeEvent } from "../src/application/junctionEvents";
import type { AuditEntry } from "../src/domain/types";
import {
  JunctionNotFoundError,
  OptimisticLockError,
} from "../src/persistence/junctionRepository";
import type { SaveTransitionResultInput } from "../src/persistence/junctionRepository";
import { makeJunctionSnapshot } from "./domainFixtures";

const NOW = 4_000_000;

function makeAudit(createdAt = NOW): AuditEntry {
  return {
    event_type: "MODE_CHANGE",
    direction: "ALL",
    mode: "MANUAL",
    actor: "OPERATOR",
    summary: "Test transition",
    metadata: { test: true },
    created_at: createdAt,
  };
}

interface FakeStore {
  store: JunctionSnapshotStore;
  operations: string[];
  saveCalls: SaveTransitionResultInput[];
  failNextSave(error: Error): void;
  current(): JunctionSnapshotLike;
}

type JunctionSnapshotLike = ReturnType<typeof makeJunctionSnapshot>;

function createFakeStore(initial: JunctionSnapshotLike): FakeStore {
  let current = initial;
  let nextFailure: Error | null = null;
  const operations: string[] = [];
  const saveCalls: SaveTransitionResultInput[] = [];

  return {
    operations,
    saveCalls,
    current: () => current,
    failNextSave(error: Error) {
      nextFailure = error;
    },
    store: {
      async getJunctionSnapshot(junctionId) {
        operations.push("load");
        return current.id === junctionId ? current : null;
      },
      async saveTransitionResult(input) {
        operations.push("save");
        if (nextFailure !== null) {
          const error = nextFailure;
          nextFailure = null;
          throw error;
        }
        saveCalls.push(input);
        current = { ...input.junction, version: input.junction.version + 1 };
        return current;
      },
    },
  };
}

describe("JunctionCoordinator", () => {
  it("runs 20 simultaneous tasks on one junction strictly sequentially", async () => {
    const coordinator = new JunctionCoordinator();
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;

    const tasks = Array.from({ length: 20 }, (_, index) =>
      coordinator.enqueue("junction-a", async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(index);
        await Promise.resolve();
        await Promise.resolve();
        active -= 1;
      }),
    );

    await Promise.all(tasks);

    expect(maxActive).toBe(1);
    expect(order).toEqual(Array.from({ length: 20 }, (_, index) => index));
    expect(coordinator.isActive("junction-a")).toBe(false);
  });

  it("keeps the queue usable after a task rejects", async () => {
    const coordinator = new JunctionCoordinator();

    await expect(
      coordinator.enqueue("junction-a", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    await expect(
      coordinator.enqueue("junction-a", async () => "still-running"),
    ).resolves.toBe("still-running");
  });

  it("runs different junctions independently", async () => {
    const coordinator = new JunctionCoordinator();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    let aFinished = false;
    const taskA = coordinator.enqueue("junction-a", async () => {
      await gateA;
      aFinished = true;
    });

    let bStarted = false;
    const taskB = coordinator.enqueue("junction-b", async () => {
      bStarted = true;
    });

    await taskB;
    expect(bStarted).toBe(true);
    expect(aFinished).toBe(false);

    releaseA();
    await taskA;
    expect(aFinished).toBe(true);
  });

  it("resolves whenIdle only after all queued work completes", async () => {
    const coordinator = new JunctionCoordinator();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    let finished = false;
    const task = coordinator.enqueue("junction-a", async () => {
      await gate;
      finished = true;
    });

    let idle = false;
    const waiting = coordinator.whenIdle("junction-a").then(() => {
      idle = true;
    });

    await Promise.resolve();
    expect(idle).toBe(false);

    release();
    await Promise.all([task, waiting]);
    expect(finished).toBe(true);
    expect(idle).toBe(true);
  });
});

describe("JunctionActor", () => {
  it("loads, applies the domain transition, persists, then emits events", async () => {
    const initial = makeJunctionSnapshot();
    const fake = createFakeStore(initial);
    const events: JunctionRealtimeEvent[] = [];
    const coordinator = new JunctionCoordinator();
    const audit = makeAudit();

    const actor = new JunctionActor({
      coordinator,
      store: fake.store,
      now: () => NOW,
      events: {
        emit(event) {
          events.push(event);
          fake.operations.push(event.type);
        },
      },
    });

    const result = await actor.run(initial.id, (snapshot, now) => {
      fake.operations.push("domain");
      return {
        nextState: {
          ...snapshot,
          mode: "MANUAL" as const,
          manual_corridor: "NORTH_SOUTH" as const,
          manual_expires_at: now + 30_000,
          updated_at: now,
        },
        auditEntries: [audit],
      };
    });

    expect(fake.operations).toEqual([
      "load",
      "domain",
      "save",
      "state_snapshot",
      "audit_event",
    ]);
    expect(result.nextState.mode).toBe("MANUAL");
    expect(result.nextState.version).toBe(initial.version + 1);
    expect(fake.saveCalls).toHaveLength(1);
    expect(fake.saveCalls[0]?.junction.manual_expires_at).toBe(NOW + 30_000);
    expect(fake.saveCalls[0]?.audit_entries).toEqual([audit]);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "state_snapshot",
      junction_id: initial.id,
      emitted_at: NOW,
    });
    expect(events[1]).toMatchObject({
      type: "audit_event",
      junction_id: initial.id,
      audit,
    });
    if (events[0]?.type === "state_snapshot") {
      expect(events[0].state.version).toBe(initial.version + 1);
    }
  });

  it("retries a pure transition after an optimistic-lock conflict", async () => {
    const initial = makeJunctionSnapshot();
    const fake = createFakeStore(initial);
    const events: JunctionRealtimeEvent[] = [];
    const coordinator = new JunctionCoordinator();
    const audit = makeAudit();

    fake.failNextSave(new OptimisticLockError(initial.id, initial.version));

    const actor = new JunctionActor({
      coordinator,
      store: fake.store,
      now: () => NOW,
      events: { emit: (event) => events.push(event) },
    });

    let attempts = 0;
    const result = await actor.run(initial.id, (snapshot, now) => {
      attempts += 1;
      return {
        nextState: { ...snapshot, updated_at: now + attempts },
        auditEntries: [audit],
      };
    });

    expect(attempts).toBe(2);
    expect(fake.saveCalls).toHaveLength(1);
    expect(result.nextState.updated_at).toBe(NOW + 2);
    expect(events.map((event) => event.type)).toEqual([
      "state_snapshot",
      "audit_event",
    ]);
  });

  it("skips persistence and events when the transition is a no-op", async () => {
    const initial = makeJunctionSnapshot();
    const fake = createFakeStore(initial);
    const events: JunctionRealtimeEvent[] = [];
    const actor = new JunctionActor({
      coordinator: new JunctionCoordinator(),
      store: fake.store,
      now: () => NOW,
      events: { emit: (event) => events.push(event) },
    });

    const result = await actor.run(initial.id, (snapshot) => ({
      nextState: snapshot,
    }));

    expect(result.nextState).toBe(initial);
    expect(fake.operations).toEqual(["load"]);
    expect(fake.saveCalls).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("throws JunctionNotFoundError when the junction does not exist", async () => {
    const fake = createFakeStore(makeJunctionSnapshot());
    const actor = new JunctionActor({
      coordinator: new JunctionCoordinator(),
      store: fake.store,
      now: () => NOW,
    });

    await expect(
      actor.run("missing-junction", (snapshot) => ({ nextState: snapshot })),
    ).rejects.toBeInstanceOf(JunctionNotFoundError);
  });

  it("does not let an event-sink failure roll back a committed transition", async () => {
    const initial = makeJunctionSnapshot();
    const fake = createFakeStore(initial);
    const errors: unknown[] = [];
    const actor = new JunctionActor({
      coordinator: new JunctionCoordinator(),
      store: fake.store,
      now: () => NOW,
      events: {
        emit() {
          throw new Error("sse-down");
        },
      },
      onEventError: (error) => errors.push(error),
    });

    const result = await actor.run(initial.id, (snapshot, now) => ({
      nextState: { ...snapshot, updated_at: now },
      auditEntries: [makeAudit(now)],
    }));

    expect(result.nextState.updated_at).toBe(NOW);
    expect(fake.saveCalls).toHaveLength(1);
    expect(errors).toHaveLength(2);
  });
});
