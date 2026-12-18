import { z } from 'zod';
import { geminiAuditAnalysisSchema } from '../utils/geminiAudit';
import { sanitizePlainText } from '../utils/sanitize';
import { SEO_SCORING_VERSION } from '../utils/seoScoring';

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

export const openGraphMetadataSchema = z.object({
  title: z.string().nullable(),
  description: z.string().nullable(),
  image: z.string().nullable(),
  url: z.string().nullable(),
  type: z.string().nullable(),
});

export const twitterCardMetadataSchema = z.object({
  card: z.string().nullable(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  image: z.string().nullable(),
});

export const structuredDataSummarySchema = z.object({
  hasJsonLd: z.boolean(),
  hasMicrodata: z.boolean(),
  hasRdfa: z.boolean(),
  jsonLdBlockCount: z.number().int().min(0),
  validJsonLdCount: z.number().int().min(0),
  invalidJsonLdCount: z.number().int().min(0),
  jsonLdErrors: z.array(z.string()).readonly(),
  schemaTypes: z.array(z.string()).readonly(),
});

export const contentReadabilitySignalsSchema = z.object({
  sentenceCount: z.number().int().min(0),
  avgWordsPerSentence: z.number().nullable(),
  fleschReadingEase: z.number().nullable(),
});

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
  staticWordCount: z.number().int().min(0).optional(),
  renderedWordCount: z.number().int().min(0).nullable().optional(),
  mainContentWordCount: z.number().int().min(0).nullable().optional(),
  linkCount: z.number().int().min(0),
  internalLinkCount: z.number().int().min(0),
  externalLinkCount: z.number().int().min(0),
  nofollowLinkCount: z.number().int().min(0).optional(),
  sponsoredLinkCount: z.number().int().min(0).optional(),
  ugcLinkCount: z.number().int().min(0).optional(),
  emptyOrInvalidLinkCount: z.number().int().min(0).optional(),
  imageCount: z.number().int().min(0),
  imagesMissingAlt: z.number().int().min(0),
  imagesEmptyAlt: z.number().int().min(0).optional(),
  imagesDescriptiveAlt: z.number().int().min(0).optional(),
  imagesWithDimensions: z.number().int().min(0).optional(),
  modernImageFormatCount: z.number().int().min(0).optional(),
  legacyImageFormatCount: z.number().int().min(0).optional(),
  formCount: z.number().int().min(0),
  hasContactForm: z.boolean(),
  hasMailtoLink: z.boolean(),
  hasTelLink: z.boolean(),
  hasViewportMeta: z.boolean(),
  viewportContent: z.string().nullable().optional(),
  viewportBlocksZoom: z.boolean().optional(),
  hasCanonicalLink: z.boolean(),
  canonicalUrl: z.string().nullable().optional(),
  metaRobots: z.string().nullable().optional(),
  isNoindex: z.boolean().optional(),
  isNofollow: z.boolean().optional(),
  hasStructuredData: z.boolean(),
  structuredData: structuredDataSummarySchema.optional(),
  openGraph: openGraphMetadataSchema.optional(),
  twitterCard: twitterCardMetadataSchema.optional(),
  duplicateHeadings: z.array(z.string()).readonly().optional(),
  headingHierarchyIssues: z.array(z.string()).readonly().optional(),
  duplicateParagraphCount: z.number().int().min(0).optional(),
  readability: contentReadabilitySignalsSchema.optional(),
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
  extractedAt: z.string().optional(),
});

export const capturedResponseHeadersSchema = z.object({
  strictTransportSecurity: z.string().nullable(),
  contentSecurityPolicy: z.string().nullable(),
  xFrameOptions: z.string().nullable(),
  xContentTypeOptions: z.string().nullable(),
  referrerPolicy: z.string().nullable(),
  permissionsPolicy: z.string().nullable(),
  xRobotsTag: z.string().nullable(),
  contentEncoding: z.string().nullable(),
  cacheControl: z.string().nullable(),
  server: z.string().nullable(),
});

