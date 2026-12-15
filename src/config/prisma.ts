import { PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';
import { logger as defaultLogger } from '../utils/logger';

export interface DatabaseHealthResult {
  readonly available: boolean;
  readonly latencyMs: number | null;
  readonly lastError: string | null;
}

export function createPrismaClient(databaseUrl?: string): PrismaClient {
  if (databaseUrl) {
    return new PrismaClient({
      datasourceUrl: databaseUrl,
      log: ['error', 'warn'],
    });
  }
  return new PrismaClient({
    log: ['error', 'warn'],
  });
}

let singletonClient: PrismaClient | null = null;

export function getPrismaClient(databaseUrl?: string): PrismaClient {
  if (!singletonClient) {
    singletonClient = createPrismaClient(databaseUrl);
  }
  return singletonClient;
}

export async function disconnectPrisma(
  client: PrismaClient | null = singletonClient,
  log: Logger = defaultLogger,
): Promise<void> {
  if (!client) return;
  try {
    await client.$disconnect();
    if (client === singletonClient) {
      singletonClient = null;
    }
  } catch (err: unknown) {
    log.warn(
      { error: err instanceof Error ? err.message : String(err) },
      'Error while disconnecting Prisma client',
    );
  }
}

export async function checkDatabaseHealth(
  client: PrismaClient,
): Promise<DatabaseHealthResult> {
  const start = Date.now();
  try {
    await client.$queryRaw`SELECT 1`;
    return {
      available: true,
      latencyMs: Date.now() - start,
      lastError: null,
    };
  } catch (err: unknown) {
    return {
      available: false,
      latencyMs: null,
      lastError: err instanceof Error ? err.message : String(err),
    };
  }
}
