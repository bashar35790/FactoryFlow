import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JunctionSnapshot } from "../src/domain/types";
import { createPrismaClient } from "../src/persistence/client";
import {
  JunctionRepository,
  seedJunctionA,
} from "../src/persistence/junctionRepository";

describe("JunctionRepository persistence", () => {
  let client: PrismaClient;
  let repository: JunctionRepository;

  beforeAll(async () => {
    client = await createPrismaClient();
    repository = new JunctionRepository(client);
  });

  afterAll(async () => {
    await client.$disconnect();
  });

  it("seeds Junction A only when the junctions table is empty", async () => {
    const first = await seedJunctionA(repository);
    expect(first?.id).toBe("junction-a");

    const second = await seedJunctionA(repository);
    expect(second).toBeNull();
  });

  it("restores identical state after closing and reopening the client", async () => {
    const created = await repository.createJunction({
      id: "junction-restart-test",
      name: "Junction Restart Test",
      auto_ack: false,
    });

    expect(created.mode).toBe("AUTOMATIC");
    expect(created.desired_ns_signal).toBe("RED");
    expect(created.desired_ew_signal).toBe("RED");
    expect(created.queue_buckets).toHaveLength(16);

    const now = created.updated_at;
    const pendingCommand = {
      command_id: "cmd-restart-1",
      junction_id: created.id,
      desired_ns_signal: "GREEN" as const,
      desired_ew_signal: "RED" as const,
      reason: "MANUAL_GREEN_REQUEST",
      status: "PENDING" as const,
      issued_at: now,
      ack_deadline_at: now + 3000,
      responded_at: null,
      response_detail: null,
    };

    const updated: JunctionSnapshot = {
      ...created,
      mode: "MANUAL",
      desired_ns_signal: "GREEN",
      actual_ns_signal: "GREEN",
      active_corridor: "NORTH_SOUTH",
      manual_corridor: "NORTH_SOUTH",
      manual_expires_at: now + 30_000,
      queue_buckets: created.queue_buckets.map((bucket) =>
        bucket.direction === "NORTH" && bucket.vehicle_type === "TRUCK"
          ? { ...bucket, count: 2, oldest_arrival_at: now }
          : bucket,
      ),
      pending_command: pendingCommand,
    };

    const saved = await repository.saveTransitionResult({
      junction: updated,
      telemetry_events: [
        {
          event_id: "evt-restart-1",
          junction_id: created.id,
          direction: "NORTH",
          vehicle_id: "TRK-1",
          vehicle_type: "TRUCK",
          event_type: "VEHICLE_ARRIVED",
          sequence_no: 1,
          event_timestamp: now,
          status: "PROCESSED",
          received_at: now,
        },
      ],
      vehicle_sequence_states: [
        {
          junction_id: created.id,
          vehicle_id: "TRK-1",
          last_sequence_no: 1,
          is_in_queue: true,
          current_direction: "NORTH",
          updated_at: now,
        },
      ],
      audit_entries: [
        {
          event_type: "MANUAL_OVERRIDE",
          direction: "NORTH_SOUTH",
          mode: "MANUAL",
          actor: "OPERATOR",
          summary: "Manual green requested for NORTH_SOUTH",
          metadata: { operator_id: "op-1" },
          created_at: now,
        },
      ],
    });

    expect(saved.version).toBe(created.version + 1);
    expect(
      saved.queue_buckets.find(
        (bucket) =>
          bucket.direction === "NORTH" && bucket.vehicle_type === "TRUCK",
      )?.count,
    ).toBe(2);
    expect(saved.pending_command?.command_id).toBe("cmd-restart-1");

    const telemetry = await repository.findTelemetryByEventId("evt-restart-1");
    expect(telemetry?.status).toBe("PROCESSED");
    expect(telemetry?.vehicle_id).toBe("TRK-1");

    const history = await repository.queryAuditHistory(created.id, {
      limit: 10,
    });
    expect(history.total).toBe(1);
    expect(history.items[0]?.metadata).toEqual({ operator_id: "op-1" });

    const filtered = await repository.queryAuditHistory(created.id, {
      event_type: "SIGNAL_TRANSITION",
    });
    expect(filtered.total).toBe(0);

    // Simulate a server restart: close the client, open a fresh one, and read.
    await client.$disconnect();
    const reopened = await createPrismaClient();
    try {
      const reopenedRepository = new JunctionRepository(reopened);
      const snapshot = await reopenedRepository.getJunctionSnapshot(created.id);
      expect(snapshot).toEqual(saved);

      const junctions = await reopenedRepository.listJunctions();
      expect(junctions.map((junction) => junction.id).sort()).toEqual([
        "junction-a",
        "junction-restart-test",
      ]);
    } finally {
      await reopened.$disconnect();
    }
  });
});
