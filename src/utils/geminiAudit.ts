import { z } from 'zod';
import type { DomainHealthProbeResult } from './domainProbe';
import type { WebsiteContentSnapshot } from './websiteContent';

export const DEFAULT_GEMINI_MODEL = 'gemini-flash-lite-latest';
export const DEFAULT_GEMINI_TIMEOUT_MS = 25_000;
export const DEFAULT_GEMINI_MAX_RETRIES = 1;
export const DEFAULT_GEMINI_RETRY_BASE_MS = 400;

export const GEMINI_ANALYSIS_DISCLAIMER =
  'AI-generated SEO, content, UX, accessibility, and conversion assessment based strictly on extracted website HTML and independently measured SSL/HTTP signals. Does not include Google PageSpeed/Lighthouse scores or Core Web Vitals.';

export const geminiFindingCategorySchema = z.enum([
  'SEO',
  'CONTENT',
  'UX',
  'ACCESSIBILITY',
  'CONVERSION',
  'TRUST_SECURITY',
]);

export const geminiFindingSeveritySchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);

export const geminiAuditFindingSchema = z.object({
  category: geminiFindingCategorySchema,
  severity: geminiFindingSeveritySchema,
  title: z.string().trim().min(3).max(160),
  evidence: z.string().trim().min(3).max(400),
  explanation: z.string().trim().min(5).max(500),
  recommendation: z.string().trim().min(3).max(400),
});

export const geminiModelOutputSchema = z.object({
  summary: z.string().trim().min(10).max(1000),
  businessContext: z.string().trim().min(3).max(400),
  strengths: z.array(z.string().trim().min(3).max(300)).max(5),
  findings: z.array(geminiAuditFindingSchema).min(1).max(6),
  outreachAngle: z.string().trim().min(10).max(500),
});

export const geminiAnalysisStatusSchema = z.enum([
  'COMPLETED',
  'SKIPPED',
  'UNAVAILABLE',
  'FAILED',
]);

export const geminiAuditAnalysisSchema = z.object({
  status: geminiAnalysisStatusSchema,
  provider: z.literal('gemini'),
  model: z.string().nullable(),
  source: z.literal('GEMINI_PRIMARY_AUDIT'),
  disclaimer: z.string(),
  analyzedAt: z.string().nullable(),
  summary: z.string().nullable(),
  businessContext: z.string().nullable(),
  strengths: z.array(z.string()),
  findings: z.array(geminiAuditFindingSchema),
  outreachAngle: z.string().nullable(),
  error: z.string().nullable(),
});

export type GeminiAuditFinding = z.infer<typeof geminiAuditFindingSchema>;
export type GeminiAuditAnalysis = z.infer<typeof geminiAuditAnalysisSchema>;

export interface GeminiAuditInput {
  readonly hostname: string;
  readonly probe: DomainHealthProbeResult;
  readonly snapshot: WebsiteContentSnapshot;
}

export interface GeminiClientOptions {
  readonly apiKey?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  required: ['summary', 'businessContext', 'strengths', 'findings', 'outreachAngle'],
  properties: {
    summary: { type: 'STRING' },
    businessContext: { type: 'STRING' },
    strengths: {
      type: 'ARRAY',
      items: { type: 'STRING' },
    },
    findings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        required: [
          'category',
          'severity',
          'title',
          'evidence',
          'explanation',
          'recommendation',
        ],
        properties: {
          category: {
            type: 'STRING',
            enum: ['SEO', 'CONTENT', 'UX', 'ACCESSIBILITY', 'CONVERSION', 'TRUST_SECURITY'],
          },
          severity: {
            type: 'STRING',
            enum: ['HIGH', 'MEDIUM', 'LOW'],
          },
          title: { type: 'STRING' },
          evidence: { type: 'STRING' },
          explanation: { type: 'STRING' },
          recommendation: { type: 'STRING' },
        },
      },
    },
    outreachAngle: { type: 'STRING' },
  },
} as const;

const SYSTEM_INSTRUCTION = [
  'You are a senior B2B website auditor analyzing REAL extracted website HTML elements, visible text, and independently measured SSL/HTTP technical data.',
  'STRICT RULES:',
  '1. Analyze SEO, content clarity, UX structure, accessibility, conversion readiness, and trust/security strictly from the supplied website data.',
  '2. EVERY finding MUST cite concrete, verifiable evidence directly from the provided extracted website data or measured SSL/HTTP probe.',
  '3. Include a clear explanation of business/user impact and a concrete, actionable recommendation for each finding.',
  '4. NEVER invent, estimate, or reference Google Lighthouse scores, PageSpeed scores, or Core Web Vitals (FCP/LCP/CLS/TBT).',
  '5. If the fetched page appears to be a hosting error, parked domain, or placeholder page, state that honestly and directly.',
  '6. Craft a personalized B2B outreachAngle grounded strictly in the observed findings.',
  '7. Return valid JSON matching the requested schema with no markdown code fences.',
].join('\n');

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function buildNonCompletedAnalysis(params: {
  readonly status: 'SKIPPED' | 'UNAVAILABLE' | 'FAILED';
  readonly model: string | null;
  readonly error: string;
}): GeminiAuditAnalysis {
  return {
    status: params.status,
    provider: 'gemini',
    model: params.model,
    source: 'GEMINI_PRIMARY_AUDIT',
    disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
    analyzedAt: null,
    summary: null,
    businessContext: null,
    strengths: [],
    findings: [],
    outreachAngle: null,
    error: params.error,
  };
}

