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
  type GeminiAuditAnalysis,
  type GeminiAuditInput,
} from '../utils/geminiAudit';
import { logger as defaultLogger } from '../utils/logger';
import type { PageSpeedMetrics } from '../utils/pageSpeed';
import { calculateGeminiOpportunityScore } from '../utils/scoring';
import {
  defaultDnsLookup,
  resolveAndValidateHost,
  type DnsLookupFn,
  type ValidatedResolvedHost,
} from '../utils/ssrf';
import {
  fetchWebsiteSnapshot,
  toWebsiteContentSummary,
  type WebsiteContentSnapshot,
} from '../utils/websiteContent';
import { assertLeadAccess } from './lead.service';

export const AUDIT_CACHE_TTL_SECONDS = 86_400; // 24 hours
export const BULK_AUDIT_CONCURRENCY = 3;

export function buildAuditCacheKey(hostname: string): string {
  return `audit:domain:${hostname.trim().toLowerCase()}`;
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
  readonly websiteSnapshotFetcher?: (
    target: ValidatedResolvedHost,
    protocol?: 'https' | 'http',
  ) => Promise<WebsiteContentSnapshot>;
  readonly browserRenderer?: BrowserRenderFn | null;
  readonly geminiAnalyzer?: (
    input: GeminiAuditInput,
  ) => Promise<GeminiAuditAnalysis>;
}

function serializeAiAnalysis(analysis: GeminiAuditAnalysis): Prisma.InputJsonObject {
  return {
    status: analysis.status,
    provider: analysis.provider,
    model: analysis.model,
    source: analysis.source,
    disclaimer: analysis.disclaimer,
    analyzedAt: analysis.analyzedAt,
    summary: analysis.summary,
    businessContext: analysis.businessContext,
    strengths: [...analysis.strengths],
    findings: analysis.findings.map((finding) => ({
      category: finding.category,
      severity: finding.severity,
      title: finding.title,
      evidence: finding.evidence,
      explanation: finding.explanation,
      recommendation: finding.recommendation,
    })),
    outreachAngle: analysis.outreachAngle,
    error: analysis.error,
  };
}

