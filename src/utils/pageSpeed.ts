import { z } from 'zod';
import { ApiError } from './ApiError';

export const PAGESPEED_ENDPOINT =
  'https://www.googleapis.com/pagespeedonline/v5/runPagespeed' as const;

export const DEFAULT_PAGESPEED_TIMEOUT_MS = 45_000;
export const DEFAULT_DUAL_PAGESPEED_TIMEOUT_MS = 18_000;
export const DEFAULT_PAGESPEED_MAX_RETRIES = 1;
export const DEFAULT_PAGESPEED_BACKOFF_MS = 500;

const RETRYABLE_HTTP_STATUSES = new Set<number>([429, 500, 502, 503, 504]);

const auditMetricSchema = z
  .object({
    displayValue: z.string().optional(),
    numericValue: z.number().optional(),
  })
  .optional();

const pageSpeedApiSchema = z.object({
  lighthouseResult: z.object({
    finalUrl: z.string().optional(),
    fetchTime: z.string().optional(),
    categories: z.object({
      performance: z.object({
        score: z.number().min(0).max(1),
      }),
      seo: z.object({
        score: z.number().min(0).max(1),
      }),
    }),
    audits: z
      .object({
        'first-contentful-paint': auditMetricSchema,
        'largest-contentful-paint': auditMetricSchema,
        'cumulative-layout-shift': auditMetricSchema,
        'total-blocking-time': auditMetricSchema,
      })
      .optional(),
  }),
});

export interface PageSpeedMetrics {
  readonly performanceScore: number;
  readonly seoScore: number;
  readonly finalUrl: string;
  readonly fetchTime: string | null;
  readonly coreWebVitals: {
    readonly fcp: string | null;
    readonly lcp: string | null;
    readonly cls: string | null;
    readonly tbt: string | null;
  };
}

export interface PageSpeedClientOptions {
  readonly apiKey: string | undefined;
  readonly protocol?: 'https' | 'http';
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function buildSafePageSpeedUrl(
  hostname: string,
  apiKey: string,
  protocol: 'https' | 'http',
): string {
  const url = new URL(PAGESPEED_ENDPOINT);
  url.searchParams.set('url', `${protocol}://${hostname}`);
  url.searchParams.append('category', 'performance');
  url.searchParams.append('category', 'seo');
  url.searchParams.set('strategy', 'mobile');
  url.searchParams.set('key', apiKey);
  return url.toString();
}

/**
 * Fetches Google PageSpeed Insights v5 scores with strict per-attempt timeouts,
 * bounded exponential-backoff retries on transient 429/5xx/timeouts, Zod payload
 * validation, and zero API key leakage in errors or responses.
 */
export async function fetchPageSpeedInsights(
  hostname: string,
  options: PageSpeedClientOptions,
): Promise<PageSpeedMetrics> {
  if (!options.apiKey || options.apiKey.trim().length === 0) {
    throw ApiError.badGateway(
      'Google PageSpeed Insights API key is not configured on this server',
      'PAGESPEED_NOT_CONFIGURED',
    );
  }

  const protocol: 'https' | 'http' = options.protocol ?? 'https';
  const timeoutMs = options.timeoutMs ?? DEFAULT_PAGESPEED_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_PAGESPEED_MAX_RETRIES;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_PAGESPEED_BACKOFF_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  const sleepFn = options.sleepImpl ?? defaultSleep;

  const requestUrl = buildSafePageSpeedUrl(hostname, options.apiKey, protocol);

  let lastFailureReason = 'Google PageSpeed Insights request failed';

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchFn(requestUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        const status = response.status;
        if (RETRYABLE_HTTP_STATUSES.has(status) && attempt < maxRetries) {
          lastFailureReason = `Google PageSpeed Insights returned HTTP ${status}`;
          await sleepFn(baseBackoffMs * Math.pow(2, attempt));
          continue;
        }

        if (status === 429) {
          throw ApiError.badGateway(
            'Google PageSpeed Insights rate limit exceeded',
            'UPSTREAM_PAGESPEED_RATE_LIMITED',
          );
        }

        let upstreamDetail = '';
        try {
          const errBody: unknown = await response.json();
          if (
            typeof errBody === 'object' &&
            errBody !== null &&
            'error' in errBody &&
            typeof errBody.error === 'object' &&
            errBody.error !== null &&
            'message' in errBody.error &&
            typeof errBody.error.message === 'string'
          ) {
            const sanitized = errBody.error.message
              .replace(/key=[^&\s]+/gi, 'key=[REDACTED]')
              .split(options.apiKey)
              .join('[REDACTED]')
              .trim();
            if (sanitized.length > 0) {
              upstreamDetail = `: ${sanitized.slice(0, 220)}`;
            }
          }
        } catch {
          // Ignore unparseable error bodies
        }

        throw ApiError.badGateway(
          `Google PageSpeed Insights upstream error (HTTP ${status})${upstreamDetail}`,
          'UPSTREAM_PAGESPEED_ERROR',
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        throw ApiError.badGateway(
          'Google PageSpeed Insights returned invalid JSON',
          'UPSTREAM_PAGESPEED_ERROR',
        );
      }

      const parsed = pageSpeedApiSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw ApiError.badGateway(
          'Google PageSpeed Insights returned an incomplete or malformed Lighthouse payload',
          'UPSTREAM_PAGESPEED_ERROR',
        );
      }

      const lh = parsed.data.lighthouseResult;
      const audits = lh.audits;

      return {
        performanceScore: Math.round(lh.categories.performance.score * 100),
        seoScore: Math.round(lh.categories.seo.score * 100),
        finalUrl: lh.finalUrl ?? `${protocol}://${hostname}`,
        fetchTime: lh.fetchTime ?? null,
        coreWebVitals: {
          fcp: audits?.['first-contentful-paint']?.displayValue ?? null,
          lcp: audits?.['largest-contentful-paint']?.displayValue ?? null,
          cls: audits?.['cumulative-layout-shift']?.displayValue ?? null,
          tbt: audits?.['total-blocking-time']?.displayValue ?? null,
        },
      };
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }

