import type { Prisma } from '@prisma/client';
import type { Logger } from 'pino';
import type { AppEnv } from '../config/env';
import type { RedisManager } from '../config/redis';
import {
  toAuditReportSummaryDto,
  type AuditReportSummaryDto,
  type ModelsRegistry,
} from '../models';
import {
  cachedAuditPayloadSchema,
  type BulkAuditBody,
  type CachedAuditPayload,
} from '../schemas/audit.schema';
import type { AuthenticatedUser } from '../types/express';
import { ApiError } from '../utils/ApiError';
import {
  createBrowserRenderer,
  enhanceSnapshotWithBrowserFallback,
  type BrowserRenderFn,
} from '../utils/browserRenderer';
import {
  probeDomainHealth,
  type DomainHealthProbeResult,
} from '../utils/domainProbe';
import {
  analyzeWebsiteWithGemini,
  createUnavailableGeminiAnalysis,
  GEMINI_ANALYSIS_DISCLAIMER,
  type GeminiAuditAnalysis,
  type GeminiAuditInput,
} from '../utils/geminiAudit';
import { logger as defaultLogger } from '../utils/logger';
import {
  DEFAULT_DUAL_PAGESPEED_TIMEOUT_MS,
  fetchDualStrategyPageSpeed,
  type DualPageSpeedReport,
  type PageSpeedMetrics,
} from '../utils/pageSpeed';
import { runAllSeoChecks } from '../utils/seoChecks';
import { calculateSeoAuditReport, SEO_SCORING_VERSION } from '../utils/seoScoring';
import {
  defaultDnsLookup,
  resolveAndValidateHost,
  type DnsLookupFn,
  type ValidatedResolvedHost,
} from '../utils/ssrf';
import {
  collectTechnicalCrawlSignals,
  type TechnicalCrawlSignals,
} from '../utils/technicalChecks';
import {
  fetchWebsiteSnapshot,
  toWebsiteContentSummary,
  type LinkCandidate,
  type WebsiteContentSnapshot,
} from '../utils/websiteContent';
import { assertLeadAccess } from './lead.service';

export const AUDIT_CACHE_TTL_SECONDS = 86_400; // 24 hours
export const AUDIT_CACHE_SCHEMA_VERSION = 'v2' as const;
export const BULK_AUDIT_CONCURRENCY = 3;
export const LIVE_GEMINI_TIMEOUT_MS = 9_500;

export function buildAuditCacheKey(hostname: string): string {
  return `audit:${AUDIT_CACHE_SCHEMA_VERSION}:domain:${hostname.trim().toLowerCase()}`;
}

export interface AuditExecutionResult {
  readonly leadId: string;
  readonly domain: string;
  readonly opportunityScore: number;
  readonly status: 'AUDITED';
  readonly fromCache: boolean;
  readonly creditCharged: number;
  readonly remainingCredits: number;
  readonly durationMs: number;
  readonly report: AuditReportSummaryDto;
}

export interface BulkAuditItemResult {
  readonly leadId: string;
  readonly success: boolean;
  readonly data?: AuditExecutionResult;
  readonly error?: {
    readonly statusCode: number;
    readonly code: string;
    readonly message: string;
  };
}

export interface BulkAuditSummaryResult {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly results: BulkAuditItemResult[];
}

