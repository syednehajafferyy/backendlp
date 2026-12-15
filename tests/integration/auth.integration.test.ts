import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import type { AppEnv } from '../../src/config/env';
import { createModels } from '../../src/models';
import { createApiV1Router } from '../../src/routes';
import {
  REFRESH_COOKIE_NAME,
  hashRefreshToken,
  signAccessToken,
  signRefreshToken,
} from '../../src/utils/auth';
import { createLogger } from '../../src/utils/logger';
import {
  cleanTestDatabase,
  createStubRedisManager,
  createTestPrismaClient,
  loadTestEnv,
} from '../helpers/testDb';

function extractCookieHeader(
  setCookieHeaders: string | string[] | undefined,
  cookieName: string,
): { rawHeader: string; cookiePair: string; value: string } | null {
  if (!setCookieHeaders) return null;
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  for (const header of list) {
    const pair = header.split(';')[0] ?? '';
    if (pair.startsWith(`${cookieName}=`)) {
      return {
        rawHeader: header,
        cookiePair: pair,
        value: pair.slice(cookieName.length + 1),
      };
    }
  }
  return null;
}

describe('Phase 3 Integration Suite — Auth, Refresh Rotation, Reuse Detection, RBAC & Workspace Isolation (leadpulse_test)', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let app: Express;

  beforeAll(() => {
    env = loadTestEnv({ RATE_LIMIT_ENABLED: 'false' });
    prisma = createTestPrismaClient(env);
    const models = createModels(prisma);
    const redis = createStubRedisManager(false);
    const silentLogger = createLogger({ level: 'silent' });
    const apiRouter = createApiV1Router({ env, models, redis, logger: silentLogger });
    app = createApp({ env, redis, logger: silentLogger, apiRouter });
  });

  beforeEach(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
  });

  afterAll(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    await prisma.$disconnect();
  });

  it('registers workspace + ADMIN, hides passwordHash, sets HttpOnly SameSite=Strict cookie, and hashes refresh token in DB', async () => {
    const res = await request(app).post('/api/v1/auth/register').send({
      name: 'Alice Admin',
      email: 'alice@workspace-a.test',
      password: 'Password123!',
      workspaceName: 'Workspace Alpha',
    });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data.accessToken).toBe('string');
    expect(res.body.data.expiresInSeconds).toBe(900);
    expect(res.body.data.user.role).toBe('ADMIN');
    expect(res.body.data.workspace.name).toBe('Workspace Alpha');
    expect(res.body.data.workspace.auditCredits).toBe(10);
    expect('passwordHash' in res.body.data.user).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');

    const cookie = extractCookieHeader(res.headers['set-cookie'], REFRESH_COOKIE_NAME);
    expect(cookie).not.toBeNull();
    expect(cookie?.rawHeader).toContain('HttpOnly');
    expect(cookie?.rawHeader).toContain('SameSite=Strict');
    expect(cookie?.rawHeader).toContain('Path=/api/v1/auth');
    expect(cookie?.value.length).toBeGreaterThan(20);

    // Verify PostgreSQL stores ONLY the SHA-256 hash, never the raw refresh JWT
    const storedTokens = await prisma.refreshToken.findMany();
    expect(storedTokens).toHaveLength(1);
    expect(storedTokens[0]?.tokenHash).not.toBe(cookie?.value);
    expect(storedTokens[0]?.tokenHash).toBe(hashRefreshToken(cookie?.value ?? ''));

    // Duplicate email rejected with 409
    const dup = await request(app).post('/api/v1/auth/register').send({
      name: 'Alice Clone',
      email: 'ALICE@workspace-a.test',
      password: 'Password123!',
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CONFLICT');

    // Mass-assignment attempt (`role: 'ADMIN'`) rejected by strict Zod schema
    const massAssign = await request(app).post('/api/v1/auth/register').send({
      name: 'Mallory',
      email: 'mallory@workspace-a.test',
      password: 'Password123!',
      role: 'ADMIN',
    });
    expect(massAssign.status).toBe(422);
    expect(massAssign.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('handles login success, invalid credentials (401), deactivated accounts (403), and /auth/me token checks', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Bob Admin',
      email: 'bob@workspace-b.test',
      password: 'Password123!',
    });
    expect(reg.status).toBe(201);
    const userId = reg.body.data.user.id as string;

    // Bad password -> 401
    const wrongPass = await request(app).post('/api/v1/auth/login').send({
      email: 'bob@workspace-b.test',
      password: 'WrongPassword1!',
    });
    expect(wrongPass.status).toBe(401);
    expect(wrongPass.body.error.code).toBe('INVALID_CREDENTIALS');

    // Unknown email -> same generic 401
    const unknownEmail = await request(app).post('/api/v1/auth/login').send({
      email: 'ghost@workspace-b.test',
      password: 'Password123!',
    });
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body.error.code).toBe('INVALID_CREDENTIALS');

    // Valid login -> 200
    const login = await request(app).post('/api/v1/auth/login').send({
      email: 'bob@workspace-b.test',
      password: 'Password123!',
    });
    expect(login.status).toBe(200);
    expect('passwordHash' in login.body.data.user).toBe(false);
    const accessToken = login.body.data.accessToken as string;

    // GET /api/v1/auth/me with valid Bearer -> 200
    const me = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.data.user.email).toBe('bob@workspace-b.test');
    expect(me.body.data.workspace.auditCredits).toBe(10);

    // Expired access token -> 401 TOKEN_EXPIRED
    const expiredAccess = signAccessToken(
      {
        sub: userId,
        email: 'bob@workspace-b.test',
        role: 'ADMIN',
        workspaceId: reg.body.data.workspace.id as string,
      },
      env.JWT_ACCESS_SECRET,
      -5,
    );
    const expiredMe = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${expiredAccess}`);
    expect(expiredMe.status).toBe(401);
    expect(expiredMe.body.error.code).toBe('TOKEN_EXPIRED');

    // Deactivated account cannot log in or access /me
    await prisma.user.update({ where: { id: userId }, data: { isActive: false } });
    const inactiveLogin = await request(app).post('/api/v1/auth/login').send({
      email: 'bob@workspace-b.test',
      password: 'Password123!',
    });
    expect(inactiveLogin.status).toBe(403);
    expect(inactiveLogin.body.error.code).toBe('ACCOUNT_INACTIVE');
  });

  it('rotates refresh tokens atomically and revokes the entire token family on token reuse', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Carol Admin',
      email: 'carol@rotate.test',
      password: 'Password123!',
    });
    expect(reg.status).toBe(201);

    const cookie1 = extractCookieHeader(reg.headers['set-cookie'], REFRESH_COOKIE_NAME);
    expect(cookie1).not.toBeNull();

    // First refresh rotates token1 -> token2
    const refresh1 = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [cookie1?.cookiePair ?? '']);
    expect(refresh1.status).toBe(200);
    expect(typeof refresh1.body.data.accessToken).toBe('string');

    const cookie2 = extractCookieHeader(refresh1.headers['set-cookie'], REFRESH_COOKIE_NAME);
    expect(cookie2).not.toBeNull();
    expect(cookie2?.value).not.toBe(cookie1?.value);

    // Confirm token1 is revoked and linked to token2 in PostgreSQL
    const dbToken1 = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(cookie1?.value ?? '') },
    });
    const dbToken2 = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(cookie2?.value ?? '') },
    });
    expect(dbToken1?.revokedAt).not.toBeNull();
    expect(dbToken1?.replacedByTokenId).toBe(dbToken2?.id);
    expect(dbToken2?.revokedAt).toBeNull();
    expect(dbToken2?.familyId).toBe(dbToken1?.familyId);

    // Replay of already-rotated token1 -> MUST trigger TOKEN_REUSE_DETECTED & revoke family (including token2!)
    const replay = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [cookie1?.cookiePair ?? '']);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('TOKEN_REUSE_DETECTED');

    const dbToken2AfterReplay = await prisma.refreshToken.findUnique({
      where: { id: dbToken2?.id },
    });
    expect(dbToken2AfterReplay?.revokedAt).not.toBeNull();

    // Even token2 (previously active) is now revoked and cannot refresh
    const victimRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [cookie2?.cookiePair ?? '']);
    expect(victimRefresh.status).toBe(401);
    expect(victimRefresh.body.error.code).toBe('TOKEN_REUSE_DETECTED');
  });

  it('rejects missing/expired refresh cookies and revokes active token on logout', async () => {
    const noCookie = await request(app).post('/api/v1/auth/refresh');
    expect(noCookie.status).toBe(401);
    expect(noCookie.body.error.code).toBe('MISSING_REFRESH_TOKEN');

    const expiredJwt = signRefreshToken(
      {
        sub: crypto.randomUUID(),
        familyId: crypto.randomUUID(),
        jti: crypto.randomUUID(),
      },
      env.JWT_REFRESH_SECRET,
      -10,
    );
    const expiredRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [`${REFRESH_COOKIE_NAME}=${expiredJwt}`]);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe('TOKEN_EXPIRED');

    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Dan Admin',
      email: 'dan@logout.test',
      password: 'Password123!',
    });
    const cookie = extractCookieHeader(reg.headers['set-cookie'], REFRESH_COOKIE_NAME);

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', [cookie?.cookiePair ?? '']);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body.data.loggedOut).toBe(true);

    const dbAfterLogout = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(cookie?.value ?? '') },
    });
    expect(dbAfterLogout?.revokedAt).not.toBeNull();

    const postLogoutRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [cookie?.cookiePair ?? '']);
    expect(postLogoutRefresh.status).toBe(401);
  });

  it('enforces ADMIN/MANAGER/AGENT RBAC and strict cross-workspace isolation on /api/v1/users', async () => {
    // Workspace A
    const regA = await request(app).post('/api/v1/auth/register').send({
      name: 'Admin A',
      email: 'admin-a@ws-a.test',
      password: 'Password123!',
      workspaceName: 'Agency A',
    });
    const adminAToken = regA.body.data.accessToken as string;

    // ADMIN A creates MANAGER A and AGENT A
    const createMgr = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Manager A',
        email: 'manager-a@ws-a.test',
        password: 'Password123!',
        role: 'MANAGER',
      });
    expect(createMgr.status).toBe(201);
    expect(createMgr.body.data.role).toBe('MANAGER');
    expect('passwordHash' in createMgr.body.data).toBe(false);

    const createAgent = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Agent A',
        email: 'agent-a@ws-a.test',
        password: 'Password123!',
        role: 'AGENT',
      });
    expect(createAgent.status).toBe(201);
    const agentAId = createAgent.body.data.id as string;

    // Login as MANAGER A and AGENT A
    const mgrLogin = await request(app).post('/api/v1/auth/login').send({
      email: 'manager-a@ws-a.test',
      password: 'Password123!',
    });
    const managerAToken = mgrLogin.body.data.accessToken as string;

    const agentLogin = await request(app).post('/api/v1/auth/login').send({
      email: 'agent-a@ws-a.test',
      password: 'Password123!',
    });
    const agentAToken = agentLogin.body.data.accessToken as string;

    // MANAGER A can list & view users in Workspace A, but CANNOT create users (403)
    const mgrList = await request(app)
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${managerAToken}`);
    expect(mgrList.status).toBe(200);
    expect(mgrList.body.data).toHaveLength(3);

    const mgrGet = await request(app)
      .get(`/api/v1/users/${agentAId}`)
      .set('Authorization', `Bearer ${managerAToken}`);
    expect(mgrGet.status).toBe(200);
    expect(mgrGet.body.data.email).toBe('agent-a@ws-a.test');

    const mgrCreate = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${managerAToken}`)
      .send({
        name: 'Unauthorized User',
        email: 'nope@ws-a.test',
        password: 'Password123!',
        role: 'AGENT',
      });
    expect(mgrCreate.status).toBe(403);
    expect(mgrCreate.body.error.code).toBe('FORBIDDEN');

    // AGENT A receives 403 on all /api/v1/users endpoints, while /auth/me succeeds
    expect(
      (await request(app).get('/api/v1/users').set('Authorization', `Bearer ${agentAToken}`))
        .status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/v1/users/${agentAId}`)
          .set('Authorization', `Bearer ${agentAToken}`)
      ).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${agentAToken}`))
        .status,
    ).toBe(200);

    // Workspace B (Cross-workspace isolation check)
    const regB = await request(app).post('/api/v1/auth/register').send({
      name: 'Admin B',
      email: 'admin-b@ws-b.test',
      password: 'Password123!',
      workspaceName: 'Agency B',
    });
    const adminBId = regB.body.data.user.id as string;
    const adminBToken = regB.body.data.accessToken as string;

    // ADMIN A cannot fetch ADMIN B -> 404 (prevents cross-tenant existence leak)
    const crossGet = await request(app)
      .get(`/api/v1/users/${adminBId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(crossGet.status).toBe(404);
    expect(crossGet.body.error.code).toBe('USER_NOT_FOUND');

    // ADMIN B only sees Workspace B users (1 user), never Workspace A users
    const listB = await request(app)
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(listB.status).toBe(200);
    expect(listB.body.data).toHaveLength(1);
    expect(listB.body.data[0].email).toBe('admin-b@ws-b.test');
  });

  it('enforces brute-force rate limiting (429) on /api/v1/auth/login when enabled', async () => {
    const rateLimitedEnv = loadTestEnv({ RATE_LIMIT_ENABLED: 'true' });
    const models = createModels(prisma);
    const redis = createStubRedisManager(false);
    const silentLogger = createLogger({ level: 'silent' });
    const apiRouter = createApiV1Router({
      env: rateLimitedEnv,
      models,
      redis,
      logger: silentLogger,
    });
    const limitedApp = createApp({
      env: rateLimitedEnv,
      redis,
      logger: silentLogger,
      apiRouter,
    });

    for (let i = 0; i < 10; i += 1) {
      const attempt = await request(limitedApp).post('/api/v1/auth/login').send({
        email: 'bruteforce@test.local',
        password: 'WrongPassword1!',
      });
      expect(attempt.status).toBe(401);
    }

    const blocked = await request(limitedApp).post('/api/v1/auth/login').send({
      email: 'bruteforce@test.local',
      password: 'WrongPassword1!',
    });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});

