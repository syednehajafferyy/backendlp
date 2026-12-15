import type { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { createApp } from './app';
import { loadEnv, type AppEnv } from './config/env';
import { getPrismaClient } from './config/prisma';
import { createRedisManager, type RedisManager } from './config/redis';
import { createModels } from './models';
import { createV1Routers } from './routes';
import { assertAllowedDatabaseTarget } from './utils/dbSafety';
import { createLogger } from './utils/logger';

export interface LeadPulseRuntime {
  readonly app: Express;
  readonly env: AppEnv;
  readonly prisma: PrismaClient;
  readonly redis: RedisManager;
  readonly logger: Logger;
}

let cachedRuntimePromise: Promise<LeadPulseRuntime> | null = null;

export async function initializeRuntime(
  rawEnv: Record<string, string | undefined> = process.env,
): Promise<LeadPulseRuntime> {
  const env = loadEnv(rawEnv);
  const logger = createLogger({ level: env.LOG_LEVEL });

  if (env.NODE_ENV !== 'production') {
    const target = assertAllowedDatabaseTarget(env.DATABASE_URL);
    logger.info(
      { host: target.host, port: target.port, database: target.database, schema: target.schema },
      'Verified allowed local PostgreSQL database target',
    );
  }

  const prisma = getPrismaClient(env.DATABASE_URL);
  const models = createModels(prisma);
  const redis = createRedisManager({ redisUrl: env.REDIS_URL, logger });

  const redisConnected = await redis.connect();
  if (!redisConnected) {
    logger.warn(
      { redis: redis.getDiagnostics() },
      'Starting LeadPulse API with Redis unavailable (degraded mode — caching/Redis rate-limit store inactive until Redis is reachable)',
    );
  }

  const { apiRouter, webhookRouter } = createV1Routers({ env, models, redis, logger });
  const app = createApp({ env, redis, logger, webhookRouter, apiRouter });

  return { app, env, prisma, redis, logger };
}

/**
 * Singleton runtime accessor for serverless environments (Vercel Functions).
 * Reuses Prisma, Redis, and Express across warm invocations and resets on cold-start failure.
 */
export function getRuntime(): Promise<LeadPulseRuntime> {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = initializeRuntime(process.env).catch((err: unknown) => {
      cachedRuntimePromise = null;
      throw err;
    });
  }
  return cachedRuntimePromise;
}

export function resetRuntimeCacheForTesting(): void {
  cachedRuntimePromise = null;
}