export interface AuditEngineDependencies {
  readonly models: ModelsRegistry;
  readonly redis: RedisManager;
  readonly env: AppEnv;
  readonly logger?: Logger;
  readonly dnsLookup?: DnsLookupFn;
  readonly domainProbe?: (
    target: ValidatedResolvedHost,
  ) => Promise<DomainHealthProbeResult>;
  readonly pageSpeedClient?: (
    hostname: string,
    protocol?: 'https' | 'http',
  ) => Promise<PageSpeedMetrics>;
  readonly dualPageSpeedClient?: (
    hostnameOrUrl: string,
    protocol?: 'https' | 'http',
  ) => Promise<DualPageSpeedReport>;
  readonly technicalSignalsCollector?: (params: {
    readonly baseUrl: string;
    readonly sampledLinkCandidates: ReadonlyArray<LinkCandidate>;
  }) => Promise<TechnicalCrawlSignals>;
  readonly websiteSnapshotFetcher?: (
    target: ValidatedResolvedHost,
    protocol?: 'https' | 'http',
  ) => Promise<WebsiteContentSnapshot>;
  readonly browserRenderer?: BrowserRenderFn | null;
  readonly geminiAnalyzer?: (
    input: GeminiAuditInput,
  ) => Promise<GeminiAuditAnalysis>;
}

/**
 * Recursively converts structured audit objects to Prisma.InputJsonValue while
 * dropping any `undefined` keys (which Prisma rejects inside InputJsonObject).
 */
function toPrismaJsonValue(value: unknown): Prisma.InputJsonValue | null {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    const result: Array<Prisma.InputJsonValue | null> = [];
    for (const item of value) {
      if (item !== undefined) {
        result.push(toPrismaJsonValue(item));
      }
    }
    return result;
  }
  if (typeof value === 'object') {
    const out: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = toPrismaJsonValue(v);
      }
    }
    return out;
  }
  return String(value);
}

function toJsonPayload(
  payload: CachedAuditPayload,
  meta: { readonly cacheKey: string; readonly fromCache: boolean },
): Prisma.InputJsonObject {
  const tlsPayload: Prisma.InputJsonObject = {
    sslValid: payload.sslValid,
    sslExpiresAt: payload.sslExpiresAt,
    sslDaysRemaining: payload.sslDaysRemaining,
    sslProtocol: payload.sslProtocol,
    sslIssuer: payload.sslIssuer,
    sslError: payload.sslError,
  };
  const httpPayload: Prisma.InputJsonObject = {
    httpStatus: payload.httpStatus,
    responseTimeMs: payload.responseTimeMs,
    finalUrl: payload.finalUrl,
    redirectChain: [...payload.redirectChain],
    httpError: payload.httpError,
    responseHeaders: payload.responseHeaders ? toPrismaJsonValue(payload.responseHeaders) : null,
    httpToHttpsRedirect: payload.httpToHttpsRedirect
      ? toPrismaJsonValue(payload.httpToHttpsRedirect)
      : null,
  };

  return {
    auditEngine: payload.auditEngine,
    scoringVersion: payload.scoringVersion,
    lighthouseMetricsMeasured: payload.lighthouseMetricsMeasured,
    cacheKey: meta.cacheKey,
    fromCache: meta.fromCache,
    hostname: payload.hostname,
    auditedAt: payload.auditedAt,
    measuredTechnical: {
      tls: tlsPayload,
      http: httpPayload,
    },
    tls: tlsPayload,
    http: httpPayload,
    pageSpeed: payload.pageSpeed ? toPrismaJsonValue(payload.pageSpeed) : null,
    technicalSignals: payload.technicalSignals ? toPrismaJsonValue(payload.technicalSignals) : null,
    seoAudit: toPrismaJsonValue(payload.seoAudit),
    scoring: {
      mode: 'LEADSCOPE_V2_WEIGHTED',
      scoringVersion: payload.scoringVersion,
      score: payload.seoAudit.overallScore,
      grade: payload.seoAudit.overallGrade,
    },
    contentSnapshot: toPrismaJsonValue(payload.contentSnapshot),
    aiAnalysis: toPrismaJsonValue(payload.aiAnalysis),
  };
}

