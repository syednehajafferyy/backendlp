import crypto from 'node:crypto';
import { PlanTier, UserRole } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { parseEnv } from '../../src/config/env';
import type { RedisClientLike, RedisManager } from '../../src/config/redis';
import { createAuthController } from '../../src/controllers/auth.controller';
import type { ModelsRegistry } from '../../src/models';
import { createAuthRouter } from '../../src/routes/auth.routes';
import { createAuthService } from '../../src/services/auth.service';
import { hashRefreshToken, REFRESH_COOKIE_NAME, signRefreshToken } from '../../src/utils/auth';
import { createLogger } from '../../src/utils/logger';

function createSilentRedis(): RedisManager {
  const client: RedisClientLike = {
    status: 'end',
    connect: vi.fn(async () => {}),
    ping: vi.fn(async () => 'ERR'),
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
    isReady: () => false,
    connect: vi.fn(async () => false),
    disconnect: vi.fn(async () => {}),
    getDiagnostics: () => ({
      available: false,
      status: 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: null,
      lastErrorAt: null,
      diagnostic: 'unavailable',
    }),
    checkHealth: vi.fn(async () => ({
      available: false,
      status: 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: null,
      lastErrorAt: null,
      diagnostic: 'unavailable',
      latencyMs: null,
    })),
  };
}

describe('GET /api/v1/auth/session (non-mutating zero-401 session check)', () => {
  const env = parseEnv({
    NODE_ENV: 'test',
    PORT: '4000',
    DATABASE_URL: 'postgresql://postgres:test@127.0.0.1:5432/leadpulse_test?schema=public',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'session_test_access_secret_at_least_32_characters_01',
    JWT_REFRESH_SECRET: 'session_test_refresh_secret_at_least_32_characters_02',
    CORS_ORIGINS: 'http://localhost:5173',
    RATE_LIMIT_ENABLED: 'false',
  });

  const userId = '11111111-1111-4111-8111-111111111111';
  const familyId = '22222222-2222-4222-8222-222222222222';
  const wsId = '33333333-3333-4333-8333-333333333333';

  function buildTestApp(params: {
    readonly storedToken?: {
      readonly id: string;
      readonly tokenHash: string;
      readonly familyId: string;
      readonly userId: string;
      readonly revokedAt: Date | null;
      readonly expiresAt: Date;
    } | null;
    readonly userActive?: boolean;
  }) {
    const now = new Date();
    const models = {
      refreshToken: {
        findByTokenHash: vi.fn(async (hash: string) =>
          params.storedToken && params.storedToken.tokenHash === hash ? params.storedToken : null,
        ),
        rotateAtomically: vi.fn(),
        revokeByTokenHash: vi.fn(),
        revokeFamily: vi.fn(),
        create: vi.fn(),
      },
      user: {
        findByIdWithWorkspace: vi.fn(async () => ({
          user: {
            id: userId,
            workspaceId: wsId,
            name: 'Session User',
            email: 'session@test.dev',
            passwordHash: 'hash',
            role: UserRole.ADMIN,
            isActive: params.userActive ?? true,
            createdAt: now,
            updatedAt: now,
          },
          workspace: {
            id: wsId,
            name: 'Test WS',
            slug: 'test-ws',
            auditCredits: 10,
            planTier: PlanTier.STARTER,
            createdAt: now,
            updatedAt: now,
          },
        })),
      },
    } as unknown as ModelsRegistry;

    const authService = createAuthService({
      models,
      env,
      logger: createLogger({ level: 'silent' }),
    });
    const controller = createAuthController({
      authService,
      cookieSecure: false,
      cookieSameSite: 'lax',
    });
    const authRouter = createAuthRouter({
      controller,
      authenticate: (_req, _res, next) => next(),
      authRateLimiter: (_req, _res, next) => next(),
    });
    const apiRouter = createApp({
      env,
      redis: createSilentRedis(),
      logger: createLogger({ level: 'silent' }),
      apiRouter: authRouter,
    });
    // Mount under /auth inside apiRouter: reuse express Router cleanly
    return { app: apiRouter, models };
  }

  it('returns HTTP 200 { authenticated: false } without 401 when no cookie is sent', async () => {
    const { app } = buildTestApp({ storedToken: null });
    const res = await request(app).get('/api/v1/session');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { authenticated: false },
    });
    expect(res.headers['cache-control']).toBe('no-store, private');
  });

  it('returns HTTP 200 { authenticated: false } and clears cookie when token is revoked or invalid', async () => {
    const rawToken = signRefreshToken(
      { sub: userId, familyId, jti: crypto.randomUUID() },
      env.JWT_REFRESH_SECRET,
    );
    const { app, models } = buildTestApp({
      storedToken: {
        id: 'tok-1',
        tokenHash: hashRefreshToken(rawToken),
        familyId,
        userId,
        revokedAt: new Date(Date.now() - 10_000),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const res = await request(app)
      .get('/api/v1/session')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${rawToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { authenticated: false },
    });
    // Clears stale cookie and does NOT revoke family or rotate token on passive read
    expect(String(res.headers['set-cookie'])).toContain(`${REFRESH_COOKIE_NAME}=;`);
    expect(models.refreshToken.rotateAtomically).not.toHaveBeenCalled();
  });

  it('returns HTTP 200 { authenticated: true } when HttpOnly refresh cookie is active and valid', async () => {
    const rawToken = signRefreshToken(
      { sub: userId, familyId, jti: crypto.randomUUID() },
      env.JWT_REFRESH_SECRET,
    );
    const { app, models } = buildTestApp({
      storedToken: {
        id: 'tok-2',
        tokenHash: hashRefreshToken(rawToken),
        familyId,
        userId,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const res = await request(app)
      .get('/api/v1/session')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${rawToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { authenticated: true },
    });
    expect(models.refreshToken.rotateAtomically).not.toHaveBeenCalled();
  });
});
