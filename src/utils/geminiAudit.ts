import type { Logger } from 'pino';
import { z } from 'zod';
import type { DomainHealthProbeResult } from './domainProbe';
import { logger as defaultLogger } from './logger';
import type { WebsiteContentSnapshot } from './websiteContent';

export const DEFAULT_GEMINI_MODEL = 'gemini-flash-lite-latest';
export const DEFAULT_GEMINI_TIMEOUT_MS = 25_000;
export const DEFAULT_GEMINI_MAX_RETRIES = 1;
export const DEFAULT_GEMINI_RETRY_BASE_MS = 400;

export const MAX_GEMINI_STRENGTHS = 5;
export const MIN_GEMINI_FINDINGS = 1;
export const MAX_GEMINI_FINDINGS = 6;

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
  title: z.string().trim().min(3).max(240),
  evidence: z.string().trim().min(3).max(800),
  explanation: z.string().trim().min(5).max(1000),
  recommendation: z.string().trim().min(3).max(800),
});

/**
 * Validates every individual field, required key, enum, and prose ceiling
 * before priority-preserving array capping so invalid enums or malformed
 * overflow items are never silently ignored.
 */
const geminiRawModelOutputSchema = z.object({
  summary: z.string().trim().min(10).max(1500),
  businessContext: z.string().trim().min(3).max(800),
  strengths: z.array(z.string().trim().min(3).max(500)),
  findings: z.array(geminiAuditFindingSchema).min(MIN_GEMINI_FINDINGS),
  outreachAngle: z.string().trim().min(10).max(1000),
});

export const geminiModelOutputSchema = z.object({
  summary: z.string().trim().min(10).max(1500),
  businessContext: z.string().trim().min(3).max(800),
  strengths: z.array(z.string().trim().min(3).max(500)).max(MAX_GEMINI_STRENGTHS),
  findings: z
    .array(geminiAuditFindingSchema)
    .min(MIN_GEMINI_FINDINGS)
    .max(MAX_GEMINI_FINDINGS),
  outreachAngle: z.string().trim().min(10).max(1000),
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
  readonly logger?: Logger;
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
      maxItems: MAX_GEMINI_STRENGTHS,
      items: { type: 'STRING' },
    },
    findings: {
      type: 'ARRAY',
      minItems: MIN_GEMINI_FINDINGS,
      maxItems: MAX_GEMINI_FINDINGS,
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
  '1. Analyze SEO, content clarity, UX structure, accessibility, conversion readiness, and trust/security strictly from verified extracted data and measured SSL/HTTP signals.',
  '2. EVERY finding MUST cite concrete, verifiable evidence directly from the provided verified data or measured SSL/HTTP probe.',
  '3. Include a clear explanation of business/user impact and a concrete, actionable recommendation for each finding.',
  '4. NEVER invent, estimate, or reference Google Lighthouse scores, PageSpeed scores, or Core Web Vitals (FCP/LCP/CLS/TBT). If performance metrics require Lighthouse/PageSpeed, note them as unavailable rather than inventing figures.',
  '5. NEVER claim an element (such as H1-H6 headings, links, images, alt text, forms, or copy) is missing when extractionQuality indicates domInspectable is false, truncated is true, or the element is listed in uninspectableElements or marked NOT_INSPECTABLE. Clearly distinguish confirmed issues from elements that could not be inspected (e.g., due to client-side JavaScript rendering or HTML truncation).',
  '6. If the fetched page appears to be a client-side JavaScript SPA shell (jsRenderedShell=true and domInspectable=false), evaluate only the verified head metadata, SSL/HTTP measurements, and the SEO/crawlability implications of client-side rendering without falsely claiming body headings, images, or links do not exist. If extractionSource is BROWSER_RENDERED (extractionQuality=RENDERED_DOM), the body DOM metrics WERE extracted after JavaScript execution — evaluate those verified rendered signals accurately while noting the site relies on client-side rendering.',
  '7. If the fetched page appears to be a hosting error, parked domain, or placeholder page, state that honestly and directly.',
  '8. Craft a personalized B2B outreachAngle grounded strictly in confirmed findings.',
  `9. Return between ${MIN_GEMINI_FINDINGS} and ${MAX_GEMINI_FINDINGS} highest-priority findings ordered by severity (HIGH first, then MEDIUM, then LOW) and at most ${MAX_GEMINI_STRENGTHS} concise strengths.`,
  '10. Keep all text fields concise and well within schema limits (summary <= 1500 chars; businessContext <= 800 chars; outreachAngle <= 1000 chars; title <= 240 chars; evidence/recommendation <= 800 chars; explanation <= 1000 chars; each strength <= 500 chars).',
  '11. Return valid JSON matching the requested schema with no markdown code fences.',
].join('\n');

const SEVERITY_PRIORITY: Readonly<Record<GeminiAuditFinding['severity'], number>> = {
  HIGH: 0,
  MEDIUM: 1,
  LOW: 2,
};

/**
 * Retains the highest-priority findings (HIGH -> MEDIUM -> LOW, preserving relative
 * order within the same severity tier) when Gemini returns more than MAX_GEMINI_FINDINGS
 * valid findings. Never fabricates missing findings.
 */
function selectHighestPriorityFindings(
  findings: ReadonlyArray<GeminiAuditFinding>,
): GeminiAuditFinding[] {
  if (findings.length <= MAX_GEMINI_FINDINGS) {
    return [...findings];
  }
  return findings
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) => {
      const priorityDiff =
        SEVERITY_PRIORITY[a.finding.severity] - SEVERITY_PRIORITY[b.finding.severity];
      return priorityDiff !== 0 ? priorityDiff : a.index - b.index;
    })
    .slice(0, MAX_GEMINI_FINDINGS)
    .map((entry) => entry.finding);
}