export function createAuditEngineService(deps: AuditEngineDependencies) {
  const { models, redis, env } = deps;
  const log = deps.logger ?? defaultLogger;
  const dnsLookup = deps.dnsLookup ?? defaultDnsLookup;
  const domainProbe =
    deps.domainProbe ??
    ((target: ValidatedResolvedHost) =>
      probeDomainHealth(target, { dnsLookup }));

  const websiteSnapshotFetcher =
    deps.websiteSnapshotFetcher ??
    ((target: ValidatedResolvedHost, protocol: 'https' | 'http' = 'https') =>
      fetchWebsiteSnapshot(target, {
        protocol,
        dnsLookup,
      }));

  const browserRenderer: BrowserRenderFn | null =
    deps.browserRenderer !== undefined
      ? deps.browserRenderer
      : env.BROWSER_RENDER_ENABLED
        ? createBrowserRenderer({
            enabled: env.BROWSER_RENDER_ENABLED,
            timeoutMs: env.BROWSER_RENDER_TIMEOUT_MS,
            cloudflareAccountId: env.CLOUDFLARE_ACCOUNT_ID,
            cloudflareApiToken: env.CLOUDFLARE_API_TOKEN,
            browserWsEndpoint: env.BROWSER_WS_ENDPOINT,
            executablePath: env.PLAYWRIGHT_EXECUTABLE_PATH,
            allowLocalSystemBrowser: env.NODE_ENV === 'development',
            dnsLookup,
          })
        : null;

  const dualPageSpeedClient =
    deps.dualPageSpeedClient ??
    ((hostnameOrUrl: string, protocol: 'https' | 'http' = 'https') =>
      fetchDualStrategyPageSpeed(hostnameOrUrl, {
        apiKey: env.PAGESPEED_API_KEY,
        protocol,
        timeoutMs: DEFAULT_DUAL_PAGESPEED_TIMEOUT_MS,
        maxRetries: 0,
      }));

  const technicalSignalsCollector =
    deps.technicalSignalsCollector ??
    ((params: {
      readonly baseUrl: string;
      readonly sampledLinkCandidates: ReadonlyArray<LinkCandidate>;
    }) =>
      collectTechnicalCrawlSignals({
        baseUrl: params.baseUrl,
        sampledLinkCandidates: params.sampledLinkCandidates,
        dnsLookup,
      }));

  const geminiAnalyzer =
    deps.geminiAnalyzer ??
    ((input: GeminiAuditInput) => {
      if (!env.GEMINI_API_KEY) {
        return Promise.resolve(createUnavailableGeminiAnalysis());
      }
      return analyzeWebsiteWithGemini(input, {
        apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL,
        timeoutMs: LIVE_GEMINI_TIMEOUT_MS,
        maxRetries: 0,
        logger: log,
      });
    });

  // Single-flight coalescing map prevents duplicate external calls & double credit charges
  // when concurrent requests hit the exact same workspace + domain simultaneously.
  const inFlightAudits = new Map<
    string,
    Promise<{ readonly payload: CachedAuditPayload; readonly remainingCredits: number }>
  >();

  async function tryReadCache(cacheKey: string): Promise<CachedAuditPayload | null> {
    if (!redis.isReady()) {
      return null;
    }

    try {
      const raw = await redis.client.get(cacheKey);
      if (!raw) {
        return null;
      }

      const parsedJson: unknown = JSON.parse(raw);
      const validated = cachedAuditPayloadSchema.safeParse(parsedJson);
      if (!validated.success) {
        log.warn(
          { cacheKey },
          'Corrupted or incompatible audit cache payload detected in Redis; deleting key and recomputing',
        );
        await redis.client.del(cacheKey).catch(() => undefined);
        return null;
      }

      return validated.data;
    } catch (err: unknown) {
      log.warn(
        {
          cacheKey,
          error: err instanceof Error ? err.message : String(err),
        },
        'Redis cache read failed; falling through to live audit without treating as cache hit',
      );
      return null;
    }
  }

  async function tryWriteCache(
    cacheKey: string,
    payload: CachedAuditPayload,
  ): Promise<void> {
    if (!redis.isReady()) {
      log.warn(
        { cacheKey, redisStatus: redis.getDiagnostics().status },
        'Redis unavailable; skipping 24h audit cache write',
      );
      return;
    }

    try {
      await redis.client.set(
        cacheKey,
        JSON.stringify(payload),
        'EX',
        AUDIT_CACHE_TTL_SECONDS,
      );
    } catch (err: unknown) {
      log.warn(
        {
          cacheKey,
          error: err instanceof Error ? err.message : String(err),
        },
        'Failed to store audit payload in Redis cache',
      );
    }
  }

  async function executeLiveAuditWithCreditAccounting(params: {
    readonly authUser: AuthenticatedUser;
    readonly leadId: string;
    readonly validatedHost: ValidatedResolvedHost;
    readonly cacheKey: string;
  }): Promise<{ readonly payload: CachedAuditPayload; readonly remainingCredits: number }> {
    const deduction = await models.workspace.deductCreditsAtomically({
      workspaceId: params.authUser.workspaceId,
      userId: params.authUser.id,
      amount: 1,
      referenceId: params.leadId,
    });

    if (!deduction.deducted) {
      throw ApiError.forbidden(
        'Insufficient workspace audit credits. Please upgrade your plan to continue running audits.',
        'INSUFFICIENT_CREDITS',
      );
    }

    try {
      // 1. Kick off TLS/HTTP domain probe AND dual-strategy PageSpeed Insights in parallel
      //    so PageSpeed (typically 12–16s) runs concurrently with extraction + browser rendering.
      const pageSpeedPromise: Promise<DualPageSpeedReport | null> = dualPageSpeedClient(
        params.validatedHost.hostname,
        'https',
      ).catch((psErr: unknown) => {
        log.warn(
          {
            hostname: params.validatedHost.hostname,
            error: psErr instanceof Error ? psErr.message : String(psErr),
          },
          'Dual PageSpeed Insights fetch threw unexpectedly; continuing audit without PageSpeed metrics',
        );
        return null;
      });

      const probeResult = await domainProbe(params.validatedHost);
      const targetProtocol: 'https' | 'http' = probeResult.sslValid ? 'https' : 'http';

      // 2. Stage 1 HTTP extraction + Stage 2 browser-rendering fallback for JS-rendered pages
      const httpSnapshot = await websiteSnapshotFetcher(params.validatedHost, targetProtocol);
      const snapshot = await enhanceSnapshotWithBrowserFallback(httpSnapshot, browserRenderer);

      // Failed or unusable extractions abort, refund credit, and are NEVER cached in Redis
      if (!snapshot.sufficientContent) {
        if (snapshot.fetchError || snapshot.httpStatus === null) {
          throw ApiError.badGateway(
            snapshot.fetchError ??
              `Unable to fetch live website content from ${params.validatedHost.hostname}`,
            'WEBSITE_UNREACHABLE',
          );
        }
        throw ApiError.unprocessable(
          snapshot.insufficientReason ??
            'Insufficient real website content extracted to run a reliable SEO audit.',
          undefined,
          'INSUFFICIENT_WEBSITE_CONTENT',
        );
      }

      // 3. Collect technical crawl signals (robots.txt, sitemap.xml, bounded sampled links)
      //    in parallel with the already-running PageSpeed Insights call.
      const effectiveBaseUrl = snapshot.finalUrl || probeResult.finalUrl;
      const technicalSignalsPromise: Promise<TechnicalCrawlSignals | null> =
        technicalSignalsCollector({
          baseUrl: effectiveBaseUrl,
          sampledLinkCandidates: snapshot.sampledLinkCandidates ?? [],
        }).catch((crawlErr: unknown) => {
          log.warn(
            {
              hostname: params.validatedHost.hostname,
              error: crawlErr instanceof Error ? crawlErr.message : String(crawlErr),
            },
            'Technical crawl signals collection failed; continuing with NOT_TESTED crawl checks',
          );
          return null;
        });

      const [technicalSignals, pageSpeed] = await Promise.all([
        technicalSignalsPromise,
        pageSpeedPromise,
      ]);

      // 4. Execute all 10 deterministic SEO check categories & transparent v2.0.0 scoring engine
      const checks = runAllSeoChecks({
        hostname: params.validatedHost.hostname,
        probe: probeResult,
        snapshot,
        technicalSignals,
        pageSpeed,
      });

      const primaryPageSpeed =
        pageSpeed?.mobile.status === 'COMPLETED'
          ? pageSpeed.mobile
          : pageSpeed?.desktop.status === 'COMPLETED'
            ? pageSpeed.desktop
            : null;
      const lighthouseMetricsMeasured = Boolean(
        primaryPageSpeed &&
          (primaryPageSpeed.scores.performance !== null ||
            primaryPageSpeed.scores.seo !== null),
      );

      const seoAudit = calculateSeoAuditReport(checks, {
        domInspectable: snapshot.domInspectable !== false,
        pageSpeedAvailable: primaryPageSpeed !== null,
        extractionWarnings: snapshot.extractionWarnings,
      });

      // 5. Grounded Gemini AI executive synthesis & action plan (NON-FATAL).
      //    Gemini NEVER modifies scores; if Gemini fails or is unavailable, the verified
      //    measured SEO audit STILL succeeds and remains completely usable.
      let aiAnalysis: GeminiAuditAnalysis;
      try {
        aiAnalysis = await geminiAnalyzer({
          hostname: params.validatedHost.hostname,
          probe: probeResult,
          snapshot,
          seoAudit,
          pageSpeed,
          technicalSignals,
        });
      } catch (aiErr: unknown) {
        log.warn(
          {
            hostname: params.validatedHost.hostname,
            error: aiErr instanceof Error ? aiErr.message : String(aiErr),
          },
          'Gemini executive synthesis failed; persisting verified measured SEO audit without AI summary',
        );
        aiAnalysis = {
          status: 'FAILED',
          provider: 'gemini',
          model: env.GEMINI_MODEL ?? null,
          source: 'GEMINI_GROUNDED_SUMMARY',
          disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
          analyzedAt: null,
          summary: null,
          businessContext: null,
          strengths: [],
          findings: [],
          prioritizedActionPlan: [],
          outreachAngle: null,
          error:
            aiErr instanceof Error
              ? aiErr.message.slice(0, 220)
              : 'Gemini AI summary failed unexpectedly',
        };
      }

      const payload: CachedAuditPayload = {
        auditEngine: 'LEADSCOPE_V2',
        scoringVersion: SEO_SCORING_VERSION,
        lighthouseMetricsMeasured,
        hostname: params.validatedHost.hostname,
        performanceScore: primaryPageSpeed?.scores.performance ?? 0,
        seoScore: primaryPageSpeed?.scores.seo ?? 0,
        sslValid: probeResult.sslValid,
        sslExpiresAt: probeResult.sslExpiresAt,
        sslDaysRemaining: probeResult.sslDaysRemaining,
        sslProtocol: probeResult.sslProtocol,
        sslIssuer: probeResult.sslIssuer,
        sslError: probeResult.sslError,
        httpStatus: probeResult.httpStatus,
        responseTimeMs: probeResult.responseTimeMs,
        finalUrl: probeResult.finalUrl,
        redirectChain: [...probeResult.redirectChain],
        httpError: probeResult.httpError,
        responseHeaders: probeResult.responseHeaders ?? null,
        httpToHttpsRedirect: probeResult.httpToHttpsRedirect ?? null,
        opportunityScore: seoAudit.overallScore,
        seoAudit,
        pageSpeed,
        technicalSignals,
        contentSnapshot: toWebsiteContentSummary(snapshot),
        aiAnalysis,
        auditedAt: new Date().toISOString(),
      };

      // Cache successful audits in Redis under versioned v2 key.
      // Avoid caching transient AI failures so subsequent runs can enrich cleanly if desired.
      if (aiAnalysis.status !== 'FAILED') {
        await tryWriteCache(params.cacheKey, payload);
      }

      return {
        payload,
        remainingCredits: deduction.remainingCredits,
      };
    } catch (err: unknown) {
      // Compensating atomic refund on external/upstream failure so credits are never lost
      try {
        await models.workspace.refundCreditsAtomically({
          workspaceId: params.authUser.workspaceId,
          userId: params.authUser.id,
          amount: 1,
          referenceId: params.leadId,
        });
      } catch (refundErr: unknown) {
        log.error(
          {
            workspaceId: params.authUser.workspaceId,
            leadId: params.leadId,
            error: refundErr instanceof Error ? refundErr.message : String(refundErr),
          },
          'Critical: failed to refund audit credit after upstream audit failure',
        );
      }

      throw err;
    }
  }

  async function runSingleAudit(
    authUser: AuthenticatedUser,
    leadId: string,
    forceRefresh = false,
  ): Promise<AuditExecutionResult> {
    const startedAt = Date.now();

    // 1. Workspace isolation + AGENT assignment enforcement
    const lead = await models.lead.findByIdInWorkspace(leadId, authUser.workspaceId);
    const accessibleLead = assertLeadAccess(lead, authUser);

    // 2. Role-gated cache bypass check (ADMIN & MANAGER only)
    if (forceRefresh && authUser.role === 'AGENT') {
      throw ApiError.forbidden(
        'Only ADMIN or MANAGER can force-refresh cached domain audits',
        'FORBIDDEN',
      );
    }

    // 3. Mandatory SSRF + DNS validation (never rely on stored hostname alone)
    const validatedHost = await resolveAndValidateHost(accessibleLead.domain, dnsLookup);
    const cacheKey = buildAuditCacheKey(validatedHost.hostname);

    // 4. 24-hour versioned Redis cache check (skipped on forceRefresh=true)
    if (!forceRefresh) {
      const cached = await tryReadCache(cacheKey);
      if (cached) {
        const report = await models.auditReport.createAndUpdateLead({
          leadId: accessibleLead.id,
          workspaceId: authUser.workspaceId,
          performanceScore: cached.performanceScore,
          seoScore: cached.seoScore,
          sslValid: cached.sslValid,
          httpStatus: cached.httpStatus,
          responseTimeMs: cached.responseTimeMs,
          fromCache: true,
          opportunityScore: cached.opportunityScore,
          rawPayload: toJsonPayload(cached, { cacheKey, fromCache: true }),
        });

        const workspace = await models.workspace.findById(authUser.workspaceId);

        return {
          leadId: accessibleLead.id,
          domain: validatedHost.hostname,
          opportunityScore: cached.opportunityScore,
          status: 'AUDITED',
          fromCache: true,
          creditCharged: 0,
          remainingCredits: workspace?.auditCredits ?? 0,
          durationMs: Math.max(0, Date.now() - startedAt),
          report: toAuditReportSummaryDto(report),
        };
      }
    }

    // 5. Single-flight deduplication for concurrent live requests on same workspace + domain
    const flightKey = `${authUser.workspaceId}:${validatedHost.hostname}:${forceRefresh ? 'force' : 'normal'}`;
    const existingFlight = inFlightAudits.get(flightKey);

    if (existingFlight) {
      const shared = await existingFlight;
      const report = await models.auditReport.createAndUpdateLead({
        leadId: accessibleLead.id,
        workspaceId: authUser.workspaceId,
        performanceScore: shared.payload.performanceScore,
        seoScore: shared.payload.seoScore,
        sslValid: shared.payload.sslValid,
        httpStatus: shared.payload.httpStatus,
        responseTimeMs: shared.payload.responseTimeMs,
        fromCache: true,
        opportunityScore: shared.payload.opportunityScore,
        rawPayload: toJsonPayload(shared.payload, { cacheKey, fromCache: true }),
      });

      const workspace = await models.workspace.findById(authUser.workspaceId);

      return {
        leadId: accessibleLead.id,
        domain: validatedHost.hostname,
        opportunityScore: shared.payload.opportunityScore,
        status: 'AUDITED',
        fromCache: true,
        creditCharged: 0,
        remainingCredits: workspace?.auditCredits ?? shared.remainingCredits,
        durationMs: Math.max(0, Date.now() - startedAt),
        report: toAuditReportSummaryDto(report),
      };
    }

    const livePromise = executeLiveAuditWithCreditAccounting({
      authUser,
      leadId: accessibleLead.id,
      validatedHost,
      cacheKey,
    });

    inFlightAudits.set(flightKey, livePromise);

    let liveResult: { readonly payload: CachedAuditPayload; readonly remainingCredits: number };
    try {
      liveResult = await livePromise;
    } finally {
      inFlightAudits.delete(flightKey);
    }

    const report = await models.auditReport.createAndUpdateLead({
      leadId: accessibleLead.id,
      workspaceId: authUser.workspaceId,
      performanceScore: liveResult.payload.performanceScore,
      seoScore: liveResult.payload.seoScore,
      sslValid: liveResult.payload.sslValid,
      httpStatus: liveResult.payload.httpStatus,
      responseTimeMs: liveResult.payload.responseTimeMs,
      fromCache: false,
      opportunityScore: liveResult.payload.opportunityScore,
      rawPayload: toJsonPayload(liveResult.payload, { cacheKey, fromCache: false }),
    });

    return {
      leadId: accessibleLead.id,
      domain: validatedHost.hostname,
      opportunityScore: liveResult.payload.opportunityScore,
      status: 'AUDITED',
      fromCache: false,
      creditCharged: 1,
      remainingCredits: liveResult.remainingCredits,
      durationMs: Math.max(0, Date.now() - startedAt),
      report: toAuditReportSummaryDto(report),
    };
  }

  async function runBulkAudit(
    authUser: AuthenticatedUser,
    body: BulkAuditBody,
  ): Promise<BulkAuditSummaryResult> {
    if (authUser.role !== 'ADMIN' && authUser.role !== 'MANAGER') {
      throw ApiError.forbidden('Only ADMIN or MANAGER can execute bulk audits', 'FORBIDDEN');
    }

    const leadIds = body.leadIds;
    const results: BulkAuditItemResult[] = new Array<BulkAuditItemResult>(leadIds.length);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < leadIds.length) {
        const index = cursor;
        cursor += 1;
        const currentLeadId = leadIds[index];
        if (!currentLeadId) continue;

        try {
          const data = await runSingleAudit(authUser, currentLeadId, body.forceRefresh);
          results[index] = {
            leadId: currentLeadId,
            success: true,
            data,
          };
        } catch (err: unknown) {
          if (err instanceof ApiError) {
            results[index] = {
              leadId: currentLeadId,
              success: false,
              error: {
                statusCode: err.statusCode,
                code: err.code,
                message: err.message,
              },
            };
          } else {
            results[index] = {
              leadId: currentLeadId,
              success: false,
              error: {
                statusCode: 500,
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Unexpected error while auditing lead',
              },
            };
          }
        }
      }
    };

    const workerCount = Math.min(BULK_AUDIT_CONCURRENCY, leadIds.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const succeeded = results.filter((r) => r.success).length;
    const failed = results.length - succeeded;

    return {
      total: results.length,
      succeeded,
      failed,
      results,
    };
  }

  return {
    runSingleAudit,
    runBulkAudit,
  };
}

export type AuditEngineService = ReturnType<typeof createAuditEngineService>;
