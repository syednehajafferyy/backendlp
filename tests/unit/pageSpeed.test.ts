import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/utils/ApiError';
import { fetchPageSpeedInsights } from '../../src/utils/pageSpeed';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const VALID_PAGESPEED_BODY = {
  lighthouseResult: {
    finalUrl: 'https://acme-school.org/',
    fetchTime: '2026-12-11T05:00:00.000Z',
    categories: {
      performance: { score: 0.42 },
      seo: { score: 0.58 },
    },
    audits: {
      'first-contentful-paint': { displayValue: '2.4 s' },
      'largest-contentful-paint': { displayValue: '4.1 s' },
      'cumulative-layout-shift': { displayValue: '0.12' },
      'total-blocking-time': { displayValue: '390 ms' },
    },
  },
};

describe('Google PageSpeed Insights v5 client', () => {
  const noOpSleep = vi.fn(async () => {});

  it('parses valid Lighthouse performance, SEO, and Core Web Vitals scores', async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      makeJsonResponse(200, VALID_PAGESPEED_BODY),
    );

    const metrics = await fetchPageSpeedInsights('acme-school.org', {
      apiKey: 'AIzaTestSecretKey999',
      fetchImpl: mockFetch,
      sleepImpl: noOpSleep,
    });

    expect(metrics).toEqual({
      performanceScore: 42,
      seoScore: 58,
      finalUrl: 'https://acme-school.org/',
      fetchTime: '2026-12-11T05:00:00.000Z',
      coreWebVitals: {
        fcp: '2.4 s',
        lcp: '4.1 s',
        cls: '0.12',
        tbt: '390 ms',
      },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const firstUrl = String(mockFetch.mock.calls[0]?.[0] ?? '');
    expect(firstUrl).toContain('url=https%3A%2F%2Facme-school.org');
  });

  it('uses http:// target URL when explicitly requested for broken-SSL/HTTP-only domains', async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      makeJsonResponse(200, VALID_PAGESPEED_BODY),
    );

    await fetchPageSpeedInsights('acma.org', {
      apiKey: 'AIzaTestSecretKey999',
      protocol: 'http',
      fetchImpl: mockFetch,
      sleepImpl: noOpSleep,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const calledUrl = String(mockFetch.mock.calls[0]?.[0] ?? '');
    expect(calledUrl).toContain('url=http%3A%2F%2Facma.org');
  });

  it('fails cleanly with 502 PAGESPEED_NOT_CONFIGURED when API key is missing', async () => {
    const mockFetch = vi.fn<typeof fetch>();

    try {
      await fetchPageSpeedInsights('acme-school.org', {
        apiKey: undefined,
        fetchImpl: mockFetch,
      });
      expect.unreachable('Expected ApiError');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.statusCode).toBe(502);
        expect(err.code).toBe('PAGESPEED_NOT_CONFIGURED');
      }
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('retries transient 503/429 responses with exponential backoff and succeeds', async () => {
    const sleepSpy = vi.fn(async () => {});
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeJsonResponse(503, { error: 'unavailable' }))
      .mockResolvedValueOnce(makeJsonResponse(429, { error: 'quota' }))
      .mockResolvedValueOnce(makeJsonResponse(200, VALID_PAGESPEED_BODY));

    const result = await fetchPageSpeedInsights('acme-school.org', {
      apiKey: 'AIzaTestSecretKey999',
      maxRetries: 2,
      baseBackoffMs: 100,
      fetchImpl: mockFetch,
      sleepImpl: sleepSpy,
    });

    expect(result.performanceScore).toBe(42);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(sleepSpy).toHaveBeenNthCalledWith(1, 100);
    expect(sleepSpy).toHaveBeenNthCalledWith(2, 200);
  });

  it('handles timeouts, malformed payloads, and permanent errors as 502 without leaking the API key', async () => {
    const secretKey = 'AIzaNEVER_LEAK_THIS_KEY_12345';

    // 1. Timeout AbortError
    const abortFetch = vi.fn<typeof fetch>(async () => {
      const err = new Error(`Aborted request to ?key=${secretKey}`);
      err.name = 'AbortError';
      throw err;
    });

    try {
      await fetchPageSpeedInsights('acme-school.org', {
        apiKey: secretKey,
        maxRetries: 1,
        baseBackoffMs: 1,
        fetchImpl: abortFetch,
        sleepImpl: noOpSleep,
      });
      expect.unreachable('Expected timeout error');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.statusCode).toBe(502);
        expect(err.message).not.toContain(secretKey);
      }
    }
    expect(abortFetch).toHaveBeenCalledTimes(2);

    // 2. Malformed Lighthouse JSON
    const malformedFetch = vi.fn<typeof fetch>(async () =>
      makeJsonResponse(200, { lighthouseResult: { categories: {} } }),
    );
    await expect(
      fetchPageSpeedInsights('acme-school.org', {
        apiKey: secretKey,
        fetchImpl: malformedFetch,
        sleepImpl: noOpSleep,
      }),
    ).rejects.toThrow(/incomplete or malformed/i);

    // 3. Non-retryable 403 does NOT retry
    const forbiddenFetch = vi.fn<typeof fetch>(async () =>
      makeJsonResponse(403, { error: 'bad key' }),
    );
    await expect(
      fetchPageSpeedInsights('acme-school.org', {
        apiKey: secretKey,
        maxRetries: 2,
        fetchImpl: forbiddenFetch,
        sleepImpl: noOpSleep,
      }),
    ).rejects.toThrow(/HTTP 403/);
    expect(forbiddenFetch).toHaveBeenCalledTimes(1);
  });
});

