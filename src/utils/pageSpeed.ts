import { z } from 'zod';
import { ApiError } from './ApiError';

export const PAGESPEED_ENDPOINT =
  'https://www.googleapis.com/pagespeedonline/v5/runPagespeed' as const;

export const DEFAULT_PAGESPEED_TIMEOUT_MS = 45_000;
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

