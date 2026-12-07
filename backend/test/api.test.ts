import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createBackendRuntime,
  type BackendRuntime,
} from "../src/application/runtime";
import { createPrismaClient } from "../src/persistence/client";
import { JunctionRepository } from "../src/persistence/junctionRepository";
import { createApp } from "../src/transport/app";

const CREATED_IDS = [
  "junction-api-main",
  "junction-api-raw",
  "junction-api-dup",
  "junction-api-config",
];

describe("REST API", () => {
  let client: PrismaClient;
  let repository: JunctionRepository;
  let runtime: BackendRuntime;
  let app: Express;

  beforeAll(async () => {
    client = await createPrismaClient();
    repository = new JunctionRepository(client);
    await removeJunctions(client, CREATED_IDS);

    runtime = createBackendRuntime({ repository });
    app = createApp({
      junctions: runtime.junctionService,
      events: runtime.events,
    });
  });

  afterAll(async () => {
    runtime.events.dispose();
    runtime.timers.dispose();
    await removeJunctions(client, CREATED_IDS);
    await client.$disconnect();
  });

  async function createJunction(
    id: string,
    overrides: Record<string, unknown> = {},
  ): Promise<void> {
    const response = await request(app)
      .post("/api/junctions")
      .send({ id, name: `Junction ${id}`, ...overrides });

    expect(response.status).toBe(201);
  }

  it("creates, lists, and reads a junction", async () => {
    await createJunction("junction-api-main", {
      location_description: "API test corridor",
      auto_ack: true,
    });

    const list = await request(app).get("/api/junctions");
    expect(list.status).toBe(200);
    expect(
      (list.body as { items: Array<{ id: string }> }).items.map(
        (junction) => junction.id,
      ),
    ).toContain("junction-api-main");

    const single = await request(app).get("/api/junctions/junction-api-main");
    expect(single.status).toBe(200);
    expect(single.body).toMatchObject({
      id: "junction-api-main",
      name: "Junction junction-api-main",
      mode: "AUTOMATIC",
      desired_ns_signal: "RED",
      desired_ew_signal: "RED",
      transition_state: "IDLE",
      controller_status: "ONLINE",
    });

    const missing = await request(app).get("/api/junctions/junction-missing");
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("JUNCTION_NOT_FOUND");
  });

  it("rejects duplicate junction ids and unsafe durations", async () => {
    const duplicate = await request(app)
      .post("/api/junctions")
      .send({ id: "junction-api-main", name: "Duplicate Junction" });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe("JUNCTION_ALREADY_EXISTS");

    const unsafeYellow = await request(app)
      .post("/api/junctions")
      .send({
        id: "junction-api-config",
        name: "Unsafe Yellow",
        yellow_duration_ms: 4_999,
      });
    expect(unsafeYellow.status).toBe(400);

    const unsafeAllRed = await request(app)
      .post("/api/junctions")
      .send({
        id: "junction-api-config",
        name: "Unsafe All Red",
        all_red_duration_ms: 1_999,
      });
    expect(unsafeAllRed.status).toBe(400);

    const rawSignalCreate = await request(app)
      .post("/api/junctions")
      .send({
        id: "junction-api-config",
        name: "Raw Signal",
        desired_ns_signal: "GREEN",
      });
    expect(rawSignalCreate.status).toBe(400);
  });

  it("processes telemetry, deduplicates event ids, and rejects stale sequences", async () => {
    const arrived = await request(app)
      .post("/api/telemetry/events")
      .send({
        event_id: "evt-api-arrival-1",
        junction_id: "junction-api-main",
        direction: "NORTH",
        vehicle_id: "FL-API-1",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      });

    expect(arrived.status).toBe(200);
    expect(arrived.body).toMatchObject({
      status: "PROCESSED",
      duplicate: false,
      event_id: "evt-api-arrival-1",
      junction_id: "junction-api-main",
      queue_counts: { NORTH: 1, SOUTH: 0, EAST: 0, WEST: 0 },
      mode: "AUTOMATIC",
    });

    const duplicate = await request(app)
      .post("/api/telemetry/events")
      .send({
        event_id: "evt-api-arrival-1",
        junction_id: "junction-api-main",
        direction: "NORTH",
        vehicle_id: "FL-API-1",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      });

    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toMatchObject({
      status: "DUPLICATE_IGNORED",
      duplicate: true,
      queue_counts: { NORTH: 1, SOUTH: 0, EAST: 0, WEST: 0 },
    });

    const stale = await request(app)
      .post("/api/telemetry/events")
      .send({
        event_id: "evt-api-arrival-stale",
        junction_id: "junction-api-main",
        direction: "NORTH",
        vehicle_id: "FL-API-1",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      });

    expect(stale.status).toBe(200);
    expect(stale.body.status).toBe("IGNORED_OUT_OF_ORDER");
    expect(stale.body.queue_counts.NORTH).toBe(1);
  });

  it("rejects malformed telemetry and unknown junctions with 404", async () => {
    const malformed = await request(app)
      .post("/api/telemetry/events")
      .send({
        event_id: "evt-api-bad",
        junction_id: "junction-api-main",
        vehicle_id: "FL-API-1",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      });

    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toBe("VALIDATION_ERROR");

    const rawSignal = await request(app)
      .post("/api/telemetry/events")
      .send({
        event_id: "evt-api-raw",
        junction_id: "junction-api-main",
        direction: "NORTH",
        vehicle_id: "FL-API-1",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 2,
        timestamp: new Date().toISOString(),
        desired_ns_signal: "GREEN",
      });

    expect(rawSignal.status).toBe(400);

    const unknown = await request(app)
      .post("/api/telemetry/events")
      .send({
        event_id: "evt-api-unknown",
        junction_id: "junction-does-not-exist",
        direction: "NORTH",
        vehicle_id: "FL-API-9",
        vehicle_type: "FORKLIFT",
        event_type: "VEHICLE_ARRIVED",
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      });

    expect(unknown.status).toBe(404);
  });

  it("accepts safe operator commands and rejects raw signal writes", async () => {
    await createJunction("junction-api-raw");

    const accepted = await request(app)
      .post("/api/junctions/junction-api-raw/commands")
      .send({
        command: "MANUAL_GREEN_REQUEST",
        direction: "EAST",
        operator_id: "op-api",
        reason: "API test",
      });

    expect(accepted.status).toBe(202);
    expect(accepted.body).toMatchObject({
      accepted: true,
      junction_id: "junction-api-raw",
      mode: "MANUAL",
      target_corridor: "EAST_WEST",
    });
    expect(accepted.body.transition_state).not.toBe("IDLE");

    const rawSignal = await request(app)
      .post("/api/junctions/junction-api-raw/commands")
      .send({
        command: "MANUAL_GREEN_REQUEST",
        direction: "WEST",
        desired_ns_signal: "GREEN",
      });
    expect(rawSignal.status).toBe(400);

    const missingDirection = await request(app)
      .post("/api/junctions/junction-api-raw/commands")
      .send({ command: "MANUAL_GREEN_REQUEST" });
    expect(missingDirection.status).toBe(400);

    const unknown = await request(app)
      .post("/api/junctions/junction-missing/commands")
      .send({ command: "RETURN_TO_AUTOMATIC" });
    expect(unknown.status).toBe(404);

    const resetOutsideFault = await request(app)
      .post("/api/junctions/junction-api-raw/commands")
      .send({ command: "RESET_DEGRADED" });
    expect(resetOutsideFault.status).toBe(409);
  });

  it("maps controller actions and rejects ACKs without a pending command", async () => {
    const noPending = await request(app)
      .post("/api/controller/ack")
      .send({ junction_id: "junction-api-main", action: "ACK" });

    expect(noPending.status).toBe(409);
    expect(noPending.body.error).toBe("NO_PENDING_COMMAND");

    const unknown = await request(app)
      .post("/api/controller/ack")
      .send({ junction_id: "junction-missing", action: "ACK" });
    expect(unknown.status).toBe(404);

    const malformed = await request(app)
      .post("/api/controller/ack")
      .send({ junction_id: "junction-api-main", action: "TOGGLE" });
    expect(malformed.status).toBe(400);
  });

  it("returns filterable audit history and validates filters", async () => {
    const history = await request(app)
      .get("/api/junctions/junction-api-main/history")
      .query({ limit: 10 });

    expect(history.status).toBe(200);
    expect(history.body.junction_id).toBe("junction-api-main");
    expect(history.body.total).toBeGreaterThan(0);
    expect(history.body.items).toHaveLength(Math.min(10, history.body.total));

    const filtered = await request(app)
      .get("/api/junctions/junction-api-main/history")
      .query({ event_type: "TELEMETRY_PROCESSED" });
    expect(filtered.status).toBe(200);
    expect(filtered.body.total).toBeGreaterThan(0);
    expect(
      filtered.body.items.every(
        (item: { event_type: string }) =>
          item.event_type === "TELEMETRY_PROCESSED",
      ),
    ).toBe(true);

    const invalidFilter = await request(app)
      .get("/api/junctions/junction-api-main/history")
      .query({ mode: "SLEEPING" });
    expect(invalidFilter.status).toBe(400);

    const invalidLimit = await request(app)
      .get("/api/junctions/junction-api-main/history")
      .query({ limit: 500 });
    expect(invalidLimit.status).toBe(400);

    const missing = await request(app).get(
      "/api/junctions/junction-missing/history",
    );
    expect(missing.status).toBe(404);
  });

  it("keeps junctions isolated from each other", async () => {
    await createJunction("junction-api-dup");

    const first = await request(app)
      .get("/api/junctions/junction-api-main");
    const second = await request(app).get("/api/junctions/junction-api-dup");

    expect(first.body.queue_buckets).not.toEqual(second.body.queue_buckets);
    expect(second.body.queue_buckets).toHaveLength(16);
    expect(second.body.mode).toBe("AUTOMATIC");
  });
});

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