function serializeContentSnapshot(
  snapshot: CachedAuditPayload['contentSnapshot'],
): Prisma.InputJsonObject {
  const result: Record<string, Prisma.InputJsonValue | null> = {
    finalUrl: snapshot.finalUrl,
    httpStatus: snapshot.httpStatus,
    contentType: snapshot.contentType,
    bytesRead: snapshot.bytesRead,
    title: snapshot.title,
    metaDescription: snapshot.metaDescription,
    lang: snapshot.lang,
    h1Count: snapshot.h1Count,
    h2Count: snapshot.h2Count,
    h3Count: snapshot.h3Count,
    wordCount: snapshot.wordCount,
    linkCount: snapshot.linkCount,
    internalLinkCount: snapshot.internalLinkCount,
    externalLinkCount: snapshot.externalLinkCount,
    imageCount: snapshot.imageCount,
    imagesMissingAlt: snapshot.imagesMissingAlt,
    formCount: snapshot.formCount,
    hasContactForm: snapshot.hasContactForm,
    hasMailtoLink: snapshot.hasMailtoLink,
    hasTelLink: snapshot.hasTelLink,
    hasViewportMeta: snapshot.hasViewportMeta,
    hasCanonicalLink: snapshot.hasCanonicalLink,
    hasStructuredData: snapshot.hasStructuredData,
    sufficientContent: snapshot.sufficientContent,
    insufficientReason: snapshot.insufficientReason,
    fetchError: snapshot.fetchError,
  };

  if (snapshot.h4Count !== undefined) result.h4Count = snapshot.h4Count;
  if (snapshot.h5Count !== undefined) result.h5Count = snapshot.h5Count;
  if (snapshot.h6Count !== undefined) result.h6Count = snapshot.h6Count;
  if (snapshot.charset !== undefined) result.charset = snapshot.charset;
  if (snapshot.contentEncoding !== undefined) result.contentEncoding = snapshot.contentEncoding;
  if (snapshot.decompressedBytes !== undefined) result.decompressedBytes = snapshot.decompressedBytes;
  if (snapshot.truncated !== undefined) result.truncated = snapshot.truncated;
  if (snapshot.decodedOk !== undefined) result.decodedOk = snapshot.decodedOk;
  if (snapshot.htmlDetected !== undefined) result.htmlDetected = snapshot.htmlDetected;
  if (snapshot.botBlocked !== undefined) result.botBlocked = snapshot.botBlocked;
  if (snapshot.jsRenderedShell !== undefined) result.jsRenderedShell = snapshot.jsRenderedShell;
  if (snapshot.domInspectable !== undefined) result.domInspectable = snapshot.domInspectable;
  if (snapshot.extractionQuality !== undefined) result.extractionQuality = snapshot.extractionQuality;
  if (snapshot.extractionSource !== undefined) result.extractionSource = snapshot.extractionSource;
  if (snapshot.browserFallbackAttempted !== undefined) {
    result.browserFallbackAttempted = snapshot.browserFallbackAttempted;
  }
  if (snapshot.browserFallbackUsed !== undefined) {
    result.browserFallbackUsed = snapshot.browserFallbackUsed;
  }
  if (snapshot.browserProvider !== undefined) result.browserProvider = snapshot.browserProvider;
  if (snapshot.extractionWarnings !== undefined) {
    result.extractionWarnings = [...snapshot.extractionWarnings];
  }
  if (snapshot.uninspectableElements !== undefined) {
    result.uninspectableElements = [...snapshot.uninspectableElements];
  }

  return result;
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
  };

  return {
    auditEngine: payload.auditEngine,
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
    pageSpeed: null,
    scoring: { ...payload.scoreBreakdown },
    contentSnapshot: serializeContentSnapshot(payload.contentSnapshot),
    aiAnalysis: serializeAiAnalysis(payload.aiAnalysis),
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
  const geminiConfigured = Boolean(deps.geminiAnalyzer || env.GEMINI_API_KEY);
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
  const geminiAnalyzer =
    deps.geminiAnalyzer ??
    ((input: GeminiAuditInput) =>
      analyzeWebsiteWithGemini(input, {
        apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL,
      }));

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
          'Corrupted audit cache payload detected in Redis; deleting key and recomputing',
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
      if (!geminiConfigured) {
        throw ApiError.badGateway(
          'GEMINI_API_KEY is not configured; cannot execute Gemini website audit.',
          'GEMINI_NOT_CONFIGURED',
        );
      }

      // 1. Independently measure TLS/SSL certificate validity and HTTP reachability/latency
      const probeResult = await domainProbe(params.validatedHost);
      const targetProtocol: 'https' | 'http' = probeResult.sslValid ? 'https' : 'http';

      // 2. Stage 1 HTTP extraction + Stage 2 browser-rendering fallback for JS-rendered/under-rendered pages
      const httpSnapshot = await websiteSnapshotFetcher(params.validatedHost, targetProtocol);
      const snapshot = await enhanceSnapshotWithBrowserFallback(httpSnapshot, browserRenderer);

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
            'Insufficient real website content extracted to run a grounded Gemini AI audit.',
          undefined,
          'INSUFFICIENT_WEBSITE_CONTENT',
        );
      }

      // 3. Primary Gemini AI audit strictly grounded in extracted website data + measured SSL/HTTP
      const aiAnalysis = await geminiAnalyzer({
        hostname: params.validatedHost.hostname,
        probe: probeResult,
        snapshot,
      });

      if (aiAnalysis.status !== 'COMPLETED') {
        const errorCode =
          aiAnalysis.status === 'UNAVAILABLE'
            ? 'GEMINI_NOT_CONFIGURED'
            : 'UPSTREAM_GEMINI_ERROR';
        throw ApiError.badGateway(
          aiAnalysis.error ?? 'Gemini website audit failed to produce valid grounded findings.',
          errorCode,
        );
      }

      // 4. Deterministic opportunity score from independently measured SSL/HTTP + Gemini finding severities
      const scoreBreakdown = calculateGeminiOpportunityScore({
        sslValid: probeResult.sslValid,
        httpStatus: probeResult.httpStatus,
        responseTimeMs: probeResult.responseTimeMs,
        findingSeverities: aiAnalysis.findings.map((finding) => finding.severity),
      });

      const payload: CachedAuditPayload = {
        auditEngine: 'GEMINI',
        lighthouseMetricsMeasured: false,
        hostname: params.validatedHost.hostname,
        // Legacy non-nullable DB columns retained as 0 sentinel; rawPayload explicitly sets
        // lighthouseMetricsMeasured: false and pageSpeed: null so no fake Lighthouse score is shown.
        performanceScore: 0,
        seoScore: 0,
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
        opportunityScore: scoreBreakdown.score,
        scoreBreakdown,
        contentSnapshot: toWebsiteContentSummary(snapshot),
        aiAnalysis,
        auditedAt: new Date().toISOString(),
      };

      await tryWriteCache(params.cacheKey, payload);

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

    // 4. 24-hour Redis cache check (skipped on forceRefresh=true)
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

