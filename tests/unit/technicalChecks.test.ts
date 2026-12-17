import { describe, expect, it } from 'vitest';
import { fetchDualStrategyPageSpeed } from '../../src/utils/pageSpeed';
import { parseRobotsTxt, parseSitemapXml } from '../../src/utils/technicalChecks';

describe('Technical crawl parsers (robots.txt & sitemap.xml)', () => {
  it('parses robots.txt directives, wildcard Disallow: /, and sitemap URLs', () => {
    const openRobots = parseRobotsTxt(
      [
        'User-agent: *',
        'Disallow: /admin',
        'Disallow: /private/',
        'Sitemap: https://example.com/sitemap.xml',
      ].join('\n'),
    );
    expect(openRobots.blocksAllCrawlers).toBe(false);
    expect(openRobots.disallowedPathCount).toBe(2);
    expect(openRobots.sitemapUrls).toEqual(['https://example.com/sitemap.xml']);

    const blockedRobots = parseRobotsTxt(
      ['User-agent: *', 'Disallow: /'].join('\n'),
    );
    expect(blockedRobots.blocksAllCrawlers).toBe(true);

    // User-agent: * with Disallow: / overridden by Allow: / or Allow: /$ should not be flagged
    const allowOverride = parseRobotsTxt(
      ['User-agent: *', 'Allow: /$', 'Disallow: /'].join('\n'),
    );
    expect(allowOverride.blocksAllCrawlers).toBe(false);

    // RFC 9309: explicit Googlebot allowlist overrides User-agent: * Disallow: /
    const googlebotAllowlist = parseRobotsTxt(
      [
        'User-agent: Googlebot',
        'User-agent: Bingbot',
        'Allow: /',
        '',
        'User-agent: *',
        'Disallow: /',
      ].join('\n'),
    );
    expect(googlebotAllowlist.blocksAllCrawlers).toBe(false);

    // Explicit Googlebot Disallow: / must still be flagged as blocking
    const googlebotBlocked = parseRobotsTxt(
      ['User-agent: Googlebot', 'Disallow: /'].join('\n'),
    );
    expect(googlebotBlocked.blocksAllCrawlers).toBe(true);
  });

  it('validates XML sitemap urlset, sitemapindex, and rejects HTML fallback responses', () => {
    const urlset = parseSitemapXml(
      `<?xml version="1.0" encoding="UTF-8"?>
       <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
         <url><loc>https://example.com/</loc></url>
         <url><loc>https://example.com/pricing</loc></url>
       </urlset>`,
    );
    expect(urlset.validXml).toBe(true);
    expect(urlset.sitemapType).toBe('urlset');
    expect(urlset.urlCount).toBe(2);

    const index = parseSitemapXml(
      `<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap></sitemapindex>`,
    );
    expect(index.validXml).toBe(true);
    expect(index.sitemapType).toBe('sitemapindex');
    expect(index.urlCount).toBe(1);

    const htmlFallback = parseSitemapXml('<!doctype html><html><body>404 Not Found</body></html>');
    expect(htmlFallback.validXml).toBe(false);
    expect(htmlFallback.sitemapType).toBe('unknown');
  });
});

