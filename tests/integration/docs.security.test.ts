import fs from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import type { AppEnv } from '../../src/config/env';
import { createModels } from '../../src/models';
import { createV1Routers } from '../../src/routes';
import { signAccessToken } from '../../src/utils/auth';
import { createLogger } from '../../src/utils/logger';
import {
  createStubRedisManager,
  createTestPrismaClient,
  loadTestEnv,
} from '../helpers/testDb';

interface OpenApiOperationDoc {
  readonly summary?: string;
  readonly security?: ReadonlyArray<Record<string, string[]>>;
  readonly 'x-roles'?: ReadonlyArray<string>;
  readonly responses?: Record<string, unknown>;
}

interface OpenApiDocumentLike {
  readonly openapi: string;
  readonly info: { readonly title: string; readonly version: string };
  readonly components: {
    readonly securitySchemes: Record<string, { readonly type: string; readonly scheme?: string; readonly in?: string; readonly name?: string }>;
    readonly schemas: Record<string, unknown>;
  };
  readonly paths: Record<string, Record<string, OpenApiOperationDoc>>;
}

const EXPECTED_ENDPOINT_MATRIX: ReadonlyArray<{
  readonly path: string;
  readonly method: 'get' | 'post' | 'patch' | 'delete';
  readonly securityScheme: 'none' | 'bearerAuth' | 'refreshCookieAuth' | 'stripeSignatureAuth';
  readonly roles?: ReadonlyArray<string>;
}> = [
  { path: '/health', method: 'get', securityScheme: 'none' },
  { path: '/api/v1/auth/register', method: 'post', securityScheme: 'none' },
  { path: '/api/v1/auth/login', method: 'post', securityScheme: 'none' },
  { path: '/api/v1/auth/refresh', method: 'post', securityScheme: 'refreshCookieAuth' },
  { path: '/api/v1/auth/logout', method: 'post', securityScheme: 'refreshCookieAuth' },
  { path: '/api/v1/auth/me', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER', 'AGENT'] },
  { path: '/api/v1/users', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER'] },
  { path: '/api/v1/users', method: 'post', securityScheme: 'bearerAuth', roles: ['ADMIN'] },
  { path: '/api/v1/users/{id}', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER'] },
  { path: '/api/v1/leads', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER', 'AGENT'] },
  { path: '/api/v1/leads', method: 'post', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER'] },
  { path: '/api/v1/leads/bulk-audit', method: 'post', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER'] },
  { path: '/api/v1/leads/{id}', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER', 'AGENT'] },
  { path: '/api/v1/leads/{id}', method: 'patch', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER'] },
  { path: '/api/v1/leads/{id}', method: 'delete', securityScheme: 'bearerAuth', roles: ['ADMIN'] },
  { path: '/api/v1/leads/{id}/run-audit', method: 'post', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER', 'AGENT'] },
  { path: '/api/v1/leads/{id}/send-email', method: 'post', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER', 'AGENT'] },
  { path: '/api/v1/billing/summary', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER'] },
  { path: '/api/v1/billing/checkout', method: 'post', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER'] },
  { path: '/api/v1/billing/checkout/{sessionId}', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN', 'MANAGER'] },
  { path: '/api/v1/billing/webhooks', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN'] },
  { path: '/api/v1/billing/transactions', method: 'get', securityScheme: 'bearerAuth', roles: ['ADMIN'] },
  { path: '/api/v1/billing/quota', method: 'patch', securityScheme: 'bearerAuth', roles: ['ADMIN'] },
  { path: '/api/v1/webhooks/stripe', method: 'post', securityScheme: 'stripeSignatureAuth' },
];

describe('Phase 7 Verification Suite — OpenAPI 3.0 Docs, Postman Collection & Security Hardening', () => {
  const SENTINEL_SECRETS = {
    access: 'SENTINEL_ACCESS_SECRET_DO_NOT_LEAK_99999999',
    refresh: 'SENTINEL_REFRESH_SECRET_DO_NOT_LEAK_88888888',
    stripeKey: 'sk_test_SENTINEL_STRIPE_KEY_DO_NOT_LEAK',
    stripeWebhook: 'whsec_SENTINEL_WEBHOOK_SECRET_DO_NOT_LEAK',
    smtpPass: 'SENTINEL_SMTP_PASS_DO_NOT_LEAK',
    pageSpeed: 'AIzaSENTINEL_PAGESPEED_DO_NOT_LEAK',
  } as const;

  let env: AppEnv;
  let prisma: PrismaClient;
  let app: Express;

  beforeAll(() => {
    env = loadTestEnv({
      RATE_LIMIT_ENABLED: 'false',
      CORS_ORIGINS: 'http://localhost:5173,http://127.0.0.1:5173',
      JWT_ACCESS_SECRET: SENTINEL_SECRETS.access,
      JWT_REFRESH_SECRET: SENTINEL_SECRETS.refresh,
      STRIPE_SECRET_KEY: SENTINEL_SECRETS.stripeKey,
      STRIPE_WEBHOOK_SECRET: SENTINEL_SECRETS.stripeWebhook,
      SMTP_HOST: 'smtp.ethereal.email',
      SMTP_PORT: '587',
      SMTP_USER: 'sentinel-user',
      SMTP_PASS: SENTINEL_SECRETS.smtpPass,
      PAGESPEED_API_KEY: SENTINEL_SECRETS.pageSpeed,
    });
    prisma = createTestPrismaClient(env);
    const models = createModels(prisma);
    const redis = createStubRedisManager(false);
    const silentLogger = createLogger({ level: 'silent' });
    const { apiRouter, webhookRouter } = createV1Routers({
      env,
      models,
      redis,
      logger: silentLogger,
    });
    app = createApp({
      env,
      redis,
      logger: silentLogger,
      webhookRouter,
      apiRouter,
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('serves Swagger UI at /api/docs and valid OpenAPI 3.0.3 JSON at /api/docs.json', async () => {
    const uiRes = await request(app).get('/api/docs/');
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers['content-type']).toContain('text/html');
    expect(uiRes.text).toContain('LeadPulse SaaS');
    expect(uiRes.text.toLowerCase()).toContain('swagger-ui');
    expect(uiRes.headers['x-content-type-options']).toBe('nosniff');

    const jsonRes = await request(app).get('/api/docs.json');
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers['content-type']).toContain('application/json');

    const doc = jsonRes.body as OpenApiDocumentLike;
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.info.title).toBe('LeadPulse SaaS API');
    expect(doc.components.securitySchemes.bearerAuth?.scheme).toBe('bearer');
    expect(doc.components.securitySchemes.refreshCookieAuth?.in).toBe('cookie');
    expect(doc.components.securitySchemes.refreshCookieAuth?.name).toBe('lp_refresh_token');
    expect(doc.components.securitySchemes.stripeSignatureAuth?.in).toBe('header');
    expect(doc.components.securitySchemes.stripeSignatureAuth?.name).toBe('stripe-signature');
  });

  it('documents every single implemented endpoint with accurate auth schemes and role restrictions', async () => {
    const jsonRes = await request(app).get('/api/docs.json');
    const doc = jsonRes.body as OpenApiDocumentLike;

    // Verify exact total documented operations count matches implemented matrix (24)
    let totalDocumentedOps = 0;
    for (const pathItem of Object.values(doc.paths)) {
      totalDocumentedOps += Object.keys(pathItem).length;
    }
    expect(totalDocumentedOps).toBe(EXPECTED_ENDPOINT_MATRIX.length);

    for (const expected of EXPECTED_ENDPOINT_MATRIX) {
      const pathItem = doc.paths[expected.path];
      expect(pathItem, `Missing path in OpenAPI spec: ${expected.path}`).toBeDefined();
      const op = pathItem?.[expected.method];
      expect(op, `Missing ${expected.method.toUpperCase()} on ${expected.path}`).toBeDefined();

      if (expected.securityScheme === 'none') {
        expect(op?.security).toBeUndefined();
      } else {
        expect(op?.security).toEqual([{ [expected.securityScheme]: [] }]);
      }

      if (expected.roles) {
        expect(op?.['x-roles']).toEqual(expected.roles);
      }
    }
  });

  it('dynamically verifies OpenAPI bearerAuth and x-roles match live Express route enforcement', async () => {
    const jsonRes = await request(app).get('/api/docs.json');
    const doc = jsonRes.body as OpenApiDocumentLike;

    const sampleUuid = '11111111-1111-4111-8111-111111111111';
    const workspaceUuid = '22222222-2222-4222-8222-222222222222';
    const managerToken = signAccessToken(
      {
        sub: '33333333-3333-4333-8333-333333333333',
        email: 'manager@rbac-check.test',
        role: 'MANAGER',
        workspaceId: workspaceUuid,
      },
      env.JWT_ACCESS_SECRET,
    );
    const agentToken = signAccessToken(
      {
        sub: '44444444-4444-4444-8444-444444444444',
        email: 'agent@rbac-check.test',
        role: 'AGENT',
        workspaceId: workspaceUuid,
      },
      env.JWT_ACCESS_SECRET,
    );

    const dispatch = (
      method: 'get' | 'post' | 'patch' | 'delete',
      concretePath: string,
      token?: string,
    ) => {
      const req = request(app)[method](concretePath);
      if (token) {
        req.set('Authorization', `Bearer ${token}`);
      }
      if (method === 'post' || method === 'patch') {
        req.send({});
      }
      return req;
    };

    for (const [openApiPath, pathItem] of Object.entries(doc.paths)) {
      const concretePath = openApiPath
        .replace('{id}', sampleUuid)
        .replace('{sessionId}', 'cs_test_rbac_verification');

      for (const [methodKey, op] of Object.entries(pathItem)) {
        if (
          methodKey !== 'get' &&
          methodKey !== 'post' &&
          methodKey !== 'patch' &&
          methodKey !== 'delete'
        ) {
          continue;
        }

        const requiresBearer = op.security?.some((scheme) => 'bearerAuth' in scheme) ?? false;
        if (!requiresBearer) {
          continue;
        }

        // Unauthenticated requests to every bearerAuth endpoint MUST be rejected with 401
        const unauthRes = await dispatch(methodKey, concretePath);
        expect(
          unauthRes.status,
          `Expected 401 without JWT on ${methodKey.toUpperCase()} ${openApiPath}`,
        ).toBe(401);

        const allowedRoles = op['x-roles'] ?? [];
        if (!allowedRoles.includes('AGENT')) {
          const agentRes = await dispatch(methodKey, concretePath, agentToken);
          expect(
            agentRes.status,
            `Expected 403 for AGENT on ${methodKey.toUpperCase()} ${openApiPath}`,
          ).toBe(403);
          expect(agentRes.body.error.code).toBe('FORBIDDEN');
        }

        if (!allowedRoles.includes('MANAGER')) {
          const managerRes = await dispatch(methodKey, concretePath, managerToken);
          expect(
            managerRes.status,
            `Expected 403 for MANAGER on ${methodKey.toUpperCase()} ${openApiPath}`,
          ).toBe(403);
          expect(managerRes.body.error.code).toBe('FORBIDDEN');
        }
      }
    }
  });

  it('ships a valid secret-free Postman v2.1 collection covering all core API areas', () => {
    const collectionPath = path.resolve(
      __dirname,
      '..',
      '..',
      'postman',
      'leadpulse.postman_collection.json',
    );
    expect(fs.existsSync(collectionPath)).toBe(true);

    const rawText = fs.readFileSync(collectionPath, 'utf8');
    // Must never embed real secrets, tokens, keys, or seeded demo passwords
    expect(rawText).not.toContain('sk_test_');
    expect(rawText).not.toContain('sk_live_');
    expect(rawText).not.toContain('whsec_');
    expect(rawText).not.toContain('AdminPassword123!');
    expect(rawText).not.toContain('ManagerPassword123!');
    expect(rawText).not.toContain('AgentPassword123!');
    expect(rawText).not.toContain('postgresql://');

    const parsed = JSON.parse(rawText) as {
      info: { schema: string; name: string };
      variable: Array<{ key: string }>;
      item: Array<{ name: string; item: Array<{ name: string }> }>;
    };

    expect(parsed.info.schema).toContain('collection/v2.1.0');
    expect(parsed.variable.map((v) => v.key)).toContain('baseUrl');
    expect(parsed.variable.map((v) => v.key)).toContain('accessToken');
    expect(parsed.variable.map((v) => v.key)).toContain('stripeSignature');

    const totalRequests = parsed.item.reduce((sum, folder) => sum + folder.item.length, 0);
    expect(totalRequests).toBeGreaterThanOrEqual(24);
  });

  it('preserves strict CORS policy, Helmet security headers, and raw-body Stripe webhook verification alongside Swagger', async () => {
    // 1. CORS allows configured origin with credentials: true
    const allowedOriginRes = await request(app)
      .options('/api/v1/leads')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'POST');
    expect(allowedOriginRes.status).toBe(204);
    expect(allowedOriginRes.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(allowedOriginRes.headers['access-control-allow-credentials']).toBe('true');

    // 2. CORS blocks unapproved origin
    const deniedOriginRes = await request(app)
      .get('/health')
      .set('Origin', 'https://untrusted.attacker.example');
    expect(deniedOriginRes.status).toBe(403);
    expect(deniedOriginRes.body.error.code).toBe('CORS_ORIGIN_DENIED');

    // 3. Helmet headers enabled on API routes
    const healthRes = await request(app).get('/health');
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(healthRes.headers['content-security-policy']).toBeDefined();
    expect(healthRes.headers['x-powered-by']).toBeUndefined();

    // 4. Oversized JSON payloads (>100kb) are rejected with 413 PAYLOAD_TOO_LARGE
    const oversizedRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send({ email: 'a@b.com', password: 'x'.repeat(110_000) });
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.body.error.code).toBe('PAYLOAD_TOO_LARGE');

    // 5. Stripe webhook STILL receives raw Buffer body and rejects invalid signature with 400 (no JWT needed)
    const badWebhookRes = await request(app)
      .post('/api/v1/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 't=12345,v1=deadbeef')
      .send('{"id":"evt_bad_sig","type":"checkout.session.completed","livemode":false,"data":{}}');
    expect(badWebhookRes.status).toBe(400);
    expect(badWebhookRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
  });

  it('never leaks sensitive environment secrets in OpenAPI docs, health responses, or error responses', async () => {
    const responses = await Promise.all([
      request(app).get('/api/docs.json'),
      request(app).get('/api/docs/'),
      request(app).get('/health'),
      request(app).get('/api/v1/nonexistent-route'),
      request(app).post('/api/v1/auth/login').send({ email: 'bad' }),
      request(app)
        .post('/api/v1/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .send('{}'),
    ]);

    const combinedText = responses.map((r) => r.text).join('\n');
    for (const secretValue of Object.values(SENTINEL_SECRETS)) {
      expect(combinedText).not.toContain(secretValue);
    }
    expect(combinedText).not.toContain(env.DATABASE_URL);
  });
});