interface SafeZodValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

function toSafeZodIssues(error: z.ZodError): SafeZodValidationIssue[] {
  return error.issues.slice(0, 6).map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join('.') : 'root',
    code: issue.code,
    message: issue.message,
  }));
}

function formatSafeValidationError(
  issues: ReadonlyArray<SafeZodValidationIssue>,
  apiKey: string,
): string {
  const summary = issues
    .slice(0, 3)
    .map((issue) => `${issue.path}: ${issue.message}`)
    .join('; ');
  if (!summary) {
    return 'Gemini response failed structured output schema validation';
  }
  return sanitizeMessage(
    `Gemini response failed structured output schema validation (${summary})`,
    apiKey,
  );
}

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
  const domInspectable = input.snapshot.domInspectable !== false;
  const extractionQuality = {
    status: input.snapshot.extractionQuality ?? 'COMPLETE_HTML',
    extractionSource: input.snapshot.extractionSource ?? 'HTTP_STATIC',
    browserFallbackUsed: input.snapshot.browserFallbackUsed ?? false,
    decodedOk: input.snapshot.decodedOk !== false,
    htmlDetected: input.snapshot.htmlDetected !== false,
    truncated: input.snapshot.truncated ?? false,
    domInspectable,
    jsRenderedShell: input.snapshot.jsRenderedShell ?? false,
    charset: input.snapshot.charset ?? null,
    contentEncoding: input.snapshot.contentEncoding ?? null,
    warnings: input.snapshot.extractionWarnings ?? [],
    uninspectableElements: input.snapshot.uninspectableElements ?? [],
  };

  const verifiedHeadMetadata = {
    finalUrl: input.snapshot.finalUrl,
    httpStatus: input.snapshot.httpStatus,
    contentType: input.snapshot.contentType,
    bytesRead: input.snapshot.bytesRead,
    decompressedBytes: input.snapshot.decompressedBytes ?? input.snapshot.bytesRead,
    title: input.snapshot.title,
    metaDescription: input.snapshot.metaDescription,
    lang: input.snapshot.lang,
    hasViewportMeta: input.snapshot.hasViewportMeta,
    hasCanonicalLink: input.snapshot.hasCanonicalLink,
    hasStructuredData: input.snapshot.hasStructuredData,
  };

  const extractedBodyDomSignals = domInspectable
    ? {
        inspectable: true,
        truncated: input.snapshot.truncated ?? false,
        h1Count: input.snapshot.h1Count,
        h2Count: input.snapshot.h2Count,
        h3Count: input.snapshot.h3Count,
        h4Count: input.snapshot.h4Count ?? 0,
        h5Count: input.snapshot.h5Count ?? 0,
        h6Count: input.snapshot.h6Count ?? 0,
        h1Headings: input.snapshot.h1Headings,
        h2Headings: input.snapshot.h2Headings,
        h3Headings: input.snapshot.h3Headings,
        h4Headings: input.snapshot.h4Headings ?? [],
        h5Headings: input.snapshot.h5Headings ?? [],
        h6Headings: input.snapshot.h6Headings ?? [],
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
        visibleTextExcerpt: input.snapshot.textExcerpt,
      }
    : {
        inspectable: false,
        reason:
          input.snapshot.extractionWarnings?.[0] ??
          'Rendered body DOM could not be inspected from static HTML without JavaScript execution.',
        headings: 'NOT_INSPECTABLE',
        links: 'NOT_INSPECTABLE',
        images: 'NOT_INSPECTABLE',
        forms: 'NOT_INSPECTABLE',
        visibleText: 'NOT_INSPECTABLE',
      };

  const structuredInput = {
    hostname: input.hostname,
    extractionQuality,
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
    verifiedHeadMetadata,
    extractedBodyDomSignals,
  };

  return `Perform a grounded website audit using ONLY the verified extracted website data and independently measured SSL/HTTP technical signals below. Never treat NOT_INSPECTABLE or uninspectableElements as missing website elements. Return structured JSON:\n${JSON.stringify(structuredInput)}`;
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

  if (
    input.snapshot.decodedOk === false ||
    input.snapshot.htmlDetected === false ||
    input.snapshot.botBlocked === true
  ) {
    return createSkippedGeminiAnalysis(
      input.snapshot.insufficientReason ??
        input.snapshot.extractionWarnings?.[0] ??
        'Website response failed extraction quality validation and cannot be safely analyzed.',
      model,
    );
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
  const log = options.logger ?? defaultLogger;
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

      const rawValidated = geminiRawModelOutputSchema.safeParse(parsedModelJson);
      if (!rawValidated.success) {
        const safeIssues = toSafeZodIssues(rawValidated.error);
        log.warn(
          {
            model,
            hostname: input.hostname,
            issueCount: rawValidated.error.issues.length,
            issues: safeIssues,
          },
          'Gemini structured output failed Zod schema validation',
        );
        return buildNonCompletedAnalysis({
          status: 'FAILED',
          model,
          error: formatSafeValidationError(safeIssues, apiKey),
        });
      }

      const rawData = rawValidated.data;
      if (rawData.findings.length > MAX_GEMINI_FINDINGS) {
        log.warn(
          {
            model,
            hostname: input.hostname,
            originalCount: rawData.findings.length,
            retainedCount: MAX_GEMINI_FINDINGS,
          },
          'Gemini returned more findings than max limit; retaining highest-priority findings',
        );
      }
      if (rawData.strengths.length > MAX_GEMINI_STRENGTHS) {
        log.warn(
          {
            model,
            hostname: input.hostname,
            originalCount: rawData.strengths.length,
            retainedCount: MAX_GEMINI_STRENGTHS,
          },
          'Gemini returned more strengths than max limit; retaining first allowed strengths',
        );
      }

      const boundedOutput = geminiModelOutputSchema.parse({
        summary: rawData.summary,
        businessContext: rawData.businessContext,
        strengths: rawData.strengths.slice(0, MAX_GEMINI_STRENGTHS),
        findings: selectHighestPriorityFindings(rawData.findings),
        outreachAngle: rawData.outreachAngle,
      });

      return {
        status: 'COMPLETED',
        provider: 'gemini',
        model,
        source: 'GEMINI_PRIMARY_AUDIT',
        disclaimer: GEMINI_ANALYSIS_DISCLAIMER,
        analyzedAt: new Date().toISOString(),
        summary: boundedOutput.summary,
        businessContext: boundedOutput.businessContext,
        strengths: boundedOutput.strengths,
        findings: boundedOutput.findings,
        outreachAngle: boundedOutput.outreachAngle,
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
