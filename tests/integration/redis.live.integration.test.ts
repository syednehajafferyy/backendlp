import type { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import type { AppEnv } from '../../src/config/env';
import { createRedisManager, type RedisManager } from '../../src/config/redis';
import { createModels } from '../../src/models';
import { createApiV1Router } from '../../src/routes';
import {
  AUDIT_CACHE_TTL_SECONDS,
  buildAuditCacheKey,
} from '../../src/services/auditEngine.service';
import type { DomainHealthProbeResult } from '../../src/utils/domainProbe';
import {
  GEMINI_ANALYSIS_DISCLAIMER,
  type GeminiAuditAnalysis,
} from '../../src/utils/geminiAudit';
import { createLogger } from '../../src/utils/logger';
import type { WebsiteContentSnapshot } from '../../src/utils/websiteContent';
import {
  cleanTestDatabase,
  createTestPrismaClient,
  loadTestEnv,
} from '../helpers/testDb';

describe('Phase 5 Live Redis Verification — Real ioredis/Memurai + PostgreSQL leadpulse_test', () => {
  let env: AppEnv;
  let prisma: PrismaClient;
  let liveRedis: RedisManager;
  let app: Express;

  const trackedRedisKeys = new Set<string>();

  const domainProbeSpy = vi.fn(async (): Promise<DomainHealthProbeResult> => ({
    sslValid: true,
    sslExpiresAt: '2027-09-01T00:00:00.000Z',
    sslDaysRemaining: 260,
    sslProtocol: 'TLSv1.3',
    sslIssuer: 'Let\'s Encrypt',
    sslError: null,
    httpStatus: 200,
    responseTimeMs: 410,
    finalUrl: 'https://redis-live-cache.example.org/',
    redirectChain: [],
    httpError: null,
  }));

  const snapshotSpy = vi.fn(async (): Promise<WebsiteContentSnapshot> => ({
    finalUrl: 'https://redis-live-cache.example.org/',
    httpStatus: 200,
    contentType: 'text/html',
    bytesRead: 1600,
    title: 'Redis Live Cache Corp',
    metaDescription: 'Enterprise cloud caching solutions.',
    lang: 'en',
    h1Count: 1,
    h2Count: 2,
    h3Count: 0,
    h1Headings: ['Enterprise Cloud Caching'],
    h2Headings: ['Architecture', 'Pricing'],
    h3Headings: [],
    sampleLinks: ['Contact Sales (/contact)'],
    textExcerpt:
      'Redis Live Cache Corp provides high-availability distributed caching clusters for B2B software platforms across global regions.',
    wordCount: 18,
    linkCount: 4,
    internalLinkCount: 4,
    externalLinkCount: 0,
    imageCount: 2,
    imagesMissingAlt: 1,
    formCount: 1,
    hasContactForm: true,
    hasMailtoLink: false,
    hasTelLink: false,
    hasViewportMeta: true,
    hasCanonicalLink: false,
    hasStructuredData: false,
    sufficientContent: true,
    insufficientReason: null,
    fetchError: null,
  }));

  const geminiSpy = vi.fn(async (): Promise<GeminiAuditAnalysis> => ({
    status: 'COMPLETED',
    provider: 'gemini',
    model: 'gemini-flash-lite-latest',
    source: 'GEMINI_PRIMARY_AUDIT',
    disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
    analyzedAt: '2026-12-14T06:20:00.000Z',
    summary: 'Strong HTTPS posture with minor accessibility and canonical SEO opportunities.',
    businessContext: 'Enterprise cloud caching provider.',
    strengths: ['Fast 410 ms HTTPS response with valid TLSv1.3 certificate.'],
    findings: [
      {
        category: 'SEO',
        severity: 'MEDIUM',
        title: 'Missing canonical link tag',
        evidence: 'hasCanonicalLink is false in extracted HTML.',
        explanation: 'Crawlers lack a canonical URL hint.',
        recommendation: 'Add a canonical link element in the page head.',
      },
    ],
    outreachAngle: 'Quick canonical SEO and alt-text fixes can strengthen organic lead capture.',
    error: null,
  }));

  let managerToken: string;
  let agentToken: string;
  let managerUserId: string;
  let workspaceId: string;
  let agentUserId: string;

  beforeAll(async () => {
    env = loadTestEnv({
      RATE_LIMIT_ENABLED: 'false',
      GEMINI_API_KEY: 'gemini_live_redis_test_key',
    });
    prisma = createTestPrismaClient(env);

    const silentLogger = createLogger({ level: 'silent' });
    liveRedis = createRedisManager({
      redisUrl: env.REDIS_URL,
      logger: silentLogger,
    });

    const connected = await liveRedis.connect();
    if (!connected) {
      throw new Error(
        `Live local Redis is required for redis.live.integration.test.ts: ${liveRedis.getDiagnostics().diagnostic}`,
      );
    }

    const models = createModels(prisma);
    const apiRouter = createApiV1Router({
      env,
      models,
      redis: liveRedis,
      logger: silentLogger,
      auditOverrides: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        domainProbe: () => domainProbeSpy(),
        websiteSnapshotFetcher: () => snapshotSpy(),
        geminiAnalyzer: () => geminiSpy(),
      },
    });

    app = createApp({
      env,
      redis: liveRedis,
      logger: silentLogger,
      apiRouter,
    });
  });

  beforeEach(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    vi.clearAllMocks();

    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Redis Live Admin',
      email: 'admin@redis-live.test',
      password: 'Password123!',
      workspaceName: 'Redis Live Agency',
    });
    const adminToken = reg.body.data.accessToken as string;
    workspaceId = reg.body.data.workspace.id as string;

    const mgrCreate = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Redis Live Manager',
        email: 'manager@redis-live.test',
        password: 'Password123!',
        role: 'MANAGER',
      });
    managerUserId = mgrCreate.body.data.id as string;

    const agentCreate = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Redis Live Agent',
        email: 'agent@redis-live.test',
        password: 'Password123!',
        role: 'AGENT',
      });
    agentUserId = agentCreate.body.data.id as string;

    managerToken = (
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'manager@redis-live.test', password: 'Password123!' })
    ).body.data.accessToken as string;

    agentToken = (
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'agent@redis-live.test', password: 'Password123!' })
    ).body.data.accessToken as string;
  });

  afterEach(async () => {
    for (const key of trackedRedisKeys) {
      await liveRedis.client.del(key).catch(() => undefined);
    }
    trackedRedisKeys.clear();
  });

  afterAll(async () => {
    await cleanTestDatabase(prisma, env.DATABASE_URL);
    await liveRedis.disconnect();
    await prisma.$disconnect();
  });

  it('connects via ioredis to real local Redis and reports healthy on /health', async () => {
    expect(liveRedis.isReady()).toBe(true);
    const health = await liveRedis.checkHealth();
    expect(health.available).toBe(true);
    expect(health.status).toBe('ready');
    expect(typeof health.latencyMs).toBe('number');

    const httpHealth = await request(app).get('/health');
    expect(httpHealth.status).toBe(200);
    expect(httpHealth.body.data.status).toBe('ok');
    expect(httpHealth.body.data.redis.available).toBe(true);
    expect(httpHealth.body.data.redis.status).toBe('ready');
    console.log(
      `[live-redis] PING health latencyMs=${String(health.latencyMs)}, /health status=${String(httpHealth.body.data.status)}`,
    );
  });

  it('stores audit in real Redis under audit:domain:{hostname} with 86400s TTL, serves warm hit with 0 credits, and refreshes after controlled expiry', async () => {
    const domain = 'redis-live-cache.example.org';
    const cacheKey = buildAuditCacheKey(domain);
    trackedRedisKeys.add(cacheKey);
    await liveRedis.client.del(cacheKey);

    const leadRes = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        companyName: 'Redis Live Cache Corp',
        domain,
        contactEmail: 'ops@redis-live-cache.example.org',
        assignedToId: agentUserId,
      });
    const leadId = leadRes.body.data.id as string;

    // 1. Cold live audit -> writes real Redis key with EX 86400, charges 1 credit (10 -> 9)
    const first = await request(app)
      .post(`/api/v1/leads/${leadId}/run-audit`)
      .set('Authorization', `Bearer ${agentToken}`);

    expect(first.status).toBe(200);
    expect(first.body.data.fromCache).toBe(false);
    expect(first.body.data.creditCharged).toBe(1);
    expect(first.body.data.remainingCredits).toBe(9);
    expect(domainProbeSpy).toHaveBeenCalledTimes(1);
    expect(geminiSpy).toHaveBeenCalledTimes(1);

    // Inspect real Redis key & TTL directly
    const rawCached = await liveRedis.client.get(cacheKey);
    expect(rawCached).not.toBeNull();
    const pttlMs = await liveRedis.client.pttl(cacheKey);
    expect(pttlMs).toBeGreaterThan((AUDIT_CACHE_TTL_SECONDS - 15) * 1000);
    expect(pttlMs).toBeLessThanOrEqual(AUDIT_CACHE_TTL_SECONDS * 1000);

    // Measure raw Redis GET performance directly
    const rawReadStartNs = process.hrtime.bigint();
    const rawHitCheck = await liveRedis.client.get(cacheKey);
    const rawReadMs = Number(process.hrtime.bigint() - rawReadStartNs) / 1_000_000;
    expect(rawHitCheck).not.toBeNull();

    // 2. Repeat audit -> real Redis cache hit, 0 credits deducted, probes/PageSpeed skipped
    const second = await request(app)
      .post(`/api/v1/leads/${leadId}/run-audit`)
      .set('Authorization', `Bearer ${agentToken}`);

    expect(second.status).toBe(200);
    expect(second.body.data.fromCache).toBe(true);
    expect(second.body.data.creditCharged).toBe(0);
    expect(second.body.data.remainingCredits).toBe(9);
    expect(domainProbeSpy).toHaveBeenCalledTimes(1);
    expect(geminiSpy).toHaveBeenCalledTimes(1);

    console.log(
      `[live-redis] key=${cacheKey} pttlMs=${pttlMs} rawRedisGetMs=${rawReadMs.toFixed(3)} endpointCacheHitDurationMs=${String(second.body.data.durationMs)}`,
    );

    // 3. Controlled expiry via PEXPIRE on isolated test key -> real Redis expires key -> fresh live audit runs
    await liveRedis.client.pexpire(cacheKey, 80);
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(await liveRedis.client.get(cacheKey)).toBeNull();

    const afterExpiry = await request(app)
      .post(`/api/v1/leads/${leadId}/run-audit`)
      .set('Authorization', `Bearer ${agentToken}`);

    expect(afterExpiry.status).toBe(200);
    expect(afterExpiry.body.data.fromCache).toBe(false);
    expect(afterExpiry.body.data.creditCharged).toBe(1);
    expect(afterExpiry.body.data.remainingCredits).toBe(8);
    expect(domainProbeSpy).toHaveBeenCalledTimes(2);
    expect(geminiSpy).toHaveBeenCalledTimes(2);

    const refreshedPttlMs = await liveRedis.client.pttl(cacheKey);
    expect(refreshedPttlMs).toBeGreaterThan((AUDIT_CACHE_TTL_SECONDS - 15) * 1000);

    // 4. Role-gated forceRefresh against live Redis
    const agentForce = await request(app)
      .post(`/api/v1/leads/${leadId}/run-audit?forceRefresh=true`)
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentForce.status).toBe(403);

    const managerForce = await request(app)
      .post(`/api/v1/leads/${leadId}/run-audit?forceRefresh=true`)
      .set('Authorization', `Bearer ${managerToken}`);
    expect(managerForce.status).toBe(200);
    expect(managerForce.body.data.fromCache).toBe(false);
    expect(managerForce.body.data.creditCharged).toBe(1);
    expect(managerForce.body.data.remainingCredits).toBe(7);
  });

  it('evicts corrupted JSON from real Redis and recomputes cleanly', async () => {
    const domain = 'redis-live-corrupt.example.org';
    const cacheKey = buildAuditCacheKey(domain);
    trackedRedisKeys.add(cacheKey);

    const leadRes = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        companyName: 'Corrupt Cache Corp',
        domain,
        contactEmail: 'ops@redis-live-corrupt.example.org',
      });
    const leadId = leadRes.body.data.id as string;

    // Seed deliberately malformed cache JSON into real Redis
    await liveRedis.client.set(cacheKey, '{"corrupted":true,"missingFields":1}', 'EX', 300);
    expect(await liveRedis.client.get(cacheKey)).toContain('"corrupted":true');

    const res = await request(app)
      .post(`/api/v1/leads/${leadId}/run-audit`)
      .set('Authorization', `Bearer ${managerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.fromCache).toBe(false);
    expect(res.body.data.creditCharged).toBe(1);
    expect(domainProbeSpy).toHaveBeenCalledTimes(1);
    expect(geminiSpy).toHaveBeenCalledTimes(1);

    // Real Redis key must now hold valid recomputed audit JSON
    const healedRaw = await liveRedis.client.get(cacheKey);
    expect(healedRaw).not.toBeNull();
    expect(healedRaw).not.toContain('"corrupted":true');
    expect(healedRaw).toContain('"opportunityScore"');
  });

  it('handles unreachable Redis explicitly without falsely reporting cache hits or crashing, and uses documented fallback', async () => {
    const silentLogger = createLogger({ level: 'silent' });
    // Connect a separate RedisManager to an unused local port so the host Memurai service is NEVER stopped
    const unreachableRedis = createRedisManager({
      redisUrl: 'redis://127.0.0.1:16379',
      logger: silentLogger,
    });

    const connected = await unreachableRedis.connect();
    expect(connected).toBe(false);
    expect(unreachableRedis.isReady()).toBe(false);

    const degradedEnv = loadTestEnv({
      REDIS_URL: 'redis://127.0.0.1:16379',
      RATE_LIMIT_ENABLED: 'true',
      GEMINI_API_KEY: 'gemini_live_redis_test_key',
    });

    const models = createModels(prisma);
    const degradedApiRouter = createApiV1Router({
      env: degradedEnv,
      models,
      redis: unreachableRedis,
      logger: silentLogger,
      auditOverrides: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        domainProbe: () => domainProbeSpy(),
        websiteSnapshotFetcher: () => snapshotSpy(),
        geminiAnalyzer: () => geminiSpy(),
      },
    });
    const degradedApp = createApp({
      env: degradedEnv,
      redis: unreachableRedis,
      logger: silentLogger,
      apiRouter: degradedApiRouter,
    });

    try {
      const healthRes = await request(degradedApp).get('/health');
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.data.status).toBe('degraded');
      expect(healthRes.body.data.redis.available).toBe(false);

      const leadRes = await request(degradedApp)
        .post('/api/v1/leads')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          companyName: 'Redis Outage Corp',
          domain: 'redis-outage.example.org',
          contactEmail: 'ops@redis-outage.example.org',
        });
      const leadId = leadRes.body.data.id as string;

      // Two audits while Redis is unreachable MUST both execute live (never falsely treated as cache hit)
      const first = await request(degradedApp)
        .post(`/api/v1/leads/${leadId}/run-audit`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(first.status).toBe(200);
      expect(first.body.data.fromCache).toBe(false);
      expect(first.body.data.creditCharged).toBe(1);
      expect(first.headers['x-ratelimit-store']).toBe('memory-fallback');

      const second = await request(degradedApp)
        .post(`/api/v1/leads/${leadId}/run-audit`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(second.status).toBe(200);
      expect(second.body.data.fromCache).toBe(false);
      expect(second.body.data.creditCharged).toBe(1);
      expect(domainProbeSpy).toHaveBeenCalledTimes(2);
    } finally {
      await unreachableRedis.disconnect();
    }
  });

  it('enforces real Redis-backed rate limiting (X-RateLimit-Store: redis -> 429) against Memurai', async () => {
    const domain = 'redis-live-ratelimit.example.org';
    const cacheKey = buildAuditCacheKey(domain);
    const auditRateKey = `ratelimit:audit:audit:${workspaceId}:${managerUserId}`;
    trackedRedisKeys.add(cacheKey);
    trackedRedisKeys.add(auditRateKey);
    await liveRedis.client.del(cacheKey);
    await liveRedis.client.del(auditRateKey);

    const rateLimitedEnv = loadTestEnv({
      RATE_LIMIT_ENABLED: 'true',
      GEMINI_API_KEY: 'gemini_live_redis_test_key',
    });
    const silentLogger = createLogger({ level: 'silent' });
    const models = createModels(prisma);
    const limitedRouter = createApiV1Router({
      env: rateLimitedEnv,
      models,
      redis: liveRedis,
      logger: silentLogger,
      auditOverrides: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        domainProbe: () => domainProbeSpy(),
        websiteSnapshotFetcher: () => snapshotSpy(),
        geminiAnalyzer: () => geminiSpy(),
      },
    });
    const limitedApp = createApp({
      env: rateLimitedEnv,
      redis: liveRedis,
      logger: silentLogger,
      apiRouter: limitedRouter,
    });

    const leadRes = await request(limitedApp)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        companyName: 'Rate Limit Corp',
        domain,
        contactEmail: 'ops@redis-live-ratelimit.example.org',
      });
    const leadId = leadRes.body.data.id as string;

    // 15 allowed calls (1st is live, 2nd..15th hit live Redis cache with 0 credits)
    for (let i = 0; i < 15; i += 1) {
      const res = await request(limitedApp)
        .post(`/api/v1/leads/${leadId}/run-audit`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(res.status).toBe(200);
      expect(res.headers['x-ratelimit-store']).toBe('redis');
    }

    // 16th call MUST be throttled by real Redis counter
    const throttled = await request(limitedApp)
      .post(`/api/v1/leads/${leadId}/run-audit`)
      .set('Authorization', `Bearer ${managerToken}`);
    expect(throttled.status).toBe(429);
    expect(throttled.headers['x-ratelimit-store']).toBe('redis');
    expect(throttled.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Confirm counter exists in real Redis with positive TTL
    const rawCounter = await liveRedis.client.get(auditRateKey);
    expect(Number(rawCounter)).toBe(16);
    const ratePttl = await liveRedis.client.pttl(auditRateKey);
    expect(ratePttl).toBeGreaterThan(0);
    expect(ratePttl).toBeLessThanOrEqual(60_000);

    // Clean up global API rate-limit key for localhost IP as well
    await liveRedis.client.del('ratelimit:api:api:::ffff:127.0.0.1').catch(() => undefined);
    await liveRedis.client.del('ratelimit:api:api:127.0.0.1').catch(() => undefined);
    await liveRedis.client.del('ratelimit:api:api:::1').catch(() => undefined);
  });
});

