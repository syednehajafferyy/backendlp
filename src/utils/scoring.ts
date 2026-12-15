export interface OpportunityScoreInput {
  readonly performanceScore: number;
  readonly seoScore: number;
  readonly sslValid: boolean;
  readonly responseTimeMs: number;
}

export interface OpportunityScoreBreakdown {
  readonly score: number;
  readonly performanceDeficitPoints: number;
  readonly seoDeficitPoints: number;
  readonly sslPenaltyPoints: number;
  readonly latencyPenaltyPoints: number;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Deterministic Lead Opportunity Score (0–100).
 *
 * Higher scores represent stronger B2B agency sales opportunities (prospects
 * with greater technical optimization needs):
 *   - Performance deficit : (100 - performanceScore) * 0.40  (0..40 pts)
 *   - SEO deficit         : (100 - seoScore)         * 0.35  (0..35 pts)
 *   - Invalid/missing SSL : sslValid ? 0 : 15                (0 or 15 pts)
 *   - Slow latency        : >1500ms => 10, >800ms => 5, else 0 (0, 5, or 10 pts)
 *
 * Total is rounded to an integer and strictly clamped to [0, 100].
 */
export function calculateOpportunityScore(
  input: OpportunityScoreInput,
): OpportunityScoreBreakdown {
  const perf = clamp(input.performanceScore, 0, 100);
  const seo = clamp(input.seoScore, 0, 100);
  const latency = Math.max(0, Number.isFinite(input.responseTimeMs) ? input.responseTimeMs : 0);

  const performanceDeficitPoints = Number(((100 - perf) * 0.4).toFixed(2));
  const seoDeficitPoints = Number(((100 - seo) * 0.35).toFixed(2));
  const sslPenaltyPoints = input.sslValid ? 0 : 15;
  const latencyPenaltyPoints = latency > 1500 ? 10 : latency > 800 ? 5 : 0;

  const rawTotal =
    performanceDeficitPoints +
    seoDeficitPoints +
    sslPenaltyPoints +
    latencyPenaltyPoints;

  return {
    score: clamp(Math.round(rawTotal), 0, 100),
    performanceDeficitPoints,
    seoDeficitPoints,
    sslPenaltyPoints,
    latencyPenaltyPoints,
  };
}

export interface GeminiOpportunityScoreInput {
  readonly sslValid: boolean;
  readonly httpStatus: number | null;
  readonly responseTimeMs: number;
  readonly findingSeverities: ReadonlyArray<'HIGH' | 'MEDIUM' | 'LOW'>;
}

export interface GeminiOpportunityScoreBreakdown {
  readonly mode: 'GEMINI_AND_TECHNICAL';
  readonly score: number;
  readonly sslPenaltyPoints: number;
  readonly latencyPenaltyPoints: number;
  readonly httpStatusPenaltyPoints: number;
  readonly aiFindingPoints: number;
  readonly highSeverityCount: number;
  readonly mediumSeverityCount: number;
  readonly lowSeverityCount: number;
}

/**
 * Deterministic Lead Opportunity Score (0–100) for Gemini-Primary Audits.
 * Combines independently measured SSL/HTTP technical signals with Gemini
 * finding severity counts — zero fabricated Lighthouse/PageSpeed scores:
 *   - Invalid/missing SSL        : sslValid ? 0 : 20                     (0 or 20 pts)
 *   - Slow HTTP latency          : >1500ms => 15, >800ms => 8, else 0    (0, 8, or 15 pts)
 *   - Non-2xx/3xx HTTP status    : 15 if unreachable or >=400, else 0    (0 or 15 pts)
 *   - Gemini finding severities  : HIGH=15, MEDIUM=8, LOW=3 (capped 50)  (0..50 pts)
 */
export function calculateGeminiOpportunityScore(
  input: GeminiOpportunityScoreInput,
): GeminiOpportunityScoreBreakdown {
  const latency = Math.max(0, Number.isFinite(input.responseTimeMs) ? input.responseTimeMs : 0);

  const sslPenaltyPoints = input.sslValid ? 0 : 20;
  const latencyPenaltyPoints = latency > 1500 ? 15 : latency > 800 ? 8 : 0;
  const httpStatusPenaltyPoints =
    input.httpStatus === null || input.httpStatus < 200 || input.httpStatus >= 400 ? 15 : 0;

  let highSeverityCount = 0;
  let mediumSeverityCount = 0;
  let lowSeverityCount = 0;
  let rawFindingPoints = 0;

  for (const severity of input.findingSeverities) {
    if (severity === 'HIGH') {
      highSeverityCount += 1;
      rawFindingPoints += 15;
    } else if (severity === 'MEDIUM') {
      mediumSeverityCount += 1;
      rawFindingPoints += 8;
    } else {
      lowSeverityCount += 1;
      rawFindingPoints += 3;
    }
  }

  const aiFindingPoints = clamp(rawFindingPoints, 0, 50);
  const score = clamp(
    Math.round(
      sslPenaltyPoints + latencyPenaltyPoints + httpStatusPenaltyPoints + aiFindingPoints,
    ),
    0,
    100,
  );

  return {
    mode: 'GEMINI_AND_TECHNICAL',
    score,
    sslPenaltyPoints,
    latencyPenaltyPoints,
    httpStatusPenaltyPoints,
    aiFindingPoints,
    highSeverityCount,
    mediumSeverityCount,
    lowSeverityCount,
  };
}

