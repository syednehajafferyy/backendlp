import { describe, expect, it } from 'vitest';
import type { DomainHealthProbeResult } from '../../src/utils/domainProbe';
import {
  createUnavailableDualPageSpeedReport,
  createUnavailableStrategyReport,
  type DualPageSpeedReport,
} from '../../src/utils/pageSpeed';
import { runAllSeoChecks, type SeoCheckEngineInput } from '../../src/utils/seoChecks';
import {
  calculateSeoAuditReport,
  SEO_CATEGORY_DEFINITIONS,
  SEO_SCORING_VERSION,
} from '../../src/utils/seoScoring';
import type { TechnicalCrawlSignals } from '../../src/utils/technicalChecks';
import type { WebsiteContentSnapshot } from '../../src/utils/websiteContent';

const healthyProbe: DomainHealthProbeResult = {
  sslValid: true,
  sslExpiresAt: '2027-08-01T00:00:00.000Z',
  sslDaysRemaining: 220,
  sslProtocol: 'TLSv1.3',
  sslIssuer: 'DigiCert',
  sslError: null,
  httpStatus: 200,
  responseTimeMs: 180,
  finalUrl: 'https://enterprise.example/',
  redirectChain: [],
  httpError: null,
  responseHeaders: {
    strictTransportSecurity: 'max-age=63072000; includeSubDomains',
    contentSecurityPolicy: "default-src 'self'",
    xFrameOptions: 'DENY',
    xContentTypeOptions: 'nosniff',
    referrerPolicy: 'strict-origin-when-cross-origin',
    permissionsPolicy: 'geolocation=()',
    xRobotsTag: null,
    contentEncoding: 'br',
    cacheControl: 'public, max-age=3600',
    server: 'cloudflare',
  },
  httpToHttpsRedirect: {
    tested: true,
    redirectsToHttps: true,
    statusCode: 301,
    location: 'https://enterprise.example/',
    error: null,
  },
};

const healthyTechnical: TechnicalCrawlSignals = {
  robotsTxt: {
    tested: true,
    url: 'https://enterprise.example/robots.txt',
    httpStatus: 200,
    exists: true,
    blocksAllCrawlers: false,
    disallowedPathCount: 2,
    sitemapUrls: ['https://enterprise.example/sitemap.xml'],
    error: null,
  },
  sitemapXml: {
    tested: true,
    url: 'https://enterprise.example/sitemap.xml',
    httpStatus: 200,
    exists: true,
    validXml: true,
    sitemapType: 'urlset',
    urlCount: 48,
    error: null,
  },
  sampledLinks: {
    testedCount: 4,
    okCount: 4,
    redirectedCount: 0,
    brokenCount: 0,
    unverifiedCount: 0,
    items: [
      {
        url: 'https://enterprise.example/pricing',
        linkType: 'internal',
        statusCode: 200,
        redirected: false,
        finalUrl: 'https://enterprise.example/pricing',
        outcome: 'OK',
        note: null,
      },
      {
        url: 'https://enterprise.example/docs',
        linkType: 'internal',
        statusCode: 200,
        redirected: false,
        finalUrl: 'https://enterprise.example/docs',
        outcome: 'OK',
        note: null,
      },
      {
        url: 'https://enterprise.example/about',
        linkType: 'internal',
        statusCode: 200,
        redirected: false,
        finalUrl: 'https://enterprise.example/about',
        outcome: 'OK',
        note: null,
      },
      {
        url: 'https://status.vendor.example/',
        linkType: 'external',
        statusCode: 200,
        redirected: false,
        finalUrl: 'https://status.vendor.example/',
        outcome: 'OK',
        note: null,
      },
    ],
  },
};

