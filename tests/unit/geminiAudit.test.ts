import { describe, expect, it, vi } from 'vitest';
import type { DomainHealthProbeResult } from '../../src/utils/domainProbe';
import {
  analyzeWebsiteWithGemini,
  GEMINI_ANALYSIS_DISCLAIMER,
  type GeminiAuditInput,
} from '../../src/utils/geminiAudit';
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
  });
});
