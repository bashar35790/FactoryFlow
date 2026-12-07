import { CrashRecoveryService } from "./application/crashRecovery";
import { JunctionActor } from "./application/junctionActor";
import { JunctionCoordinator } from "./application/junctionCoordinator";
import { initializePersistence } from "./persistence/client";
import {
  JunctionRepository,
  seedJunctionA,
} from "./persistence/junctionRepository";
import { createApp } from "./transport/app";

const port = Number.parseInt(process.env.PORT ?? "3001", 10);
const app = createApp();

async function main(): Promise<void> {
  await initializePersistence();

  const repository = new JunctionRepository();
  await seedJunctionA(repository);

  // T6.3a: reconcile any interrupted junction before accepting HTTP traffic.
  const coordinator = new JunctionCoordinator();
  const actor = new JunctionActor({ coordinator, store: repository });
  const recovery = new CrashRecoveryService({ store: repository, actor });
  const recovered = await recovery.run();

  if (recovered.length > 0) {
    console.log(
      `Crash recovery reconciled ${recovered.length} junction(s): ${recovered
        .map((result) => result.junction_id)
        .join(", ")}`,
    );
  }

  app.listen(port, () => {
    console.log(`FactoryFlow backend listening on http://localhost:${port}`);
  });
}

main().catch((error: unknown) => {
  console.error("Failed to start FactoryFlow backend", error);
  process.exitCode = 1;
});