describe('fetchDualStrategyPageSpeed (Mobile + Desktop 4 categories + CrUX)', () => {
  it('returns honest UNAVAILABLE without calling fetch when apiKey is missing', async () => {
    let called = false;
    const result = await fetchDualStrategyPageSpeed('example.com', {
      apiKey: '',
      fetchImpl: (async () => {
        called = true;
        throw new Error('Should not be called');
      }) as unknown as typeof fetch,
    });

    expect(called).toBe(false);
    expect(result.status).toBe('UNAVAILABLE');
    expect(result.apiKeyConfigured).toBe(false);
    expect(result.mobile.status).toBe('UNAVAILABLE');
    expect(result.desktop.status).toBe('UNAVAILABLE');
    expect(result.mobile.scores.performance).toBeNull();
  });

  it('fetches Mobile + Desktop in parallel, extracts all 4 Lighthouse scores, CWVs, CrUX INP, and image byte savings', async () => {
    const secretKey = 'AIzaSuperSecretTestKey999';
    const seenUrls: string[] = [];

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      const isMobile = url.includes('strategy=mobile');

      return new Response(
        JSON.stringify({
          loadingExperience: isMobile
            ? {
                overall_category: 'FAST',
                metrics: {
                  LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2100 },
                  INTERACTION_TO_NEXT_PAINT: { percentile: 140 },
                  CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 4 }, // 0.04
                  FIRST_CONTENTFUL_PAINT_MS: { percentile: 1200 },
                },
              }
            : undefined,
          lighthouseResult: {
            finalUrl: 'https://example.com/',
            fetchTime: '2026-12-17T08:00:00.000Z',
            categories: {
              performance: { score: isMobile ? 0.74 : 0.98 },
              accessibility: { score: 0.96 },
              'best-practices': { score: 1.0 },
              seo: { score: 0.92 },
            },
            audits: {
              'largest-contentful-paint': { displayValue: isMobile ? '2.4 s' : '0.9 s', numericValue: isMobile ? 2400 : 900 },
              'first-contentful-paint': { displayValue: '1.1 s', numericValue: 1100 },
              'cumulative-layout-shift': { displayValue: '0.02', numericValue: 0.02 },
              'total-blocking-time': { displayValue: '150 ms', numericValue: 150 },
              'speed-index': { displayValue: '2.5 s', numericValue: 2500 },
              interactive: { displayValue: '2.9 s', numericValue: 2900 },
              'server-response-time': { displayValue: '180 ms', numericValue: 180 },
              'uses-responsive-images': {
                details: { overallSavingsBytes: 120_000, items: [{}, {}] },
              },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const result = await fetchDualStrategyPageSpeed('example.com', {
      apiKey: secretKey,
      fetchImpl: mockFetch,
    });

    expect(seenUrls).toHaveLength(2);
    expect(seenUrls.some((u) => u.includes('strategy=mobile'))).toBe(true);
    expect(seenUrls.some((u) => u.includes('strategy=desktop'))).toBe(true);
    expect(seenUrls[0]).toContain('category=accessibility');
    expect(seenUrls[0]).toContain('category=best-practices');

    expect(result.status).toBe('COMPLETED');
    expect(result.mobile.scores).toEqual({
      performance: 74,
      accessibility: 96,
      bestPractices: 100,
      seo: 92,
    });
    expect(result.desktop.scores.performance).toBe(98);
    expect(result.mobile.fieldMetrics?.inpMs).toBe(140);
    expect(result.mobile.fieldMetrics?.clsValue).toBe(0.04);
    expect(result.mobile.oversizedImages?.totalSavingsBytes).toBe(120_000);
    expect(result.mobile.oversizedImages?.opportunityCount).toBe(2);
  });

  it('returns PARTIAL when one strategy fails and never leaks the API key in error strings', async () => {
    const secretKey = 'AIzaDoNotLeakThisSecret123';
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('strategy=mobile')) {
        return new Response(
          JSON.stringify({
            error: {
              message: `Request failed for key=${secretKey} (${secretKey})`,
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          lighthouseResult: {
            finalUrl: 'https://example.com/',
            categories: {
              performance: { score: 0.91 },
              accessibility: { score: 0.95 },
              'best-practices': { score: 0.92 },
              seo: { score: 0.9 },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const result = await fetchDualStrategyPageSpeed('example.com', {
      apiKey: secretKey,
      fetchImpl: mockFetch,
    });

    expect(result.status).toBe('PARTIAL');
    expect(result.mobile.status).toBe('FAILED');
    expect(result.mobile.error).not.toContain(secretKey);
    expect(result.mobile.error).toContain('[REDACTED]');
    expect(result.desktop.status).toBe('COMPLETED');
    expect(result.desktop.scores.performance).toBe(91);
  });
});
