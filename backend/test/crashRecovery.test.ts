import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CrashRecoveryService } from "../src/application/crashRecovery";
import { JunctionActor } from "../src/application/junctionActor";
import { JunctionCoordinator } from "../src/application/junctionCoordinator";
import type {
  ControllerCommandRecord,
  JunctionSnapshot,
} from "../src/domain/types";
import { createPrismaClient } from "../src/persistence/client";
import { JunctionRepository } from "../src/persistence/junctionRepository";

const NOW = 8_000_000;

function makeCommand(
  junctionId: string,
  commandId: string,
  overrides: Partial<ControllerCommandRecord> = {},
): ControllerCommandRecord {
  return {
    command_id: commandId,
    junction_id: junctionId,
    desired_ns_signal: "YELLOW",
    desired_ew_signal: "RED",
    reason: "YELLOW_CLEARANCE",
    status: "PENDING",
    issued_at: NOW - 1_000,
    ack_deadline_at: NOW + 2_000,
    responded_at: null,
    response_detail: null,
    ...overrides,
  };
}

describe("CrashRecoveryService", () => {
  let client: PrismaClient;
  let repository: JunctionRepository;
  const createdIds: string[] = [];

  beforeAll(async () => {
    client = await createPrismaClient();
    repository = new JunctionRepository(client);
  });

  afterAll(async () => {
    for (const id of createdIds) {
      await client.auditLog.deleteMany({ where: { junction_id: id } });
      await client.controllerCommand.deleteMany({ where: { junction_id: id } });
      await client.junction.delete({ where: { id } }).catch(() => undefined);
    }
    await client.$disconnect();
  });

  function makeService(): CrashRecoveryService {
    const coordinator = new JunctionCoordinator();
    const actor = new JunctionActor({
      coordinator,
      store: repository,
      now: () => NOW,
    });
    return new CrashRecoveryService({ store: repository, actor });
  }

  it("recovers a mid-YELLOW junction with a PENDING command", async () => {
    const id = "junction-crash-yellow";
    createdIds.push(id);

    const created = await repository.createJunction({
      id,
      name: "Junction Crash Yellow",
      auto_ack: false,
    });

    const command = makeCommand(id, "cmd-crash-yellow");
    const midYellow: JunctionSnapshot = {
      ...created,
      transition_state: "YELLOW_CLEARANCE",
      active_corridor: "NORTH_SOUTH",
      target_corridor: "EAST_WEST",
      desired_ns_signal: "YELLOW",
      desired_ew_signal: "RED",
      actual_ns_signal: "GREEN",
      actual_ew_signal: "RED",
      transition_deadline_at: created.updated_at + 5_000,
      pending_command: command,
    };

    await repository.saveTransitionResult({
      junction: midYellow,
      controller_commands: [command],
    });

    const results = await makeService().run();
    const result = results.find((entry) => entry.junction_id === id);

    expect(result?.recovered).toBe(true);
    expect(result?.timed_out_command_ids).toEqual([command.command_id]);

    const snapshot = await repository.getJunctionSnapshot(id);
    expect(snapshot).toMatchObject({
      mode: "DEGRADED",
      desired_ns_signal: "RED",
      desired_ew_signal: "RED",
      transition_state: "IDLE",
      target_corridor: null,
      transition_deadline_at: null,
      manual_corridor: null,
      manual_expires_at: null,
      emergency_corridor: null,
      controller_status: "OFFLINE",
      pending_command: null,
    });
    // Recovery never fabricates a GREEN grant or invents a physical state:
    // the actual signals stay exactly as reported before the crash.
    expect(snapshot?.actual_ns_signal).toBe("GREEN");
    expect(snapshot?.actual_ew_signal).toBe("RED");

    const timedOut = await repository.getControllerCommand(command.command_id);
    expect(timedOut).toMatchObject({
      status: "TIMED_OUT",
      responded_at: NOW,
    });
    expect(timedOut?.response_detail).toContain("Crash recovery");

    const history = await repository.queryAuditHistory(id, {
      event_type: "CRASH_RECOVERY",
    });
    expect(history.total).toBe(1);
    expect(history.items[0]).toMatchObject({
      actor: "SYSTEM",
      mode: "DEGRADED",
      direction: "ALL",
    });
    expect(history.items[0]?.metadata).toMatchObject({
      previous_transition_state: "YELLOW_CLEARANCE",
      previous_target_corridor: "EAST_WEST",
      controller_status: "OFFLINE",
      timed_out_command_ids: [command.command_id],
    });

    // A second recovery pass is idempotent.
    const second = await makeService().run();
    expect(second.some((entry) => entry.junction_id === id)).toBe(false);
    const historyAfter = await repository.queryAuditHistory(id, {
      event_type: "CRASH_RECOVERY",
    });
    expect(historyAfter.total).toBe(1);
  });

  it("leaves a healthy IDLE junction untouched", async () => {
    const id = "junction-crash-healthy";
    createdIds.push(id);

    await repository.createJunction({
      id,
      name: "Junction Crash Healthy",
    });

    const results = await makeService().run();
    expect(results.some((entry) => entry.junction_id === id)).toBe(false);

    const snapshot = await repository.getJunctionSnapshot(id);
    expect(snapshot).toMatchObject({
      mode: "AUTOMATIC",
      desired_ns_signal: "RED",
      desired_ew_signal: "RED",
      transition_state: "IDLE",
      controller_status: "ONLINE",
      pending_command: null,
    });
  });

  it("times out every PENDING command on an IDLE junction", async () => {
    const id = "junction-crash-multi";
    createdIds.push(id);

    const created = await repository.createJunction({
      id,
      name: "Junction Crash Multi",
      auto_ack: false,
    });

    const first = makeCommand(id, "cmd-crash-multi-1", {
      issued_at: NOW - 2_000,
      ack_deadline_at: NOW + 1_000,
    });
    const second = makeCommand(id, "cmd-crash-multi-2", {
      issued_at: NOW - 1_000,
      ack_deadline_at: NOW + 2_000,
    });

    await repository.saveTransitionResult({
      junction: { ...created, pending_command: second },
      controller_commands: [first, second],
    });

    const results = await makeService().run();
    const result = results.find((entry) => entry.junction_id === id);

    expect(result?.recovered).toBe(true);
    expect([...(result?.timed_out_command_ids ?? [])].sort()).toEqual([
      first.command_id,
      second.command_id,
    ]);

    await expect(
      repository.listPendingControllerCommands(id),
    ).resolves.toEqual([]);
    expect(
      (await repository.getControllerCommand(first.command_id))?.status,
    ).toBe("TIMED_OUT");
    expect(
      (await repository.getControllerCommand(second.command_id))?.status,
    ).toBe("TIMED_OUT");
    expect((await repository.getJunctionSnapshot(id))?.mode).toBe("DEGRADED");
  });
});
