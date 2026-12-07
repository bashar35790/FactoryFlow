import { bootstrapBackend } from "./bootstrap";

const port = Number.parseInt(process.env.PORT ?? "3001", 10);

async function main(): Promise<void> {
  const backend = await bootstrapBackend();

  if (backend.recoveryResults.length > 0) {
    console.log(
      `Crash recovery reconciled ${backend.recoveryResults.length} junction(s): ${backend.recoveryResults
        .map((result) => result.junction_id)
        .join(", ")}`,
    );
  }

  backend.app.listen(port, () => {
    console.log(`FactoryFlow backend listening on http://localhost:${port}`);
  });
}

main().catch((error: unknown) => {
  console.error("Failed to start FactoryFlow backend", error);
  process.exitCode = 1;
});
