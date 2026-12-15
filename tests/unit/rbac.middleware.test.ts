import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createAuthMiddleware } from '../../src/middlewares/auth.middleware';
import { createErrorMiddleware } from '../../src/middlewares/error.middleware';
import { authorizeRoles } from '../../src/middlewares/rbac.middleware';
import { requestIdMiddleware } from '../../src/middlewares/requestId.middleware';
import type { UserRole } from '../../src/types/express';
import { signAccessToken } from '../../src/utils/auth';
import { createLogger } from '../../src/utils/logger';

const TEST_ACCESS_SECRET = 'rbac_unit_access_secret_at_least_32_characters_01';

function buildRbacTestApp(): express.Express {
  const app = express();
  const silentLogger = createLogger({ level: 'silent' });
  const authenticate = createAuthMiddleware(TEST_ACCESS_SECRET);

  app.use(requestIdMiddleware);

  app.get('/admin-only', authenticate, authorizeRoles('ADMIN'), (req, res) => {
    res.json({ success: true, user: req.user });
  });

  app.get(
    '/manager-or-admin',
    authenticate,
    authorizeRoles('ADMIN', 'MANAGER'),
    (req, res) => {
      res.json({ success: true, user: req.user });
    },
  );

  app.get(
    '/all-roles',
    authenticate,
    authorizeRoles('ADMIN', 'MANAGER', 'AGENT'),
    (req, res) => {
      res.json({ success: true, user: req.user });
    },
  );

  app.get('/no-auth-rbac', authorizeRoles('ADMIN'), (_req, res) => {
    res.json({ success: true });
  });

  app.use(createErrorMiddleware({ logger: silentLogger, isProduction: false }));
  return app;
}

function makeToken(role: UserRole, expiresIn: number | '15m' = '15m'): string {
  return signAccessToken(
    {
      sub: crypto.randomUUID(),
      email: `${role.toLowerCase()}@leadpulse.local`,
      role,
      workspaceId: crypto.randomUUID(),
    },
    TEST_ACCESS_SECRET,
    expiresIn,
  );
}

describe('Auth and RBAC middlewares', () => {
  it('rejects missing, malformed, tampered, and expired Bearer tokens with 401', async () => {
    const app = buildRbacTestApp();

    const missing = await request(app).get('/all-roles');
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('UNAUTHORIZED');

    const malformed = await request(app)
      .get('/all-roles')
      .set('Authorization', 'Basic abc123');
    expect(malformed.status).toBe(401);
    expect(malformed.body.error.code).toBe('INVALID_AUTH_HEADER');

    const invalidSig = await request(app)
      .get('/all-roles')
      .set('Authorization', 'Bearer not.a.valid.jwt');
    expect(invalidSig.status).toBe(401);
    expect(invalidSig.body.error.code).toBe('INVALID_TOKEN');

    const expired = await request(app)
      .get('/all-roles')
      .set('Authorization', `Bearer ${makeToken('AGENT', -5)}`);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('enforces ADMIN, MANAGER, and AGENT RBAC boundaries accurately', async () => {
    const app = buildRbacTestApp();
    const adminToken = makeToken('ADMIN');
    const managerToken = makeToken('MANAGER');
    const agentToken = makeToken('AGENT');

    expect(
      (await request(app).get('/admin-only').set('Authorization', `Bearer ${adminToken}`)).status,
    ).toBe(200);
    expect(
      (await request(app).get('/admin-only').set('Authorization', `Bearer ${managerToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/admin-only').set('Authorization', `Bearer ${agentToken}`)).status,
    ).toBe(403);

    expect(
      (await request(app).get('/manager-or-admin').set('Authorization', `Bearer ${managerToken}`))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get('/manager-or-admin').set('Authorization', `Bearer ${agentToken}`))
        .status,
    ).toBe(403);

    expect(
      (await request(app).get('/all-roles').set('Authorization', `Bearer ${agentToken}`)).status,
    ).toBe(200);
  });

  it('returns 401 when authorizeRoles runs without an authenticated user on req', async () => {
    const res = await request(buildRbacTestApp()).get('/no-auth-rbac');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });
});