      const isAbort = err instanceof Error && err.name === 'AbortError';
      lastFailureReason = isAbort
        ? `Google PageSpeed Insights timed out after ${timeoutMs}ms`
        : 'Network error communicating with Google PageSpeed Insights';

      if (attempt < maxRetries) {
        await sleepFn(baseBackoffMs * Math.pow(2, attempt));
        continue;
      }

      throw ApiError.badGateway(lastFailureReason, 'UPSTREAM_PAGESPEED_ERROR');
    } finally {
      clearTimeout(timer);
    }
  }

  throw ApiError.badGateway(lastFailureReason, 'UPSTREAM_PAGESPEED_ERROR');
}

// ============================================================================
// Dual-Strategy PageSpeed Insights v5 Client (Mobile + Desktop, 4 Categories)
// ============================================================================

export type PageSpeedStrategy = 'mobile' | 'desktop';
export type PageSpeedStrategyStatus = 'COMPLETED' | 'UNAVAILABLE' | 'FAILED';
export type DualPageSpeedStatus = 'COMPLETED' | 'PARTIAL' | 'UNAVAILABLE' | 'FAILED';

export interface PageSpeedCategoryScores {
  readonly performance: number | null;
  readonly accessibility: number | null;
  readonly bestPractices: number | null;
  readonly seo: number | null;
}

export interface PageSpeedLabMetrics {
  readonly lcp: string | null;
  readonly lcpMs: number | null;
  readonly fcp: string | null;
  readonly fcpMs: number | null;
  readonly cls: string | null;
  readonly clsValue: number | null;
  readonly tbt: string | null;
  readonly tbtMs: number | null;
  readonly speedIndex: string | null;
  readonly speedIndexMs: number | null;
  readonly tti: string | null;
  readonly ttiMs: number | null;
  readonly ttfb: string | null;
  readonly ttfbMs: number | null;
}

export interface PageSpeedFieldMetrics {
  readonly overallCategory: string | null;
  readonly lcpMs: number | null;
  readonly inpMs: number | null;
  readonly clsValue: number | null;
  readonly fcpMs: number | null;
}

