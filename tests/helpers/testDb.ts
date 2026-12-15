import fs from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';
import { vi } from 'vitest';
import { parseEnv, type AppEnv } from '../../src/config/env';
import { createPrismaClient } from '../../src/config/prisma';
import type { RedisClientLike, RedisManager } from '../../src/config/redis';
import { assertAllowedDatabaseTarget } from '../../src/utils/dbSafety';

const TEST_ONLY_DATABASES = new Set<string>(['leadpulse_test']);

export function loadTestEnv(overrides: Record<string, string | undefined> = {}): AppEnv {
  const envTestPath = path.resolve(__dirname, '..', '..', '.env.test');
  if (!fs.existsSync(envTestPath)) {
    throw new Error(
      'backend/.env.test is required for integration tests (must point strictly to leadpulse_test).',
    );
  }

  const parsedFile = dotenv.parse(fs.readFileSync(envTestPath, 'utf8'));
  const merged: Record<string, string | undefined> = {
    ...parsedFile,
    NODE_ENV: 'test',
    ...overrides,
  };

  // Hard safety guard: integration tests may NEVER target `leadpulse` or any other database
  assertAllowedDatabaseTarget(merged.DATABASE_URL, TEST_ONLY_DATABASES);

  return parseEnv(merged);
}

export function createTestPrismaClient(env: AppEnv): PrismaClient {
  assertAllowedDatabaseTarget(env.DATABASE_URL, TEST_ONLY_DATABASES);
  return createPrismaClient(env.DATABASE_URL);
}

/**
 * Cleans rows inside `leadpulse_test` ONLY without dropping, resetting, or recreating the database.
 */
export async function cleanTestDatabase(
  prisma: PrismaClient,
  databaseUrl: string,
): Promise<void> {
  assertAllowedDatabaseTarget(databaseUrl, TEST_ONLY_DATABASES);

  await prisma.$transaction([
    prisma.refreshToken.deleteMany(),
    prisma.auditReport.deleteMany(),
    prisma.creditTransaction.deleteMany(),
    prisma.webhookEvent.deleteMany(),
    prisma.lead.deleteMany(),
    prisma.user.deleteMany(),
    prisma.workspace.deleteMany(),
  ]);
}

export function createStubRedisManager(available = false): RedisManager {
  const client: RedisClientLike = {
    status: available ? 'ready' : 'end',
    connect: vi.fn(async () => {}),
    ping: vi.fn(async () => (available ? 'PONG' : 'ERR')),
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK' as const),
    del: vi.fn(async () => 0),
    incr: vi.fn(async () => 1),
    pexpire: vi.fn(async () => 1),
    pttl: vi.fn(async () => 60000),
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn(),
    on: vi.fn(),
  };

  return {
    client,
    isReady: () => available,
    connect: vi.fn(async () => available),
    disconnect: vi.fn(async () => {}),
    getDiagnostics: () => ({
      available,
      status: available ? 'ready' : 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: available ? null : 'ECONNREFUSED',
      lastErrorAt: null,
      diagnostic: available ? 'ready' : 'Redis unavailable in isolated integration test',
    }),
    checkHealth: vi.fn(async () => ({
      available,
      status: available ? 'ready' : 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: available ? null : 'ECONNREFUSED',
      lastErrorAt: null,
      diagnostic: available ? 'ready' : 'Redis unavailable in isolated integration test',
      latencyMs: available ? 1 : null,
    })),
  };
}

