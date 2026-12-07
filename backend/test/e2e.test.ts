import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapBackend, type BootstrappedBackend } from "../src/bootstrap";
import { createPrismaClient } from "../src/persistence/client";

const E2E_JUNCTION_IDS = [
  "junction-e2e-burst",
  "junction-e2e-telem",
  "junction-e2e-fault",
  "junction-e2e-restart",
];

describe("E2E backend concurrency, fault recovery, and restart persistence (T9.1)", () => {
  let cleanupClient: PrismaClient;
  let backend: BootstrappedBackend;

  beforeAll(async () => {
    cleanupClient = await createPrismaClient();
    await removeJunctions(cleanupClient, E2E_JUNCTION_IDS);
    backend = await bootstrapBackend({ seedDefaultJunction: false });
  });

  afterAll(async () => {
    await backend.shutdown();
    await removeJunctions(cleanupClient, E2E_JUNCTION_IDS);
    await cleanupClient.$disconnect();
  });

  it("serializes a 10-request same-junction concurrency burst with zero conflicting greens and consistent queues/audit counts", async () => {
    await request(backend.app)
      .post("/api/junctions")
      .send({
        id: "junction-e2e-burst",
        name: "E2E Burst Junction",
        auto_ack: true,
      })
      .expect(201);

    // Preload 1 vehicle so a concurrent clearance can legitimately decrement it.
    await request(backend.app)
      .post("/api/telemetry/events")
      .send({
        event_id: "evt-burst-preload",
        junction_id: "junction-e2e-burst",
        direction: "NORTH",
        vehicle_id: "FL-PRELOAD",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      })
      .expect(200);

    const nowIso = new Date().toISOString();
    const burstRequests = [
      request(backend.app).post("/api/telemetry/events").send({
        event_id: "evt-burst-1",
        junction_id: "junction-e2e-burst",
        direction: "NORTH",
        vehicle_id: "TR-BURST-1",
        vehicle_type: "TRUCK",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: nowIso,
      }),
      request(backend.app).post("/api/telemetry/events").send({
        event_id: "evt-burst-2",
        junction_id: "junction-e2e-burst",
        direction: "NORTH",
        vehicle_id: "FL-PRELOAD",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_CLEARED",
        sequence_no: 2,
        timestamp: nowIso,
      }),
      request(backend.app).post("/api/telemetry/events").send({
        event_id: "evt-burst-3",
        junction_id: "junction-e2e-burst",
        direction: "EAST",
        vehicle_id: "FL-BURST-E",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: nowIso,
      }),
      request(backend.app).post("/api/telemetry/events").send({
        event_id: "evt-burst-4",
        junction_id: "junction-e2e-burst",
        direction: "SOUTH",
        vehicle_id: "EMP-BURST-S",
        vehicle_type: "EMPLOYEE_VEHICLE",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: nowIso,
      }),
      request(backend.app).post("/api/telemetry/events").send({
        event_id: "evt-burst-5",
        junction_id: "junction-e2e-burst",
        direction: "WEST",
        vehicle_id: "TR-BURST-W",
        vehicle_type: "TRUCK",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: nowIso,
      }),
      request(backend.app).post("/api/telemetry/events").send({
        event_id: "evt-burst-6",
        junction_id: "junction-e2e-burst",
        direction: "EAST",
        vehicle_id: "AMB-BURST-E",
        vehicle_type: "EMERGENCY",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: nowIso,
      }),
      request(backend.app).post("/api/telemetry/events").send({
        event_id: "evt-burst-7",
        junction_id: "junction-e2e-burst",
        direction: "WEST",
        vehicle_id: "NONE-BURST-W",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_CLEARED",
        sequence_no: 1,
        timestamp: nowIso,
      }),
      request(backend.app).post("/api/telemetry/events").send({
        event_id: "evt-burst-8",
        junction_id: "junction-e2e-burst",
        direction: "NORTH",
        vehicle_id: "FL-BURST-N2",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: nowIso,
      }),
      request(backend.app)
        .post("/api/junctions/junction-e2e-burst/commands")
        .send({
          command: "MANUAL_GREEN_REQUEST",
          direction: "SOUTH",
          operator_id: "op-burst-1",
        }),
      request(backend.app)
        .post("/api/junctions/junction-e2e-burst/commands")
        .send({
          command: "MANUAL_GREEN_REQUEST",
          direction: "WEST",
          operator_id: "op-burst-2",
        }),
    ];

    expect(burstRequests).toHaveLength(10);
    const responses = await Promise.all(burstRequests);
    await backend.runtime.coordinator.whenIdle("junction-e2e-burst");

    for (const res of responses) {
      expect([200, 202, 409]).toContain(res.status);
    }

    const snapshot = await request(backend.app)
      .get("/api/junctions/junction-e2e-burst")
      .expect(200);

    // Hard safety invariant: never conflicting GREENs in desired or actual signals.
    expect(
      snapshot.body.desired_ns_signal === "GREEN" &&
        snapshot.body.desired_ew_signal === "GREEN",
    ).toBe(false);
    expect(
      snapshot.body.actual_ns_signal === "GREEN" &&
        snapshot.body.actual_ew_signal === "GREEN",
    ).toBe(false);

    // Exact directional queue counts:
    // NORTH: FL-PRELOAD (+1 -1) + TR-BURST-1 (+1) + FL-BURST-N2 (+1) = 2
    // SOUTH: EMP-BURST-S (+1) = 1
    // EAST:  FL-BURST-E (+1) + AMB-BURST-E (+1) = 2
    // WEST:  TR-BURST-W (+1) + underflow-clamped NONE-BURST-W (0) = 1
    const countsByDirection = sumBucketsByDirection(
      snapshot.body.queue_buckets as Array<{ direction: string; count: number }>,
    );
    expect(countsByDirection).toEqual({
      NORTH: 2,
      SOUTH: 1,
      EAST: 2,
      WEST: 1,
    });

    const history = await request(backend.app)
      .get("/api/junctions/junction-e2e-burst/history")
      .query({ limit: 200 })
      .expect(200);

    expect(history.body.total).toBe(history.body.items.length);
    // At minimum: 1 preload + 8 burst telemetry + 2 manual command outcomes >= 11 audit events.
    expect(history.body.total).toBeGreaterThanOrEqual(11);
    const telemetryAudits = (
      history.body.items as Array<{ event_type: string }>
    ).filter((item) => item.event_type === "TELEMETRY_PROCESSED");
    // 1 preload + 7 valid burst telemetry events (1 was underflow-clamped -> UNDERFLOW_PREVENTED)
    expect(telemetryAudits).toHaveLength(8);
  });

  it("handles parallel duplicate event_ids and out-of-order sequences safely over HTTP", async () => {
    await request(backend.app)
      .post("/api/junctions")
      .send({
        id: "junction-e2e-telem",
        name: "E2E Telemetry Junction",
        auto_ack: true,
      })
      .expect(201);

    const payload = {
      event_id: "evt-e2e-dup-1",
      junction_id: "junction-e2e-telem",
      direction: "NORTH",
      vehicle_id: "TR-DUP-1",
      vehicle_type: "TRUCK",
      event_type: "VEHICLE_ARRIVED",
      sequence_no: 10,
      timestamp: new Date().toISOString(),
    };

    const dupBurst = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(backend.app).post("/api/telemetry/events").send(payload),
      ),
    );

    for (const res of dupBurst) {
      expect(res.status).toBe(200);
    }

    const processedCount = dupBurst.filter(
      (res) => res.body.status === "PROCESSED",
    ).length;
    const duplicateCount = dupBurst.filter(
      (res) => res.body.status === "DUPLICATE_IGNORED",
    ).length;
    expect(processedCount).toBe(1);
    expect(duplicateCount).toBe(4);

    // Clear with seq 11, then send stale out-of-order seq 9.
    const cleared = await request(backend.app)
      .post("/api/telemetry/events")
      .send({
        ...payload,
        event_id: "evt-e2e-clear-11",
        event_type: "VEHICLE_CLEARED",
        sequence_no: 11,
      })
      .expect(200);
    expect(cleared.body.queue_counts.NORTH).toBe(0);

    const stale = await request(backend.app)
      .post("/api/telemetry/events")
      .send({
        ...payload,
        event_id: "evt-e2e-stale-9",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 9,
      })
      .expect(200);
    expect(stale.body.status).toBe("IGNORED_OUT_OF_ORDER");
    expect(stale.body.queue_counts.NORTH).toBe(0);

    const history = await request(backend.app)
      .get("/api/junctions/junction-e2e-telem/history")
      .query({ limit: 50 })
      .expect(200);
    const eventTypes = (
      history.body.items as Array<{ event_type: string }>
    ).map((item) => item.event_type);
    expect(eventTypes.filter((t) => t === "DUPLICATE_EVENT")).toHaveLength(4);
    expect(eventTypes).toContain("IGNORED_STALE_SEQ");
  });

  it("enforces fault recovery path NACK -> DEGRADED -> RECOVER_ONLINE -> ACK -> RESET_DEGRADED and 409 on skipped steps", async () => {
    await request(backend.app)
      .post("/api/junctions")
      .send({
        id: "junction-e2e-fault",
        name: "E2E Fault Junction",
        auto_ack: false,
      })
      .expect(201);

    await request(backend.app)
      .post("/api/junctions/junction-e2e-fault/commands")
      .send({
        command: "MANUAL_GREEN_REQUEST",
        direction: "EAST",
        operator_id: "op-fault",
      })
      .expect(202);

    const nack = await request(backend.app)
      .post("/api/controller/ack")
      .send({
        junction_id: "junction-e2e-fault",
        action: "NACK",
        reason: "Relay fault",
      })
      .expect(200);
    expect(nack.body.controller_status).toBe("NACK_ERROR");
    expect(nack.body.mode).toBe("DEGRADED");
    expect(nack.body.desired_signals).toEqual({
      NORTH_SOUTH: "RED",
      EAST_WEST: "RED",
    });

    // Skipping RECOVER_ONLINE must be rejected with 409.
    const skipRecover = await request(backend.app)
      .post("/api/junctions/junction-e2e-fault/commands")
      .send({ command: "RESET_DEGRADED", operator_id: "op-fault" })
      .expect(409);
    expect(skipRecover.body.error).toBe("CONTROLLER_NOT_ONLINE");

    const recover = await request(backend.app)
      .post("/api/controller/ack")
      .send({
        junction_id: "junction-e2e-fault",
        action: "RECOVER_ONLINE",
      })
      .expect(200);
    expect(recover.body.controller_status).toBe("ONLINE");
    expect(recover.body.mode).toBe("DEGRADED");

    // Skipping ACK of the pending ALL_RED recovery command must be rejected with 409.
    const skipAck = await request(backend.app)
      .post("/api/junctions/junction-e2e-fault/commands")
      .send({ command: "RESET_DEGRADED", operator_id: "op-fault" })
      .expect(409);
    expect(skipAck.body.error).toBe("PENDING_ACK_REQUIRED");

    const ackAllRed = await request(backend.app)
      .post("/api/controller/ack")
      .send({
        junction_id: "junction-e2e-fault",
        action: "ACK",
      })
      .expect(200);
    expect(ackAllRed.body.actual_signals).toEqual({
      NORTH_SOUTH: "RED",
      EAST_WEST: "RED",
    });

    const reset = await request(backend.app)
      .post("/api/junctions/junction-e2e-fault/commands")
      .send({ command: "RESET_DEGRADED", operator_id: "op-fault" })
      .expect(202);
    expect(reset.body.mode).toBe("AUTOMATIC");
  });

  it("persists queues, signals, and audit logs across restart and safely reconciles mid-transition state via real startup path", async () => {
    await request(backend.app)
      .post("/api/junctions")
      .send({
        id: "junction-e2e-restart",
        name: "E2E Restart Junction",
        auto_ack: false,
      })
      .expect(201);

    await request(backend.app)
      .post("/api/telemetry/events")
      .send({
        event_id: "evt-restart-truck-1",
        junction_id: "junction-e2e-restart",
        direction: "NORTH",
        vehicle_id: "TR-RESTART-1",
        vehicle_type: "TRUCK",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      })
      .expect(200);

    // Conflicting manual request during active transition must be rejected with 409.
    await request(backend.app)
      .post("/api/junctions/junction-e2e-restart/commands")
      .send({
        command: "MANUAL_GREEN_REQUEST",
        direction: "EAST",
        operator_id: "op-restart",
      })
      .expect(409);

    const beforeRestart = await request(backend.app)
      .get("/api/junctions/junction-e2e-restart")
      .expect(200);
    expect(beforeRestart.body.transition_state).not.toBe("IDLE");
    expect(beforeRestart.body.pending_command).not.toBeNull();
    const pendingCommandId = beforeRestart.body.pending_command.command_id as string;

    // Simulate process stop and clean startup via bootstrapBackend().
    await backend.shutdown();
    backend = await bootstrapBackend({ seedDefaultJunction: false });

    const recoveredEntry = backend.recoveryResults.find(
      (entry) => entry.junction_id === "junction-e2e-restart",
    );
    expect(recoveredEntry).toMatchObject({
      junction_id: "junction-e2e-restart",
      recovered: true,
      timed_out_command_ids: [pendingCommandId],
    });

    const afterRestart = await request(backend.app)
      .get("/api/junctions/junction-e2e-restart")
      .expect(200);

    expect(afterRestart.body).toMatchObject({
      id: "junction-e2e-restart",
      mode: "DEGRADED",
      transition_state: "IDLE",
      desired_ns_signal: "RED",
      desired_ew_signal: "RED",
      controller_status: "OFFLINE",
      pending_command: null,
    });

    const counts = sumBucketsByDirection(
      afterRestart.body.queue_buckets as Array<{ direction: string; count: number }>,
    );
    expect(counts.NORTH).toBe(1);

    const history = await request(backend.app)
      .get("/api/junctions/junction-e2e-restart/history")
      .query({ event_type: "CRASH_RECOVERY" })
      .expect(200);
    expect(history.body.total).toBe(1);
    expect(history.body.items[0]).toMatchObject({
      actor: "SYSTEM",
      mode: "DEGRADED",
    });

    const timedOutCmd = await backend.repository.getControllerCommand(pendingCommandId);
    expect(timedOutCmd?.status).toBe("TIMED_OUT");
  });
});

function sumBucketsByDirection(
  buckets: Array<{ direction: string; count: number }>,
): Record<string, number> {
  const counts: Record<string, number> = {
    NORTH: 0,
    SOUTH: 0,
    EAST: 0,
    WEST: 0,
  };
  for (const bucket of buckets) {
    counts[bucket.direction] = (counts[bucket.direction] ?? 0) + bucket.count;
  }
  return counts;
}

async function removeJunctions(
  client: PrismaClient,
  ids: string[],
): Promise<void> {
  for (const id of ids) {
    await client.auditLog.deleteMany({ where: { junction_id: id } });
    await client.controllerCommand.deleteMany({ where: { junction_id: id } });
    await client.telemetryEvent.deleteMany({ where: { junction_id: id } });
    await client.vehicleSequenceState.deleteMany({ where: { junction_id: id } });
    await client.queueBucket.deleteMany({ where: { junction_id: id } });
    await client.junction.delete({ where: { id } }).catch(() => undefined);
  }
}