export interface PageSpeedOversizedImages {
  readonly opportunityCount: number;
  readonly totalSavingsBytes: number;
  readonly auditIds: ReadonlyArray<string>;
}

export interface PageSpeedStrategyReport {
  readonly strategy: PageSpeedStrategy;
  readonly status: PageSpeedStrategyStatus;
  readonly finalUrl: string | null;
  readonly fetchTime: string | null;
  readonly scores: PageSpeedCategoryScores;
  readonly labMetrics: PageSpeedLabMetrics;
  readonly fieldMetrics: PageSpeedFieldMetrics | null;
  readonly oversizedImages: PageSpeedOversizedImages | null;
  readonly error: string | null;
}

export interface DualPageSpeedReport {
  readonly status: DualPageSpeedStatus;
  readonly apiKeyConfigured: boolean;
  readonly targetUrl: string;
  readonly fetchedAt: string | null;
  readonly mobile: PageSpeedStrategyReport;
  readonly desktop: PageSpeedStrategyReport;
}

export interface DualPageSpeedClientOptions {
  readonly apiKey: string | undefined;
  readonly protocol?: 'https' | 'http';
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}

const fullCategoryScoreSchema = z
  .object({
    score: z.number().min(0).max(1).nullable().optional(),
  })
  .optional();

const fullAuditItemSchema = z
  .object({
    displayValue: z.string().optional(),
    numericValue: z.number().optional(),
    score: z.number().min(0).max(1).nullable().optional(),
    details: z
      .object({
        overallSavingsBytes: z.number().optional(),
        items: z.array(z.unknown()).optional(),
      })
      .optional(),
  })
  .optional();

const cruxMetricSchema = z
  .object({
    percentile: z.number().optional(),
    category: z.string().optional(),
  })
  .optional();

const fullPageSpeedApiSchema = z.object({
  loadingExperience: z
    .object({
      overall_category: z.string().optional(),
      metrics: z
        .object({
          LARGEST_CONTENTFUL_PAINT_MS: cruxMetricSchema,
          INTERACTION_TO_NEXT_PAINT: cruxMetricSchema,
          CUMULATIVE_LAYOUT_SHIFT_SCORE: cruxMetricSchema,
          FIRST_CONTENTFUL_PAINT_MS: cruxMetricSchema,
        })
        .optional(),
    })
    .optional(),
  lighthouseResult: z.object({
    finalUrl: z.string().optional(),
    fetchTime: z.string().optional(),
    categories: z.object({
      performance: fullCategoryScoreSchema,
      accessibility: fullCategoryScoreSchema,
      'best-practices': fullCategoryScoreSchema,
      seo: fullCategoryScoreSchema,
    }),
    audits: z
      .object({
        'first-contentful-paint': fullAuditItemSchema,
        'largest-contentful-paint': fullAuditItemSchema,
        'cumulative-layout-shift': fullAuditItemSchema,
        'total-blocking-time': fullAuditItemSchema,
        'speed-index': fullAuditItemSchema,
        interactive: fullAuditItemSchema,
        'server-response-time': fullAuditItemSchema,
        'uses-responsive-images': fullAuditItemSchema,
        'uses-optimized-images': fullAuditItemSchema,
        'modern-image-formats': fullAuditItemSchema,
      })
      .optional(),
  }),
});

function createEmptyCategoryScores(): PageSpeedCategoryScores {
  return {
    performance: null,
    accessibility: null,
    bestPractices: null,
    seo: null,
  };
}

function createEmptyLabMetrics(): PageSpeedLabMetrics {
  return {
    lcp: null,
    lcpMs: null,
    fcp: null,
    fcpMs: null,
    cls: null,
    clsValue: null,
    tbt: null,
    tbtMs: null,
    speedIndex: null,
    speedIndexMs: null,
    tti: null,
    ttiMs: null,
    ttfb: null,
    ttfbMs: null,
  };
}

