import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { parseEnv } from '../../src/config/env';
import type { RedisClientLike, RedisManager } from '../../src/config/redis';
import { createLogger } from '../../src/utils/logger';

const TEST_ENV = parseEnv({
  NODE_ENV: 'test',
  PORT: '4000',
  DATABASE_URL: 'postgresql://postgres:test@127.0.0.1:5432/leadpulse_test?schema=public',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_ACCESS_SECRET: 'test_access_secret_at_least_32_characters_long_0001',
  JWT_REFRESH_SECRET: 'test_refresh_secret_at_least_32_characters_long_0002',
  CORS_ORIGINS: 'http://localhost:5173',
  FRONTEND_URL: 'http://localhost:5173',
  RATE_LIMIT_ENABLED: 'true',
});

function createStubRedis(available: boolean): RedisManager {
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
      status: available ? 'ready' : 'error',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: available ? null : 'ECONNREFUSED',
      lastErrorAt: null,
      diagnostic: available ? 'ready' : 'Redis unavailable (ECONNREFUSED)',
    }),
    checkHealth: vi.fn(async () => ({
      available,
      status: available ? 'ready' : 'error',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: available ? null : 'ECONNREFUSED',
      lastErrorAt: null,
      diagnostic: available ? 'ready' : 'Redis unavailable (ECONNREFUSED)',
      latencyMs: available ? 2 : null,
    })),
  };
}

describe('Express application foundation (app.ts)', () => {
  const silentLogger = createLogger({ level: 'silent' });

  it('returns friendly JSON status payload with requestId on GET /', async () => {
    const app = createApp({
      env: TEST_ENV,
      redis: createStubRedis(true),
      logger: silentLogger,
    });

    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.body).toEqual({
      success: true,
      data: {
        service: 'LeadScope API',
        status: 'ok',
        version: '1.0.0',
        health: '/health',
        docs: '/api/docs',
      },
      requestId: res.headers['x-request-id'],
    });
  });

  it('honestly reports degraded status on /health when Redis is unavailable', async () => {
    const app = createApp({
      env: TEST_ENV,
      redis: createStubRedis(false),
      logger: silentLogger,
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('degraded');
    expect(res.body.data.redis.available).toBe(false);
    expect(res.body.data.redis.lastError).toBe('ECONNREFUSED');
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });

  it('reports ok status on /health when Redis is healthy', async () => {
    const app = createApp({
      env: TEST_ENV,
      redis: createStubRedis(true),
      logger: silentLogger,
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.redis.available).toBe(true);
    expect(res.body.data.redis.latencyMs).toBe(2);
  });

  it('enforces dynamic CORS whitelist with credentials=true and blocks unlisted origins', async () => {
    const app = createApp({
      env: TEST_ENV,
      redis: createStubRedis(false),
      logger: silentLogger,
    });

    const allowed = await request(app)
      .get('/health')
      .set('Origin', 'http://localhost:5173');
    expect(allowed.status).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const blocked = await request(app)
      .get('/health')
      .set('Origin', 'https://evil.example.com');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('CORS_ORIGIN_DENIED');
  });

  it('caps JSON request bodies at 100kb and maps malformed JSON to 400', async () => {
    const apiRouter = express.Router();
    apiRouter.post('/echo', (req, res) => {
      res.json({ received: req.body });
    });

    const app = createApp({
      env: TEST_ENV,
      redis: createStubRedis(false),
      logger: silentLogger,
      apiRouter,
    });

    const malformed = await request(app)
      .post('/api/v1/echo')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('INVALID_JSON');

    const oversizedPayload = JSON.stringify({ data: 'x'.repeat(110 * 1024) });
    const tooLarge = await request(app)
      .post('/api/v1/echo')
      .set('Content-Type', 'application/json')
      .send(oversizedPayload);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('preserves raw Buffer body on /api/v1/webhooks before express.json()', async () => {
    const webhookRouter = express.Router();
    webhookRouter.post('/stripe', (req, res) => {
      res.json({
        isBuffer: Buffer.isBuffer(req.body),
        length: Buffer.isBuffer(req.body) ? req.body.length : 0,
      });
    });

    const app = createApp({
      env: TEST_ENV,
      redis: createStubRedis(false),
      logger: silentLogger,
      webhookRouter,
    });

    const rawJson = '{"id":"evt_test_123","type":"checkout.session.completed"}';
    const res = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .send(rawJson);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      isBuffer: true,
      length: Buffer.byteLength(rawJson, 'utf8'),
    });
  });
});

