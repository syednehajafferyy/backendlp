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

describe('AuditEngine Redis 24h cache behavior (key format, TTL, expiration, corruption, outage)', () => {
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
  const managerUser: AuthenticatedUser = {
    id: userId,
    email: 'manager@cache.test',
    role: 'MANAGER',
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
        findByIdInWorkspace: vi.fn(async () => leadRecord),
        createInWorkspace: vi.fn(),
        updateInWorkspace: vi.fn(),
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
        listInWorkspace: vi.fn(),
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

  it('caches under exact key audit:domain:{hostname} for 24h, serves hits with 0 credits, and recomputes after 24h expiry without calling PageSpeed', async () => {
    expect(buildAuditCacheKey('Acme-School.ORG')).toBe('audit:domain:acme-school.org');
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
    const snapshotSpy = vi.fn(async (): Promise<WebsiteContentSnapshot> => ({
      finalUrl: 'https://acme-school.org/',
      httpStatus: 200,
      contentType: 'text/html',
      bytesRead: 1600,
      title: 'Acme School — STEM Academy',
      metaDescription: 'Accredited K-12 STEM programs.',
      lang: 'en',
      h1Count: 1,
      h2Count: 2,
      h3Count: 1,
      h1Headings: ['Acme School STEM Academy'],
      h2Headings: ['Admissions', 'Curriculum'],
      h3Headings: ['Robotics Lab'],
      sampleLinks: ['Admissions (/admissions)'],
      textExcerpt:
        'Acme School offers hands-on STEM education, robotics labs, and personalized mentoring for students across grades K through 12.',
      wordCount: 20,
      linkCount: 6,
      internalLinkCount: 5,
      externalLinkCount: 1,
      imageCount: 4,
      imagesMissingAlt: 2,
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
    const geminiSpy = vi.fn(async () => ({
      status: 'COMPLETED' as const,
      provider: 'gemini' as const,
      model: 'gemini-flash-lite-latest',
      source: 'GEMINI_PRIMARY_AUDIT' as const,
      disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
      analyzedAt: '2026-12-14T06:00:00.000Z',
      summary: 'Clear STEM positioning with missing canonical link and image alt attributes.',
      businessContext: 'K-12 STEM academy.',
      strengths: ['Valid TLSv1.3 certificate and clear contact form.'],
      findings: [
        {
          category: 'SEO' as const,
          severity: 'MEDIUM' as const,
          title: 'Missing canonical link',
          evidence: 'hasCanonicalLink is false in extracted HTML.',
          explanation: 'Search crawlers lack an explicit canonical URL signal.',
          recommendation: 'Add a canonical link element in the document head.',
        },
      ],
      outreachAngle: 'Offer on-page SEO and accessibility quick wins for admissions visibility.',
      error: null,
    }));
    const pageSpeedSpy = vi.fn(async () => {
      throw new Error('PageSpeed must NOT be called by primary Gemini audit engine');
    });

    const service = createAuditEngineService({
      models,
      redis: redisFixture.manager,
      env,
      logger: createLogger({ level: 'silent' }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      domainProbe: probeSpy,
      pageSpeedClient: pageSpeedSpy,
      websiteSnapshotFetcher: snapshotSpy,
      geminiAnalyzer: geminiSpy,
    });

    // 1. Cold miss -> live Gemini audit, writes Redis EX 86400, charges 1 credit, zero PageSpeed calls
    const first = await service.runSingleAudit(managerUser, leadId, false);
    expect(first.fromCache).toBe(false);
    expect(first.creditCharged).toBe(1);
    expect(getCredits()).toBe(4);
    expect(pageSpeedSpy).not.toHaveBeenCalled();
    expect(redisFixture.manager.client.set).toHaveBeenCalledWith(
      'audit:domain:acme-school.org',
      expect.any(String),
      'EX',
      86_400,
    );

    // 2. Warm hit -> returns cached payload, 0 external calls, 0 credits deducted
    const second = await service.runSingleAudit(managerUser, leadId, false);
    expect(second.fromCache).toBe(true);
    expect(second.creditCharged).toBe(0);
    expect(getCredits()).toBe(4);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    expect(geminiSpy).toHaveBeenCalledTimes(1);

    // 3. Advance clock past 24h -> cache expires -> fresh live audit runs
    redisFixture.advanceTimeMs(86_401 * 1000);
    const afterExpiry = await service.runSingleAudit(managerUser, leadId, false);
    expect(afterExpiry.fromCache).toBe(false);
    expect(afterExpiry.creditCharged).toBe(1);
    expect(getCredits()).toBe(3);
    expect(probeSpy).toHaveBeenCalledTimes(2);
    expect(geminiSpy).toHaveBeenCalledTimes(2);
  });

  it('evicts corrupted Redis cache JSON and never treats Redis unavailability as a cache hit', async () => {
    const redisFixture = createFakeTtlRedis(true);
    redisFixture.store.set('audit:domain:acme-school.org', {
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
      websiteSnapshotFetcher: async () => ({
        finalUrl: 'https://acme-school.org/',
        httpStatus: 200,
        contentType: 'text/html',
        bytesRead: 900,
        title: 'Acme School',
        metaDescription: 'STEM programs',
        lang: 'en',
        h1Count: 1,
        h2Count: 1,
        h3Count: 0,
        h1Headings: ['Acme School'],
        h2Headings: ['Programs'],
        h3Headings: [],
        sampleLinks: ['/apply'],
        textExcerpt:
          'Acme School provides STEM education, robotics labs, and personalized mentoring for students across grades K through 12.',
        wordCount: 18,
        linkCount: 2,
        internalLinkCount: 2,
        externalLinkCount: 0,
        imageCount: 1,
        imagesMissingAlt: 0,
        formCount: 1,
        hasContactForm: true,
        hasMailtoLink: false,
        hasTelLink: false,
        hasViewportMeta: true,
        hasCanonicalLink: true,
        hasStructuredData: false,
        sufficientContent: true,
        insufficientReason: null,
        fetchError: null,
      }),
      geminiAnalyzer: async () => ({
        status: 'COMPLETED',
        provider: 'gemini',
        model: 'gemini-flash-lite-latest',
        source: 'GEMINI_PRIMARY_AUDIT',
        disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
        analyzedAt: '2026-12-14T06:00:00.000Z',
        summary: 'Well-structured academy website missing structured data.',
        businessContext: 'STEM school.',
        strengths: ['Valid HTTPS and contact form present.'],
        findings: [
          {
            category: 'SEO',
            severity: 'LOW',
            title: 'Missing JSON-LD structured data',
            evidence: 'hasStructuredData is false.',
            explanation: 'Search engines cannot parse rich organization schema.',
            recommendation: 'Add EducationalOrganization JSON-LD markup.',
          },
        ],
        outreachAngle: 'Add structured data to improve search visibility.',
        error: null,
      }),
    });

    // Corrupt cache entry must be evicted and recomputed live
    const recovered = await service.runSingleAudit(managerUser, leadId, false);
    expect(recovered.fromCache).toBe(false);
    expect(redisFixture.manager.client.del).toHaveBeenCalledWith('audit:domain:acme-school.org');

    // When Redis goes down, engine MUST NOT falsely report fromCache: true
    redisFixture.setReady(false);
    const degraded = await service.runSingleAudit(managerUser, leadId, false);
    expect(degraded.fromCache).toBe(false);
    expect(degraded.creditCharged).toBe(1);
  });

  it('passes http protocol to websiteSnapshotFetcher when SSL validation fails and https when SSL is valid', async () => {
    const redisFixture = createFakeTtlRedis(false);
    const { models } = createMockModels(5);
    const snapshotSpy = vi.fn(
      async (_target: unknown, protocol: 'https' | 'http' = 'https'): Promise<WebsiteContentSnapshot> => ({
        finalUrl: `${protocol}://acme-school.org/`,
        httpStatus: 200,
        contentType: 'text/html',
        bytesRead: 900,
        title: 'Acme School',
        metaDescription: null,
        lang: 'en',
        h1Count: 1,
        h2Count: 1,
        h3Count: 0,
        h1Headings: ['Acme School'],
        h2Headings: ['Programs'],
        h3Headings: [],
        sampleLinks: ['/contact'],
        textExcerpt:
          'Acme School provides STEM education, robotics labs, and personalized mentoring for students across grades K through 12.',
        wordCount: 18,
        linkCount: 1,
        internalLinkCount: 1,
        externalLinkCount: 0,
        imageCount: 0,
        imagesMissingAlt: 0,
        formCount: 0,
        hasContactForm: false,
        hasMailtoLink: false,
        hasTelLink: false,
        hasViewportMeta: true,
        hasCanonicalLink: false,
        hasStructuredData: false,
        sufficientContent: true,
        insufficientReason: null,
        fetchError: null,
      }),
    );

    const mockGemini = async () => ({
      status: 'COMPLETED' as const,
      provider: 'gemini' as const,
      model: 'gemini-flash-lite-latest',
      source: 'GEMINI_PRIMARY_AUDIT' as const,
      disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
      analyzedAt: '2026-12-14T06:00:00.000Z',
      summary: 'Website lacks valid HTTPS certificate and contact form.',
      businessContext: 'K-12 academy.',
      strengths: ['Clear H1 headline.'],
      findings: [
        {
          category: 'TRUST_SECURITY' as const,
          severity: 'HIGH' as const,
          title: 'Invalid SSL certificate',
          evidence: 'sslValid is false (ERR_TLS_CERT_ALTNAME_INVALID).',
          explanation: 'Visitors receive browser security warnings.',
          recommendation: 'Provision a valid TLS certificate for acme-school.org.',
        },
      ],
      outreachAngle: 'Fix broken SSL certificate to stop losing prospective families.',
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
      websiteSnapshotFetcher: snapshotSpy,
      geminiAnalyzer: mockGemini,
    });

    const invalidSslResult = await invalidSslService.runSingleAudit(managerUser, leadId, true);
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
      websiteSnapshotFetcher: snapshotSpy,
      geminiAnalyzer: mockGemini,
    });

    const validSslResult = await validSslService.runSingleAudit(managerUser, leadId, true);
    expect(snapshotSpy).toHaveBeenLastCalledWith(expect.anything(), 'https');
    expect(validSslResult.report.sslValid).toBe(true);
  });

  it('refunds credits honestly when website content is insufficient or Gemini fails without fabricating scores', async () => {
    const redisFixture = createFakeTtlRedis(false);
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
      geminiAnalyzer: async () => {
        throw new Error('Gemini should not be called when content is insufficient');
      },
    });

    await expect(
      insufficientService.runSingleAudit(managerUser, leadId, true),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'INSUFFICIENT_WEBSITE_CONTENT',
    } satisfies Partial<ApiError>);
    expect(getCredits()).toBe(5);

    const failingGeminiService = createAuditEngineService({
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
        responseTimeMs: 350,
        finalUrl: 'https://acme-school.org/',
        redirectChain: [],
        httpError: null,
      }),
      websiteSnapshotFetcher: async () => ({
        finalUrl: 'https://acme-school.org/',
        httpStatus: 200,
        contentType: 'text/html',
        bytesRead: 1200,
        title: 'Acme School',
        metaDescription: 'STEM school',
        lang: 'en',
        h1Count: 1,
        h2Count: 1,
        h3Count: 0,
        h1Headings: ['Acme School'],
        h2Headings: ['Admissions'],
        h3Headings: [],
        sampleLinks: ['/contact'],
        textExcerpt:
          'Acme School offers hands-on STEM education, robotics labs, and personalized mentoring for students across grades K through 12.',
        wordCount: 20,
        linkCount: 1,
        internalLinkCount: 1,
        externalLinkCount: 0,
        imageCount: 1,
        imagesMissingAlt: 0,
        formCount: 1,
        hasContactForm: true,
        hasMailtoLink: false,
        hasTelLink: false,
        hasViewportMeta: true,
        hasCanonicalLink: true,
        hasStructuredData: false,
        sufficientContent: true,
        insufficientReason: null,
        fetchError: null,
      }),
      geminiAnalyzer: async () => ({
        status: 'FAILED',
        provider: 'gemini',
        model: 'gemini-flash-lite-latest',
        source: 'GEMINI_PRIMARY_AUDIT',
        disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
        analyzedAt: null,
        summary: null,
        businessContext: null,
        strengths: [],
        findings: [],
        outreachAngle: null,
        error: 'Gemini API HTTP 503: UNAVAILABLE',
      }),
    });

    await expect(
      failingGeminiService.runSingleAudit(managerUser, leadId, true),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'UPSTREAM_GEMINI_ERROR',
    } satisfies Partial<ApiError>);
    expect(getCredits()).toBe(5);
  });
});