const strongPageSpeed: DualPageSpeedReport = {
  status: 'COMPLETED',
  apiKeyConfigured: true,
  targetUrl: 'https://enterprise.example',
  fetchedAt: '2026-12-17T08:00:00.000Z',
  mobile: {
    strategy: 'mobile',
    status: 'COMPLETED',
    finalUrl: 'https://enterprise.example/',
    fetchTime: '2026-12-17T08:00:00.000Z',
    scores: { performance: 93, accessibility: 96, bestPractices: 100, seo: 100 },
    labMetrics: {
      lcp: '1.8 s',
      lcpMs: 1800,
      fcp: '0.9 s',
      fcpMs: 900,
      cls: '0.01',
      clsValue: 0.01,
      tbt: '80 ms',
      tbtMs: 80,
      speedIndex: '2.1 s',
      speedIndexMs: 2100,
      tti: '2.3 s',
      ttiMs: 2300,
      ttfb: '140 ms',
      ttfbMs: 140,
    },
    fieldMetrics: {
      overallCategory: 'FAST',
      lcpMs: 1900,
      inpMs: 110,
      clsValue: 0.02,
      fcpMs: 1000,
    },
    oversizedImages: { opportunityCount: 0, totalSavingsBytes: 0, auditIds: [] },
    error: null,
  },
  desktop: {
    strategy: 'desktop',
    status: 'COMPLETED',
    finalUrl: 'https://enterprise.example/',
    fetchTime: '2026-12-17T08:00:00.000Z',
    scores: { performance: 99, accessibility: 98, bestPractices: 100, seo: 100 },
    labMetrics: {
      lcp: '0.8 s',
      lcpMs: 800,
      fcp: '0.4 s',
      fcpMs: 400,
      cls: '0',
      clsValue: 0,
      tbt: '20 ms',
      tbtMs: 20,
      speedIndex: '1.0 s',
      speedIndexMs: 1000,
      tti: '1.1 s',
      ttiMs: 1100,
      ttfb: '110 ms',
      ttfbMs: 110,
    },
    fieldMetrics: null,
    oversizedImages: { opportunityCount: 0, totalSavingsBytes: 0, auditIds: [] },
    error: null,
  },
};

function createRichSnapshot(
  overrides: Partial<WebsiteContentSnapshot> = {},
): WebsiteContentSnapshot {
  return {
    finalUrl: 'https://enterprise.example/',
    httpStatus: 200,
    contentType: 'text/html; charset=utf-8',
    bytesRead: 42_000,
    title: 'Enterprise Cloud — Automated Data Security Platform',
    metaDescription:
      'Protect enterprise cloud workloads with automated compliance monitoring, zero-trust telemetry, and continuous auditing across multi-cloud teams.',
    lang: 'en',
    h1Count: 1,
    h2Count: 4,
    h3Count: 4,
    h4Count: 0,
    h5Count: 0,
    h6Count: 0,
    h1Headings: ['Automated Data Security for Modern Cloud Teams'],
    h2Headings: ['Continuous Visibility', 'Compliance Automation', 'Customer Proof', 'Get Started'],
    h3Headings: ['AWS & GCP', 'SOC 2 Ready', 'Real-Time Alerts', 'API SDK'],
    wordCount: 950,
    staticWordCount: 950,
    renderedWordCount: null,
    mainContentWordCount: 780,
    linkCount: 28,
    internalLinkCount: 22,
    externalLinkCount: 6,
    nofollowLinkCount: 1,
    sponsoredLinkCount: 0,
    ugcLinkCount: 0,
    emptyOrInvalidLinkCount: 0,
    imageCount: 8,
    imagesMissingAlt: 0,
    imagesEmptyAlt: 1,
    imagesDescriptiveAlt: 7,
    imagesWithDimensions: 8,
    modernImageFormatCount: 7,
    legacyImageFormatCount: 1,
    formCount: 1,
    hasContactForm: true,
    hasMailtoLink: true,
    hasTelLink: false,
    hasViewportMeta: true,
    viewportContent: 'width=device-width, initial-scale=1',
    viewportBlocksZoom: false,
    hasCanonicalLink: true,
    canonicalUrl: 'https://enterprise.example/',
    metaRobots: 'index, follow',
    isNoindex: false,
    isNofollow: false,
    hasStructuredData: true,
    structuredData: {
      hasJsonLd: true,
      hasMicrodata: false,
      hasRdfa: false,
      jsonLdBlockCount: 2,
      validJsonLdCount: 2,
      invalidJsonLdCount: 0,
      jsonLdErrors: [],
      schemaTypes: ['Organization', 'WebSite'],
    },
    openGraph: {
      title: 'Enterprise Cloud Platform',
      description: 'Automated multi-cloud data security.',
      image: 'https://enterprise.example/og.png',
      url: 'https://enterprise.example/',
      type: 'website',
    },
    twitterCard: {
      card: 'summary_large_image',
      title: 'Enterprise Cloud Platform',
      description: 'Automated multi-cloud data security.',
      image: 'https://enterprise.example/og.png',
    },
    duplicateHeadings: [],
    headingHierarchyIssues: [],
    duplicateParagraphCount: 0,
    readability: {
      sentenceCount: 45,
      avgWordsPerSentence: 16.5,
      fleschReadingEase: 61.2,
    },
    sampleLinks: ['Pricing (/pricing)', 'Docs (/docs)'],
    textExcerpt: 'Enterprise Cloud helps organizations secure distributed cloud infrastructure...',
    sufficientContent: true,
    insufficientReason: null,
    fetchError: null,
    domInspectable: true,
    extractionSource: 'HTTP_STATIC',
    extractionQuality: 'COMPLETE_HTML',
    ...overrides,
  };
}

