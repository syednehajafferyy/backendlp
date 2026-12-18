import { LeadStatus, PlanTier } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import type { RedisClientLike, RedisManager } from '../../src/config/redis';
import type { LeadWithRelations, ModelsRegistry } from '../../src/models';
import {
  AUDIT_CACHE_TTL_SECONDS,
  buildAuditCacheKey,
  createAuditEngineService,
} from '../../src/services/auditEngine.service';
import type { AuthenticatedUser } from '../../src/types/express';
import { ApiError } from '../../src/utils/ApiError';
import { GEMINI_ANALYSIS_DISCLAIMER } from '../../src/utils/geminiAudit';
import { createLogger } from '../../src/utils/logger';
import {
  createUnavailableDualPageSpeedReport,
  type DualPageSpeedReport,
} from '../../src/utils/pageSpeed';
import type { TechnicalCrawlSignals } from '../../src/utils/technicalChecks';
import type { WebsiteContentSnapshot } from '../../src/utils/websiteContent';

interface InMemoryRedisFixture {
  readonly manager: RedisManager;
  readonly store: Map<string, { value: string; expiresAtMs: number }>;
  setReady(ready: boolean): void;
  advanceTimeMs(ms: number): void;
}

function createFakeTtlRedis(initiallyReady = true): InMemoryRedisFixture {
  let ready = initiallyReady;
  let nowOffsetMs = 0;
  const store = new Map<string, { value: string; expiresAtMs: number }>();

  const currentNow = (): number => Date.now() + nowOffsetMs;

  const client: RedisClientLike = {
    get status(): string {
      return ready ? 'ready' : 'end';
    },
    connect: vi.fn(async () => {}),
    ping: vi.fn(async () => (ready ? 'PONG' : 'ERR')),
    get: vi.fn(async (key: string) => {
      if (!ready) throw new Error('Redis disconnected');
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAtMs <= currentNow()) {
        store.delete(key);
        return null;
      }
      return entry.value;
    }),
    set: vi.fn(async (key: string, value: string, _mode: 'EX', ttlSeconds: number) => {
      if (!ready) throw new Error('Redis disconnected');
      store.set(key, {
        value,
        expiresAtMs: currentNow() + ttlSeconds * 1000,
      });
      return 'OK' as const;
    }),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    incr: vi.fn(async () => 1),
    pexpire: vi.fn(async () => 1),
    pttl: vi.fn(async () => 60000),
    quit: vi.fn(async () => 'OK'),
    disconnect: vi.fn(),
    on: vi.fn(),
  };

  const manager: RedisManager = {
    client,
    isReady: () => ready,
    connect: vi.fn(async () => ready),
    disconnect: vi.fn(async () => {}),
    getDiagnostics: () => ({
      available: ready,
      status: ready ? 'ready' : 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: ready ? null : 'ECONNREFUSED',
      lastErrorAt: null,
      diagnostic: ready ? 'ready' : 'unavailable',
    }),
    checkHealth: vi.fn(async () => ({
      available: ready,
      status: ready ? 'ready' : 'disconnected',
      target: 'redis://127.0.0.1:6379',
      lastConnectedAt: null,
      lastError: ready ? null : 'ECONNREFUSED',
      lastErrorAt: null,
      diagnostic: ready ? 'ready' : 'unavailable',
      latencyMs: ready ? 1 : null,
    })),
  };

  return {
    manager,
    store,
    setReady: (next: boolean) => {
      ready = next;
    },
    advanceTimeMs: (ms: number) => {
      nowOffsetMs += ms;
    },
  };
}

const sampleTechnicalSignals: TechnicalCrawlSignals = {
  robotsTxt: {
    tested: true,
    url: 'https://acme-school.org/robots.txt',
    httpStatus: 200,
    exists: true,
    blocksAllCrawlers: false,
    disallowedPathCount: 1,
    sitemapUrls: ['https://acme-school.org/sitemap.xml'],
    error: null,
  },
  sitemapXml: {
    tested: true,
    url: 'https://acme-school.org/sitemap.xml',
    httpStatus: 200,
    exists: true,
    validXml: true,
    sitemapType: 'urlset',
    urlCount: 24,
    error: null,
  },
  sampledLinks: {
    testedCount: 2,
    okCount: 2,
    redirectedCount: 0,
    brokenCount: 0,
    unverifiedCount: 0,
    items: [
      {
        url: 'https://acme-school.org/admissions',
        linkType: 'internal',
        statusCode: 200,
        redirected: false,
        finalUrl: 'https://acme-school.org/admissions',
        outcome: 'OK',
        note: null,
      },
      {
        url: 'https://acme-school.org/curriculum',
        linkType: 'internal',
        statusCode: 200,
        redirected: false,
        finalUrl: 'https://acme-school.org/curriculum',
        outcome: 'OK',
        note: null,
      },
    ],
  },
};