export function createUnavailableStrategyReport(
  strategy: PageSpeedStrategy,
  error: string,
  status: 'UNAVAILABLE' | 'FAILED' = 'UNAVAILABLE',
): PageSpeedStrategyReport {
  return {
    strategy,
    status,
    finalUrl: null,
    fetchTime: null,
    scores: createEmptyCategoryScores(),
    labMetrics: createEmptyLabMetrics(),
    fieldMetrics: null,
    oversizedImages: null,
    error,
  };
}

export function createUnavailableDualPageSpeedReport(
  targetUrl: string,
  reason: string,
  apiKeyConfigured = false,
): DualPageSpeedReport {
  const status: 'UNAVAILABLE' | 'FAILED' = apiKeyConfigured ? 'FAILED' : 'UNAVAILABLE';
  return {
    status,
    apiKeyConfigured,
    targetUrl,
    fetchedAt: null,
    mobile: createUnavailableStrategyReport('mobile', reason, status),
    desktop: createUnavailableStrategyReport('desktop', reason, status),
  };
}

function normalizeScore(score: number | null | undefined): number | null {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(score * 100)));
}

function roundNumber(val: number | undefined, decimals = 0): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return null;
  }
  if (decimals <= 0) {
    return Math.round(val);
  }
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function sanitizePageSpeedError(message: string, apiKey: string): string {
  const withoutParam = message.replace(/key=[^&\s]+/gi, 'key=[REDACTED]');
  const withoutKey = apiKey.length > 0 ? withoutParam.split(apiKey).join('[REDACTED]') : withoutParam;
  return withoutKey.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function buildFullPageSpeedUrl(
  targetUrl: string,
  apiKey: string,
  strategy: PageSpeedStrategy,
): string {
  const url = new URL(PAGESPEED_ENDPOINT);
  url.searchParams.set('url', targetUrl);
  url.searchParams.append('category', 'performance');
  url.searchParams.append('category', 'accessibility');
  url.searchParams.append('category', 'best-practices');
  url.searchParams.append('category', 'seo');
  url.searchParams.set('strategy', strategy);
  url.searchParams.set('key', apiKey);
  return url.toString();
}

function normalizePageSpeedTargetUrl(
  hostnameOrUrl: string,
  protocol: 'https' | 'http',
): string {
  const trimmed = hostnameOrUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `${protocol}://${trimmed}`;
}

async function fetchSinglePageSpeedStrategy(
  targetUrl: string,
  strategy: PageSpeedStrategy,
  options: {
    readonly apiKey: string;
    readonly timeoutMs: number;
    readonly maxRetries: number;
    readonly baseBackoffMs: number;
    readonly fetchFn: typeof fetch;
    readonly sleepFn: (ms: number) => Promise<void>;
  },
): Promise<PageSpeedStrategyReport> {
  const requestUrl = buildFullPageSpeedUrl(targetUrl, options.apiKey, strategy);
  let lastError = `Google PageSpeed Insights (${strategy}) request failed`;

  for (let attempt = 0; attempt <= options.maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);

    try {
      const response = await options.fetchFn(requestUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        const status = response.status;
        if (RETRYABLE_HTTP_STATUSES.has(status) && attempt < options.maxRetries) {
          lastError = `Google PageSpeed Insights (${strategy}) returned HTTP ${status}`;
          await options.sleepFn(options.baseBackoffMs * 2 ** attempt);
          continue;
        }

        if (status === 429) {
          return createUnavailableStrategyReport(
            strategy,
            `Google PageSpeed Insights (${strategy}) rate limit exceeded (HTTP 429)`,
            'FAILED',
          );
        }

        let upstreamDetail = '';
        try {
          const errBody: unknown = await response.json();
          if (
            typeof errBody === 'object' &&
            errBody !== null &&
            'error' in errBody &&
            typeof errBody.error === 'object' &&
            errBody.error !== null &&
            'message' in errBody.error &&
            typeof errBody.error.message === 'string'
          ) {
            const sanitized = sanitizePageSpeedError(errBody.error.message, options.apiKey);
            if (sanitized.length > 0) {
              upstreamDetail = `: ${sanitized}`;
            }
          }
        } catch {
          // Ignore unparseable error bodies
        }

        return createUnavailableStrategyReport(
          strategy,
          `Google PageSpeed Insights (${strategy}) HTTP ${status}${upstreamDetail}`,
          'FAILED',
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        return createUnavailableStrategyReport(
          strategy,
          `Google PageSpeed Insights (${strategy}) returned invalid JSON`,
          'FAILED',
        );
      }

      const parsed = fullPageSpeedApiSchema.safeParse(rawJson);
      if (!parsed.success) {
        return createUnavailableStrategyReport(
          strategy,
          `Google PageSpeed Insights (${strategy}) returned an incomplete Lighthouse payload`,
          'FAILED',
        );
      }

      const lh = parsed.data.lighthouseResult;
      const audits = lh.audits;
      const scores: PageSpeedCategoryScores = {
        performance: normalizeScore(lh.categories.performance?.score),
        accessibility: normalizeScore(lh.categories.accessibility?.score),
        bestPractices: normalizeScore(lh.categories['best-practices']?.score),
        seo: normalizeScore(lh.categories.seo?.score),
      };

      const labMetrics: PageSpeedLabMetrics = {
        lcp: audits?.['largest-contentful-paint']?.displayValue ?? null,
        lcpMs: roundNumber(audits?.['largest-contentful-paint']?.numericValue, 0),
        fcp: audits?.['first-contentful-paint']?.displayValue ?? null,
        fcpMs: roundNumber(audits?.['first-contentful-paint']?.numericValue, 0),
        cls: audits?.['cumulative-layout-shift']?.displayValue ?? null,
        clsValue: roundNumber(audits?.['cumulative-layout-shift']?.numericValue, 3),
        tbt: audits?.['total-blocking-time']?.displayValue ?? null,
        tbtMs: roundNumber(audits?.['total-blocking-time']?.numericValue, 0),
        speedIndex: audits?.['speed-index']?.displayValue ?? null,
        speedIndexMs: roundNumber(audits?.['speed-index']?.numericValue, 0),
        tti: audits?.interactive?.displayValue ?? null,
        ttiMs: roundNumber(audits?.interactive?.numericValue, 0),
        ttfb: audits?.['server-response-time']?.displayValue ?? null,
        ttfbMs: roundNumber(audits?.['server-response-time']?.numericValue, 0),
      };

      const crux = parsed.data.loadingExperience;
      const cruxMetrics = crux?.metrics;
      const hasCruxValues =
        cruxMetrics !== undefined &&
        (cruxMetrics.LARGEST_CONTENTFUL_PAINT_MS?.percentile !== undefined ||
          cruxMetrics.INTERACTION_TO_NEXT_PAINT?.percentile !== undefined ||
          cruxMetrics.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile !== undefined ||
          cruxMetrics.FIRST_CONTENTFUL_PAINT_MS?.percentile !== undefined);

      const fieldMetrics: PageSpeedFieldMetrics | null = hasCruxValues
        ? {
            overallCategory: crux?.overall_category ?? null,
            lcpMs: roundNumber(cruxMetrics?.LARGEST_CONTENTFUL_PAINT_MS?.percentile, 0),
            inpMs: roundNumber(cruxMetrics?.INTERACTION_TO_NEXT_PAINT?.percentile, 0),
            // CrUX reports CLS percentile scaled by 100 (e.g., 5 => 0.05)
            clsValue:
              typeof cruxMetrics?.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile === 'number'
                ? roundNumber(cruxMetrics.CUMULATIVE_LAYOUT_SHIFT_SCORE.percentile / 100, 3)
                : null,
            fcpMs: roundNumber(cruxMetrics?.FIRST_CONTENTFUL_PAINT_MS?.percentile, 0),
          }
        : null;

      // Oversized & unoptimized image opportunities from Lighthouse
      const imageAuditKeys = [
        'uses-responsive-images',
        'uses-optimized-images',
        'modern-image-formats',
      ] as const;
      let totalSavingsBytes = 0;
      let opportunityCount = 0;
      const flaggedAuditIds: string[] = [];

      for (const auditKey of imageAuditKeys) {
        const audit = audits?.[auditKey];
        if (!audit) continue;
        const savings = audit.details?.overallSavingsBytes ?? 0;
        const itemCount = audit.details?.items?.length ?? 0;
        if (savings > 0 || itemCount > 0) {
          totalSavingsBytes += Math.max(0, Math.round(savings));
          opportunityCount += itemCount > 0 ? itemCount : 1;
          flaggedAuditIds.push(auditKey);
        }
      }

      const oversizedImages: PageSpeedOversizedImages | null = audits
        ? {
            opportunityCount,
            totalSavingsBytes,
            auditIds: flaggedAuditIds,
          }
        : null;

      return {
        strategy,
        status: 'COMPLETED',
        finalUrl: lh.finalUrl ?? targetUrl,
        fetchTime: lh.fetchTime ?? null,
        scores,
        labMetrics,
        fieldMetrics,
        oversizedImages,
        error: null,
      };
    } catch (err: unknown) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      lastError = isAbort
        ? `Google PageSpeed Insights (${strategy}) timed out after ${options.timeoutMs}ms`
        : sanitizePageSpeedError(
            err instanceof Error
              ? err.message
              : `Network error communicating with Google PageSpeed Insights (${strategy})`,
            options.apiKey,
          );

      if (attempt < options.maxRetries) {
        await options.sleepFn(options.baseBackoffMs * 2 ** attempt);
        continue;
      }

      return createUnavailableStrategyReport(strategy, lastError, 'FAILED');
    } finally {
      clearTimeout(timer);
    }
  }

  return createUnavailableStrategyReport(strategy, lastError, 'FAILED');
}

