import http from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createBackendRuntime,
  type BackendRuntime,
} from "../src/application/runtime";
import { createPrismaClient } from "../src/persistence/client";
import { JunctionRepository } from "../src/persistence/junctionRepository";
import { createApp } from "../src/transport/app";

const SSE_TEST_IDS = ["junction-sse-a", "junction-sse-b"];

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

describe("SSE stream (/api/junctions/:id/stream)", () => {
  let client: PrismaClient;
  let repository: JunctionRepository;
  let runtime: BackendRuntime;
  let app: Express;
  let server: http.Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    client = await createPrismaClient();
    repository = new JunctionRepository(client);
    await removeJunctions(client, SSE_TEST_IDS);

    runtime = createBackendRuntime({ repository, heartbeat_ms: 40 });
    app = createApp({
      junctions: runtime.junctionService,
      events: runtime.events,
    });

    await request(app)
      .post("/api/junctions")
      .send({ id: "junction-sse-a", name: "SSE Junction A", auto_ack: true })
      .expect(201);

    await request(app)
      .post("/api/junctions")
      .send({ id: "junction-sse-b", name: "SSE Junction B", auto_ack: true })
      .expect(201);

    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    runtime?.events.dispose();
    runtime?.timers.dispose();
    if (server?.listening) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (client !== undefined) {
      await removeJunctions(client, SSE_TEST_IDS);
      await client.$disconnect();
    }
  });

  it("returns 404 when streaming an unknown junction", async () => {
    const response = await request(app).get("/api/junctions/junction-missing/stream");
    expect(response.status).toBe(404);
    expect(response.body.error).toBe("JUNCTION_NOT_FOUND");
  });

  it("delivers initial snapshot, live telemetry updates, heartbeat, and cleans up on disconnect", async () => {
    const stream = await openSseClient(`${baseUrl}/api/junctions/junction-sse-a/stream`);

    try {
      expect(stream.headers["content-type"]).toContain("text/event-stream");
      expect(runtime.events.subscriberCount("junction-sse-a")).toBe(1);

      const initial = await stream.nextEvent(
        (evt) => evt.event === "state_snapshot",
      );
      expect(initial.data.junction_id).toBe("junction-sse-a");
      expect((initial.data.state as { mode: string }).mode).toBe("AUTOMATIC");

      // Event on junction-sse-b must not appear on junction-sse-a stream.
      await request(app)
        .post("/api/telemetry/events")
        .send({
          event_id: "evt-sse-other-1",
          junction_id: "junction-sse-b",
          direction: "EAST",
          vehicle_id: "TR-SSE-B",
          vehicle_type: "TRUCK",
          event_type: "VEHICLE_ARRIVED",
          sequence_no: 1,
          timestamp: new Date().toISOString(),
        })
        .expect(200);

      // Telemetry on junction-sse-a should push state_snapshot + audit_event.
      await request(app)
        .post("/api/telemetry/events")
        .send({
          event_id: "evt-sse-a-1",
          junction_id: "junction-sse-a",
          direction: "NORTH",
          vehicle_id: "FL-SSE-1",
          vehicle_type: "FORKLIFT",
          event_type: "VEHICLE_ARRIVED",
          sequence_no: 1,
          timestamp: new Date().toISOString(),
        })
        .expect(200);

      const updated = await stream.nextEvent(
        (evt) =>
          evt.event === "state_snapshot" &&
          hasDirectionCount(evt.data.state as SnapshotLike, "NORTH", 1),
      );
      expect(updated.data.junction_id).toBe("junction-sse-a");

      const audit = await stream.nextEvent(
        (evt) => evt.event === "audit_event",
      );
      expect(audit.data.junction_id).toBe("junction-sse-a");

      await stream.waitForComment(": keep-alive");
    } finally {
      stream.close();
    }

    await waitForCondition(
      () => runtime.events.subscriberCount("junction-sse-a") === 0,
    );
    expect(runtime.events.subscriberCount("junction-sse-a")).toBe(0);
  });
});

interface SnapshotLike {
  queue_buckets?: Array<{ direction: string; count: number }>;
}

function hasDirectionCount(
  state: SnapshotLike | undefined,
  direction: string,
  expected: number,
): boolean {
  if (!state?.queue_buckets) {
    return false;
  }
  const total = state.queue_buckets
    .filter((bucket) => bucket.direction === direction)
    .reduce((sum, bucket) => sum + bucket.count, 0);
  return total === expected;
}

async function openSseClient(url: string): Promise<{
  headers: http.IncomingHttpHeaders;
  nextEvent: (predicate: (evt: ParsedSseEvent) => boolean) => Promise<ParsedSseEvent>;
  waitForComment: (prefix: string) => Promise<void>;
  close: () => void;
}> {
  return await new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Unexpected SSE status: ${res.statusCode}`));
        return;
      }

      res.setEncoding("utf8");
      let buffer = "";
      const events: ParsedSseEvent[] = [];
      const comments: string[] = [];
      const waiters: Array<() => void> = [];

      const notify = (): void => {
        for (const wake of waiters.splice(0)) {
          wake();
        }
      };

      res.on("data", (chunk: string) => {
        buffer += chunk;
        let separator = buffer.indexOf("\n\n");
        while (separator !== -1) {
          const block = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          parseBlock(block, events, comments);
          separator = buffer.indexOf("\n\n");
        }
        notify();
      });

      const waitNext = (
        check: () => boolean,
        label: string,
      ): Promise<void> =>
        new Promise((resWait, rejWait) => {
          if (check()) {
            resWait();
            return;
          }
          const timeout = setTimeout(() => {
            rejWait(new Error(`Timed out waiting for ${label}`));
          }, 3000);

          const poll = (): void => {
            if (check()) {
              clearTimeout(timeout);
              resWait();
            } else {
              waiters.push(poll);
            }
          };
          waiters.push(poll);
        });

      resolve({
        headers: res.headers,
        async nextEvent(predicate) {
          let match: ParsedSseEvent | undefined;
          await waitNext(() => {
            const idx = events.findIndex(predicate);
            if (idx !== -1) {
              match = events.splice(idx, 1)[0];
              return true;
            }
            return false;
          }, "SSE event");
          return match!;
        },
        async waitForComment(prefix) {
          await waitNext(
            () => comments.some((comment) => comment.startsWith(prefix)),
            `SSE comment ${prefix}`,
          );
        },
        close() {
          req.destroy();
          res.destroy();
        },
      });
    });

    req.on("error", reject);
  });
}

function parseBlock(
  block: string,
  events: ParsedSseEvent[],
  comments: string[],
): void {
  const lines = block.split("\n");
  if (lines.every((line) => line.startsWith(":"))) {
    comments.push(...lines);
    return;
  }

  let event = "message";
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("event:")) {
      event = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trim());
    }
  }

  if (dataLines.length > 0) {
    events.push({
      event,
      data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
    });
  }
}

async function waitForCondition(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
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
