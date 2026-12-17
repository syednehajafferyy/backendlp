import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { DomainHealthProbeResult } from '../../src/utils/domainProbe';
import {
  analyzeWebsiteWithGemini,
  GEMINI_ANALYSIS_DISCLAIMER,
  MAX_GEMINI_FINDINGS,
  MAX_GEMINI_STRENGTHS,
  type GeminiAuditFinding,
  type GeminiAuditInput,
} from '../../src/utils/geminiAudit';
import { createLogger } from '../../src/utils/logger';
import type { WebsiteContentSnapshot } from '../../src/utils/websiteContent';

const baseProbe: DomainHealthProbeResult = {
  sslValid: true,
  sslExpiresAt: '2027-06-01T00:00:00.000Z',
  sslDaysRemaining: 180,
  sslProtocol: 'TLSv1.3',
  sslIssuer: "Let's Encrypt",
  sslError: null,
  httpStatus: 200,
  responseTimeMs: 320,
  finalUrl: 'https://northwind.example/',
  redirectChain: [],
  httpError: null,
};

const sufficientSnapshot: WebsiteContentSnapshot = {
  finalUrl: 'https://northwind.example/',
  httpStatus: 200,
  contentType: 'text/html',
  bytesRead: 1200,
  title: 'Northwind Logistics',
  metaDescription: null,
  lang: 'en',
  h1Count: 1,
  h2Count: 2,
  h3Count: 0,
  h1Headings: ['Modern B2B Freight & Logistics'],
  h2Headings: ['Same-Day Regional Delivery', 'Warehouse Distribution'],
  h3Headings: [],
  sampleLinks: ['Request a Quote (/quote)'],
  textExcerpt:
    'Northwind Logistics helps industrial manufacturers ship palletized inventory across twelve regional hubs with live tracking and guaranteed delivery windows.',
  wordCount: 22,
  linkCount: 4,
  internalLinkCount: 3,
  externalLinkCount: 1,
  imageCount: 3,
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
};

const validModelPayload = {
  summary:
    'Northwind Logistics presents a clear regional freight value proposition, but lacks a meta description, canonical link, and complete image alt text.',
  businessContext: 'Regional B2B freight and warehouse logistics provider.',
  strengths: [
    'Clear primary H1 headline explaining core B2B freight services.',
    'Valid TLSv1.3 SSL certificate and fast 320 ms HTTP response.',
  ],
  findings: [
    {
      category: 'SEO',
      severity: 'MEDIUM',
      title: 'Missing meta description and canonical tag',
      evidence: 'Extracted HTML metadata shows metaDescription is null and hasCanonicalLink is false.',
      explanation: 'Search engines lack a curated snippet and canonical URL signal for indexing.',
      recommendation: 'Add a concise 140-160 character meta description and explicit canonical URL.',
    },
    {
      category: 'ACCESSIBILITY',
      severity: 'LOW',
      title: 'Images missing alt text',
      evidence: '2 out of 3 images in the fetched HTML do not define an alt attribute.',
      explanation: 'Screen readers cannot describe visual content for visually impaired visitors.',
      recommendation: 'Add descriptive alt attributes to improve accessibility and image indexing.',
    },
  ],
  outreachAngle:
    'Highlight quick on-page SEO and accessibility wins to capture more regional B2B freight inquiries.',
};

function makeInput(overrides?: Partial<GeminiAuditInput>): GeminiAuditInput {
  return {
    hostname: 'northwind.example',
    probe: baseProbe,
    snapshot: sufficientSnapshot,
    ...overrides,
  };
}

