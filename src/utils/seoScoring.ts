import type {
  SeoAuditCheck,
  SeoCategoryId,
  SeoCheckSeverity,
  SeoCheckStatus,
} from './seoChecks';

export const SEO_SCORING_VERSION = '2.0.0' as const;

export type SeoGrade =
  | 'A+'
  | 'A'
  | 'A-'
  | 'B+'
  | 'B'
  | 'B-'
  | 'C+'
  | 'C'
  | 'C-'
  | 'D'
  | 'F'
  | 'N/A';

export type AuditConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';

export interface SeoCategoryDefinition {
  readonly id: SeoCategoryId;
  readonly label: string;
  readonly shortLabel: string;
  readonly weight: number;
  readonly description: string;
}

/**
 * Documented v2.0.0 category weights totaling exactly 100.
 * Each underlying signal belongs to one authoritative category to prevent double-penalization.
 */
export const SEO_CATEGORY_DEFINITIONS: ReadonlyArray<SeoCategoryDefinition> = [
  {
    id: 'on_page_seo',
    label: 'On-Page SEO',
    shortLabel: 'On-Page',
    weight: 18,
    description: 'Titles, meta descriptions, heading hierarchy, canonicals, meta robots, and URL hygiene.',
  },
  {
    id: 'technical_seo',
    label: 'Technical SEO',
    shortLabel: 'Technical',
    weight: 16,
    description: 'HTTP status, redirect chains, robots.txt, XML sitemap, X-Robots-Tag, and compression/caching.',
  },
  {
    id: 'performance',
    label: 'Performance & Core Web Vitals',
    shortLabel: 'Performance',
    weight: 16,
    description: 'Google PageSpeed Insights Mobile/Desktop scores, Core Web Vitals, Accessibility, and Best Practices.',
  },
  {
    id: 'content_analysis',
    label: 'Content Analysis',
    shortLabel: 'Content',
    weight: 12,
    description: 'Rendered content depth, semantic main landmarks, duplicate blocks, heading balance, and readability.',
  },
  {
    id: 'links',
    label: 'Links',
    shortLabel: 'Links',
    weight: 8,
    description: 'Internal/external link structure, confirmed broken sampled links, redirects, and anchor hygiene.',
  },
  {
    id: 'security',
    label: 'Security & HTTPS',
    shortLabel: 'Security',
    weight: 8,
    description: 'SSL certificate validity, expiry window, TLS version, HTTP→HTTPS redirect, and security headers.',
  },
  {
    id: 'images',
    label: 'Images',
    shortLabel: 'Images',
    weight: 7,
    description: 'Alt attribute coverage, decorative empty alt review, explicit dimensions, modern formats, and byte savings.',
  },
  {
    id: 'mobile_usability',
    label: 'Mobile Usability',
    shortLabel: 'Mobile',
    weight: 7,
    description: 'Responsive viewport configuration, zoom accessibility, Mobile Lighthouse SEO, and mobile/desktop parity.',
  },
  {
    id: 'social_metadata',
    label: 'Social Metadata',
    shortLabel: 'Social',
    weight: 4,
    description: 'Open Graph and Twitter/X Card tags for rich link sharing previews.',
  },
  {
    id: 'structured_data',
    label: 'Structured Data',
    shortLabel: 'Schema',
    weight: 4,
    description: 'Schema.org JSON-LD, Microdata, RDFa presence and JSON-LD syntax validation.',
  },
] as const;

export const CHECK_STATUS_RATIO: Readonly<Record<Exclude<SeoCheckStatus, 'NOT_TESTED'>, number>> = {
  PASSED: 1,
  WARNING: 0.55,
  FAILED: 0,
};

export interface SeoCategoryScoreSummary {
  readonly id: SeoCategoryId;
  readonly label: string;
  readonly shortLabel: string;
  readonly weight: number;
  readonly effectiveWeight: number;
  readonly score: number | null;
  readonly grade: SeoGrade;
  readonly passedCount: number;
  readonly warningCount: number;
  readonly failedCount: number;
  readonly notTestedCount: number;
  readonly totalChecks: number;
  readonly evaluatedChecks: number;
}

export interface SeoPointDeduction {
  readonly checkId: string;
  readonly checkName: string;
  readonly category: SeoCategoryId;
  readonly categoryLabel: string;
  readonly status: 'WARNING' | 'FAILED' | 'PASSED';
  readonly severity: SeoCheckSeverity;
  readonly pointsDeducted: number;
  readonly reason: string;
}

export interface SeoAuditTotals {
  readonly passed: number;
  readonly warning: number;
  readonly failed: number;
  readonly notTested: number;
  readonly total: number;
  readonly evaluated: number;
}

export interface SeoAuditCoverage {
  readonly evaluatedChecks: number;
  readonly totalChecks: number;
  readonly checkCoveragePercent: number;
  readonly weightCoveragePercent: number;
  readonly confidence: AuditConfidenceLevel;
  readonly notes: ReadonlyArray<string>;
}