export function createUnavailableGeminiAnalysis(
  reason = 'GEMINI_API_KEY is not configured; Gemini AI website audit is unavailable.',
): GeminiAuditAnalysis {
  return buildNonCompletedAnalysis({
    status: 'UNAVAILABLE',
    model: null,
    error: reason,
  });
}

export function createSkippedGeminiAnalysis(
  reason: string,
  model: string | null = null,
): GeminiAuditAnalysis {
  return buildNonCompletedAnalysis({
    status: 'SKIPPED',
    model,
    error: reason,
  });
}

function sanitizeMessage(message: string, apiKey: string): string {
  const withoutKey = apiKey.length > 0 ? message.split(apiKey).join('[REDACTED]') : message;
  return withoutKey.replace(/\s+/g, ' ').trim().slice(0, 260);
}

function buildGeminiEndpointUrl(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

function buildUserPromptPayload(input: GeminiAuditInput): string {
  const structuredInput = {
    hostname: input.hostname,
    independentlyMeasuredTechnicalData: {
      finalUrl: input.probe.finalUrl,
      sslValid: input.probe.sslValid,
      sslError: input.probe.sslError,
      sslProtocol: input.probe.sslProtocol,
      sslIssuer: input.probe.sslIssuer,
      sslDaysRemaining: input.probe.sslDaysRemaining,
      httpStatus: input.probe.httpStatus,
      responseTimeMs: input.probe.responseTimeMs,
      redirectChain: input.probe.redirectChain,
      httpError: input.probe.httpError,
    },
    extractedWebsiteData: {
      finalUrl: input.snapshot.finalUrl,
      httpStatus: input.snapshot.httpStatus,
      contentType: input.snapshot.contentType,
      bytesRead: input.snapshot.bytesRead,
      title: input.snapshot.title,
      metaDescription: input.snapshot.metaDescription,
      lang: input.snapshot.lang,
      h1Count: input.snapshot.h1Count,
      h2Count: input.snapshot.h2Count,
      h3Count: input.snapshot.h3Count,
      h1Headings: input.snapshot.h1Headings,
      h2Headings: input.snapshot.h2Headings,
      h3Headings: input.snapshot.h3Headings,
      wordCount: input.snapshot.wordCount,
      linkCount: input.snapshot.linkCount,
      internalLinkCount: input.snapshot.internalLinkCount,
      externalLinkCount: input.snapshot.externalLinkCount,
      sampleLinks: input.snapshot.sampleLinks,
      imageCount: input.snapshot.imageCount,
      imagesMissingAlt: input.snapshot.imagesMissingAlt,
      formCount: input.snapshot.formCount,
      hasContactForm: input.snapshot.hasContactForm,
      hasMailtoLink: input.snapshot.hasMailtoLink,
      hasTelLink: input.snapshot.hasTelLink,
      hasViewportMeta: input.snapshot.hasViewportMeta,
      hasCanonicalLink: input.snapshot.hasCanonicalLink,
      hasStructuredData: input.snapshot.hasStructuredData,
      visibleTextExcerpt: input.snapshot.textExcerpt,
    },
  };

  return `Perform a grounded website audit using ONLY the following extracted website data and independently measured SSL/HTTP technical signals. Return structured JSON:\n${JSON.stringify(structuredInput)}`;
}

const geminiApiEnvelopeSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  error: z
    .object({
      code: z.number().optional(),
      message: z.string().optional(),
      status: z.string().optional(),
    })
    .optional(),
});

function extractTextFromGeminiEnvelope(rawJson: unknown): string | null {
  const parsed = geminiApiEnvelopeSchema.safeParse(rawJson);
  if (!parsed.success) {
    return null;
  }
  const parts = parsed.data.candidates?.[0]?.content?.parts;
  if (!parts || parts.length === 0) {
    return null;
  }
  const text = parts
    .map((part) => part.text ?? '')
    .join('')
    .trim();
  return text.length > 0 ? text : null;
}

function stripJsonCodeFences(rawText: string): string {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('```')) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
  }
  return trimmed;
}

