import { PrismaClient } from "@prisma/client";

export async function applySqlitePragmas(
  client: PrismaClient,
): Promise<void> {
  await client.$queryRawUnsafe("PRAGMA journal_mode = WAL;");
  await client.$queryRawUnsafe("PRAGMA busy_timeout = 5000;");
}

export async function createPrismaClient(): Promise<PrismaClient> {
  const client = new PrismaClient();
  await applySqlitePragmas(client);
  return client;
}

export const prisma = new PrismaClient();

export async function initializePersistence(): Promise<void> {
  await applySqlitePragmas(prisma);
}

export async function disconnectPersistence(): Promise<void> {
  await prisma.$disconnect();
}