export const httpToHttpsRedirectSchema = z.object({
  tested: z.boolean(),
  redirectsToHttps: z.boolean(),
  statusCode: z.number().int().nullable(),
  location: z.string().nullable(),
  error: z.string().nullable(),
});

export const technicalCrawlSignalsSchema = z.object({
  robotsTxt: z.object({
    tested: z.boolean(),
    url: z.string(),
    httpStatus: z.number().int().nullable(),
    exists: z.boolean(),
    blocksAllCrawlers: z.boolean(),
    disallowedPathCount: z.number().int().min(0),
    sitemapUrls: z.array(z.string()).readonly(),
    error: z.string().nullable(),
  }),
  sitemapXml: z.object({
    tested: z.boolean(),
    url: z.string(),
    httpStatus: z.number().int().nullable(),
    exists: z.boolean(),
    validXml: z.boolean(),
    sitemapType: z.enum(['urlset', 'sitemapindex', 'unknown']),
    urlCount: z.number().int().min(0),
    error: z.string().nullable(),
  }),
  sampledLinks: z.object({
    testedCount: z.number().int().min(0),
    okCount: z.number().int().min(0),
    redirectedCount: z.number().int().min(0),
    brokenCount: z.number().int().min(0),
    unverifiedCount: z.number().int().min(0),
    items: z
      .array(
        z.object({
          url: z.string(),
          linkType: z.enum(['internal', 'external']),
          statusCode: z.number().int().nullable(),
          redirected: z.boolean(),
          finalUrl: z.string().nullable(),
          outcome: z.enum(['OK', 'REDIRECTED', 'BROKEN', 'UNVERIFIED']),
          note: z.string().nullable(),
        }),
      )
      .readonly(),
  }),
});

const pageSpeedStrategyReportSchema = z.object({
  strategy: z.enum(['mobile', 'desktop']),
  status: z.enum(['COMPLETED', 'UNAVAILABLE', 'FAILED']),
  finalUrl: z.string().nullable(),
  fetchTime: z.string().nullable(),
  scores: z.object({
    performance: z.number().int().min(0).max(100).nullable(),
    accessibility: z.number().int().min(0).max(100).nullable(),
    bestPractices: z.number().int().min(0).max(100).nullable(),
    seo: z.number().int().min(0).max(100).nullable(),
  }),
  labMetrics: z.object({
    lcp: z.string().nullable(),
    lcpMs: z.number().nullable(),
    fcp: z.string().nullable(),
    fcpMs: z.number().nullable(),
    cls: z.string().nullable(),
    clsValue: z.number().nullable(),
    tbt: z.string().nullable(),
    tbtMs: z.number().nullable(),
    speedIndex: z.string().nullable(),
    speedIndexMs: z.number().nullable(),
    tti: z.string().nullable(),
    ttiMs: z.number().nullable(),
    ttfb: z.string().nullable(),
    ttfbMs: z.number().nullable(),
  }),
  fieldMetrics: z
    .object({
      overallCategory: z.string().nullable(),
      lcpMs: z.number().nullable(),
      inpMs: z.number().nullable(),
      clsValue: z.number().nullable(),
      fcpMs: z.number().nullable(),
    })
    .nullable(),
  oversizedImages: z
    .object({
      opportunityCount: z.number().int().min(0),
      totalSavingsBytes: z.number().int().min(0),
      auditIds: z.array(z.string()).readonly(),
    })
    .nullable(),
  error: z.string().nullable(),
});

export const dualPageSpeedReportSchema = z.object({
  status: z.enum(['COMPLETED', 'PARTIAL', 'UNAVAILABLE', 'FAILED']),
  apiKeyConfigured: z.boolean(),
  targetUrl: z.string(),
  fetchedAt: z.string().nullable(),
  mobile: pageSpeedStrategyReportSchema,
  desktop: pageSpeedStrategyReportSchema,
});