export interface SeoAuditReport {
  readonly scoringVersion: typeof SEO_SCORING_VERSION;
  readonly overallScore: number;
  readonly overallGrade: SeoGrade;
  readonly totals: SeoAuditTotals;
  readonly coverage: SeoAuditCoverage;
  readonly categories: ReadonlyArray<SeoCategoryScoreSummary>;
  readonly pointDeductions: ReadonlyArray<SeoPointDeduction>;
  readonly checks: ReadonlyArray<SeoAuditCheck>;
}

export function scoreToGrade(score: number | null): SeoGrade {
  if (score === null || !Number.isFinite(score)) return 'N/A';
  if (score >= 95) return 'A+';
  if (score >= 90) return 'A';
  if (score >= 85) return 'A-';
  if (score >= 80) return 'B+';
  if (score >= 75) return 'B';
  if (score >= 70) return 'B-';
  if (score >= 65) return 'C+';
  if (score >= 60) return 'C';
  if (score >= 55) return 'C-';
  if (score >= 45) return 'D';
  return 'F';
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

function resolveCheckEarnedRatio(check: SeoAuditCheck): number | null {
  if (check.status === 'NOT_TESTED') {
    return null;
  }
  if (typeof check.scoreRatio === 'number' && Number.isFinite(check.scoreRatio)) {
    return Math.max(0, Math.min(1, check.scoreRatio));
  }
  return CHECK_STATUS_RATIO[check.status];
}

export interface ScoreCalculationOptions {
  readonly domInspectable?: boolean;
  readonly pageSpeedAvailable?: boolean;
  readonly extractionWarnings?: ReadonlyArray<string>;
}

/**
 * Deterministic, transparent v2.0.0 SEO scoring engine.
 *
 * Guarantees:
 * - Identical check inputs always produce identical scores and deductions.
 * - NOT_TESTED checks carry ZERO penalty (excluded from category and overall denominators).
 * - Category weights normalize transparently across evaluated categories so coverage is explicit.
 * - Every point lost is itemized in `pointDeductions`.
 * - AI/Gemini never inputs into or modifies any score.
 */
export function calculateSeoAuditReport(
  checks: ReadonlyArray<SeoAuditCheck>,
  options: ScoreCalculationOptions = {},
): SeoAuditReport {
  const checksByCategory = new Map<SeoCategoryId, SeoAuditCheck[]>();
  for (const def of SEO_CATEGORY_DEFINITIONS) {
    checksByCategory.set(def.id, []);
  }
  for (const check of checks) {
    const bucket = checksByCategory.get(check.category);
    if (bucket) {
      bucket.push(check);
    }
  }

  // First pass: calculate independent category scores and track evaluated category weight
  interface IntermediateCategory {
    readonly def: SeoCategoryDefinition;
    readonly checks: ReadonlyArray<SeoAuditCheck>;
    readonly evaluatedCheckWeight: number;
    readonly rawScore: number | null;
    readonly passedCount: number;
    readonly warningCount: number;
    readonly failedCount: number;
    readonly notTestedCount: number;
    readonly evaluatedChecks: number;
  }

  const intermediates: IntermediateCategory[] = [];
  let totalDefinedWeight = 0;
  let totalEvaluatedCategoryWeight = 0;

  let totalPassed = 0;
  let totalWarning = 0;
  let totalFailed = 0;
  let totalNotTested = 0;

  for (const def of SEO_CATEGORY_DEFINITIONS) {
    totalDefinedWeight += def.weight;
    const catChecks = checksByCategory.get(def.id) ?? [];

    let passedCount = 0;
    let warningCount = 0;
    let failedCount = 0;
    let notTestedCount = 0;
    let evaluatedChecks = 0;
    let evaluatedCheckWeight = 0;
    let earnedCheckWeight = 0;

    for (const check of catChecks) {
      if (check.status === 'PASSED') passedCount += 1;
      else if (check.status === 'WARNING') warningCount += 1;
      else if (check.status === 'FAILED') failedCount += 1;
      else notTestedCount += 1;

      const ratio = resolveCheckEarnedRatio(check);
      if (ratio !== null && check.weight > 0) {
        evaluatedChecks += 1;
        evaluatedCheckWeight += check.weight;
        earnedCheckWeight += check.weight * ratio;
      }
    }

    totalPassed += passedCount;
    totalWarning += warningCount;
    totalFailed += failedCount;
    totalNotTested += notTestedCount;

    const rawScore =
      evaluatedCheckWeight > 0 ? (earnedCheckWeight / evaluatedCheckWeight) * 100 : null;

    if (rawScore !== null) {
      totalEvaluatedCategoryWeight += def.weight;
    }

    intermediates.push({
      def,
      checks: catChecks,
      evaluatedCheckWeight,
      rawScore,
      passedCount,
      warningCount,
      failedCount,
      notTestedCount,
      evaluatedChecks,
    });
  }

  // Second pass: normalize effective weights across evaluated categories and compute deductions
  let weightedSum = 0;
  const categories: SeoCategoryScoreSummary[] = [];
  const deductions: SeoPointDeduction[] = [];

  for (const item of intermediates) {
    const effectiveWeight =
      item.rawScore !== null && totalEvaluatedCategoryWeight > 0
        ? roundTwoDecimals((item.def.weight / totalEvaluatedCategoryWeight) * 100)
        : 0;

    const roundedCatScore = item.rawScore !== null ? Math.round(item.rawScore) : null;

    if (item.rawScore !== null && totalEvaluatedCategoryWeight > 0) {
      weightedSum += item.rawScore * (item.def.weight / totalEvaluatedCategoryWeight);
    }

    categories.push({
      id: item.def.id,
      label: item.def.label,
      shortLabel: item.def.shortLabel,
      weight: item.def.weight,
      effectiveWeight,
      score: roundedCatScore,
      grade: scoreToGrade(roundedCatScore),
      passedCount: item.passedCount,
      warningCount: item.warningCount,
      failedCount: item.failedCount,
      notTestedCount: item.notTestedCount,
      totalChecks: item.checks.length,
      evaluatedChecks: item.evaluatedChecks,
    });

    // Itemize exact overall point deductions for every non-100% evaluated check
    if (item.rawScore !== null && item.evaluatedCheckWeight > 0 && totalEvaluatedCategoryWeight > 0) {
      const catWeightShare = (item.def.weight / totalEvaluatedCategoryWeight) * 100;
      for (const check of item.checks) {
        const ratio = resolveCheckEarnedRatio(check);
        if (ratio === null || check.status === 'NOT_TESTED') continue;
        const lossRatio = 1 - ratio;
        if (lossRatio <= 0.001) continue;

        const pointsDeducted = roundTwoDecimals(
          catWeightShare * (check.weight / item.evaluatedCheckWeight) * lossRatio,
        );
        if (pointsDeducted >= 0.05) {
          deductions.push({
            checkId: check.id,
            checkName: check.name,
            category: check.category,
            categoryLabel: item.def.label,
            status: check.status,
            severity: check.severity,
            pointsDeducted,
            reason: `${check.measuredValue} — ${check.explanation}`,
          });
        }
      }
    }
  }

  deductions.sort((a, b) => {
    if (b.pointsDeducted !== a.pointsDeducted) {
      return b.pointsDeducted - a.pointsDeducted;
    }
    return a.checkId.localeCompare(b.checkId);
  });

  const overallScore =
    totalEvaluatedCategoryWeight > 0
      ? Math.max(0, Math.min(100, Math.round(weightedSum)))
      : 0;
  const overallGrade =
    totalEvaluatedCategoryWeight > 0 ? scoreToGrade(overallScore) : 'N/A';

  const totalChecks = totalPassed + totalWarning + totalFailed + totalNotTested;
  const evaluatedChecks = totalPassed + totalWarning + totalFailed;
  const checkCoveragePercent =
    totalChecks > 0 ? Math.round((evaluatedChecks / totalChecks) * 100) : 0;
  const weightCoveragePercent =
    totalDefinedWeight > 0
      ? Math.round((totalEvaluatedCategoryWeight / totalDefinedWeight) * 100)
      : 0;

  const coverageNotes: string[] = [];
  if (options.domInspectable === false) {
    coverageNotes.push(
      'Body DOM elements were not fully inspectable; uninspectable body checks were marked NOT_TESTED and excluded from penalties.',
    );
  }
  if (options.pageSpeedAvailable === false) {
    coverageNotes.push(
      'Google PageSpeed Insights / Core Web Vitals were unavailable for this run; Performance weight was redistributed across verified categories.',
    );
  }
  if (totalNotTested > 0) {
    coverageNotes.push(
      `${totalNotTested} of ${totalChecks} checks were marked NOT_TESTED and carried zero score penalty.`,
    );
  }
  if (options.extractionWarnings && options.extractionWarnings.length > 0) {
    for (const warning of options.extractionWarnings.slice(0, 2)) {
      coverageNotes.push(warning);
    }
  }

  let confidence: AuditConfidenceLevel = 'HIGH';
  if (weightCoveragePercent < 60 || options.domInspectable === false) {
    confidence = 'LOW';
  } else if (weightCoveragePercent < 85 || checkCoveragePercent < 70) {
    confidence = 'MEDIUM';
  }

  return {
    scoringVersion: SEO_SCORING_VERSION,
    overallScore,
    overallGrade,
    totals: {
      passed: totalPassed,
      warning: totalWarning,
      failed: totalFailed,
      notTested: totalNotTested,
      total: totalChecks,
      evaluated: evaluatedChecks,
    },
    coverage: {
      evaluatedChecks,
      totalChecks,
      checkCoveragePercent,
      weightCoveragePercent,
      confidence,
      notes: coverageNotes,
    },
    categories,
    pointDeductions: deductions,
    checks,
  };
}