function runPipeline(input: SeoCheckEngineInput) {
  const checks = runAllSeoChecks(input);
  const pageSpeedAvailable = Boolean(
    input.pageSpeed &&
      (input.pageSpeed.mobile.status === 'COMPLETED' ||
        input.pageSpeed.desktop.status === 'COMPLETED'),
  );
  return calculateSeoAuditReport(checks, {
    domInspectable: input.snapshot.domInspectable !== false,
    pageSpeedAvailable,
    extractionWarnings: input.snapshot.extractionWarnings,
  });
}

describe('LeadPulse v2 10-category SEO audit checks and deterministic scoring', () => {
  it('defines exactly 10 categories whose weights sum cleanly to 100', () => {
    expect(SEO_CATEGORY_DEFINITIONS).toHaveLength(10);
    const totalWeight = SEO_CATEGORY_DEFINITIONS.reduce((acc, c) => acc + c.weight, 0);
    expect(totalWeight).toBe(100);
  });

  it('produces high deterministic scores (A/A+) for a well-optimized content-heavy site and identical outputs on repeated runs', () => {
    const input: SeoCheckEngineInput = {
      hostname: 'enterprise.example',
      probe: healthyProbe,
      snapshot: createRichSnapshot(),
      technicalSignals: healthyTechnical,
      pageSpeed: strongPageSpeed,
    };

    const first = runPipeline(input);
    const second = runPipeline(input);

    expect(first.scoringVersion).toBe(SEO_SCORING_VERSION);
    expect(first).toEqual(second); // 100% deterministic
    expect(first.overallScore).toBeGreaterThanOrEqual(94);
    expect(['A+', 'A']).toContain(first.overallGrade);
    expect(first.totals.failed).toBe(0);
    expect(first.coverage.confidence).toBe('HIGH');
    expect(first.categories).toHaveLength(10);
    // Every check has mandatory structured evidence fields
    for (const check of first.checks) {
      expect(check.id.length).toBeGreaterThan(2);
      expect(check.measuredValue.length).toBeGreaterThan(0);
      expect(check.expectedRule.length).toBeGreaterThan(0);
      expect(check.evidence.length).toBeGreaterThan(0);
      expect(check.recommendedFix.length).toBeGreaterThan(0);
    }
  });

  it('uses renderedWordCount on JavaScript-rendered sites without falsely penalizing low static word counts', () => {
    const jsRenderedSnapshot = createRichSnapshot({
      extractionSource: 'BROWSER_RENDERED',
      extractionQuality: 'RENDERED_DOM',
      browserFallbackUsed: true,
      staticWordCount: 6, // tiny SPA shell before JS execution
      renderedWordCount: 520,
      wordCount: 520,
      mainContentWordCount: 410,
    });

    const report = runPipeline({
      hostname: 'spa-app.example',
      probe: healthyProbe,
      snapshot: jsRenderedSnapshot,
      technicalSignals: healthyTechnical,
      pageSpeed: strongPageSpeed,
    });

    const wordCheck = report.checks.find((c) => c.id === 'content.word_count');
    expect(wordCheck?.status).toBe('PASSED');
    expect(wordCheck?.source).toBe('BROWSER_RENDERED_DOM');
    expect(wordCheck?.measuredValue).toContain('520');
    expect(wordCheck?.evidence).toContain('static HTML: 6 words');
  });

  it('flags missing metadata, invalid JSON-LD, broken SSL, and poor PageSpeed with transparent point deductions', () => {
    const poorProbe: DomainHealthProbeResult = {
      ...healthyProbe,
      sslValid: false,
      sslDaysRemaining: null,
      sslProtocol: null,
      sslError: 'CERT_HAS_EXPIRED',
      httpStatus: 200,
      redirectChain: ['http://broken.example', 'https://broken.example', 'https://www.broken.example'],
      responseHeaders: {
        strictTransportSecurity: null,
        contentSecurityPolicy: null,
        xFrameOptions: null,
        xContentTypeOptions: null,
        referrerPolicy: null,
        permissionsPolicy: null,
        xRobotsTag: 'noindex',
        contentEncoding: null,
        cacheControl: null,
        server: null,
      },
      httpToHttpsRedirect: {
        tested: true,
        redirectsToHttps: false,
        statusCode: 200,
        location: null,
        error: null,
      },
    };

    const poorSnapshot = createRichSnapshot({
      title: null,
      metaDescription: null,
      lang: null,
      h1Count: 0,
      h1Headings: [],
      hasCanonicalLink: false,
      canonicalUrl: null,
      hasViewportMeta: false,
      viewportContent: null,
      wordCount: 90,
      staticWordCount: 90,
      mainContentWordCount: null,
      imageCount: 5,
      imagesMissingAlt: 4,
      imagesEmptyAlt: 0,
      imagesDescriptiveAlt: 1,
      imagesWithDimensions: 0,
      hasStructuredData: true,
      structuredData: {
        hasJsonLd: true,
        hasMicrodata: false,
        hasRdfa: false,
        jsonLdBlockCount: 1,
        validJsonLdCount: 0,
        invalidJsonLdCount: 1,
        jsonLdErrors: ['Block #1: Unexpected token }'],
        schemaTypes: [],
      },
      openGraph: { title: null, description: null, image: null, url: null, type: null },
      twitterCard: { card: null, title: null, description: null, image: null },
    });

    const slowPageSpeed: DualPageSpeedReport = {
      ...strongPageSpeed,
      mobile: {
        ...strongPageSpeed.mobile,
        scores: { performance: 32, accessibility: 60, bestPractices: 68, seo: 65 },
        labMetrics: {
          ...strongPageSpeed.mobile.labMetrics,
          lcp: '5.4 s',
          lcpMs: 5400,
          cls: '0.35',
          clsValue: 0.35,
          tbt: '920 ms',
          tbtMs: 920,
        },
        oversizedImages: {
          opportunityCount: 4,
          totalSavingsBytes: 420_000,
          auditIds: ['uses-responsive-images'],
        },
      },
    };

    const report = runPipeline({
      hostname: 'broken.example',
      probe: poorProbe,
      snapshot: poorSnapshot,
      technicalSignals: {
        ...healthyTechnical,
        robotsTxt: {
          ...healthyTechnical.robotsTxt,
          blocksAllCrawlers: true,
        },
      },
      pageSpeed: slowPageSpeed,
    });

    expect(report.overallScore).toBeLessThan(55);
    expect(['D', 'F']).toContain(report.overallGrade);
    expect(report.checks.find((c) => c.id === 'onpage.title')?.status).toBe('FAILED');
    expect(report.checks.find((c) => c.id === 'onpage.meta_description')?.status).toBe('FAILED');
    expect(report.checks.find((c) => c.id === 'onpage.h1')?.status).toBe('FAILED');
    expect(report.checks.find((c) => c.id === 'mobile.viewport')?.status).toBe('FAILED');
    expect(report.checks.find((c) => c.id === 'sec.ssl_valid')?.status).toBe('FAILED');
    expect(report.checks.find((c) => c.id === 'schema.jsonld_valid')?.status).toBe('FAILED');
    expect(report.checks.find((c) => c.id === 'tech.robots_txt')?.status).toBe('FAILED');
    expect(report.checks.find((c) => c.id === 'tech.indexability')?.status).toBe('FAILED');
    expect(report.pointDeductions.length).toBeGreaterThan(10);
    // Point deductions must roughly equal 100 - overallScore
    const totalDeducted = report.pointDeductions.reduce((s, d) => s + d.pointsDeducted, 0);
    expect(Math.abs(100 - totalDeducted - report.overallScore)).toBeLessThanOrEqual(2);
  });

  it('flags confirmed 404 broken links while treating 403/429 WAF links honestly as UNVERIFIED (NOT_TESTED)', () => {
    const withBroken = runPipeline({
      hostname: 'enterprise.example',
      probe: healthyProbe,
      snapshot: createRichSnapshot(),
      technicalSignals: {
        ...healthyTechnical,
        sampledLinks: {
          testedCount: 3,
          okCount: 1,
          redirectedCount: 0,
          brokenCount: 2,
          unverifiedCount: 0,
          items: [
            {
              url: 'https://enterprise.example/ok',
              linkType: 'internal',
              statusCode: 200,
              redirected: false,
              finalUrl: 'https://enterprise.example/ok',
              outcome: 'OK',
              note: null,
            },
            {
              url: 'https://enterprise.example/missing-1',
              linkType: 'internal',
              statusCode: 404,
              redirected: false,
              finalUrl: null,
              outcome: 'BROKEN',
              note: 'HTTP 404',
            },
            {
              url: 'https://enterprise.example/missing-2',
              linkType: 'internal',
              statusCode: 500,
              redirected: false,
              finalUrl: null,
              outcome: 'BROKEN',
              note: 'HTTP 500',
            },
          ],
        },
      },
      pageSpeed: strongPageSpeed,
    });

    expect(withBroken.checks.find((c) => c.id === 'links.broken')?.status).toBe('FAILED');

    const withOnlyUnverified = runPipeline({
      hostname: 'enterprise.example',
      probe: healthyProbe,
      snapshot: createRichSnapshot(),
      technicalSignals: {
        ...healthyTechnical,
        sampledLinks: {
          testedCount: 2,
          okCount: 0,
          redirectedCount: 0,
          brokenCount: 0,
          unverifiedCount: 2,
          items: [
            {
              url: 'https://protected.example/a',
              linkType: 'external',
              statusCode: 403,
              redirected: false,
              finalUrl: null,
              outcome: 'UNVERIFIED',
              note: 'Blocked automated check (HTTP 403)',
            },
            {
              url: 'https://protected.example/b',
              linkType: 'external',
              statusCode: 429,
              redirected: false,
              finalUrl: null,
              outcome: 'UNVERIFIED',
              note: 'Rate limited (HTTP 429)',
            },
          ],
        },
      },
      pageSpeed: strongPageSpeed,
    });

    expect(withOnlyUnverified.checks.find((c) => c.id === 'links.broken')?.status).toBe(
      'NOT_TESTED',
    );
  });

  it('marks uninspectable DOM checks as NOT_TESTED without false failures or score penalties', () => {
    const shellSnapshot = createRichSnapshot({
      domInspectable: false,
      jsRenderedShell: true,
      extractionQuality: 'JS_RENDERED_SHELL',
      wordCount: 0,
      h1Count: 0,
      imageCount: 0,
      linkCount: 0,
      internalLinkCount: 0,
      externalLinkCount: 0,
      extractionWarnings: ['Client-side SPA shell detected; body DOM could not be inspected.'],
    });

    const report = runPipeline({
      hostname: 'shell.example',
      probe: healthyProbe,
      snapshot: shellSnapshot,
      technicalSignals: healthyTechnical,
      pageSpeed: strongPageSpeed,
    });

    expect(report.checks.find((c) => c.id === 'onpage.h1')?.status).toBe('NOT_TESTED');
    expect(report.checks.find((c) => c.id === 'content.word_count')?.status).toBe('NOT_TESTED');
    expect(report.checks.find((c) => c.id === 'links.internal')?.status).toBe('NOT_TESTED');
    expect(report.categories.find((c) => c.id === 'content_analysis')?.score).toBeNull();
    expect(report.categories.find((c) => c.id === 'content_analysis')?.grade).toBe('N/A');
    expect(report.coverage.confidence).toBe('LOW');
    // Zero false deductions for NOT_TESTED checks
    expect(report.pointDeductions.some((d) => d.checkId === 'onpage.h1')).toBe(false);
    expect(report.pointDeductions.some((d) => d.checkId === 'content.word_count')).toBe(false);
  });

  it('handles unavailable or partial PageSpeed honestly with zero penalty for NOT_TESTED metrics', () => {
    const unavailablePs = createUnavailableDualPageSpeedReport(
      'https://enterprise.example',
      'PAGESPEED_API_KEY not configured',
      false,
    );

    const noPsReport = runPipeline({
      hostname: 'enterprise.example',
      probe: healthyProbe,
      snapshot: createRichSnapshot(),
      technicalSignals: healthyTechnical,
      pageSpeed: unavailablePs,
    });

    const perfCat = noPsReport.categories.find((c) => c.id === 'performance');
    expect(perfCat?.score).toBeNull();
    expect(perfCat?.grade).toBe('N/A');
    expect(perfCat?.effectiveWeight).toBe(0);
    // Remaining categories normalize cleanly so a fully compliant site is NOT penalized for missing API key
    expect(noPsReport.overallScore).toBeGreaterThanOrEqual(95);
    expect(noPsReport.coverage.weightCoveragePercent).toBe(84); // 100 - 16 (performance)

    // Partial PageSpeed: desktop works, mobile fails
    const partialPs: DualPageSpeedReport = {
      status: 'PARTIAL',
      apiKeyConfigured: true,
      targetUrl: 'https://enterprise.example',
      fetchedAt: '2026-12-17T08:00:00.000Z',
      mobile: createUnavailableStrategyReport('mobile', 'Timeout after 18000ms', 'FAILED'),
      desktop: strongPageSpeed.desktop,
    };

    const partialReport = runPipeline({
      hostname: 'enterprise.example',
      probe: healthyProbe,
      snapshot: createRichSnapshot(),
      technicalSignals: healthyTechnical,
      pageSpeed: partialPs,
    });

    expect(partialReport.checks.find((c) => c.id === 'perf.mobile_score')?.status).toBe(
      'NOT_TESTED',
    );
    expect(partialReport.checks.find((c) => c.id === 'perf.desktop_score')?.status).toBe('PASSED');
    expect(partialReport.categories.find((c) => c.id === 'performance')?.score).not.toBeNull();
  });

  it('produces distinctly different scores across different realistic websites (never stuck on an identical default)', () => {
    const strongSite = runPipeline({
      hostname: 'enterprise.example',
      probe: healthyProbe,
      snapshot: createRichSnapshot(),
      technicalSignals: healthyTechnical,
      pageSpeed: strongPageSpeed,
    });

    const minimalStaticSite = runPipeline({
      hostname: 'minimal.example',
      probe: {
        ...healthyProbe,
        responseHeaders: {
          ...healthyProbe.responseHeaders!,
          strictTransportSecurity: null,
          contentSecurityPolicy: null,
          xFrameOptions: null,
          referrerPolicy: null,
          permissionsPolicy: null,
        },
      },
      snapshot: createRichSnapshot({
        title: 'Example Domain',
        metaDescription: null,
        wordCount: 35,
        staticWordCount: 35,
        h2Count: 0,
        h3Count: 0,
        h2Headings: [],
        h3Headings: [],
        internalLinkCount: 0,
        externalLinkCount: 1,
        linkCount: 1,
        imageCount: 0,
        hasCanonicalLink: false,
        canonicalUrl: null,
        hasStructuredData: false,
        structuredData: undefined,
        openGraph: { title: null, description: null, image: null, url: null, type: null },
        twitterCard: { card: null, title: null, description: null, image: null },
      }),
      technicalSignals: {
        ...healthyTechnical,
        robotsTxt: { ...healthyTechnical.robotsTxt, exists: false, httpStatus: 404 },
        sitemapXml: { ...healthyTechnical.sitemapXml, exists: false, validXml: false, httpStatus: 404 },
      },
      pageSpeed: strongPageSpeed,
    });

    const slowRichSite = runPipeline({
      hostname: 'heavy-spa.example',
      probe: healthyProbe,
      snapshot: createRichSnapshot({ imagesMissingAlt: 3 }),
      technicalSignals: healthyTechnical,
      pageSpeed: {
        ...strongPageSpeed,
        mobile: {
          ...strongPageSpeed.mobile,
          scores: { performance: 48, accessibility: 78, bestPractices: 85, seo: 88 },
          labMetrics: {
            ...strongPageSpeed.mobile.labMetrics,
            lcpMs: 4300,
            tbtMs: 650,
          },
        },
      },
    });

    const scores = new Set([
      strongSite.overallScore,
      minimalStaticSite.overallScore,
      slowRichSite.overallScore,
    ]);
    expect(scores.size).toBe(3);
    expect(strongSite.overallScore).toBeGreaterThan(slowRichSite.overallScore);
    expect(slowRichSite.overallScore).toBeGreaterThan(minimalStaticSite.overallScore);
  });
});
