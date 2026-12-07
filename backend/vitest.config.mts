import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      // Resolved relative to prisma/schema.prisma, so this is prisma/test.db.
      DATABASE_URL: "file:./test.db",
    },
    globalSetup: ["./test/global-setup.ts"],
    fileParallelism: false,
  },
});