const sampleDualPageSpeed: DualPageSpeedReport = {
  status: 'COMPLETED',
  apiKeyConfigured: true,
  targetUrl: 'https://acme-school.org',
  fetchedAt: '2026-12-17T06:00:00.000Z',
  mobile: {
    strategy: 'mobile',
    status: 'COMPLETED',
    finalUrl: 'https://acme-school.org/',
    fetchTime: '2026-12-17T06:00:00.000Z',
    scores: { performance: 82, accessibility: 94, bestPractices: 96, seo: 92 },
    labMetrics: {
      lcp: '2.2 s',
      lcpMs: 2200,
      fcp: '1.3 s',
      fcpMs: 1300,
      cls: '0.02',
      clsValue: 0.02,
      tbt: '140 ms',
      tbtMs: 140,
      speedIndex: '2.7 s',
      speedIndexMs: 2700,
      tti: '3.0 s',
      ttiMs: 3000,
      ttfb: '180 ms',
      ttfbMs: 180,
    },
    fieldMetrics: null,
    oversizedImages: { opportunityCount: 0, totalSavingsBytes: 0, auditIds: [] },
    error: null,
  },
  desktop: {
    strategy: 'desktop',
    status: 'COMPLETED',
    finalUrl: 'https://acme-school.org/',
    fetchTime: '2026-12-17T06:00:00.000Z',
    scores: { performance: 95, accessibility: 96, bestPractices: 100, seo: 92 },
    labMetrics: {
      lcp: '1.1 s',
      lcpMs: 1100,
      fcp: '0.6 s',
      fcpMs: 600,
      cls: '0.01',
      clsValue: 0.01,
      tbt: '40 ms',
      tbtMs: 40,
      speedIndex: '1.4 s',
      speedIndexMs: 1400,
      tti: '1.5 s',
      ttiMs: 1500,
      ttfb: '150 ms',
      ttfbMs: 150,
    },
    fieldMetrics: null,
    oversizedImages: { opportunityCount: 0, totalSavingsBytes: 0, auditIds: [] },
    error: null,
  },
};

function makeSnapshot(protocol: 'https' | 'http' = 'https'): WebsiteContentSnapshot {
  return {
    finalUrl: `${protocol}://acme-school.org/`,
    httpStatus: 200,
    contentType: 'text/html; charset=utf-8',
    bytesRead: 1600,
    title: 'Acme School — Accredited K-12 STEM Academy',
    metaDescription:
      'Accredited K-12 STEM programs featuring robotics labs, college prep mentoring, and hands-on engineering workshops.',
    lang: 'en',
    h1Count: 1,
    h2Count: 2,
    h3Count: 1,
    h1Headings: ['Acme School STEM Academy'],
    h2Headings: ['Admissions', 'Curriculum'],
    h3Headings: ['Robotics Lab'],
    sampleLinks: ['Admissions (/admissions)'],
    sampledLinkCandidates: [
      { url: `${protocol}://acme-school.org/admissions`, linkType: 'internal' },
    ],
    textExcerpt:
      'Acme School offers hands-on STEM education, robotics labs, and personalized mentoring for students across grades K through 12.',
    wordCount: 340,
    staticWordCount: 340,
    renderedWordCount: null,
    mainContentWordCount: 290,
    linkCount: 6,
    internalLinkCount: 5,
    externalLinkCount: 1,
    imageCount: 4,
    imagesMissingAlt: 1,
    imagesEmptyAlt: 0,
    imagesDescriptiveAlt: 3,
    imagesWithDimensions: 4,
    formCount: 1,
    hasContactForm: true,
    hasMailtoLink: false,
    hasTelLink: false,
    hasViewportMeta: true,
    viewportContent: 'width=device-width, initial-scale=1',
    viewportBlocksZoom: false,
    hasCanonicalLink: true,
    canonicalUrl: `${protocol}://acme-school.org/`,
    hasStructuredData: false,
    sufficientContent: true,
    insufficientReason: null,
    fetchError: null,
    domInspectable: true,
    extractionSource: 'HTTP_STATIC',
    extractionQuality: 'COMPLETE_HTML',
  };
}

