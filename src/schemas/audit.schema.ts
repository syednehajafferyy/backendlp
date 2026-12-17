import { z } from 'zod';
import { geminiAuditAnalysisSchema } from '../utils/geminiAudit';
import { sanitizePlainText } from '../utils/sanitize';

const queryBooleanSchema = z.preprocess((value: unknown) => {
  if (value === undefined || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return value;
}, z.boolean().default(false));

export const runAuditQuerySchema = z
  .object({
    forceRefresh: queryBooleanSchema,
  })
  .strict();

export const MAX_BULK_AUDIT_LEADS = 10;

export const bulkAuditBodySchema = z
  .object({
    leadIds: z
      .array(z.string().uuid('Each leadId must be a valid UUID'))
      .min(1, 'At least one leadId is required')
      .max(
        MAX_BULK_AUDIT_LEADS,
        `At most ${MAX_BULK_AUDIT_LEADS} leads can be audited per bulk request`,
      )
      .transform((ids) => Array.from(new Set(ids))),
    forceRefresh: z.boolean().default(false),
  })
  .strict();

export const extractionQualityStatusSchema = z.enum([
  'COMPLETE_HTML',
  'RENDERED_DOM',
  'PARTIAL_HTML',
  'JS_RENDERED_SHELL',
  'BOT_BLOCKED',
  'DECODE_FAILED',
  'NON_HTML',
  'UNREACHABLE',
]);

export const extractionSourceSchema = z.enum(['HTTP_STATIC', 'BROWSER_RENDERED']);

export const websiteContentSummarySchema = z.object({
  finalUrl: z.string(),
  httpStatus: z.number().int().nullable(),
  contentType: z.string().nullable(),
  bytesRead: z.number().int().min(0),
  title: z.string().nullable(),
  metaDescription: z.string().nullable(),
  lang: z.string().nullable(),
  h1Count: z.number().int().min(0),
  h2Count: z.number().int().min(0),
  h3Count: z.number().int().min(0),
  h4Count: z.number().int().min(0).optional(),
  h5Count: z.number().int().min(0).optional(),
  h6Count: z.number().int().min(0).optional(),
  wordCount: z.number().int().min(0),
  linkCount: z.number().int().min(0),
  internalLinkCount: z.number().int().min(0),
  externalLinkCount: z.number().int().min(0),
  imageCount: z.number().int().min(0),
  imagesMissingAlt: z.number().int().min(0),
  formCount: z.number().int().min(0),
  hasContactForm: z.boolean(),
  hasMailtoLink: z.boolean(),
  hasTelLink: z.boolean(),
  hasViewportMeta: z.boolean(),
  hasCanonicalLink: z.boolean(),
  hasStructuredData: z.boolean(),
  sufficientContent: z.boolean(),
  insufficientReason: z.string().nullable(),
  fetchError: z.string().nullable(),
  charset: z.string().nullable().optional(),
  contentEncoding: z.string().nullable().optional(),
  decompressedBytes: z.number().int().min(0).optional(),
  truncated: z.boolean().optional(),
  decodedOk: z.boolean().optional(),
  htmlDetected: z.boolean().optional(),
  botBlocked: z.boolean().optional(),
  jsRenderedShell: z.boolean().optional(),
  domInspectable: z.boolean().optional(),
  extractionQuality: extractionQualityStatusSchema.optional(),
  extractionSource: extractionSourceSchema.optional(),
  browserFallbackAttempted: z.boolean().optional(),
  browserFallbackUsed: z.boolean().optional(),
  browserProvider: z.string().nullable().optional(),
  extractionWarnings: z.array(z.string()).readonly().optional(),
  uninspectableElements: z.array(z.string()).readonly().optional(),
});

export const geminiScoreBreakdownSchema = z.object({
  mode: z.literal('GEMINI_AND_TECHNICAL'),
  score: z.number().int().min(0).max(100),
  sslPenaltyPoints: z.number(),
  latencyPenaltyPoints: z.number(),
  httpStatusPenaltyPoints: z.number(),
  aiFindingPoints: z.number(),
  highSeverityCount: z.number().int().min(0),
  mediumSeverityCount: z.number().int().min(0),
  lowSeverityCount: z.number().int().min(0),
});

export const cachedAuditPayloadSchema = z.object({
  auditEngine: z.literal('GEMINI'),
  lighthouseMetricsMeasured: z.literal(false),
  hostname: z.string().min(1),
  performanceScore: z.number().int().min(0).max(100),
  seoScore: z.number().int().min(0).max(100),
  sslValid: z.boolean(),
  sslExpiresAt: z.string().nullable(),
  sslDaysRemaining: z.number().int().nullable(),
  sslProtocol: z.string().nullable(),
  sslIssuer: z.string().nullable(),
  sslError: z.string().nullable(),
  httpStatus: z.number().int().nullable(),
  responseTimeMs: z.number().int().min(0),
  finalUrl: z.string(),
  redirectChain: z.array(z.string()),
  httpError: z.string().nullable(),
  opportunityScore: z.number().int().min(0).max(100),
  scoreBreakdown: geminiScoreBreakdownSchema,
  contentSnapshot: websiteContentSummarySchema,
  aiAnalysis: geminiAuditAnalysisSchema,
  auditedAt: z.string(),
});

export const sendEmailBodySchema = z
  .object({
    recipientEmail: z
      .string()
      .trim()
      .toLowerCase()
      .email('Recipient email must be a valid email address')
      .max(255)
      .optional(),
    customMessage: z
      .string()
      .trim()
      .max(500, 'Custom message must be at most 500 characters')
      .transform(sanitizePlainText)
      .refine((val) => val.length > 0, 'Custom message cannot be empty when provided')
      .optional(),
  })
  .strict()
  .optional()
  .default({});

export type RunAuditQuery = z.infer<typeof runAuditQuerySchema>;
export type BulkAuditBody = z.infer<typeof bulkAuditBodySchema>;
export type CachedAuditPayload = z.infer<typeof cachedAuditPayloadSchema>;
export type SendEmailBody = z.infer<typeof sendEmailBodySchema>;