/**
 * Fetches real Google PageSpeed Insights v5 Mobile + Desktop reports in parallel
 * across all four Lighthouse categories (Performance, Accessibility, Best Practices, SEO)
 * plus Lab Core Web Vitals, CrUX field metrics, and image optimization savings.
 *
 * Non-fatal by design: if the API key is missing, rate-limited, timed out, or the target
 * site rejects Lighthouse, returns honest UNAVAILABLE / FAILED / PARTIAL status instead
 * of throwing or fabricating scores.
 */
export async function fetchDualStrategyPageSpeed(
  hostnameOrUrl: string,
  options: DualPageSpeedClientOptions,
): Promise<DualPageSpeedReport> {
  const protocol: 'https' | 'http' = options.protocol ?? 'https';
  const targetUrl = normalizePageSpeedTargetUrl(hostnameOrUrl, protocol);
  const apiKey = options.apiKey?.trim() ?? '';

  if (!apiKey) {
    return createUnavailableDualPageSpeedReport(
      targetUrl,
      'PAGESPEED_API_KEY is not configured; Lighthouse scores and Core Web Vitals were not tested.',
      false,
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_DUAL_PAGESPEED_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? 0;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_PAGESPEED_BACKOFF_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  const sleepFn = options.sleepImpl ?? defaultSleep;

  const [mobile, desktop] = await Promise.all([
    fetchSinglePageSpeedStrategy(targetUrl, 'mobile', {
      apiKey,
      timeoutMs,
      maxRetries,
      baseBackoffMs,
      fetchFn,
      sleepFn,
    }),
    fetchSinglePageSpeedStrategy(targetUrl, 'desktop', {
      apiKey,
      timeoutMs,
      maxRetries,
      baseBackoffMs,
      fetchFn,
      sleepFn,
    }),
  ]);

  let status: DualPageSpeedStatus;
  if (mobile.status === 'COMPLETED' && desktop.status === 'COMPLETED') {
    status = 'COMPLETED';
  } else if (mobile.status === 'COMPLETED' || desktop.status === 'COMPLETED') {
    status = 'PARTIAL';
  } else {
    status = 'FAILED';
  }

  return {
    status,
    apiKeyConfigured: true,
    targetUrl,
    fetchedAt: status === 'COMPLETED' || status === 'PARTIAL' ? new Date().toISOString() : null,
    mobile,
    desktop,
  };
}

