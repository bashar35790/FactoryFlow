import { initializePersistence } from "./persistence/client";
import { createApp } from "./transport/app";

const port = Number.parseInt(process.env.PORT ?? "3001", 10);
const app = createApp();

async function main(): Promise<void> {
  await initializePersistence();

  app.listen(port, () => {
    console.log(`FactoryFlow backend listening on http://localhost:${port}`);
  });
}

main().catch((error: unknown) => {
  console.error("Failed to start FactoryFlow backend", error);
  process.exitCode = 1;
});