describe('analyzeWebsiteWithGemini', () => {
  it('returns UNAVAILABLE without calling fetch when GEMINI_API_KEY is missing', async () => {
    const fetchSpy = vi.fn();
    const result = await analyzeWebsiteWithGemini(makeInput(), {
      apiKey: '',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(result.status).toBe('UNAVAILABLE');
    expect(result.source).toBe('GEMINI_PRIMARY_AUDIT');
    expect(result.disclaimer).toBe(GEMINI_ANALYSIS_DISCLAIMER);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns SKIPPED without calling fetch when website content is insufficient', async () => {
    const fetchSpy = vi.fn();
    const result = await analyzeWebsiteWithGemini(
      makeInput({
        snapshot: {
          ...sufficientSnapshot,
          sufficientContent: false,
          insufficientReason: 'Extracted visible text is below the minimum threshold',
        },
      }),
      {
        apiKey: 'fake-gemini-key-for-unit-test',
        fetchImpl: fetchSpy as unknown as typeof fetch,
      },
    );

    expect(result.status).toBe('SKIPPED');
    expect(result.error).toContain('below the minimum threshold');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends API key strictly in x-goog-api-key header (never in URL) and validates structured JSON output', async () => {
    const secretKey = 'test-secret-gemini-api-key-value';
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent',
      );
      expect(url).not.toContain(secretKey);

      const headers = init?.headers as Record<string, string>;
      expect(headers['x-goog-api-key']).toBe(secretKey);

      const parsedRequest = JSON.parse(String(init?.body)) as {
        generationConfig?: {
          responseSchema?: {
            properties?: {
              strengths?: { maxItems?: number };
              findings?: { minItems?: number; maxItems?: number };
            };
          };
        };
      };
      expect(parsedRequest.generationConfig?.responseSchema?.properties?.strengths?.maxItems).toBe(
        MAX_GEMINI_STRENGTHS,
      );
      expect(parsedRequest.generationConfig?.responseSchema?.properties?.findings?.minItems).toBe(
        1,
      );
      expect(parsedRequest.generationConfig?.responseSchema?.properties?.findings?.maxItems).toBe(
        MAX_GEMINI_FINDINGS,
      );

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(validModelPayload) }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const result = await analyzeWebsiteWithGemini(makeInput(), {
      apiKey: secretKey,
      model: 'gemini-flash-lite-latest',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(result.status).toBe('COMPLETED');
    expect(result.provider).toBe('gemini');
    expect(result.model).toBe('gemini-flash-lite-latest');
    expect(result.source).toBe('GEMINI_PRIMARY_AUDIT');
    expect(result.summary).toContain('Northwind Logistics');
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]?.explanation).toContain('Search engines lack');
    expect(result.outreachAngle).toContain('on-page SEO');
    expect(result.error).toBeNull();
  });

  it('retries once on transient 503 and returns FAILED without leaking API key on persistent error', async () => {
    const secretKey = 'do-not-leak-this-gemini-key';
    let calls = 0;

    const recoveringFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'Temporary overload' } }),
          { status: 503 },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: JSON.stringify(validModelPayload) }] } },
          ],
        }),
        { status: 200 },
      );
    });

    const recovered = await analyzeWebsiteWithGemini(makeInput(), {
      apiKey: secretKey,
      maxRetries: 1,
      retryBaseDelayMs: 1,
      sleepImpl: async () => undefined,
      fetchImpl: recoveringFetch as unknown as typeof fetch,
    });
    expect(recovered.status).toBe('COMPLETED');
    expect(recoveringFetch).toHaveBeenCalledTimes(2);

    const failingFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          error: {
            status: 'PERMISSION_DENIED',
            message: `Invalid key ${secretKey}`,
          },
        }),
        { status: 403 },
      );
    });

    const failed = await analyzeWebsiteWithGemini(makeInput(), {
      apiKey: secretKey,
      maxRetries: 1,
      fetchImpl: failingFetch as unknown as typeof fetch,
    });
    expect(failed.status).toBe('FAILED');
    expect(failed.error).toContain('HTTP 403');
    expect(failed.error).not.toContain(secretKey);
    expect(failingFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed or schema-invalid Gemini JSON responses honestly', async () => {
    const badJsonFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'not valid json {' }] } }],
        }),
        { status: 200 },
      ),
    );

    const res1 = await analyzeWebsiteWithGemini(makeInput(), {
      apiKey: 'fake-key',
      fetchImpl: badJsonFetch as unknown as typeof fetch,
    });
    expect(res1.status).toBe('FAILED');
    expect(res1.error).toContain('malformed JSON');

    const badSchemaFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: 'short' }) }] } }],
        }),
        { status: 200 },
      ),
    );

    const res2 = await analyzeWebsiteWithGemini(makeInput(), {
      apiKey: 'fake-key',
      fetchImpl: badSchemaFetch as unknown as typeof fetch,
    });
    expect(res2.status).toBe('FAILED');
    expect(res2.error).toContain('schema validation');
    expect(res2.error).toContain('summary');
  });

  it('accepts maximum allowed findings (6), maximum strengths (5), and realistic longer prose', async () => {
    const categories: ReadonlyArray<GeminiAuditFinding['category']> = [
      'SEO',
      'CONTENT',
      'UX',
      'ACCESSIBILITY',
      'CONVERSION',
      'TRUST_SECURITY',
    ];
    const maxPayload = {
      summary: 'A'.repeat(1350),
      businessContext: 'B'.repeat(720),
      strengths: Array.from({ length: MAX_GEMINI_STRENGTHS }, (_, i) => `Strength ${i + 1}: ${'S'.repeat(420)}`),
      findings: categories.map((category, idx) => ({
        category,
        severity: idx < 2 ? 'HIGH' : idx < 4 ? 'MEDIUM' : 'LOW',
        title: `Finding ${idx + 1}: ${'T'.repeat(180)}`,
        evidence: `Observed evidence ${idx + 1}: ${'E'.repeat(650)}`,
        explanation: `Impact explanation ${idx + 1}: ${'X'.repeat(850)}`,
        recommendation: `Actionable recommendation ${idx + 1}: ${'R'.repeat(650)}`,
      })),
      outreachAngle: 'O'.repeat(880),
    };

    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(maxPayload) }] } }],
        }),
        { status: 200 },
      ),
    );

    const result = await analyzeWebsiteWithGemini(makeInput(), {
      apiKey: 'fake-key',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(result.status).toBe('COMPLETED');
    expect(result.findings).toHaveLength(MAX_GEMINI_FINDINGS);
    expect(result.strengths).toHaveLength(MAX_GEMINI_STRENGTHS);
    expect(result.outreachAngle).toHaveLength(880);
    expect(result.summary).toHaveLength(1350);
  });

  it('retains the 6 highest-priority findings and first 5 strengths when Gemini overflows array counts', async () => {
    const overflowPayload = {
      ...validModelPayload,
      strengths: ['Str 1', 'Str 2', 'Str 3', 'Str 4', 'Str 5', 'Str 6 Extra', 'Str 7 Extra'],
      findings: [
        { ...validModelPayload.findings[0], severity: 'LOW', title: 'Low Finding A' },
        { ...validModelPayload.findings[0], severity: 'MEDIUM', title: 'Medium Finding A' },
        { ...validModelPayload.findings[0], severity: 'HIGH', title: 'High Finding A' },
        { ...validModelPayload.findings[0], severity: 'LOW', title: 'Low Finding B' },
        { ...validModelPayload.findings[0], severity: 'HIGH', title: 'High Finding B' },
        { ...validModelPayload.findings[0], severity: 'MEDIUM', title: 'Medium Finding B' },
        { ...validModelPayload.findings[0], severity: 'HIGH', title: 'High Finding C' },
        { ...validModelPayload.findings[0], severity: 'LOW', title: 'Low Finding C' },
      ],
    };

    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(overflowPayload) }] } }],
        }),
        { status: 200 },
      ),
    );

    const result = await analyzeWebsiteWithGemini(makeInput(), {
      apiKey: 'fake-key',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(result.status).toBe('COMPLETED');
    expect(result.strengths).toEqual(['Str 1', 'Str 2', 'Str 3', 'Str 4', 'Str 5']);
    expect(result.findings).toHaveLength(MAX_GEMINI_FINDINGS);
    // All 3 HIGH, both MEDIUM, and the first LOW retained in priority order; 2 excess LOW dropped
    expect(result.findings.map((f) => f.title)).toEqual([
      'High Finding A',
      'High Finding B',
      'High Finding C',
      'Medium Finding A',
      'Medium Finding B',
      'Low Finding A',
    ]);
  });

  it('rejects invalid enums, missing required fields, and over-ceiling strings while logging only safe Zod paths', async () => {
    const secretKey = 'super-secret-gemini-api-key-999';
    const rawSensitiveMarker = 'RAW_PROPRIETARY_BODY_SHOULD_NOT_BE_LOGGED';

    const captureLogs = async (payload: unknown) => {
      const chunks: string[] = [];
      const stream = new PassThrough();
      stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
      const testLogger = createLogger({ level: 'warn', destination: stream });

      const fetchSpy = vi.fn(async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
          }),
          { status: 200 },
        ),
      );

      const res = await analyzeWebsiteWithGemini(makeInput(), {
        apiKey: secretKey,
        logger: testLogger,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });

      return { res, logs: chunks.join('') };
    };

    // 1. Invalid category & severity enums
    const invalidEnum = await captureLogs({
      ...validModelPayload,
      summary: `${validModelPayload.summary} ${rawSensitiveMarker}`,
      findings: [
        {
          ...validModelPayload.findings[0],
          category: 'PERFORMANCE',
          severity: 'CRITICAL',
        },
      ],
    });
    expect(invalidEnum.res.status).toBe('FAILED');
    expect(invalidEnum.res.error).toContain('findings.0.category');
    expect(invalidEnum.logs).toContain('findings.0.category');
    expect(invalidEnum.logs).not.toContain(secretKey);
    expect(invalidEnum.logs).not.toContain(rawSensitiveMarker);

    // 2. Missing required fields (outreachAngle & finding.explanation)
    const missingRequired = await captureLogs({
      summary: validModelPayload.summary,
      businessContext: validModelPayload.businessContext,
      strengths: validModelPayload.strengths,
      findings: [
        {
          category: 'SEO',
          severity: 'HIGH',
          title: 'Missing meta tags',
          evidence: 'metaDescription is null',
          recommendation: 'Add a meta description',
        },
      ],
    });
    expect(missingRequired.res.status).toBe('FAILED');
    expect(missingRequired.res.error).toContain('findings.0.explanation');
    expect(missingRequired.logs).toContain('outreachAngle');

    // 3. String exceeding raised ceiling (> 1000 chars outreachAngle)
    const overCeiling = await captureLogs({
      ...validModelPayload,
      outreachAngle: `${rawSensitiveMarker}${'X'.repeat(1020)}`,
    });
    expect(overCeiling.res.status).toBe('FAILED');
    expect(overCeiling.res.error).toContain('outreachAngle');
    expect(overCeiling.logs).toContain('outreachAngle');
    expect(overCeiling.logs).not.toContain(secretKey);
    expect(overCeiling.logs).not.toContain(rawSensitiveMarker);
  });

  it('skips calling Gemini when extraction quality indicates failed decoding or bot blocking', async () => {
    const fetchSpy = vi.fn();

    const decodeFailed = await analyzeWebsiteWithGemini(
      makeInput({
        snapshot: {
          ...sufficientSnapshot,
          decodedOk: false,
          htmlDetected: false,
          domInspectable: false,
          extractionQuality: 'DECODE_FAILED',
          insufficientReason: 'Failed to decompress gzip response',
        },
      }),
      {
        apiKey: 'AIzaTestKeyForQualityGate',
        fetchImpl: fetchSpy as unknown as typeof fetch,
      },
    );
    expect(decodeFailed.status).toBe('SKIPPED');
    expect(decodeFailed.error).toContain('Failed to decompress');

    const botBlocked = await analyzeWebsiteWithGemini(
      makeInput({
        snapshot: {
          ...sufficientSnapshot,
          botBlocked: true,
          domInspectable: false,
          extractionQuality: 'BOT_BLOCKED',
          insufficientReason: 'Target website returned an anti-bot challenge page',
        },
      }),
      {
        apiKey: 'AIzaTestKeyForQualityGate',
        fetchImpl: fetchSpy as unknown as typeof fetch,
      },
    );
    expect(botBlocked.status).toBe('SKIPPED');
    expect(botBlocked.error).toContain('anti-bot');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends NOT_INSPECTABLE instead of misleading zero body counts to Gemini for JS-rendered SPA shells like Pinterest', async () => {
    let capturedPromptBody = '';
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedPromptBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(validModelPayload) }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const pinterestSpaSnapshot: WebsiteContentSnapshot = {
      ...sufficientSnapshot,
      finalUrl: 'https://www.pinterest.com/',
      title: 'Pinterest',
      metaDescription: 'Discover recipes, home ideas, style inspiration and other ideas to try.',
      hasViewportMeta: true,
      hasCanonicalLink: true,
      hasStructuredData: true,
      h1Count: 0,
      h2Count: 0,
      h3Count: 0,
      h1Headings: [],
      h2Headings: [],
      h3Headings: [],
      linkCount: 0,
      internalLinkCount: 0,
      externalLinkCount: 0,
      imageCount: 0,
      imagesMissingAlt: 0,
      formCount: 0,
      hasContactForm: false,
      wordCount: 0,
      textExcerpt: '',
      sufficientContent: true,
      decodedOk: true,
      htmlDetected: true,
      botBlocked: false,
      jsRenderedShell: true,
      domInspectable: false,
      extractionQuality: 'JS_RENDERED_SHELL',
      extractionWarnings: [
        'Target page appears to be a client-side JavaScript application (SPA shell). Static HTML head metadata was extracted, but rendered body elements could not be inspected.',
      ],
      uninspectableElements: ['H1-H6 headings', 'images and alt attributes'],
    };

    const result = await analyzeWebsiteWithGemini(
      makeInput({ hostname: 'www.pinterest.com', snapshot: pinterestSpaSnapshot }),
      {
        apiKey: 'AIzaTestKeyForSpaShell',
        fetchImpl: fetchSpy as unknown as typeof fetch,
      },
    );

    expect(result.status).toBe('COMPLETED');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const parsedBody = JSON.parse(capturedPromptBody) as {
      contents: Array<{ parts: Array<{ text: string }> }>;
    };
    const userPromptText = parsedBody.contents[0]?.parts[0]?.text ?? '';
    expect(userPromptText).toContain('"title":"Pinterest"');
    expect(userPromptText).toContain('"domInspectable":false');
    expect(userPromptText).toContain('"jsRenderedShell":true');
    expect(userPromptText).toContain('"headings":"NOT_INSPECTABLE"');
    expect(userPromptText).toContain('"images":"NOT_INSPECTABLE"');
    expect(userPromptText).toContain('"links":"NOT_INSPECTABLE"');
    expect(userPromptText).not.toContain('"h1Count":0');
    expect(userPromptText).not.toContain('"imageCount":0');
  });
});
