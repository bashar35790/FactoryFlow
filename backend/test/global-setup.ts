import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";

const TEST_DATABASE_URL = "file:./test.db";

export default function globalSetup(): () => void {
  const backendRoot = process.cwd();
  const databaseFile = path.resolve(backendRoot, "prisma", "test.db");

  removeDatabaseFiles(databaseFile);

  execSync(
    "npx prisma db push --skip-generate --schema prisma/schema.prisma",
    {
      cwd: backendRoot,
      env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
      stdio: "inherit",
    },
  );

  return () => {
    removeDatabaseFiles(databaseFile);
  };
}

function removeDatabaseFiles(databaseFile: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    rmSync(`${databaseFile}${suffix}`, { force: true });
  }
}