describe('AuditEngine v2 Redis 24h cache, Force Refresh, and resilience behavior', () => {
  const env = parseEnv({
    NODE_ENV: 'test',
    PORT: '4000',
    DATABASE_URL: 'postgresql://postgres:test@127.0.0.1:5432/leadpulse_test?schema=public',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'audit_unit_access_secret_at_least_32_characters_01',
    JWT_REFRESH_SECRET: 'audit_unit_refresh_secret_at_least_32_characters_02',
    CORS_ORIGINS: 'http://localhost:5173',
    PAGESPEED_API_KEY: 'AIzaFakeUnitKey',
  });

  const wsId = '11111111-1111-4111-8111-111111111111';
  const leadId = '22222222-2222-4222-8222-222222222222';
  const userId = '33333333-3333-4333-8333-333333333333';
  const adminUser: AuthenticatedUser = {
    id: userId,
    email: 'syednehajaffery.tms@gmail.com',
    role: 'ADMIN',
    workspaceId: wsId,
  };

  function createMockModels(initialCredits = 10) {
    let credits = initialCredits;
    const now = new Date();
    const leadRecord: LeadWithRelations = {
      id: leadId,
      workspaceId: wsId,
      companyName: 'Acme Academy',
      domain: 'acme-school.org',
      contactEmail: 'it@acme-school.org',
      status: LeadStatus.NEW,
      score: 0,
      assignedToId: userId,
      createdById: userId,
      createdAt: now,
      updatedAt: now,
      assignedTo: null,
      auditReports: [],
    };

    const models: ModelsRegistry = {
      lead: {
        listInWorkspace: vi.fn(),
        findById: vi.fn(async () => leadRecord),
        findByIdInWorkspace: vi.fn(async () => leadRecord),
        createInWorkspace: vi.fn(),
        updateById: vi.fn(),
        updateInWorkspace: vi.fn(),
        deleteById: vi.fn(),
        deleteInWorkspace: vi.fn(),
      },
      workspace: {
        findById: vi.fn(async () => ({
          id: wsId,
          name: 'Test WS',
          slug: 'test-ws',
          auditCredits: credits,
          planTier: PlanTier.PRO,
          createdAt: now,
          updatedAt: now,
        })),
        findBySlug: vi.fn(),
        deductCreditsAtomically: vi.fn(async ({ amount }) => {
          if (credits < amount) {
            return { deducted: false, remainingCredits: credits };
          }
          credits -= amount;
          return { deducted: true, remainingCredits: credits };
        }),
        refundCreditsAtomically: vi.fn(async ({ amount }) => {
          credits += amount;
          return credits;
        }),
        overrideCredits: vi.fn(),
      },
      auditReport: {
        createAndUpdateLead: vi.fn(async (params) => ({
          id: '44444444-4444-4444-8444-444444444444',
          leadId: params.leadId,
          workspaceId: params.workspaceId,
          performanceScore: params.performanceScore,
          seoScore: params.seoScore,
          sslValid: params.sslValid,
          httpStatus: params.httpStatus,
          responseTimeMs: params.responseTimeMs,
          fromCache: params.fromCache,
          rawPayload: params.rawPayload,
          executedAt: now,
        })),
        findLatestByLeadInWorkspace: vi.fn(),
        listByLeadInWorkspace: vi.fn(),
      },
      user: {
        findByEmailWithWorkspace: vi.fn(),
        findPublicById: vi.fn(),
        findByIdWithWorkspace: vi.fn(),
        findByIdInWorkspace: vi.fn(),
        findActiveById: vi.fn(),
        listInWorkspace: vi.fn(),
        listAllActive: vi.fn(),
        createInWorkspace: vi.fn(),
        createWorkspaceAndAdmin: vi.fn(),
      },
      refreshToken: {
        create: vi.fn(),
        findByTokenHash: vi.fn(),
        rotateAtomically: vi.fn(),
        revokeByTokenHash: vi.fn(),
        revokeFamily: vi.fn(),
      },
      billing: {
        recordWebhookAndCreditWorkspace: vi.fn(),
        recordIgnoredWebhook: vi.fn(),
        listWebhookEventsInWorkspace: vi.fn(),
        listRecentTransactionsInWorkspace: vi.fn(),
      },
    };

    return { models, getCredits: () => credits };
  }

  it('caches under versioned key audit:v2:domain:{hostname} for 24h, preserves auditedAt on hits, supports forceRefresh, and recomputes after expiry', async () => {
    expect(buildAuditCacheKey('Acme-School.ORG')).toBe('audit:v2:domain:acme-school.org');
    expect(AUDIT_CACHE_TTL_SECONDS).toBe(86_400);

    const redisFixture = createFakeTtlRedis(true);
    const { models, getCredits } = createMockModels(5);
    const probeSpy = vi.fn(async () => ({
      sslValid: true,
      sslExpiresAt: '2027-06-01T00:00:00.000Z',
      sslDaysRemaining: 180,
      sslProtocol: 'TLSv1.3',
      sslIssuer: "Let's Encrypt",
      sslError: null,
      httpStatus: 200,
      responseTimeMs: 420,
      finalUrl: 'https://acme-school.org/',
      redirectChain: [],
      httpError: null,
    }));
    const snapshotSpy = vi.fn(async () => makeSnapshot('https'));
    const dualPageSpeedSpy = vi.fn(async () => sampleDualPageSpeed);
    const crawlSpy = vi.fn(async () => sampleTechnicalSignals);
    const geminiSpy = vi.fn(async () => ({
      status: 'COMPLETED' as const,
      provider: 'gemini' as const,
      model: 'gemini-flash-lite-latest',
      source: 'GEMINI_GROUNDED_SUMMARY' as const,
      disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
      analyzedAt: '2026-12-17T06:00:00.000Z',
      summary: 'Strong STEM academy website with minor alt text and schema gaps.',
      businessContext: 'K-12 STEM academy.',
      strengths: ['Valid TLSv1.3 certificate and solid mobile/desktop PageSpeed scores.'],
      findings: [
        {
          checkId: 'img.missing_alt',
          category: 'ACCESSIBILITY' as const,
          severity: 'MEDIUM' as const,
          title: 'One image missing alt attribute',
          evidence: '1 of 4 images lacks an alt attribute.',
          explanation: 'Missing alt text weakens image accessibility.',
          recommendation: 'Add descriptive alt text to all informative images.',
        },
      ],
      prioritizedActionPlan: [],
      outreachAngle: 'Offer quick image alt and Schema.org markup enhancements.',
      error: null,
    }));

    const service = createAuditEngineService({
      models,
      redis: redisFixture.manager,
      env,
      logger: createLogger({ level: 'silent' }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      domainProbe: probeSpy,
      dualPageSpeedClient: dualPageSpeedSpy,
      technicalSignalsCollector: crawlSpy,
      websiteSnapshotFetcher: snapshotSpy,
      browserRenderer: null,
      geminiAnalyzer: geminiSpy,
    });

    // 1. Cold miss -> live v2 audit, writes Redis EX 86400, charges 1 credit
    const first = await service.runSingleAudit(adminUser, leadId, false);
    expect(first.fromCache).toBe(false);
    expect(first.creditCharged).toBe(1);
    expect(getCredits()).toBe(4);
    expect(first.report.performanceScore).toBe(82);
    expect(first.report.seoScore).toBe(92);
    expect(dualPageSpeedSpy).toHaveBeenCalledTimes(1);
    expect(crawlSpy).toHaveBeenCalledTimes(1);
    expect(redisFixture.manager.client.set).toHaveBeenCalledWith(
      'audit:v2:domain:acme-school.org',
      expect.any(String),
      'EX',
      86_400,
    );

    const firstRaw = first.report.rawPayload as Record<string, unknown>;
    expect(firstRaw.scoringVersion).toBe('2.0.0');
    expect(firstRaw.auditEngine).toBe('LEADPULSE_V2');
    const originalAuditedAt = firstRaw.auditedAt;

    // 2. Warm hit -> 0 external calls, 0 credits deducted, original auditedAt preserved
    const second = await service.runSingleAudit(adminUser, leadId, false);
    expect(second.fromCache).toBe(true);
    expect(second.creditCharged).toBe(0);
    expect(getCredits()).toBe(4);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(dualPageSpeedSpy).toHaveBeenCalledTimes(1);
    expect(geminiSpy).toHaveBeenCalledTimes(1);
    expect((second.report.rawPayload as Record<string, unknown>).auditedAt).toBe(
      originalAuditedAt,
    );

    // 3. Force Refresh -> bypasses cache and runs fresh audit
    const forced = await service.runSingleAudit(adminUser, leadId, true);
    expect(forced.fromCache).toBe(false);
    expect(forced.creditCharged).toBe(1);
    expect(getCredits()).toBe(3);
    expect(probeSpy).toHaveBeenCalledTimes(2);
    expect(dualPageSpeedSpy).toHaveBeenCalledTimes(2);

    // 4. Advance clock past 24h -> cache expires -> fresh live audit runs
    redisFixture.advanceTimeMs(86_401 * 1000);
    const afterExpiry = await service.runSingleAudit(adminUser, leadId, false);
    expect(afterExpiry.fromCache).toBe(false);
    expect(afterExpiry.creditCharged).toBe(1);
    expect(getCredits()).toBe(2);
    expect(probeSpy).toHaveBeenCalledTimes(3);
  });

  it('evicts corrupted Redis cache JSON and never treats Redis unavailability as a cache hit', async () => {
    const redisFixture = createFakeTtlRedis(true);
    redisFixture.store.set('audit:v2:domain:acme-school.org', {
      value: '{"corrupted":true}',
      expiresAtMs: Date.now() + 60_000,
    });

    const { models } = createMockModels(5);
    const service = createAuditEngineService({
      models,
      redis: redisFixture.manager,
      env,
      logger: createLogger({ level: 'silent' }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      domainProbe: async () => ({
        sslValid: true,
        sslExpiresAt: null,
        sslDaysRemaining: null,
        sslProtocol: 'TLSv1.3',
        sslIssuer: null,
        sslError: null,
        httpStatus: 200,
        responseTimeMs: 300,
        finalUrl: 'https://acme-school.org/',
        redirectChain: [],
        httpError: null,
      }),
      dualPageSpeedClient: async () => sampleDualPageSpeed,
      technicalSignalsCollector: async () => sampleTechnicalSignals,
      websiteSnapshotFetcher: async () => makeSnapshot('https'),
      browserRenderer: null,
      geminiAnalyzer: async () => ({
        status: 'COMPLETED',
        provider: 'gemini',
        model: 'gemini-flash-lite-latest',
        source: 'GEMINI_GROUNDED_SUMMARY',
        disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
        analyzedAt: '2026-12-17T06:00:00.000Z',
        summary: 'Well-structured academy website missing structured data.',
        businessContext: 'STEM school.',
        strengths: ['Valid HTTPS and contact form present.'],
        findings: [
          {
            checkId: 'schema.presence',
            category: 'SEO',
            severity: 'LOW',
            title: 'Missing JSON-LD structured data',
            evidence: 'hasStructuredData is false.',
            explanation: 'Search engines cannot parse rich organization schema.',
            recommendation: 'Add EducationalOrganization JSON-LD markup.',
          },
        ],
        prioritizedActionPlan: [],
        outreachAngle: 'Add structured data to improve search visibility.',
        error: null,
      }),
    });

    // Corrupt cache entry must be evicted and recomputed live
    const recovered = await service.runSingleAudit(adminUser, leadId, false);
    expect(recovered.fromCache).toBe(false);
    expect(redisFixture.manager.client.del).toHaveBeenCalledWith('audit:v2:domain:acme-school.org');

    // When Redis goes down, engine MUST NOT falsely report fromCache: true
    redisFixture.setReady(false);
    const degraded = await service.runSingleAudit(adminUser, leadId, false);
    expect(degraded.fromCache).toBe(false);
    expect(degraded.creditCharged).toBe(1);
  });

  it('passes http protocol to websiteSnapshotFetcher when SSL validation fails and https when SSL is valid', async () => {
    const redisFixture = createFakeTtlRedis(false);
    const { models } = createMockModels(5);
    const snapshotSpy = vi.fn(
      async (_target: unknown, protocol: 'https' | 'http' = 'https'): Promise<WebsiteContentSnapshot> =>
        makeSnapshot(protocol),
    );

    const mockGemini = async () => ({
      status: 'COMPLETED' as const,
      provider: 'gemini' as const,
      model: 'gemini-flash-lite-latest',
      source: 'GEMINI_GROUNDED_SUMMARY' as const,
      disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
      analyzedAt: '2026-12-17T06:00:00.000Z',
      summary: 'Website audited across technical and on-page signals.',
      businessContext: 'K-12 academy.',
      strengths: ['Clear H1 headline.'],
      findings: [
        {
          checkId: 'sec.ssl_valid',
          category: 'TRUST_SECURITY' as const,
          severity: 'HIGH' as const,
          title: 'Invalid SSL certificate',
          evidence: 'sslValid is false (ERR_TLS_CERT_ALTNAME_INVALID).',
          explanation: 'Visitors receive browser security warnings.',
          recommendation: 'Provision a valid TLS certificate for acme-school.org.',
        },
      ],
      prioritizedActionPlan: [],
      outreachAngle: 'Fix broken SSL certificate to protect visitor trust.',
      error: null,
    });

    const invalidSslService = createAuditEngineService({
      models,
      redis: redisFixture.manager,
      env,
      logger: createLogger({ level: 'silent' }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      domainProbe: async () => ({
        sslValid: false,
        sslExpiresAt: null,
        sslDaysRemaining: null,
        sslProtocol: 'TLSv1.3',
        sslIssuer: null,
        sslError: 'ERR_TLS_CERT_ALTNAME_INVALID',
        httpStatus: 200,
        responseTimeMs: 450,
        finalUrl: 'https://acme-school.org/',
        redirectChain: [],
        httpError: null,
      }),
      dualPageSpeedClient: async () =>
        createUnavailableDualPageSpeedReport('https://acme-school.org', 'Unavailable', false),
      technicalSignalsCollector: async () => sampleTechnicalSignals,
      websiteSnapshotFetcher: snapshotSpy,
      browserRenderer: null,
      geminiAnalyzer: mockGemini,
    });

    const invalidSslResult = await invalidSslService.runSingleAudit(adminUser, leadId, true);
    expect(snapshotSpy).toHaveBeenLastCalledWith(expect.anything(), 'http');
    expect(invalidSslResult.report.sslValid).toBe(false);

    const validSslService = createAuditEngineService({
      models,
      redis: redisFixture.manager,
      env,
      logger: createLogger({ level: 'silent' }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      domainProbe: async () => ({
        sslValid: true,
        sslExpiresAt: '2027-06-01T00:00:00.000Z',
        sslDaysRemaining: 180,
        sslProtocol: 'TLSv1.3',
        sslIssuer: "Let's Encrypt",
        sslError: null,
        httpStatus: 200,
        responseTimeMs: 320,
        finalUrl: 'https://acme-school.org/',
        redirectChain: [],
        httpError: null,
      }),
      dualPageSpeedClient: async () => sampleDualPageSpeed,
      technicalSignalsCollector: async () => sampleTechnicalSignals,
      websiteSnapshotFetcher: snapshotSpy,
      browserRenderer: null,
      geminiAnalyzer: mockGemini,
    });

    const validSslResult = await validSslService.runSingleAudit(adminUser, leadId, true);
    expect(snapshotSpy).toHaveBeenLastCalledWith(expect.anything(), 'https');
    expect(validSslResult.report.sslValid).toBe(true);
    // Valid SSL + strong PageSpeed must score strictly higher than broken SSL
    expect(validSslResult.opportunityScore).toBeGreaterThan(invalidSslResult.opportunityScore);
  });

  it('refunds credits and never caches failed extractions, while succeeding cleanly when Gemini fails', async () => {
    const redisFixture = createFakeTtlRedis(true);
    const { models, getCredits } = createMockModels(5);

    const insufficientService = createAuditEngineService({
      models,
      redis: redisFixture.manager,
      env,
      logger: createLogger({ level: 'silent' }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      domainProbe: async () => ({
        sslValid: true,
        sslExpiresAt: null,
        sslDaysRemaining: null,
        sslProtocol: 'TLSv1.3',
        sslIssuer: null,
        sslError: null,
        httpStatus: 200,
        responseTimeMs: 250,
        finalUrl: 'https://acme-school.org/',
        redirectChain: [],
        httpError: null,
      }),
      dualPageSpeedClient: async () =>
        createUnavailableDualPageSpeedReport('https://acme-school.org', 'Unavailable', false),
      technicalSignalsCollector: async () => sampleTechnicalSignals,
      websiteSnapshotFetcher: async () => ({
        finalUrl: 'https://acme-school.org/',
        httpStatus: 200,
        contentType: 'text/html',
        bytesRead: 35,
        title: null,
        metaDescription: null,
        lang: null,
        h1Count: 0,
        h2Count: 0,
        h3Count: 0,
        h1Headings: [],
        h2Headings: [],
        h3Headings: [],
        sampleLinks: [],
        textExcerpt: 'Coming soon.',
        wordCount: 2,
        linkCount: 0,
        internalLinkCount: 0,
        externalLinkCount: 0,
        imageCount: 0,
        imagesMissingAlt: 0,
        formCount: 0,
        hasContactForm: false,
        hasMailtoLink: false,
        hasTelLink: false,
        hasViewportMeta: false,
        hasCanonicalLink: false,
        hasStructuredData: false,
        sufficientContent: false,
        insufficientReason: 'Extracted visible text is below minimum threshold',
        fetchError: null,
      }),
      browserRenderer: null,
      geminiAnalyzer: async () => {
        throw new Error('Gemini should not be called when content is insufficient');
      },
    });

    await expect(
      insufficientService.runSingleAudit(adminUser, leadId, true),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'INSUFFICIENT_WEBSITE_CONTENT',
    } satisfies Partial<ApiError>);
    expect(getCredits()).toBe(5);
    // Failed extraction must NEVER be cached in Redis
    expect(redisFixture.store.size).toBe(0);

    // Phase 5 requirement: If Gemini fails, the measured SEO audit MUST STILL SUCCEED!
    const failingGeminiService = createAuditEngineService({
      models,
      redis: redisFixture.manager,
      env,
      logger: createLogger({ level: 'silent' }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      domainProbe: async () => ({
        sslValid: true,
        sslExpiresAt: '2027-06-01T00:00:00.000Z',
        sslDaysRemaining: 180,
        sslProtocol: 'TLSv1.3',
        sslIssuer: "Let's Encrypt",
        sslError: null,
        httpStatus: 200,
        responseTimeMs: 350,
        finalUrl: 'https://acme-school.org/',
        redirectChain: [],
        httpError: null,
      }),
      dualPageSpeedClient: async () => sampleDualPageSpeed,
      technicalSignalsCollector: async () => sampleTechnicalSignals,
      websiteSnapshotFetcher: async () => makeSnapshot('https'),
      browserRenderer: null,
      geminiAnalyzer: async () => ({
        status: 'FAILED',
        provider: 'gemini',
        model: 'gemini-flash-lite-latest',
        source: 'GEMINI_GROUNDED_SUMMARY',
        disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
        analyzedAt: null,
        summary: null,
        businessContext: null,
        strengths: [],
        findings: [],
        prioritizedActionPlan: [],
        outreachAngle: null,
        error: 'Gemini API HTTP 503: UNAVAILABLE',
      }),
    });

    const resilientResult = await failingGeminiService.runSingleAudit(adminUser, leadId, true);
    expect(resilientResult.status).toBe('AUDITED');
    expect(resilientResult.opportunityScore).toBeGreaterThan(50);
    expect(getCredits()).toBe(4);
    const raw = resilientResult.report.rawPayload as Record<string, unknown>;
    const ai = raw.aiAnalysis as Record<string, unknown>;
    expect(ai.status).toBe('FAILED');
    expect(raw.seoAudit).toBeTruthy();
    // Transient AI failure is not cached in Redis so future runs can obtain AI synthesis
    expect(redisFixture.store.size).toBe(0);
  });
});