function extractGeminiApiError(rawBody: string, status: number, apiKey: string): string {
  try {
    const parsedJson: unknown = JSON.parse(rawBody);
    const parsed = geminiApiEnvelopeSchema.safeParse(parsedJson);
    if (parsed.success && parsed.data.error?.message) {
      const codePart = parsed.data.error.status ? `${parsed.data.error.status} — ` : '';
      return sanitizeMessage(
        `Gemini API HTTP ${status}: ${codePart}${parsed.data.error.message}`,
        apiKey,
      );
    }
  } catch {
    // Non-JSON body; fall back to HTTP status summary
  }
  return `Gemini API returned HTTP ${status}`;
}

/**
 * Primary Gemini AI Website Audit client.
 * Sends real extracted HTML/content signals and independently measured SSL/HTTP
 * probe data to Google Gemini and validates structured, evidence-backed findings.
 */
export async function analyzeWebsiteWithGemini(
  input: GeminiAuditInput,
  options: GeminiClientOptions = {},
): Promise<GeminiAuditAnalysis> {
  const apiKey = options.apiKey?.trim() ?? '';
  const model = options.model?.trim() || DEFAULT_GEMINI_MODEL;

  if (!apiKey) {
    return createUnavailableGeminiAnalysis();
  }

  if (!input.snapshot.sufficientContent) {
    return createSkippedGeminiAnalysis(
      input.snapshot.insufficientReason ??
        'Insufficient real website content extracted for Gemini AI audit.',
      model,
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_GEMINI_MAX_RETRIES;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_GEMINI_RETRY_BASE_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl ?? defaultSleep;

  const endpointUrl = buildGeminiEndpointUrl(model);
  const requestBody = JSON.stringify({
    systemInstruction: {
      parts: [{ text: SYSTEM_INSTRUCTION }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: buildUserPromptPayload(input) }],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
      responseSchema: GEMINI_RESPONSE_SCHEMA,
    },
  });

  let lastFailureReason = 'Gemini website audit request failed';

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchFn(endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: requestBody,
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (response.status === 429 || response.status >= 500) {
        const rawErr = await response.text().catch(() => '');
        lastFailureReason = extractGeminiApiError(rawErr, response.status, apiKey);
        if (attempt < maxRetries) {
          await sleep(retryBaseDelayMs * 2 ** attempt);
          continue;
        }
        return buildNonCompletedAnalysis({
          status: 'FAILED',
          model,
          error: lastFailureReason,
        });
      }

      if (!response.ok) {
        const rawErr = await response.text().catch(() => '');
        return buildNonCompletedAnalysis({
          status: 'FAILED',
          model,
          error: extractGeminiApiError(rawErr, response.status, apiKey),
        });
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        return buildNonCompletedAnalysis({
          status: 'FAILED',
          model,
          error: 'Gemini API returned non-JSON response payload',
        });
      }

      const rawModelText = extractTextFromGeminiEnvelope(rawJson);
      if (!rawModelText) {
        return buildNonCompletedAnalysis({
          status: 'FAILED',
          model,
          error: 'Gemini API returned an empty candidate response',
        });
      }

      let parsedModelJson: unknown;
      try {
        parsedModelJson = JSON.parse(stripJsonCodeFences(rawModelText));
      } catch {
        return buildNonCompletedAnalysis({
          status: 'FAILED',
          model,
          error: 'Gemini returned malformed JSON that could not be parsed',
        });
      }

      const validatedOutput = geminiModelOutputSchema.safeParse(parsedModelJson);
      if (!validatedOutput.success) {
        return buildNonCompletedAnalysis({
          status: 'FAILED',
          model,
          error: 'Gemini response failed structured output schema validation',
        });
      }

      return {
        status: 'COMPLETED',
        provider: 'gemini',
        model,
        source: 'GEMINI_PRIMARY_AUDIT',
        disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
        analyzedAt: new Date().toISOString(),
        summary: validatedOutput.data.summary,
        businessContext: validatedOutput.data.businessContext,
        strengths: validatedOutput.data.strengths,
        findings: validatedOutput.data.findings,
        outreachAngle: validatedOutput.data.outreachAngle,
        error: null,
      };
    } catch (err: unknown) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      lastFailureReason = isAbort
        ? `Gemini API timed out after ${timeoutMs}ms`
        : sanitizeMessage(
            err instanceof Error ? err.message : 'Gemini network request failed',
            apiKey,
          );

      if (attempt < maxRetries) {
        await sleep(retryBaseDelayMs * 2 ** attempt);
        continue;
      }

      return buildNonCompletedAnalysis({
        status: 'FAILED',
        model,
        error: lastFailureReason,
      });
    }
  }

  return buildNonCompletedAnalysis({
    status: 'FAILED',
    model,
    error: lastFailureReason,
  });
}