export const seoCategoryIdSchema = z.enum([
  'on_page_seo',
  'content_analysis',
  'technical_seo',
  'performance',
  'images',
  'links',
  'mobile_usability',
  'security',
  'social_metadata',
  'structured_data',
]);

export const seoGradeSchema = z.enum([
  'A+',
  'A',
  'A-',
  'B+',
  'B',
  'B-',
  'C+',
  'C',
  'C-',
  'D',
  'F',
  'N/A',
]);

export const seoAuditCheckSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  category: seoCategoryIdSchema,
  status: z.enum(['PASSED', 'WARNING', 'FAILED', 'NOT_TESTED']),
  severity: z.enum(['HIGH', 'MEDIUM', 'LOW', 'INFO']),
  measuredValue: z.string(),
  expectedRule: z.string(),
  evidence: z.string(),
  explanation: z.string(),
  recommendedFix: z.string(),
  source: z.enum([
    'HTTP_EXTRACTION',
    'BROWSER_RENDERED_DOM',
    'TLS_HTTP_PROBE',
    'TECHNICAL_CRAWL',
    'PAGESPEED_MOBILE',
    'PAGESPEED_DESKTOP',
    'PAGESPEED_CRUX',
  ]),
  weight: z.number().min(0),
  scoreRatio: z.number().min(0).max(1).optional(),
});

export const seoAuditReportSchema = z.object({
  scoringVersion: z.literal(SEO_SCORING_VERSION),
  overallScore: z.number().int().min(0).max(100),
  overallGrade: seoGradeSchema,
  totals: z.object({
    passed: z.number().int().min(0),
    warning: z.number().int().min(0),
    failed: z.number().int().min(0),
    notTested: z.number().int().min(0),
    total: z.number().int().min(0),
    evaluated: z.number().int().min(0),
  }),
  coverage: z.object({
    evaluatedChecks: z.number().int().min(0),
    totalChecks: z.number().int().min(0),
    checkCoveragePercent: z.number().int().min(0).max(100),
    weightCoveragePercent: z.number().int().min(0).max(100),
    confidence: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    notes: z.array(z.string()).readonly(),
  }),
  categories: z
    .array(
      z.object({
        id: seoCategoryIdSchema,
        label: z.string(),
        shortLabel: z.string(),
        weight: z.number(),
        effectiveWeight: z.number(),
        score: z.number().int().min(0).max(100).nullable(),
        grade: seoGradeSchema,
        passedCount: z.number().int().min(0),
        warningCount: z.number().int().min(0),
        failedCount: z.number().int().min(0),
        notTestedCount: z.number().int().min(0),
        totalChecks: z.number().int().min(0),
        evaluatedChecks: z.number().int().min(0),
      }),
    )
    .readonly(),
  pointDeductions: z
    .array(
      z.object({
        checkId: z.string(),
        checkName: z.string(),
        category: seoCategoryIdSchema,
        categoryLabel: z.string(),
        status: z.enum(['WARNING', 'FAILED', 'PASSED']),
        severity: z.enum(['HIGH', 'MEDIUM', 'LOW', 'INFO']),
        pointsDeducted: z.number().min(0),
        reason: z.string(),
      }),
    )
    .readonly(),
  checks: z.array(seoAuditCheckSchema).readonly(),
});

export const cachedAuditPayloadSchema = z.object({
  auditEngine: z.literal('LEADPULSE_V2'),
  scoringVersion: z.literal(SEO_SCORING_VERSION),
  lighthouseMetricsMeasured: z.boolean(),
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
  responseHeaders: capturedResponseHeadersSchema.nullable().optional(),
  httpToHttpsRedirect: httpToHttpsRedirectSchema.nullable().optional(),
  opportunityScore: z.number().int().min(0).max(100),
  seoAudit: seoAuditReportSchema,
  pageSpeed: dualPageSpeedReportSchema.nullable(),
  technicalSignals: technicalCrawlSignalsSchema.nullable(),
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
