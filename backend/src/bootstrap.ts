import type { PrismaClient } from "@prisma/client";
import type { Express } from "express";
import { CrashRecoveryService, type CrashRecoveryResult } from "./application/crashRecovery";
import { createBackendRuntime, type BackendRuntime } from "./application/runtime";
import type { EpochMs } from "./domain/types";
import { applySqlitePragmas, createPrismaClient } from "./persistence/client";
import { JunctionRepository, seedJunctionA } from "./persistence/junctionRepository";
import { createApp } from "./transport/app";

export interface BootstrapOptions {
  client?: PrismaClient;
  seedDefaultJunction?: boolean;
  now?: () => EpochMs;
  heartbeat_ms?: number;
  onError?: (error: unknown) => void;
}

export interface BootstrappedBackend {
  client: PrismaClient;
  repository: JunctionRepository;
  runtime: BackendRuntime;
  recoveryResults: CrashRecoveryResult[];
  app: Express;
  shutdown: () => Promise<void>;
}

export async function bootstrapBackend(
  options: BootstrapOptions = {},
): Promise<BootstrappedBackend> {
  const ownsClient = options.client === undefined;
  const client = options.client ?? (await createPrismaClient());

  if (!ownsClient) {
    await applySqlitePragmas(client);
  }

  const repository = new JunctionRepository(client);
  if (options.seedDefaultJunction !== false) {
    await seedJunctionA(repository);
  }

  const runtime = createBackendRuntime({
    repository,
    now: options.now,
    heartbeat_ms: options.heartbeat_ms,
    onError: options.onError,
  });

  // T6.3a: reconcile any interrupted junction before accepting HTTP traffic.
  const recovery = new CrashRecoveryService({
    store: repository,
    actor: runtime.actor,
  });
  const recoveryResults = await recovery.run();

  const app = createApp({
    junctions: runtime.junctionService,
    events: runtime.events,
  });

  const shutdown = async (): Promise<void> => {
    runtime.events.dispose();
    runtime.timers.dispose();
    await Promise.all(
      runtime.coordinator
        .activeJunctions()
        .map((junctionId) => runtime.coordinator.whenIdle(junctionId)),
    );
    if (ownsClient) {
      await client.$disconnect();
    }
  };

  return {
    client,
    repository,
    runtime,
    recoveryResults,
    app,
    shutdown,
  };
}
