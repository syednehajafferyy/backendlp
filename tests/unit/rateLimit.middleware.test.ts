import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { RedisClientLike, RedisManager } from '../../src/config/redis';
import { createErrorMiddleware } from '../../src/middlewares/error.middleware';
import {
  createRateLimiter,
  MemoryRateLimitStore,
  RedisRateLimitStore,
} from '../../src/middlewares/rateLimit.middleware';
import { requestIdMiddleware } from '../../src/middlewares/requestId.middleware';
import { createLogger } from '../../src/utils/logger';

function createFakeRedisManager(params: {
  ready: boolean;
  incrImpl?: (key: string) => Promise<number>;
}): RedisManager {
  const counts = new Map<string, number>();

  const client: RedisClientLike = {
    get status(): string {
      return params.ready ? 'ready' : 'end';
    },
    connect: vi.fn(async () => {}),
    ping: vi.fn(async () => (params.ready ? 'PONG' : 'ERR')),
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK' as const),
    del: vi.fn(async () => 0),
    incr: vi.fn(async (key: string) => {
      if (params.incrImpl) return params.incrImpl(key);
      const nextVal = (counts.get(key) ?? 0) + 1;
      counts.set(key, nextVal);
      return nextVal;
    }),
    pexpire: vi.fn(async () => 1),
    pttl: vi.fn(async () => 45000),
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn(),
    on: vi.fn(),
  };

  return {
    client,
    isReady: () => params.ready,
    connect: vi.fn(async () => params.ready),
    disconnect: vi.fn(async () => {}),
    getDiagnostics: () => ({
      available: params.ready,
      status: params.ready ? 'ready' : 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: params.ready ? null : 'ECONNREFUSED',
      lastErrorAt: null,
      diagnostic: params.ready ? 'ready' : 'unavailable',
    }),
    checkHealth: vi.fn(async () => ({
      available: params.ready,
      status: params.ready ? 'ready' : 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: params.ready ? null : 'ECONNREFUSED',
      lastErrorAt: null,
      diagnostic: params.ready ? 'ready' : 'unavailable',
      latencyMs: params.ready ? 1 : null,
    })),
  };
}

describe('Rate limiting middleware & Redis store adapter', () => {
  it('enforces max requests and returns 429 with Retry-After and standard error envelope', async () => {
    const app = express();
    const silentLogger = createLogger({ level: 'silent' });
    const store = new MemoryRateLimitStore();

    app.use(requestIdMiddleware);
    app.use(
      createRateLimiter({
        name: 'auth-test',
        windowMs: 60_000,
        max: 2,
        fallbackStore: store,
        logger: silentLogger,
      }),
    );
    app.get('/login', (_req, res) => {
      res.json({ ok: true });
    });
    app.use(createErrorMiddleware({ logger: silentLogger, isProduction: false }));

    const r1 = await request(app).get('/login');
    expect(r1.status).toBe(200);
    expect(r1.headers['x-ratelimit-limit']).toBe('2');
    expect(r1.headers['x-ratelimit-remaining']).toBe('1');
    expect(r1.headers['x-ratelimit-store']).toBe('memory-fallback');

    const r2 = await request(app).get('/login');
    expect(r2.status).toBe(200);
    expect(r2.headers['x-ratelimit-remaining']).toBe('0');

    const r3 = await request(app).get('/login');
    expect(r3.status).toBe(429);
    expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(r3.body.success).toBe(false);
    expect(r3.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(typeof r3.body.requestId).toBe('string');
  });

  it('uses RedisRateLimitStore when Redis is ready', async () => {
    const app = express();
    const silentLogger = createLogger({ level: 'silent' });
    const fakeRedis = createFakeRedisManager({ ready: true });

    app.use(requestIdMiddleware);
    app.use(
      createRateLimiter({
        name: 'audit-test',
        windowMs: 60_000,
        max: 2,
        redis: fakeRedis,
        logger: silentLogger,
      }),
    );
    app.post('/audit', (_req, res) => {
      res.json({ ok: true });
    });
    app.use(createErrorMiddleware({ logger: silentLogger, isProduction: false }));

    const r1 = await request(app).post('/audit');
    expect(r1.status).toBe(200);
    expect(r1.headers['x-ratelimit-store']).toBe('redis');
    expect(fakeRedis.client.incr).toHaveBeenCalledTimes(1);
    expect(fakeRedis.client.pexpire).toHaveBeenCalledTimes(1);

    const r2 = await request(app).post('/audit');
    expect(r2.status).toBe(200);
    expect(fakeRedis.client.pttl).toHaveBeenCalledTimes(1);

    const r3 = await request(app).post('/audit');
    expect(r3.status).toBe(429);
  });

  it('falls back explicitly to memory store when Redis is unavailable or errors', async () => {
    const app = express();
    const silentLogger = createLogger({ level: 'silent' });
    const brokenRedis = createFakeRedisManager({
      ready: true,
      incrImpl: async () => {
        throw new Error('ECONNRESET');
      },
    });

    app.use(requestIdMiddleware);
    app.use(
      createRateLimiter({
        name: 'fallback-test',
        windowMs: 60_000,
        max: 1,
        redis: brokenRedis,
        logger: silentLogger,
      }),
    );
    app.get('/limited', (_req, res) => {
      res.json({ ok: true });
    });
    app.use(createErrorMiddleware({ logger: silentLogger, isProduction: false }));

    const r1 = await request(app).get('/limited');
    expect(r1.status).toBe(200);
    expect(r1.headers['x-ratelimit-store']).toBe('memory-fallback');

    const r2 = await request(app).get('/limited');
    expect(r2.status).toBe(429);
  });

  it('rejects RedisRateLimitStore.increment directly when Redis is not ready', async () => {
    const unavailableRedis = createFakeRedisManager({ ready: false });
    const store = new RedisRateLimitStore(unavailableRedis);

    await expect(store.increment('ip:1', 60_000)).rejects.toThrow(/not ready/i);
  });

  it('bypasses rate limiting when disabled', async () => {
    const app = express();
    app.use(
      createRateLimiter({
        name: 'disabled-test',
        windowMs: 60_000,
        max: 1,
        enabled: false,
      }),
    );
    app.get('/open', (_req, res) => {
      res.json({ ok: true });
    });

    expect((await request(app).get('/open')).status).toBe(200);
    expect((await request(app).get('/open')).status).toBe(200);
  });
});

