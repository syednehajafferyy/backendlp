import type { DomainHealthProbeResult } from './domainProbe';
import type { DualPageSpeedReport, PageSpeedStrategyReport } from './pageSpeed';
import type { TechnicalCrawlSignals } from './technicalChecks';
import type { WebsiteContentSnapshot } from './websiteContent';

export type SeoCategoryId =
  | 'on_page_seo'
  | 'content_analysis'
  | 'technical_seo'
  | 'performance'
  | 'images'
  | 'links'
  | 'mobile_usability'
  | 'security'
  | 'social_metadata'
  | 'structured_data';

export type SeoCheckStatus = 'PASSED' | 'WARNING' | 'FAILED' | 'NOT_TESTED';
export type SeoCheckSeverity = 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
export type SeoCheckSource =
  | 'HTTP_EXTRACTION'
  | 'BROWSER_RENDERED_DOM'
  | 'TLS_HTTP_PROBE'
  | 'TECHNICAL_CRAWL'
  | 'PAGESPEED_MOBILE'
  | 'PAGESPEED_DESKTOP'
  | 'PAGESPEED_CRUX';

export interface SeoAuditCheck {
  readonly id: string;
  readonly name: string;
  readonly category: SeoCategoryId;
  readonly status: SeoCheckStatus;
  readonly severity: SeoCheckSeverity;
  readonly measuredValue: string;
  readonly expectedRule: string;
  readonly evidence: string;
  readonly explanation: string;
  readonly recommendedFix: string;
  readonly source: SeoCheckSource;
  readonly weight: number;
  readonly scoreRatio?: number;
}

export interface SeoCheckEngineInput {
  readonly hostname: string;
  readonly probe: DomainHealthProbeResult;
  readonly snapshot: WebsiteContentSnapshot;
  readonly technicalSignals: TechnicalCrawlSignals | null;
  readonly pageSpeed: DualPageSpeedReport | null;
}

function getDomSource(snapshot: WebsiteContentSnapshot): SeoCheckSource {
  return snapshot.extractionSource === 'BROWSER_RENDERED'
    ? 'BROWSER_RENDERED_DOM'
    : 'HTTP_EXTRACTION';
}

function formatBytesKb(bytes: number): string {
  if (bytes >= 1_048_576) {
    return `${(bytes / 1_048_576).toFixed(2)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

function formatMs(ms: number): string {
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)} s`;
  }
  return `${Math.round(ms)} ms`;
}

function pickPrimaryStrategy(
  pageSpeed: DualPageSpeedReport | null,
): { readonly report: PageSpeedStrategyReport; readonly source: SeoCheckSource } | null {
  if (!pageSpeed) return null;
  if (pageSpeed.mobile.status === 'COMPLETED') {
    return { report: pageSpeed.mobile, source: 'PAGESPEED_MOBILE' };
  }
  if (pageSpeed.desktop.status === 'COMPLETED') {
    return { report: pageSpeed.desktop, source: 'PAGESPEED_DESKTOP' };
  }
  return null;
}

function notTestedDomReason(snapshot: WebsiteContentSnapshot): string {
  return (
    snapshot.extractionWarnings?.[0] ??
    'Rendered body DOM was not inspectable (static shell or incomplete HTML); element not penalized.'
  );
}

// ============================================================================
// A. ON-PAGE SEO
// ============================================================================

function runOnPageChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { snapshot } = input;
  const domSource = getDomSource(snapshot);
  const domInspectable = snapshot.domInspectable !== false;
  const checks: SeoAuditCheck[] = [];

  // 1. Page Title
  const title = snapshot.title?.trim() ?? null;
  const titleLen = title?.length ?? 0;
  if (!title) {
    checks.push({
      id: 'onpage.title',
      name: 'Page Title Tag',
      category: 'on_page_seo',
      status: 'FAILED',
      severity: 'HIGH',
      measuredValue: 'Missing (0 chars)',
      expectedRule: 'Unique <title> tag between 30 and 60 characters',
      evidence: 'No non-empty <title> element was found in the document <head>.',
      explanation:
        'The title tag is a primary on-page ranking signal and defines the clickable headline shown in search engine results.',
      recommendedFix:
        'Add a descriptive, unique <title> tag between 30 and 60 characters incorporating the primary topic and brand name.',
      source: domSource,
      weight: 3,
    });
  } else if (titleLen < 25 || titleLen > 65) {
    checks.push({
      id: 'onpage.title',
      name: 'Page Title Tag',
      category: 'on_page_seo',
      status: 'WARNING',
      severity: 'MEDIUM',
      measuredValue: `${titleLen} characters`,
      expectedRule: 'Recommended length between 25 and 65 characters (ideal 30–60)',
      evidence: `Found <title>: "${title.slice(0, 90)}${title.length > 90 ? '…' : ''}" (${titleLen} chars).`,
      explanation:
        titleLen < 25
          ? 'Short page titles miss valuable keyword context and reduce click-through clarity in search results.'
          : 'Long page titles are frequently truncated by Google SERPs around 60 characters.',
      recommendedFix:
        titleLen < 25
          ? 'Expand the <title> tag to 30–60 characters with clear topical keywords and brand positioning.'
          : 'Tighten the <title> tag to 60 characters or fewer while keeping key terms near the start.',
      source: domSource,
      weight: 3,
    });
  } else {
    checks.push({
      id: 'onpage.title',
      name: 'Page Title Tag',
      category: 'on_page_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `${titleLen} characters`,
      expectedRule: 'Recommended length between 25 and 65 characters (ideal 30–60)',
      evidence: `Found <title>: "${title}" (${titleLen} chars).`,
      explanation: 'The page title is present and sized cleanly for search result display.',
      recommendedFix: 'No action required; keep titles unique across every indexable page.',
      source: domSource,
      weight: 3,
    });
  }

  // 2. Meta Description
  const desc = snapshot.metaDescription?.trim() ?? null;
  const descLen = desc?.length ?? 0;
  if (!desc) {
    checks.push({
      id: 'onpage.meta_description',
      name: 'Meta Description',
      category: 'on_page_seo',
      status: 'FAILED',
      severity: 'MEDIUM',
      measuredValue: 'Missing (0 chars)',
      expectedRule: 'Compelling <meta name="description"> between 70 and 165 characters',
      evidence: 'No <meta name="description"> tag was detected in the HTML <head>.',
      explanation:
        'Without a meta description, search engines auto-generate snippets from page copy, often lowering organic click-through rates.',
      recommendedFix:
        'Add a unique 120–160 character <meta name="description"> summarizing the page value proposition and call to action.',
      source: domSource,
      weight: 2.5,
    });
  } else if (descLen < 70 || descLen > 165) {
    checks.push({
      id: 'onpage.meta_description',
      name: 'Meta Description',
      category: 'on_page_seo',
      status: 'WARNING',
      severity: 'LOW',
      measuredValue: `${descLen} characters`,
      expectedRule: 'Recommended length between 70 and 165 characters (ideal 120–160)',
      evidence: `Found meta description (${descLen} chars): "${desc.slice(0, 120)}${desc.length > 120 ? '…' : ''}".`,
      explanation:
        descLen < 70
          ? 'A short meta description underutilizes search snippet space.'
          : 'Descriptions exceeding ~160 characters are commonly truncated in search results.',
      recommendedFix:
        'Refine the meta description to 120–160 characters with a concise summary and primary value message.',
      source: domSource,
      weight: 2.5,
    });
  } else {
    checks.push({
      id: 'onpage.meta_description',
      name: 'Meta Description',
      category: 'on_page_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `${descLen} characters`,
      expectedRule: 'Recommended length between 70 and 165 characters (ideal 120–160)',
      evidence: `Found meta description (${descLen} chars): "${desc.slice(0, 120)}${desc.length > 120 ? '…' : ''}".`,
      explanation: 'The meta description is present and appropriately sized for search snippets.',
      recommendedFix: 'No action required; verify each landing page keeps a distinct description.',
      source: domSource,
      weight: 2.5,
    });
  }

  // 3. H1 Presence & Uniqueness
  if (!domInspectable) {
    checks.push({
      id: 'onpage.h1',
      name: 'Primary H1 Heading',
      category: 'on_page_seo',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not inspectable',
      expectedRule: 'Exactly one clear <h1> heading defining the main page topic',
      evidence: notTestedDomReason(snapshot),
      explanation: 'Body headings could not be reliably inspected from the captured HTML.',
      recommendedFix:
        'Ensure critical headings render in server-side HTML or verify via browser rendering.',
      source: domSource,
      weight: 2.5,
    });
  } else if (snapshot.h1Count === 0) {
    checks.push({
      id: 'onpage.h1',
      name: 'Primary H1 Heading',
      category: 'on_page_seo',
      status: 'FAILED',
      severity: 'HIGH',
      measuredValue: '0 H1 tags',
      expectedRule: 'Exactly one descriptive <h1> heading per page',
      evidence: `Parsed ${snapshot.h2Count} H2 and ${snapshot.h3Count} H3 tags, but 0 <h1> elements.`,
      explanation:
        'An H1 tag establishes topical hierarchy for search engines and screen-reader users.',
      recommendedFix:
        'Add one clear <h1> heading above the fold matching the page primary intent.',
      source: domSource,
      weight: 2.5,
    });
  } else if (snapshot.h1Count > 1) {
    checks.push({
      id: 'onpage.h1',
      name: 'Primary H1 Heading',
      category: 'on_page_seo',
      status: 'WARNING',
      severity: 'LOW',
      measuredValue: `${snapshot.h1Count} H1 tags`,
      expectedRule: 'Single primary <h1> heading (multiple H1s dilute document outline clarity)',
      evidence: `Detected ${snapshot.h1Count} H1 headings: ${snapshot.h1Headings.slice(0, 3).map((h) => `"${h}"`).join(', ')}.`,
      explanation:
        'While HTML5 permits multiple H1 tags, using a single H1 keeps topical focus and accessibility hierarchy cleaner.',
      recommendedFix:
        'Keep one primary <h1> for the main headline and convert secondary section titles to <h2>.',
      source: domSource,
      weight: 2.5,
    });
  } else {
    checks.push({
      id: 'onpage.h1',
      name: 'Primary H1 Heading',
      category: 'on_page_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: '1 H1 tag',
      expectedRule: 'Exactly one descriptive <h1> heading per page',
      evidence: `Found single H1: "${snapshot.h1Headings[0] ?? ''}".`,
      explanation: 'The page defines a single clear H1 headline for search engines and users.',
      recommendedFix: 'No action required.',
      source: domSource,
      weight: 2.5,
    });
  }

  // 4. Heading Hierarchy (H1–H6)
  const totalHeadings =
    snapshot.h1Count +
    snapshot.h2Count +
    snapshot.h3Count +
    (snapshot.h4Count ?? 0) +
    (snapshot.h5Count ?? 0) +
    (snapshot.h6Count ?? 0);
  const hierarchyIssues = snapshot.headingHierarchyIssues ?? [];

  if (!domInspectable) {
    checks.push({
      id: 'onpage.heading_hierarchy',
      name: 'Heading Hierarchy (H1–H6)',
      category: 'on_page_seo',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not inspectable',
      expectedRule: 'Sequential heading order without skipped levels (e.g., H1 → H2 → H3)',
      evidence: notTestedDomReason(snapshot),
      explanation: 'Heading hierarchy requires an inspectable body DOM.',
      recommendedFix: 'Ensure headings are present in semantic sequential order.',
      source: domSource,
      weight: 1.5,
    });
  } else if (totalHeadings === 0) {
    checks.push({
      id: 'onpage.heading_hierarchy',
      name: 'Heading Hierarchy (H1–H6)',
      category: 'on_page_seo',
      status: 'FAILED',
      severity: 'MEDIUM',
      measuredValue: '0 headings detected',
      expectedRule: 'Structured headings (H1–H6) organizing page sections',
      evidence: 'No H1–H6 heading elements were found in the parsed DOM.',
      explanation:
        'Pages without semantic headings are harder for search engines to parse and for users to scan.',
      recommendedFix:
        'Structure page sections using one <h1> followed by nested <h2> and <h3> headings.',
      source: domSource,
      weight: 1.5,
    });
  } else if (hierarchyIssues.length > 0) {
    checks.push({
      id: 'onpage.heading_hierarchy',
      name: 'Heading Hierarchy (H1–H6)',
      category: 'on_page_seo',
      status: 'WARNING',
      severity: 'LOW',
      measuredValue: `${hierarchyIssues.length} hierarchy skip(s)`,
      expectedRule: 'Sequential heading levels without skips (e.g., avoid jumping H1 → H3)',
      evidence: `Detected skips: ${hierarchyIssues.slice(0, 4).join('; ')} (H1:${snapshot.h1Count}, H2:${snapshot.h2Count}, H3:${snapshot.h3Count}).`,
      explanation:
        'Skipped heading levels weaken semantic document outline and assistive-technology navigation.',
      recommendedFix:
        'Adjust heading levels so each subsection descends by one level (H1 → H2 → H3) and use CSS for visual sizing.',
      source: domSource,
      weight: 1.5,
    });
  } else {
    checks.push({
      id: 'onpage.heading_hierarchy',
      name: 'Heading Hierarchy (H1–H6)',
      category: 'on_page_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `${totalHeadings} headings (valid outline)`,
      expectedRule: 'Sequential heading levels without skips',
      evidence: `Counts — H1:${snapshot.h1Count}, H2:${snapshot.h2Count}, H3:${snapshot.h3Count}, H4:${snapshot.h4Count ?? 0}, H5:${snapshot.h5Count ?? 0}, H6:${snapshot.h6Count ?? 0}. No skipped levels.`,
      explanation: 'Headings follow a logical, sequential hierarchy.',
      recommendedFix: 'No action required.',
      source: domSource,
      weight: 1.5,
    });
  }

  // 5. Duplicate Headings
  const duplicateHeadings = snapshot.duplicateHeadings ?? [];
  if (!domInspectable || totalHeadings === 0) {
    checks.push({
      id: 'onpage.duplicate_headings',
      name: 'Duplicate Headings',
      category: 'on_page_seo',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Distinct, descriptive heading labels across page sections',
      evidence: domInspectable
        ? 'No headings present to compare for duplicates.'
        : notTestedDomReason(snapshot),
      explanation: 'Duplicate heading detection applies when headings are present in the inspected DOM.',
      recommendedFix: 'Use unique headings for each content section.',
      source: domSource,
      weight: 1,
    });
  } else if (duplicateHeadings.length > 0) {
    checks.push({
      id: 'onpage.duplicate_headings',
      name: 'Duplicate Headings',
      category: 'on_page_seo',
      status: 'WARNING',
      severity: 'LOW',
      measuredValue: `${duplicateHeadings.length} repeated heading(s)`,
      expectedRule: 'Zero exact duplicate headings on the same page',
      evidence: `Repeated heading text: ${duplicateHeadings.slice(0, 4).map((h) => `"${h}"`).join(', ')}.`,
      explanation:
        'Repeated identical headings can blur section distinction and indicate redundant template blocks.',
      recommendedFix:
        'Differentiate repeated section headings or convert decorative repeated UI labels from heading tags to <p>/<span>.',
      source: domSource,
      weight: 1,
    });
  } else {
    checks.push({
      id: 'onpage.duplicate_headings',
      name: 'Duplicate Headings',
      category: 'on_page_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: '0 duplicates',
      expectedRule: 'Zero exact duplicate headings on the same page',
      evidence: `All ${totalHeadings} inspected headings have distinct text.`,
      explanation: 'Every section heading on the page is unique.',
      recommendedFix: 'No action required.',
      source: domSource,
      weight: 1,
    });
  }

  // 6. Canonical Tag
  const canonicalUrl = snapshot.canonicalUrl ?? null;
  if (!snapshot.hasCanonicalLink || !canonicalUrl) {
    checks.push({
      id: 'onpage.canonical',
      name: 'Canonical URL Tag',
      category: 'on_page_seo',
      status: 'WARNING',
      severity: 'MEDIUM',
      measuredValue: 'Missing',
      expectedRule: 'Valid <link rel="canonical" href="..."> pointing to preferred URL',
      evidence: 'No <link rel="canonical"> element was found in the HTML document.',
      explanation:
        'A canonical tag consolidates ranking signals across URL variants (www vs non-www, trailing slashes, UTM parameters).',
      recommendedFix:
        'Add a self-referencing <link rel="canonical" href="https://..."> tag in the document <head>.',
      source: domSource,
      weight: 2,
    });
  } else {
    const isValidCanonicalUrl = /^https?:\/\//i.test(canonicalUrl) || canonicalUrl.startsWith('/');
    checks.push({
      id: 'onpage.canonical',
      name: 'Canonical URL Tag',
      category: 'on_page_seo',
      status: isValidCanonicalUrl ? 'PASSED' : 'WARNING',
      severity: isValidCanonicalUrl ? 'INFO' : 'MEDIUM',
      measuredValue: isValidCanonicalUrl ? 'Present' : 'Invalid href format',
      expectedRule: 'Absolute https:// URL inside <link rel="canonical">',
      evidence: `Canonical href="${canonicalUrl}".`,
      explanation: isValidCanonicalUrl
        ? 'The canonical link element specifies the preferred URL for search engine indexing.'
        : 'The canonical href does not look like a standard absolute URL.',
      recommendedFix: isValidCanonicalUrl
        ? 'No action required; verify canonical URLs remain absolute and self-consistent.'
        : 'Use a complete absolute HTTPS URL inside <link rel="canonical">.',
      source: domSource,
      weight: 2,
    });
  }

  // 7. Meta Robots Tag
  const metaRobots = snapshot.metaRobots ?? null;
  if (snapshot.isNoindex) {
    checks.push({
      id: 'onpage.meta_robots',
      name: 'Meta Robots Directive',
      category: 'on_page_seo',
      status: 'FAILED',
      severity: 'HIGH',
      measuredValue: metaRobots ?? 'noindex',
      expectedRule: 'Page must be indexable (no noindex directive on public landing pages)',
      evidence: `Detected <meta name="robots" content="${metaRobots ?? 'noindex'}">.`,
      explanation:
        'A noindex directive explicitly instructs search engines to exclude this page from search results.',
      recommendedFix:
        'Remove noindex from the robots meta tag if this page is intended to rank in organic search.',
      source: domSource,
      weight: 2.5,
    });
  } else if (snapshot.isNofollow) {
    checks.push({
      id: 'onpage.meta_robots',
      name: 'Meta Robots Directive',
      category: 'on_page_seo',
      status: 'WARNING',
      severity: 'MEDIUM',
      measuredValue: metaRobots ?? 'nofollow',
      expectedRule: 'Allow search crawlers to index and follow internal links',
      evidence: `Detected <meta name="robots" content="${metaRobots ?? 'nofollow'}">.`,
      explanation:
        'Page-level nofollow blocks search engines from passing link equity through internal links on this page.',
      recommendedFix:
        'Remove page-wide nofollow unless intentionally restricting crawl flow.',
      source: domSource,
      weight: 2.5,
    });
  } else {
    checks.push({
      id: 'onpage.meta_robots',
      name: 'Meta Robots Directive',
      category: 'on_page_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: metaRobots ?? 'Default (index, follow)',
      expectedRule: 'No blocking noindex/nofollow directives in meta robots',
      evidence: metaRobots
        ? `Meta robots content="${metaRobots}" permits indexing.`
        : 'No restrictive <meta name="robots"> tag present; search engines default to index, follow.',
      explanation: 'Meta robots rules allow search engines to index this page.',
      recommendedFix: 'No action required.',
      source: domSource,
      weight: 2.5,
    });
  }

  // 8. HTML Language Attribute
  const lang = snapshot.lang?.trim() ?? null;
  if (!lang) {
    checks.push({
      id: 'onpage.lang',
      name: 'HTML Language Attribute',
      category: 'on_page_seo',
      status: 'WARNING',
      severity: 'LOW',
      measuredValue: 'Missing',
      expectedRule: 'Valid BCP 47 language code on <html> (e.g., lang="en")',
      evidence: 'The root <html> element has no lang attribute.',
      explanation:
        'Declaring the page language helps search engines target regional audiences and enables screen readers to select the right pronunciation.',
      recommendedFix: 'Add lang="en" (or the appropriate BCP 47 locale code) to the <html> tag.',
      source: domSource,
      weight: 1,
    });
  } else {
    checks.push({
      id: 'onpage.lang',
      name: 'HTML Language Attribute',
      category: 'on_page_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: lang,
      expectedRule: 'Valid BCP 47 language code on <html>',
      evidence: `Root element declares <html lang="${lang}">.`,
      explanation: 'Document language is properly declared for search engines and accessibility tools.',
      recommendedFix: 'No action required.',
      source: domSource,
      weight: 1,
    });
  }

  // 9. URL Structure
  const finalUrl = snapshot.finalUrl || input.probe.finalUrl;
  let urlIssue: string | null = null;
  try {
    const parsedUrl = new URL(finalUrl);
    if (finalUrl.length > 115) {
      urlIssue = `URL length is ${finalUrl.length} characters (exceeds 115-char guideline).`;
    } else if (parsedUrl.search.length > 40) {
      urlIssue = `URL includes lengthy query string (${parsedUrl.search.slice(0, 60)}).`;
    } else if (/[A-Z_]/.test(parsedUrl.pathname)) {
      urlIssue = `URL path "${parsedUrl.pathname}" contains uppercase letters or underscores.`;
    }
  } catch {
    urlIssue = `Unable to parse normalized final URL "${finalUrl}".`;
  }

  checks.push({
    id: 'onpage.url_structure',
    name: 'SEO-Friendly URL Structure',
    category: 'on_page_seo',
    status: urlIssue ? 'WARNING' : 'PASSED',
    severity: urlIssue ? 'LOW' : 'INFO',
    measuredValue: finalUrl.length > 60 ? `${finalUrl.slice(0, 57)}…` : finalUrl,
    expectedRule: 'Short, lowercase, hyphen-separated URL without unnecessary query parameters',
    evidence: urlIssue ?? `Final URL "${finalUrl}" (${finalUrl.length} chars) is clean and readable.`,
    explanation:
      'Clean, descriptive URLs improve crawlability, link sharing, and user trust in search results.',
    recommendedFix: urlIssue
      ? 'Use concise, lowercase, hyphen-delimited URL slugs and avoid session/tracking parameters in canonical URLs.'
      : 'No action required.',
    source: 'TLS_HTTP_PROBE',
    weight: 1,
  });

  return checks;
}

// ============================================================================
// B. CONTENT ANALYSIS
// ============================================================================

function runContentChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { snapshot } = input;
  const domSource = getDomSource(snapshot);
  const domInspectable = snapshot.domInspectable !== false;
  const checks: SeoAuditCheck[] = [];

  if (!domInspectable) {
    const reason = notTestedDomReason(snapshot);
    checks.push(
      {
        id: 'content.word_count',
        name: 'Visible Content Depth',
        category: 'content_analysis',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'At least 300 words of meaningful, original visible copy',
        evidence: reason,
        explanation: 'Rendered body copy could not be inspected reliably; content depth is not penalized.',
        recommendedFix: 'Verify visible content renders cleanly for search crawlers.',
        source: domSource,
        weight: 3,
      },
      {
        id: 'content.main_content',
        name: 'Semantic Main Content Landmark',
        category: 'content_analysis',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'Primary copy wrapped in <main>, <article>, or role="main"',
        evidence: reason,
        explanation: 'Body DOM landmarks could not be inspected.',
        recommendedFix: 'Wrap primary page content inside a <main> landmark.',
        source: domSource,
        weight: 1.5,
      },
      {
        id: 'content.duplicates',
        name: 'Duplicate Content Blocks',
        category: 'content_analysis',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'Zero repeated boilerplate paragraphs on the page',
        evidence: reason,
        explanation: 'Paragraph blocks could not be inspected.',
        recommendedFix: 'Avoid repeating identical paragraphs on the same page.',
        source: domSource,
        weight: 1.5,
      },
      {
        id: 'content.heading_ratio',
        name: 'Heading-to-Content Balance',
        category: 'content_analysis',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'Balanced headings organizing long-form copy',
        evidence: reason,
        explanation: 'Body headings and text could not be inspected.',
        recommendedFix: 'Break long copy into scannable sections with subheadings.',
        source: domSource,
        weight: 1,
      },
      {
        id: 'content.readability',
        name: 'Copy Readability',
        category: 'content_analysis',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'Clear sentence structure (average <= 24 words/sentence, Flesch >= 45)',
        evidence: reason,
        explanation: 'Visible prose could not be inspected.',
        recommendedFix: 'Write concise sentences suited for web scanning.',
        source: domSource,
        weight: 1,
      },
    );
    return checks;
  }

  // 1. Word Count — strictly uses rendered word count when browser fallback ran
  const staticWords = snapshot.staticWordCount ?? snapshot.wordCount;
  const renderedWords = snapshot.renderedWordCount ?? null;
  const effectiveWords =
    snapshot.extractionSource === 'BROWSER_RENDERED' && renderedWords !== null
      ? renderedWords
      : snapshot.wordCount;
  const mainWords = snapshot.mainContentWordCount ?? null;

  const wordDetailParts = [`${effectiveWords} visible words`];
  if (snapshot.extractionSource === 'BROWSER_RENDERED' && staticWords !== effectiveWords) {
    wordDetailParts.push(`static HTML: ${staticWords} words, rendered DOM: ${effectiveWords} words`);
  }
  if (mainWords !== null) {
    wordDetailParts.push(`main landmark: ${mainWords} words`);
  }
  const wordEvidence = wordDetailParts.join(' · ');

  if (effectiveWords < 150) {
    checks.push({
      id: 'content.word_count',
      name: 'Visible Content Depth',
      category: 'content_analysis',
      status: 'FAILED',
      severity: 'HIGH',
      measuredValue: `${effectiveWords} words`,
      expectedRule: 'At least 300 words of substantive indexable copy (warning under 300, failed under 150)',
      evidence: `${wordEvidence}.`,
      explanation:
        'Thin pages with very little visible text provide insufficient topical context for search engines to rank competitively.',
      recommendedFix:
        'Expand on-page copy to at least 300+ words covering core offerings, benefits, FAQs, and clear calls to action.',
      source: domSource,
      weight: 3,
    });
  } else if (effectiveWords < 300) {
    checks.push({
      id: 'content.word_count',
      name: 'Visible Content Depth',
      category: 'content_analysis',
      status: 'WARNING',
      severity: 'MEDIUM',
      measuredValue: `${effectiveWords} words`,
      expectedRule: 'Recommended 300+ visible words for stronger topical authority',
      evidence: `${wordEvidence}.`,
      explanation:
        'The page has modest copy that may limit keyword depth compared to more comprehensive competitors.',
      recommendedFix:
        'Add concise supporting sections (use cases, proof points, or FAQs) to bring substantive copy above 300 words.',
      source: domSource,
      weight: 3,
    });
  } else {
    checks.push({
      id: 'content.word_count',
      name: 'Visible Content Depth',
      category: 'content_analysis',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `${effectiveWords} words`,
      expectedRule: 'At least 300 words of substantive visible copy',
      evidence: `${wordEvidence}.`,
      explanation: 'The page provides substantial visible copy for search engines and visitors.',
      recommendedFix: 'No action required; keep copy focused and up to date.',
      source: domSource,
      weight: 3,
    });
  }

  // 2. Semantic Main Content Landmark
  if (mainWords === null) {
    checks.push({
      id: 'content.main_content',
      name: 'Semantic Main Content Landmark',
      category: 'content_analysis',
      status: 'WARNING',
      severity: 'LOW',
      measuredValue: 'No <main>/<article> landmark',
      expectedRule: 'Primary page content wrapped in semantic <main> or <article> element',
      evidence: `No <main>, <article>, or [role="main"] element was found across ${effectiveWords} visible words.`,
      explanation:
        'Semantic landmarks help search crawlers and assistive technologies separate primary content from navigation and footer boilerplate.',
      recommendedFix:
        'Wrap the primary content area in a semantic <main> element (and blog/doc entries in <article>).',
      source: domSource,
      weight: 1.5,
    });
  } else {
    const ratioPct = effectiveWords > 0 ? Math.round((mainWords / effectiveWords) * 100) : 0;
    const lowMainRatio = effectiveWords >= 200 && ratioPct < 30;
    checks.push({
      id: 'content.main_content',
      name: 'Semantic Main Content Landmark',
      category: 'content_analysis',
      status: lowMainRatio ? 'WARNING' : 'PASSED',
      severity: lowMainRatio ? 'LOW' : 'INFO',
      measuredValue: `${mainWords} words (${ratioPct}% of page)`,
      expectedRule: 'Semantic <main>/<article> landmark containing the primary content (>= 30% of copy)',
      evidence: `Detected primary landmark with ${mainWords} of ${effectiveWords} visible words (${ratioPct}%).`,
      explanation: lowMainRatio
        ? 'Most visible text sits outside the <main> landmark, indicating heavy navigation/footer chrome or incomplete landmark wrapping.'
        : 'Primary page content is cleanly demarcated inside a semantic main content landmark.',
      recommendedFix: lowMainRatio
        ? 'Ensure core landing-page sections sit inside <main> rather than outside landmarks.'
        : 'No action required.',
      source: domSource,
      weight: 1.5,
    });
  }

  // 3. Duplicate Paragraph Blocks
  const dupParagraphs = snapshot.duplicateParagraphCount ?? 0;
  checks.push({
    id: 'content.duplicates',
    name: 'Duplicate Content Blocks',
    category: 'content_analysis',
    status: dupParagraphs === 0 ? 'PASSED' : dupParagraphs <= 2 ? 'WARNING' : 'FAILED',
    severity: dupParagraphs === 0 ? 'INFO' : dupParagraphs <= 2 ? 'LOW' : 'MEDIUM',
    measuredValue: `${dupParagraphs} duplicate block(s)`,
    expectedRule: 'Zero verbatim duplicate paragraphs (>= 40 chars) within the same page',
    evidence:
      dupParagraphs === 0
        ? 'No verbatim duplicate paragraph blocks were detected in the inspected DOM.'
        : `Detected ${dupParagraphs} repeated paragraph block(s) with identical text (>= 40 chars).`,
    explanation:
      dupParagraphs === 0
        ? 'Page paragraphs are unique without redundant repeated text blocks.'
        : 'Repeated identical paragraphs dilute content quality and can indicate duplicated responsive DOM sections.',
    recommendedFix:
      dupParagraphs === 0
        ? 'No action required.'
        : 'Consolidate duplicated copy blocks and avoid rendering duplicate desktop/mobile copy in the same DOM.',
    source: domSource,
    weight: 1.5,
  });

  // 4. Heading-to-Content Balance
  const totalHeadings =
    snapshot.h1Count +
    snapshot.h2Count +
    snapshot.h3Count +
    (snapshot.h4Count ?? 0) +
    (snapshot.h5Count ?? 0) +
    (snapshot.h6Count ?? 0);

  if (effectiveWords < 80) {
    checks.push({
      id: 'content.heading_ratio',
      name: 'Heading-to-Content Balance',
      category: 'content_analysis',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: `${totalHeadings} headings / ${effectiveWords} words`,
      expectedRule: 'Evaluated on pages with >= 80 visible words',
      evidence: 'Page contains fewer than 80 words; heading-to-content density is not scored separately.',
      explanation: 'Heading density ratios are meaningful once a page contains body paragraphs.',
      recommendedFix: 'Add structured subheadings as page content grows.',
      source: domSource,
      weight: 1,
    });
  } else {
    const wordsPerHeading = totalHeadings > 0 ? Math.round(effectiveWords / totalHeadings) : effectiveWords;
    const needsSubheadings = effectiveWords >= 350 && totalHeadings < 2;
    const headingSpam = totalHeadings > 6 && wordsPerHeading < 8;

    checks.push({
      id: 'content.heading_ratio',
      name: 'Heading-to-Content Balance',
      category: 'content_analysis',
      status: needsSubheadings || headingSpam ? 'WARNING' : 'PASSED',
      severity: needsSubheadings || headingSpam ? 'LOW' : 'INFO',
      measuredValue:
        totalHeadings > 0
          ? `${totalHeadings} headings (~${wordsPerHeading} words/heading)`
          : `0 headings (${effectiveWords} words)`,
      expectedRule: 'Use subheadings (H2/H3) to structure long copy without overusing heading tags on UI labels',
      evidence: `Measured ${totalHeadings} headings across ${effectiveWords} visible words.`,
      explanation: needsSubheadings
        ? 'Long blocks of copy without subheadings reduce readability and topical scannability.'
        : headingSpam
          ? 'An unusually high ratio of headings to prose suggests heading tags may be used for small UI labels or cards.'
          : 'Headings and body copy are well-proportioned for scannable reading.',
      recommendedFix: needsSubheadings
        ? 'Break content into scannable sections with descriptive <h2> and <h3> headings.'
        : headingSpam
          ? 'Reserve heading tags for genuine content sections and style UI card labels with regular text elements.'
          : 'No action required.',
      source: domSource,
      weight: 1,
    });
  }

  // 5. Readability
  const readability = snapshot.readability;
  if (
    !readability ||
    readability.sentenceCount < 3 ||
    readability.avgWordsPerSentence === null ||
    readability.fleschReadingEase === null
  ) {
    checks.push({
      id: 'content.readability',
      name: 'Copy Readability',
      category: 'content_analysis',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Insufficient prose sentences',
      expectedRule: 'Evaluated when >= 3 full prose sentences are present',
      evidence: `Detected ${readability?.sentenceCount ?? 0} sentence(s); readability score requires >= 3 sentences.`,
      explanation: 'Readability formulas require multi-sentence prose to avoid noisy results on UI-heavy pages.',
      recommendedFix: 'No action required unless adding editorial copy.',
      source: domSource,
      weight: 1,
    });
  } else {
    const flesch = readability.fleschReadingEase;
    const avgWps = readability.avgWordsPerSentence;
    const hardToRead = avgWps > 28 || flesch < 30;
    checks.push({
      id: 'content.readability',
      name: 'Copy Readability',
      category: 'content_analysis',
      status: hardToRead ? 'WARNING' : 'PASSED',
      severity: hardToRead ? 'LOW' : 'INFO',
      measuredValue: `Flesch ${flesch} · ${avgWps} words/sentence`,
      expectedRule: 'Average <= 28 words/sentence and Flesch Reading Ease >= 30 for web audiences',
      evidence: `Analyzed ${readability.sentenceCount} sentences: average ${avgWps} words/sentence, Flesch score ${flesch}.`,
      explanation: hardToRead
        ? 'Dense, overly long sentences make web copy harder for visitors to scan quickly.'
        : 'Sentence length and vocabulary complexity are readable for web visitors.',
      recommendedFix: hardToRead
        ? 'Break long sentences under 22 words and use bullet points for technical specifications.'
        : 'No action required.',
      source: domSource,
      weight: 1,
    });
  }

  return checks;
}

// ============================================================================
// C. TECHNICAL SEO
// ============================================================================

function runTechnicalSeoChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { probe, technicalSignals } = input;
  const checks: SeoAuditCheck[] = [];

  // 1. HTTP Status Code
  const httpStatus = probe.httpStatus;
  if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
    checks.push({
      id: 'tech.http_status',
      name: 'HTTP Status Code',
      category: 'technical_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `HTTP ${httpStatus}`,
      expectedRule: 'HTTP 200 OK response at final destination URL',
      evidence: `Final URL ${probe.finalUrl} responded with HTTP ${httpStatus} in ${probe.responseTimeMs} ms.`,
      explanation: 'A clean 2xx HTTP status confirms search crawlers can retrieve the page.',
      recommendedFix: 'No action required.',
      source: 'TLS_HTTP_PROBE',
      weight: 3,
    });
  } else if (httpStatus !== null && httpStatus >= 300 && httpStatus < 400) {
    checks.push({
      id: 'tech.http_status',
      name: 'HTTP Status Code',
      category: 'technical_seo',
      status: 'WARNING',
      severity: 'MEDIUM',
      measuredValue: `HTTP ${httpStatus}`,
      expectedRule: 'Final destination should resolve to HTTP 200 OK within redirect cap',
      evidence: `Ended on redirect HTTP ${httpStatus} at ${probe.finalUrl}.`,
      explanation: 'Unresolved redirects beyond the hop limit can stop search engines from indexing the target page.',
      recommendedFix: 'Eliminate redirect chains so the canonical URL returns HTTP 200 directly.',
      source: 'TLS_HTTP_PROBE',
      weight: 3,
    });
  } else {
    checks.push({
      id: 'tech.http_status',
      name: 'HTTP Status Code',
      category: 'technical_seo',
      status: 'FAILED',
      severity: 'HIGH',
      measuredValue: httpStatus !== null ? `HTTP ${httpStatus}` : 'Unreachable',
      expectedRule: 'HTTP 200 OK response',
      evidence: probe.httpError ?? `Server returned HTTP ${String(httpStatus)} at ${probe.finalUrl}.`,
      explanation: 'Non-2xx HTTP errors prevent search engines from indexing page content.',
      recommendedFix: 'Investigate server routing, WAF rules, or upstream errors so public pages return HTTP 200.',
      source: 'TLS_HTTP_PROBE',
      weight: 3,
    });
  }

  // 2. Redirect Chain
  const hops = probe.redirectChain.length;
  checks.push({
    id: 'tech.redirects',
    name: 'Redirect Chain Length',
    category: 'technical_seo',
    status: hops <= 1 ? 'PASSED' : hops === 2 ? 'WARNING' : 'FAILED',
    severity: hops <= 1 ? 'INFO' : hops === 2 ? 'LOW' : 'MEDIUM',
    measuredValue: `${hops} redirect hop(s)`,
    expectedRule: '0–1 redirect hops (e.g., apex → www) to minimize latency and crawl budget waste',
    evidence:
      hops === 0
        ? `Direct response at ${probe.finalUrl} with 0 redirects.`
        : `Redirect path (${hops} hop(s)): ${probe.redirectChain.join(' → ')} → ${probe.finalUrl}.`,
    explanation:
      hops <= 1
        ? 'Minimal or zero redirects keep crawl efficiency and time-to-first-byte fast.'
        : 'Multi-hop redirect chains add round-trip latency and dilute crawl efficiency.',
    recommendedFix:
      hops <= 1
        ? 'No action required.'
        : 'Collapse intermediate redirects so source URLs redirect in a single 301 hop to the final canonical URL.',
    source: 'TLS_HTTP_PROBE',
    weight: 1.5,
  });

  // 3. robots.txt
  const robots = technicalSignals?.robotsTxt ?? null;
  if (!robots || !robots.tested) {
    checks.push({
      id: 'tech.robots_txt',
      name: 'robots.txt Availability & Crawlability',
      category: 'technical_seo',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Accessible /robots.txt that permits indexing of public pages',
      evidence: robots?.error ?? 'robots.txt probe was not executed.',
      explanation: 'robots.txt could not be verified during this run.',
      recommendedFix: 'Ensure /robots.txt is accessible over HTTPS and references your XML sitemap.',
      source: 'TECHNICAL_CRAWL',
      weight: 2,
    });
  } else if (robots.blocksAllCrawlers) {
    checks.push({
      id: 'tech.robots_txt',
      name: 'robots.txt Availability & Crawlability',
      category: 'technical_seo',
      status: 'FAILED',
      severity: 'HIGH',
      measuredValue: 'Blocks all crawlers (Disallow: /)',
      expectedRule: '/robots.txt must allow search engine crawling on public sites',
      evidence: `${robots.url} returned HTTP ${robots.httpStatus} with User-agent: * Disallow: /.`,
      explanation:
        'A blanket Disallow: / directive stops search engines from crawling the website.',
      recommendedFix:
        'Update /robots.txt to allow public pages and restrict only private/admin paths.',
      source: 'TECHNICAL_CRAWL',
      weight: 2,
    });
  } else if (!robots.exists) {
    checks.push({
      id: 'tech.robots_txt',
      name: 'robots.txt Availability & Crawlability',
      category: 'technical_seo',
      status: 'WARNING',
      severity: 'LOW',
      measuredValue: `Missing (HTTP ${robots.httpStatus ?? 'error'})`,
      expectedRule: 'Accessible /robots.txt file guiding crawler behavior and declaring sitemaps',
      evidence: `${robots.url} returned HTTP ${robots.httpStatus ?? 'N/A'}${robots.error ? ` (${robots.error})` : ''}.`,
      explanation:
        'While search engines still crawl sites without robots.txt, adding one lets you control crawl paths and point directly to your sitemap.',
      recommendedFix:
        'Publish a valid /robots.txt at the domain root referencing your XML sitemap.',
      source: 'TECHNICAL_CRAWL',
      weight: 2,
    });
  } else {
    checks.push({
      id: 'tech.robots_txt',
      name: 'robots.txt Availability & Crawlability',
      category: 'technical_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `Present (${robots.sitemapUrls.length} sitemap ref(s))`,
      expectedRule: 'Accessible /robots.txt permitting public crawling',
      evidence: `${robots.url} returned HTTP ${robots.httpStatus} (${robots.disallowedPathCount} disallow rule(s), ${robots.sitemapUrls.length} sitemap declaration(s)).`,
      explanation: 'robots.txt is accessible and allows search engines to crawl public pages.',
      recommendedFix:
        robots.sitemapUrls.length === 0
          ? 'Consider adding a Sitemap: https://.../sitemap.xml directive to /robots.txt.'
          : 'No action required.',
      source: 'TECHNICAL_CRAWL',
      weight: 2,
    });
  }

  // 4. sitemap.xml
  const sitemap = technicalSignals?.sitemapXml ?? null;
  if (!sitemap || !sitemap.tested) {
    checks.push({
      id: 'tech.sitemap_xml',
      name: 'XML Sitemap',
      category: 'technical_seo',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Valid XML sitemap (<urlset> or <sitemapindex>) accessible to crawlers',
      evidence: sitemap?.error ?? 'XML sitemap probe was not executed.',
      explanation: 'Sitemap availability could not be verified during this run.',
      recommendedFix: 'Verify /sitemap.xml is accessible and listed in robots.txt.',
      source: 'TECHNICAL_CRAWL',
      weight: 2,
    });
  } else if (sitemap.exists && !sitemap.validXml) {
    checks.push({
      id: 'tech.sitemap_xml',
      name: 'XML Sitemap',
      category: 'technical_seo',
      status: 'FAILED',
      severity: 'MEDIUM',
      measuredValue: `Invalid XML (HTTP ${sitemap.httpStatus ?? 'N/A'})`,
      expectedRule: 'Valid XML sitemap containing <urlset> or <sitemapindex>',
      evidence: `${sitemap.url} returned HTTP ${sitemap.httpStatus}, but response did not contain valid sitemap XML markup.`,
      explanation: 'Malformed or HTML-fallback sitemap responses cannot be parsed by search engines.',
      recommendedFix:
        'Serve standards-compliant XML (Content-Type: application/xml) with <urlset> or <sitemapindex> at /sitemap.xml.',
      source: 'TECHNICAL_CRAWL',
      weight: 2,
    });
  } else if (!sitemap.exists) {
    checks.push({
      id: 'tech.sitemap_xml',
      name: 'XML Sitemap',
      category: 'technical_seo',
      status: 'WARNING',
      severity: 'MEDIUM',
      measuredValue: `Not found (HTTP ${sitemap.httpStatus ?? 'N/A'})`,
      expectedRule: 'Valid XML sitemap declared in robots.txt or served at /sitemap.xml',
      evidence: `Checked ${sitemap.url} (HTTP ${sitemap.httpStatus ?? 'N/A'}).${sitemap.error ? ` ${sitemap.error}` : ''}`,
      explanation:
        'An XML sitemap accelerates discovery and re-indexing of all important site pages.',
      recommendedFix:
        'Generate an XML sitemap listing all canonical indexable URLs and declare it in /robots.txt.',
      source: 'TECHNICAL_CRAWL',
      weight: 2,
    });
  } else {
    checks.push({
      id: 'tech.sitemap_xml',
      name: 'XML Sitemap',
      category: 'technical_seo',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `Valid ${sitemap.sitemapType} (${sitemap.urlCount} entries)`,
      expectedRule: 'Valid XML sitemap (<urlset> or <sitemapindex>)',
      evidence: `${sitemap.url} returned HTTP ${sitemap.httpStatus} with valid <${sitemap.sitemapType}> (${sitemap.urlCount} <loc> entries sampled).`,
      explanation: 'A valid XML sitemap is live and discoverable by search engines.',
      recommendedFix: 'No action required; keep sitemap URLs synchronized with live canonical pages.',
      source: 'TECHNICAL_CRAWL',
      weight: 2,
    });
  }

  // 5. X-Robots-Tag HTTP Header Indexability
  const headers = probe.responseHeaders;
  if (!headers) {
    checks.push({
      id: 'tech.indexability',
      name: 'HTTP X-Robots-Tag Indexability',
      category: 'technical_seo',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Headers unavailable',
      expectedRule: 'No blocking X-Robots-Tag: noindex header on public pages',
      evidence: 'HTTP response headers were not captured during the probe.',
      explanation: 'HTTP indexability headers could not be checked.',
      recommendedFix: 'Ensure production servers do not emit X-Robots-Tag: noindex.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  } else {
    const xRobots = headers.xRobotsTag;
    const blocksIndex = xRobots ? /\b(noindex|none)\b/i.test(xRobots) : false;
    checks.push({
      id: 'tech.indexability',
      name: 'HTTP X-Robots-Tag Indexability',
      category: 'technical_seo',
      status: blocksIndex ? 'FAILED' : 'PASSED',
      severity: blocksIndex ? 'HIGH' : 'INFO',
      measuredValue: xRobots ?? 'No blocking header',
      expectedRule: 'No X-Robots-Tag: noindex/none header on public pages',
      evidence: xRobots
        ? `Received X-Robots-Tag: ${xRobots}.`
        : 'No restrictive X-Robots-Tag HTTP header was returned.',
      explanation: blocksIndex
        ? 'An HTTP X-Robots-Tag: noindex header blocks search engine indexing even if HTML meta tags allow it.'
        : 'HTTP headers do not restrict search engine indexing.',
      recommendedFix: blocksIndex
        ? 'Remove the X-Robots-Tag: noindex header from production web server or CDN rules.'
        : 'No action required.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  }

  // 6. Compression & Caching Headers
  if (!headers) {
    checks.push({
      id: 'tech.response_headers',
      name: 'HTTP Compression & Cache Headers',
      category: 'technical_seo',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Headers unavailable',
      expectedRule: 'HTTP compression (Brotli/Gzip) and explicit Cache-Control header',
      evidence: 'HTTP response headers were not captured during the probe.',
      explanation: 'Compression and caching headers could not be verified.',
      recommendedFix: 'Enable Brotli/Gzip compression and explicit Cache-Control directives.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  } else {
    const encoding = headers.contentEncoding ?? input.snapshot.contentEncoding ?? null;
    const hasCompression = encoding !== null && /\b(br|gzip|deflate|zstd)\b/i.test(encoding);
    const hasCacheControl = headers.cacheControl !== null;

    if (hasCompression && hasCacheControl) {
      checks.push({
        id: 'tech.response_headers',
        name: 'HTTP Compression & Cache Headers',
        category: 'technical_seo',
        status: 'PASSED',
        severity: 'INFO',
        measuredValue: `${encoding} · Cache-Control set`,
        expectedRule: 'Text compression (br/gzip) and explicit Cache-Control header',
        evidence: `Content-Encoding: ${encoding}; Cache-Control: ${headers.cacheControl}.`,
        explanation: 'Response compression and HTTP caching directives are active, reducing payload transfer size.',
        recommendedFix: 'No action required.',
        source: 'TLS_HTTP_PROBE',
        weight: 1.5,
      });
    } else if (hasCompression || hasCacheControl) {
      checks.push({
        id: 'tech.response_headers',
        name: 'HTTP Compression & Cache Headers',
        category: 'technical_seo',
        status: 'WARNING',
        severity: 'LOW',
        measuredValue: `${hasCompression ? encoding : 'No compression'} · ${hasCacheControl ? 'Cache-Control set' : 'No Cache-Control'}`,
        expectedRule: 'Enable both Brotli/Gzip compression and Cache-Control headers',
        evidence: `Content-Encoding: ${encoding ?? 'none'}; Cache-Control: ${headers.cacheControl ?? 'missing'}.`,
        explanation: !hasCompression
          ? 'Uncompressed HTML transfers more bytes and increases time-to-first-byte.'
          : 'Missing Cache-Control leaves caching behavior up to browser and CDN heuristics.',
        recommendedFix: !hasCompression
          ? 'Enable Brotli (br) or Gzip compression on your web server or CDN.'
          : 'Add an explicit Cache-Control header tailored to your HTML freshness strategy.',
        source: 'TLS_HTTP_PROBE',
        weight: 1.5,
      });
    } else {
      checks.push({
        id: 'tech.response_headers',
        name: 'HTTP Compression & Cache Headers',
        category: 'technical_seo',
        status: 'WARNING',
        severity: 'MEDIUM',
        measuredValue: 'No compression / No Cache-Control',
        expectedRule: 'Enable Brotli/Gzip compression and explicit Cache-Control header',
        evidence: 'Neither Content-Encoding (br/gzip) nor Cache-Control header was present on the HTML response.',
        explanation: 'Lack of compression and caching directives slows page delivery for both users and crawlers.',
        recommendedFix: 'Enable Brotli/Gzip compression and configure appropriate Cache-Control headers.',
        source: 'TLS_HTTP_PROBE',
        weight: 1.5,
      });
    }
  }

  return checks;
}

// ============================================================================
// D. PERFORMANCE (Google PageSpeed Insights v5 / Core Web Vitals)
// ============================================================================

function runPerformanceChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { pageSpeed } = input;
  const checks: SeoAuditCheck[] = [];

  const mobile = pageSpeed?.mobile ?? null;
  const desktop = pageSpeed?.desktop ?? null;
  const primary = pickPrimaryStrategy(pageSpeed);
  const unavailableReason =
    mobile?.error ??
    desktop?.error ??
    'Google PageSpeed Insights data was unavailable for this audit.';

  // 1. Mobile Performance Score
  const mobilePerf = mobile?.status === 'COMPLETED' ? mobile.scores.performance : null;
  if (mobilePerf === null) {
    checks.push({
      id: 'perf.mobile_score',
      name: 'Mobile Performance Score (Lighthouse)',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Mobile Lighthouse Performance score >= 90 (warning 50–89, failed < 50)',
      evidence: mobile?.error ?? unavailableReason,
      explanation: 'Mobile Lighthouse performance could not be measured; not penalized in the SEO score.',
      recommendedFix: 'Verify the page is publicly accessible to Google PageSpeed Insights.',
      source: 'PAGESPEED_MOBILE',
      weight: 3,
    });
  } else {
    checks.push({
      id: 'perf.mobile_score',
      name: 'Mobile Performance Score (Lighthouse)',
      category: 'performance',
      status: mobilePerf >= 90 ? 'PASSED' : mobilePerf >= 50 ? 'WARNING' : 'FAILED',
      severity: mobilePerf >= 90 ? 'INFO' : mobilePerf >= 50 ? 'MEDIUM' : 'HIGH',
      measuredValue: `${mobilePerf}/100`,
      expectedRule: 'Lighthouse Mobile Performance >= 90 (Good), 50–89 (Needs Improvement), < 50 (Poor)',
      evidence: `Google PageSpeed Insights (mobile) measured Performance ${mobilePerf}/100 at ${mobile?.finalUrl ?? pageSpeed?.targetUrl ?? input.hostname}.`,
      explanation:
        mobilePerf >= 90
          ? 'Mobile page load performance meets Google Lighthouse Good benchmarks.'
          : 'Slow mobile performance degrades user engagement and mobile-first search rankings.',
      recommendedFix:
        mobilePerf >= 90
          ? 'No action required; monitor regressions on deployments.'
          : 'Reduce render-blocking scripts/CSS, compress hero images, and optimize JavaScript execution.',
      source: 'PAGESPEED_MOBILE',
      weight: 3,
      scoreRatio: mobilePerf / 100,
    });
  }

  // 2. Desktop Performance Score
  const desktopPerf = desktop?.status === 'COMPLETED' ? desktop.scores.performance : null;
  if (desktopPerf === null) {
    checks.push({
      id: 'perf.desktop_score',
      name: 'Desktop Performance Score (Lighthouse)',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Desktop Lighthouse Performance score >= 90 (warning 50–89, failed < 50)',
      evidence: desktop?.error ?? unavailableReason,
      explanation: 'Desktop Lighthouse performance could not be measured; not penalized.',
      recommendedFix: 'Verify the page responds reliably to Google PageSpeed Insights.',
      source: 'PAGESPEED_DESKTOP',
      weight: 2,
    });
  } else {
    checks.push({
      id: 'perf.desktop_score',
      name: 'Desktop Performance Score (Lighthouse)',
      category: 'performance',
      status: desktopPerf >= 90 ? 'PASSED' : desktopPerf >= 50 ? 'WARNING' : 'FAILED',
      severity: desktopPerf >= 90 ? 'INFO' : desktopPerf >= 50 ? 'MEDIUM' : 'HIGH',
      measuredValue: `${desktopPerf}/100`,
      expectedRule: 'Lighthouse Desktop Performance >= 90 (Good), 50–89 (Needs Improvement), < 50 (Poor)',
      evidence: `Google PageSpeed Insights (desktop) measured Performance ${desktopPerf}/100.`,
      explanation:
        desktopPerf >= 90
          ? 'Desktop loading performance is fast and meets Google Good thresholds.'
          : 'Desktop load time can be improved by trimming render-blocking assets and third-party scripts.',
      recommendedFix:
        desktopPerf >= 90
          ? 'No action required.'
          : 'Defer non-critical JavaScript, preload critical fonts/hero assets, and optimize caching.',
      source: 'PAGESPEED_DESKTOP',
      weight: 2,
      scoreRatio: desktopPerf / 100,
    });
  }

  // 3. Largest Contentful Paint (LCP)
  const lcpMs = primary?.report.labMetrics.lcpMs ?? null;
  const lcpDisplay = primary?.report.labMetrics.lcp ?? (lcpMs !== null ? formatMs(lcpMs) : null);
  if (lcpMs === null || !primary) {
    checks.push({
      id: 'perf.lcp',
      name: 'Largest Contentful Paint (LCP)',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'LCP <= 2.5 s (Good), <= 4.0 s (Needs Improvement), > 4.0 s (Poor)',
      evidence: unavailableReason,
      explanation: 'LCP requires a completed Lighthouse measurement.',
      recommendedFix: 'Re-run with PageSpeed Insights available to measure LCP.',
      source: 'PAGESPEED_MOBILE',
      weight: 2,
    });
  } else {
    const status: SeoCheckStatus =
      lcpMs <= 2500 ? 'PASSED' : lcpMs <= 4000 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'perf.lcp',
      name: 'Largest Contentful Paint (LCP)',
      category: 'performance',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'MEDIUM' : 'HIGH',
      measuredValue: lcpDisplay ?? formatMs(lcpMs),
      expectedRule: 'Core Web Vitals Good threshold: <= 2.5 s',
      evidence: `Measured lab LCP (${primary.report.strategy}): ${lcpDisplay ?? formatMs(lcpMs)} (${lcpMs} ms).`,
      explanation:
        status === 'PASSED'
          ? 'Main above-the-fold content paints rapidly within Google Core Web Vitals Good threshold.'
          : 'Slow LCP delays when visitors see the primary headline or hero visual.',
      recommendedFix:
        status === 'PASSED'
          ? 'No action required.'
          : 'Preload the LCP hero image/font, serve WebP/AVIF, eliminate render-blocking CSS/JS, and lower server TTFB.',
      source: primary.source,
      weight: 2,
    });
  }

  // 4. Cumulative Layout Shift (CLS)
  const clsVal = primary?.report.labMetrics.clsValue ?? null;
  const clsDisplay = primary?.report.labMetrics.cls ?? (clsVal !== null ? String(clsVal) : null);
  if (clsVal === null || !primary) {
    checks.push({
      id: 'perf.cls',
      name: 'Cumulative Layout Shift (CLS)',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'CLS <= 0.10 (Good), <= 0.25 (Needs Improvement), > 0.25 (Poor)',
      evidence: unavailableReason,
      explanation: 'CLS requires a completed Lighthouse measurement.',
      recommendedFix: 'Re-run with PageSpeed Insights available to measure CLS.',
      source: 'PAGESPEED_MOBILE',
      weight: 2,
    });
  } else {
    const status: SeoCheckStatus =
      clsVal <= 0.1 ? 'PASSED' : clsVal <= 0.25 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'perf.cls',
      name: 'Cumulative Layout Shift (CLS)',
      category: 'performance',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'MEDIUM' : 'HIGH',
      measuredValue: clsDisplay ?? String(clsVal),
      expectedRule: 'Core Web Vitals Good threshold: <= 0.10',
      evidence: `Measured lab CLS (${primary.report.strategy}): ${clsDisplay ?? String(clsVal)}.`,
      explanation:
        status === 'PASSED'
          ? 'Visual layout remains stable during page load.'
          : 'Unexpected layout shifts frustrate visitors and penalize Core Web Vitals.',
      recommendedFix:
        status === 'PASSED'
          ? 'No action required.'
          : 'Reserve explicit width/height dimensions for images, embeds, banners, and web fonts.',
      source: primary.source,
      weight: 2,
    });
  }

  // 5. First Contentful Paint (FCP)
  const fcpMs = primary?.report.labMetrics.fcpMs ?? null;
  const fcpDisplay = primary?.report.labMetrics.fcp ?? (fcpMs !== null ? formatMs(fcpMs) : null);
  if (fcpMs === null || !primary) {
    checks.push({
      id: 'perf.fcp',
      name: 'First Contentful Paint (FCP)',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'FCP <= 1.8 s (Good), <= 3.0 s (Needs Improvement), > 3.0 s (Poor)',
      evidence: unavailableReason,
      explanation: 'FCP requires a completed Lighthouse measurement.',
      recommendedFix: 'Re-run with PageSpeed Insights available.',
      source: 'PAGESPEED_MOBILE',
      weight: 1.5,
    });
  } else {
    const status: SeoCheckStatus =
      fcpMs <= 1800 ? 'PASSED' : fcpMs <= 3000 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'perf.fcp',
      name: 'First Contentful Paint (FCP)',
      category: 'performance',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'LOW' : 'MEDIUM',
      measuredValue: fcpDisplay ?? formatMs(fcpMs),
      expectedRule: 'Good threshold: <= 1.8 s',
      evidence: `Measured lab FCP (${primary.report.strategy}): ${fcpDisplay ?? formatMs(fcpMs)} (${fcpMs} ms).`,
      explanation:
        status === 'PASSED'
          ? 'Initial visible content appears quickly after navigation.'
          : 'Delayed first paint makes the page feel sluggish before content appears.',
      recommendedFix:
        status === 'PASSED'
          ? 'No action required.'
          : 'Inline critical CSS, minimize blocking <head> scripts, and optimize CDN response time.',
      source: primary.source,
      weight: 1.5,
    });
  }

  // 6. Total Blocking Time (TBT)
  const tbtMs = primary?.report.labMetrics.tbtMs ?? null;
  const tbtDisplay = primary?.report.labMetrics.tbt ?? (tbtMs !== null ? formatMs(tbtMs) : null);
  if (tbtMs === null || !primary) {
    checks.push({
      id: 'perf.tbt',
      name: 'Total Blocking Time (TBT)',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'TBT <= 200 ms (Good), <= 600 ms (Needs Improvement), > 600 ms (Poor)',
      evidence: unavailableReason,
      explanation: 'TBT requires a completed Lighthouse measurement.',
      recommendedFix: 'Re-run with PageSpeed Insights available.',
      source: 'PAGESPEED_MOBILE',
      weight: 1.5,
    });
  } else {
    const status: SeoCheckStatus =
      tbtMs <= 200 ? 'PASSED' : tbtMs <= 600 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'perf.tbt',
      name: 'Total Blocking Time (TBT)',
      category: 'performance',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'MEDIUM' : 'HIGH',
      measuredValue: tbtDisplay ?? formatMs(tbtMs),
      expectedRule: 'Good threshold: <= 200 ms',
      evidence: `Measured lab TBT (${primary.report.strategy}): ${tbtDisplay ?? formatMs(tbtMs)} (${tbtMs} ms).`,
      explanation:
        status === 'PASSED'
          ? 'Main thread responsiveness is strong with minimal JavaScript blocking.'
          : 'Heavy main-thread JavaScript delays user interactions such as clicks and form typing.',
      recommendedFix:
        status === 'PASSED'
          ? 'No action required.'
          : 'Code-split large JavaScript bundles, remove unused third-party tags, and break up long tasks.',
      source: primary.source,
      weight: 1.5,
    });
  }

  // 7. Speed Index
  const siMs = primary?.report.labMetrics.speedIndexMs ?? null;
  const siDisplay = primary?.report.labMetrics.speedIndex ?? (siMs !== null ? formatMs(siMs) : null);
  if (siMs === null || !primary) {
    checks.push({
      id: 'perf.speed_index',
      name: 'Speed Index',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Speed Index <= 3.4 s (Good), <= 5.8 s (Needs Improvement), > 5.8 s (Poor)',
      evidence: unavailableReason,
      explanation: 'Speed Index requires a completed Lighthouse measurement.',
      recommendedFix: 'Re-run with PageSpeed Insights available.',
      source: 'PAGESPEED_MOBILE',
      weight: 1,
    });
  } else {
    const status: SeoCheckStatus =
      siMs <= 3400 ? 'PASSED' : siMs <= 5800 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'perf.speed_index',
      name: 'Speed Index',
      category: 'performance',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'LOW' : 'MEDIUM',
      measuredValue: siDisplay ?? formatMs(siMs),
      expectedRule: 'Good threshold: <= 3.4 s',
      evidence: `Measured lab Speed Index (${primary.report.strategy}): ${siDisplay ?? formatMs(siMs)} (${siMs} ms).`,
      explanation:
        status === 'PASSED'
          ? 'Visible viewport content populates swiftly.'
          : 'Slow visual completion makes above-the-fold sections appear gradually.',
      recommendedFix:
        status === 'PASSED'
          ? 'No action required.'
          : 'Prioritize above-the-fold styles/media and defer below-the-fold rendering.',
      source: primary.source,
      weight: 1,
    });
  }

  // 8. CrUX Field INP (real user data when available — NEVER penalized when absent)
  const inpMs =
    mobile?.fieldMetrics?.inpMs ?? desktop?.fieldMetrics?.inpMs ?? null;
  if (inpMs === null) {
    checks.push({
      id: 'perf.inp',
      name: 'Interaction to Next Paint (CrUX Field INP)',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'No CrUX field data',
      expectedRule: 'Field INP <= 200 ms (only available when site has sufficient Chrome UX Report traffic)',
      evidence: 'Chrome UX Report (CrUX) field INP was not available for this URL; not penalized.',
      explanation:
        'INP is a real-user field metric from Chrome UX Report and is only present for higher-traffic origins.',
      recommendedFix: 'Monitor TBT in lab tests and track real-user INP via web-vitals telemetry.',
      source: 'PAGESPEED_CRUX',
      weight: 1.5,
    });
  } else {
    const status: SeoCheckStatus =
      inpMs <= 200 ? 'PASSED' : inpMs <= 500 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'perf.inp',
      name: 'Interaction to Next Paint (CrUX Field INP)',
      category: 'performance',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'MEDIUM' : 'HIGH',
      measuredValue: `${inpMs} ms`,
      expectedRule: 'Core Web Vitals Good threshold: <= 200 ms',
      evidence: `Chrome UX Report 75th-percentile INP: ${inpMs} ms.`,
      explanation:
        status === 'PASSED'
          ? 'Real Chrome visitors experience responsive interactions.'
          : 'Real visitors experience noticeable input delay when clicking or typing.',
      recommendedFix:
        status === 'PASSED'
          ? 'No action required.'
          : 'Minimize event-handler work, yield to the main thread, and reduce DOM size.',
      source: 'PAGESPEED_CRUX',
      weight: 1.5,
    });
  }

  // 9. Lighthouse Accessibility Score
  const a11yScore = primary?.report.scores.accessibility ?? null;
  if (a11yScore === null || !primary) {
    checks.push({
      id: 'perf.accessibility',
      name: 'Lighthouse Accessibility Score',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Lighthouse Accessibility score >= 90',
      evidence: unavailableReason,
      explanation: 'Lighthouse Accessibility score requires PageSpeed Insights.',
      recommendedFix: 'Re-run with PageSpeed Insights available.',
      source: 'PAGESPEED_MOBILE',
      weight: 1.5,
    });
  } else {
    checks.push({
      id: 'perf.accessibility',
      name: 'Lighthouse Accessibility Score',
      category: 'performance',
      status: a11yScore >= 90 ? 'PASSED' : a11yScore >= 70 ? 'WARNING' : 'FAILED',
      severity: a11yScore >= 90 ? 'INFO' : a11yScore >= 70 ? 'MEDIUM' : 'HIGH',
      measuredValue: `${a11yScore}/100`,
      expectedRule: 'Lighthouse Accessibility >= 90 (Good), 70–89 (Needs Improvement), < 70 (Poor)',
      evidence: `Google PageSpeed Insights (${primary.report.strategy}) Accessibility score: ${a11yScore}/100.`,
      explanation:
        a11yScore >= 90
          ? 'The page meets high automated accessibility standards for color contrast, ARIA roles, and labels.'
          : 'Automated accessibility checks flagged issues affecting assistive technologies and usability.',
      recommendedFix:
        a11yScore >= 90
          ? 'No action required; continue manual keyboard/screen-reader checks.'
          : 'Ensure sufficient text contrast, accessible button/form labels, and valid ARIA attributes.',
      source: primary.source,
      weight: 1.5,
      scoreRatio: a11yScore / 100,
    });
  }

  // 10. Lighthouse Best Practices Score
  const bpScore = primary?.report.scores.bestPractices ?? null;
  if (bpScore === null || !primary) {
    checks.push({
      id: 'perf.best_practices',
      name: 'Lighthouse Best Practices Score',
      category: 'performance',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Lighthouse Best Practices score >= 90',
      evidence: unavailableReason,
      explanation: 'Lighthouse Best Practices score requires PageSpeed Insights.',
      recommendedFix: 'Re-run with PageSpeed Insights available.',
      source: 'PAGESPEED_MOBILE',
      weight: 1.5,
    });
  } else {
    checks.push({
      id: 'perf.best_practices',
      name: 'Lighthouse Best Practices Score',
      category: 'performance',
      status: bpScore >= 90 ? 'PASSED' : bpScore >= 70 ? 'WARNING' : 'FAILED',
      severity: bpScore >= 90 ? 'INFO' : bpScore >= 70 ? 'LOW' : 'MEDIUM',
      measuredValue: `${bpScore}/100`,
      expectedRule: 'Lighthouse Best Practices >= 90',
      evidence: `Google PageSpeed Insights (${primary.report.strategy}) Best Practices score: ${bpScore}/100.`,
      explanation:
        bpScore >= 90
          ? 'The page adheres to modern browser security, HTTPS resource loading, and console-error standards.'
          : 'Lighthouse detected console errors, deprecated APIs, or mixed/unoptimized browser practices.',
      recommendedFix:
        bpScore >= 90
          ? 'No action required.'
          : 'Resolve browser console errors, avoid deprecated APIs, and load all subresources over HTTPS.',
      source: primary.source,
      weight: 1.5,
      scoreRatio: bpScore / 100,
    });
  }

  return checks;
}

// ============================================================================
// E. IMAGES
// ============================================================================

function runImageChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { snapshot, pageSpeed } = input;
  const domSource = getDomSource(snapshot);
  const domInspectable = snapshot.domInspectable !== false;
  const checks: SeoAuditCheck[] = [];

  const totalImages = snapshot.imageCount;
  const missingAlt = snapshot.imagesMissingAlt;
  const emptyAlt = snapshot.imagesEmptyAlt ?? 0;
  const descriptiveAlt =
    snapshot.imagesDescriptiveAlt ?? Math.max(0, totalImages - missingAlt - emptyAlt);
  const withDims = snapshot.imagesWithDimensions ?? 0;
  const modernFmt = snapshot.modernImageFormatCount ?? 0;
  const legacyFmt = snapshot.legacyImageFormatCount ?? 0;

  if (!domInspectable || totalImages === 0) {
    const reason = !domInspectable
      ? notTestedDomReason(snapshot)
      : 'No <img> elements were present in the inspected DOM; image checks are not applicable.';
    checks.push(
      {
        id: 'img.missing_alt',
        name: 'Images Missing Alt Attributes',
        category: 'images',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: !domInspectable ? 'Not inspectable' : '0 images',
        expectedRule: 'All <img> elements must include an alt attribute',
        evidence: reason,
        explanation: 'Image alt coverage applies when <img> tags are present in the inspected DOM.',
        recommendedFix: 'Always include alt attributes when adding images.',
        source: domSource,
        weight: 3,
      },
      {
        id: 'img.empty_alt',
        name: 'Decorative / Empty Alt Review',
        category: 'images',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: !domInspectable ? 'Not inspectable' : '0 images',
        expectedRule: 'Use alt="" only for decorative graphics; describe meaningful images',
        evidence: reason,
        explanation: 'Requires inspected <img> elements.',
        recommendedFix: 'Reserve empty alt="" strictly for purely decorative images.',
        source: domSource,
        weight: 1,
      },
      {
        id: 'img.dimensions',
        name: 'Explicit Image Dimensions',
        category: 'images',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: !domInspectable ? 'Not inspectable' : '0 images',
        expectedRule: 'Include explicit width and height attributes to prevent layout shifts',
        evidence: reason,
        explanation: 'Requires inspected <img> elements.',
        recommendedFix: 'Specify width and height attributes on images.',
        source: domSource,
        weight: 1.5,
      },
      {
        id: 'img.modern_formats',
        name: 'Modern Image Formats (WebP / AVIF)',
        category: 'images',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: !domInspectable ? 'Not inspectable' : '0 raster images',
        expectedRule: 'Serve WebP or AVIF formats instead of legacy JPEG/PNG where possible',
        evidence: reason,
        explanation: 'Requires raster images with identifiable file formats.',
        recommendedFix: 'Serve photos and illustrations in WebP or AVIF.',
        source: domSource,
        weight: 1.5,
      },
    );
  } else {
    // 1. Missing alt attribute
    const missingPct = Math.round((missingAlt / totalImages) * 100);
    const missingStatus: SeoCheckStatus =
      missingAlt === 0 ? 'PASSED' : missingAlt <= 2 && missingPct <= 15 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'img.missing_alt',
      name: 'Images Missing Alt Attributes',
      category: 'images',
      status: missingStatus,
      severity: missingStatus === 'PASSED' ? 'INFO' : missingStatus === 'WARNING' ? 'MEDIUM' : 'HIGH',
      measuredValue: `${missingAlt} missing of ${totalImages} (${descriptiveAlt} descriptive, ${emptyAlt} empty)`,
      expectedRule: 'Zero <img> elements missing an alt attribute',
      evidence: `Inspected ${totalImages} <img> tags: ${missingAlt} lack an alt attribute (${missingPct}%), ${emptyAlt} use empty alt="", ${descriptiveAlt} have descriptive alt text.`,
      explanation:
        missingAlt === 0
          ? 'Every image defines an alt attribute for accessibility and image search indexing.'
          : 'Images without alt attributes fail accessibility guidelines and miss image SEO context.',
      recommendedFix:
        missingAlt === 0
          ? 'No action required.'
          : 'Add concise, descriptive alt text to informative images and alt="" only to purely decorative icons.',
      source: domSource,
      weight: 3,
    });

    // 2. Empty alt="" awareness (kept cleanly separate from missing alt!)
    const emptyPct = Math.round((emptyAlt / totalImages) * 100);
    const highEmptyRatio = emptyAlt >= 3 && emptyPct > 50;
    checks.push({
      id: 'img.empty_alt',
      name: 'Decorative / Empty Alt Review',
      category: 'images',
      status: highEmptyRatio ? 'WARNING' : 'PASSED',
      severity: highEmptyRatio ? 'LOW' : 'INFO',
      measuredValue: `${emptyAlt} of ${totalImages} (${emptyPct}%) use alt=""`,
      expectedRule: 'Empty alt="" is valid for decorative imagery; informative images should have descriptive text',
      evidence: `${emptyAlt} image(s) explicitly set alt="", while ${descriptiveAlt} carry descriptive alt text.`,
      explanation: highEmptyRatio
        ? 'More than half of all images use empty alt=""; verify that meaningful product or content photos are not inadvertently left blank.'
        : 'Empty alt usage is within normal decorative limits.',
      recommendedFix: highEmptyRatio
        ? 'Audit images with alt="" and add descriptive alt copy to any image conveying content or product detail.'
        : 'No action required.',
      source: domSource,
      weight: 1,
    });

    // 3. Explicit Width & Height
    const dimsPct = Math.round((withDims / totalImages) * 100);
    const dimsStatus: SeoCheckStatus =
      dimsPct >= 80 ? 'PASSED' : dimsPct >= 40 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'img.dimensions',
      name: 'Explicit Image Dimensions',
      category: 'images',
      status: dimsStatus,
      severity: dimsStatus === 'PASSED' ? 'INFO' : dimsStatus === 'WARNING' ? 'LOW' : 'MEDIUM',
      measuredValue: `${withDims}/${totalImages} (${dimsPct}%) have width & height`,
      expectedRule: '>= 80% of <img> tags declare explicit width and height attributes',
      evidence: `${withDims} of ${totalImages} images include explicit width and height attributes.`,
      explanation:
        dimsStatus === 'PASSED'
          ? 'Most images specify dimensions, allowing browsers to reserve layout space before download.'
          : 'Images without width and height attributes frequently cause Cumulative Layout Shift (CLS).',
      recommendedFix:
        dimsStatus === 'PASSED'
          ? 'No action required.'
          : 'Add intrinsic width and height attributes (or CSS aspect-ratio) to all <img> tags.',
      source: domSource,
      weight: 1.5,
    });

    // 4. Modern Formats
    const classifiedImages = modernFmt + legacyFmt;
    if (classifiedImages === 0) {
      checks.push({
        id: 'img.modern_formats',
        name: 'Modern Image Formats (WebP / AVIF)',
        category: 'images',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Format not detectable from URLs',
        expectedRule: 'Serve WebP or AVIF formats for raster images',
        evidence: `Inspected ${totalImages} image(s), but image URLs did not expose file extensions or <picture> MIME types (e.g., CDN/SVG/data URLs).`,
        explanation: 'Extensionless CDN URLs may still serve WebP/AVIF via content negotiation; not penalized.',
        recommendedFix: 'Verify your image CDN negotiates WebP/AVIF via the Accept header.',
        source: domSource,
        weight: 1.5,
      });
    } else {
      const modernPct = Math.round((modernFmt / classifiedImages) * 100);
      const fmtStatus: SeoCheckStatus =
        modernPct >= 60 ? 'PASSED' : modernPct >= 20 ? 'WARNING' : 'FAILED';
      checks.push({
        id: 'img.modern_formats',
        name: 'Modern Image Formats (WebP / AVIF)',
        category: 'images',
        status: fmtStatus,
        severity: fmtStatus === 'PASSED' ? 'INFO' : 'LOW',
        measuredValue: `${modernFmt}/${classifiedImages} modern (${modernPct}%)`,
        expectedRule: 'Prefer WebP or AVIF for raster images (>= 60% of extension-identified raster images)',
        evidence: `Detected ${modernFmt} WebP/AVIF image(s) and ${legacyFmt} legacy JPEG/PNG/GIF image(s).`,
        explanation:
          fmtStatus === 'PASSED'
            ? 'Modern compressed image formats reduce transfer weight and improve LCP.'
            : 'Legacy JPEG/PNG/GIF assets are typically 25–50% larger than equivalent WebP or AVIF files.',
        recommendedFix:
          fmtStatus === 'PASSED'
            ? 'No action required.'
            : 'Convert hero and content images to WebP or AVIF using <picture> or an optimizing CDN.',
        source: domSource,
        weight: 1.5,
      });
    }
  }

  // 5. Lighthouse Oversized / Unoptimized Image Opportunities
  const primary = pickPrimaryStrategy(pageSpeed);
  const oversized = primary?.report.oversizedImages ?? null;
  if (!oversized || !primary) {
    checks.push({
      id: 'img.oversized',
      name: 'Oversized Image Optimization (Lighthouse)',
      category: 'images',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Image byte savings opportunities under 50 KB',
      evidence: 'PageSpeed Insights image optimization audits were not available for this run.',
      explanation: 'Exact image byte savings require a Lighthouse network audit.',
      recommendedFix: 'Re-run with PageSpeed Insights enabled to inspect image byte savings.',
      source: 'PAGESPEED_MOBILE',
      weight: 1.5,
    });
  } else {
    const savings = oversized.totalSavingsBytes;
    const status: SeoCheckStatus =
      savings < 50_000 ? 'PASSED' : savings <= 250_000 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'img.oversized',
      name: 'Oversized Image Optimization (Lighthouse)',
      category: 'images',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'LOW' : 'MEDIUM',
      measuredValue:
        savings === 0
          ? '0 KB wasted'
          : `${formatBytesKb(savings)} potential savings (${oversized.opportunityCount} item(s))`,
      expectedRule: 'Keep Lighthouse image optimization savings below 50 KB',
      evidence:
        oversized.auditIds.length === 0
          ? `Lighthouse (${primary.report.strategy}) reported no oversized or unoptimized image savings.`
          : `Lighthouse (${primary.report.strategy}) flagged ${oversized.auditIds.join(', ')} with ${formatBytesKb(savings)} estimated savings.`,
      explanation:
        status === 'PASSED'
          ? 'Images are appropriately sized and compressed for viewport delivery.'
          : 'Oversized images slow mobile downloads and degrade LCP.',
      recommendedFix:
        status === 'PASSED'
          ? 'No action required.'
          : 'Serve responsive srcset sizes, compress images, and enable WebP/AVIF delivery.',
      source: primary.source,
      weight: 1.5,
    });
  }

  return checks;
}

// ============================================================================
// F. LINKS
// ============================================================================

function runLinkChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { snapshot, technicalSignals } = input;
  const domSource = getDomSource(snapshot);
  const domInspectable = snapshot.domInspectable !== false;
  const checks: SeoAuditCheck[] = [];

  if (!domInspectable) {
    const reason = notTestedDomReason(snapshot);
    checks.push(
      {
        id: 'links.internal',
        name: 'Internal Linking',
        category: 'links',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'At least 3 internal links connecting key site sections',
        evidence: reason,
        explanation: 'Links could not be inspected from the captured HTML.',
        recommendedFix: 'Ensure navigation and contextual links render cleanly in HTML.',
        source: domSource,
        weight: 2,
      },
      {
        id: 'links.external',
        name: 'External Links',
        category: 'links',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'Presence of clean outbound links where contextually appropriate',
        evidence: reason,
        explanation: 'Links could not be inspected.',
        recommendedFix: 'No action required.',
        source: domSource,
        weight: 1,
      },
      {
        id: 'links.empty_invalid',
        name: 'Empty or Invalid Link Targets',
        category: 'links',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'Zero empty, bare #, or javascript: anchor href values',
        evidence: reason,
        explanation: 'Anchor hrefs could not be inspected.',
        recommendedFix: 'Use valid URLs on <a> tags and <button> for interactive controls.',
        source: domSource,
        weight: 1.5,
      },
      {
        id: 'links.attributes',
        name: 'Link Rel Attribute Hygiene',
        category: 'links',
        status: 'NOT_TESTED',
        severity: 'INFO',
        measuredValue: 'Not inspectable',
        expectedRule: 'Appropriate use of rel="nofollow", "sponsored", and "ugc"',
        evidence: reason,
        explanation: 'Link rel attributes could not be inspected.',
        recommendedFix: 'Use rel attributes selectively on untrusted or sponsored links.',
        source: domSource,
        weight: 1,
      },
    );
  } else {
    // 1. Internal Links
    const internalCount = snapshot.internalLinkCount;
    checks.push({
      id: 'links.internal',
      name: 'Internal Linking',
      category: 'links',
      status: internalCount >= 3 ? 'PASSED' : internalCount >= 1 ? 'WARNING' : 'FAILED',
      severity: internalCount >= 3 ? 'INFO' : internalCount >= 1 ? 'LOW' : 'MEDIUM',
      measuredValue: `${internalCount} internal link(s)`,
      expectedRule: 'At least 3 internal links helping crawlers and visitors navigate core pages',
      evidence: `Found ${internalCount} internal link(s) out of ${snapshot.linkCount} total <a> tags.`,
      explanation:
        internalCount >= 3
          ? 'Healthy internal linking distributes crawl budget and PageRank across site pages.'
          : 'Very few or zero internal links isolate the page and hinder site discovery.',
      recommendedFix:
        internalCount >= 3
          ? 'No action required.'
          : 'Add contextual internal links to core product, pricing, documentation, and contact pages.',
      source: domSource,
      weight: 2,
    });

    // 2. External Links
    const externalCount = snapshot.externalLinkCount;
    checks.push({
      id: 'links.external',
      name: 'External Links',
      category: 'links',
      status: externalCount >= 1 ? 'PASSED' : 'WARNING',
      severity: 'INFO',
      measuredValue: `${externalCount} external link(s)`,
      expectedRule: 'Relevant outbound references or social/ecosystem links where appropriate',
      evidence: `Detected ${externalCount} external outbound link(s).`,
      explanation:
        externalCount >= 1
          ? 'Outbound links connect visitors to authoritative profiles or external resources.'
          : 'No outbound external links detected (minor signal; normal for minimal single-purpose pages).',
      recommendedFix:
        externalCount >= 1
          ? 'No action required; keep outbound links pointing to reputable HTTPS destinations.'
          : 'Link to official social profiles, documentation, or trusted references where helpful.',
      source: domSource,
      weight: 1,
    });

    // 3. Empty / Invalid Links
    const emptyInvalid = snapshot.emptyOrInvalidLinkCount ?? 0;
    const invalidStatus: SeoCheckStatus =
      emptyInvalid === 0 ? 'PASSED' : emptyInvalid <= 3 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'links.empty_invalid',
      name: 'Empty or Invalid Link Targets',
      category: 'links',
      status: invalidStatus,
      severity: invalidStatus === 'PASSED' ? 'INFO' : invalidStatus === 'WARNING' ? 'LOW' : 'MEDIUM',
      measuredValue: `${emptyInvalid} empty/invalid href(s)`,
      expectedRule: 'Zero empty, bare "#", or "javascript:" href anchors',
      evidence:
        emptyInvalid === 0
          ? `All ${snapshot.linkCount} anchor tags use valid link destinations.`
          : `Detected ${emptyInvalid} anchor(s) with empty, "#", or "javascript:" href values.`,
      explanation:
        emptyInvalid === 0
          ? 'Links use crawlable URL targets without dead anchor placeholders.'
          : 'Anchors with empty or javascript: hrefs are non-crawlable and harm keyboard/screen-reader accessibility.',
      recommendedFix:
        emptyInvalid === 0
          ? 'No action required.'
          : 'Replace interactive <a href="#"> / javascript: links with semantic <button> elements or real URLs.',
      source: domSource,
      weight: 1.5,
    });

    // 4. Nofollow / Sponsored / UGC Attributes
    const nofollowCount = snapshot.nofollowLinkCount ?? 0;
    const sponsoredCount = snapshot.sponsoredLinkCount ?? 0;
    const ugcCount = snapshot.ugcLinkCount ?? 0;
    const highNofollow =
      snapshot.linkCount >= 5 && nofollowCount / snapshot.linkCount > 0.8;

    checks.push({
      id: 'links.attributes',
      name: 'Link Rel Attribute Hygiene',
      category: 'links',
      status: highNofollow ? 'WARNING' : 'PASSED',
      severity: highNofollow ? 'LOW' : 'INFO',
      measuredValue: `${nofollowCount} nofollow · ${sponsoredCount} sponsored · ${ugcCount} ugc`,
      expectedRule: 'Reserve rel="nofollow" for untrusted/paid links rather than blocking internal navigation',
      evidence: `Across ${snapshot.linkCount} links: ${nofollowCount} nofollow, ${sponsoredCount} sponsored, ${ugcCount} ugc.`,
      explanation: highNofollow
        ? 'Over 80% of page links carry rel="nofollow", which may restrict natural crawl flow.'
        : 'Link rel attributes follow normal SEO conventions.',
      recommendedFix: highNofollow
        ? 'Remove rel="nofollow" from trusted internal navigation links.'
        : 'No action required.',
      source: domSource,
      weight: 1,
    });
  }

  // 5. Sampled Live Broken Links Check
  const sampled = technicalSignals?.sampledLinks ?? null;
  const verifiedCount = sampled ? sampled.okCount + sampled.redirectedCount + sampled.brokenCount : 0;
  if (!sampled || sampled.testedCount === 0 || verifiedCount === 0) {
    checks.push({
      id: 'links.broken',
      name: 'Broken Links Check (Sampled)',
      category: 'links',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue:
        sampled && sampled.unverifiedCount > 0
          ? `${sampled.unverifiedCount} sampled link(s) unverified (WAF/timeout)`
          : 'No live links tested',
      expectedRule: 'Zero confirmed 404/410/5xx broken links',
      evidence:
        sampled && sampled.unverifiedCount > 0
          ? `Tested ${sampled.testedCount} sampled links, but destinations returned 403/429/timeouts (marked UNVERIFIED, never misclassified as broken).`
          : 'No public HTTP(S) link sample was verified during this run.',
      explanation: 'Links that block automated checks (401/403/429) are honestly reported as unverified rather than falsely marked broken.',
      recommendedFix: 'Run periodic full-site link crawls to confirm zero 404/5xx URLs.',
      source: 'TECHNICAL_CRAWL',
      weight: 2.5,
    });
  } else {
    const brokenItems = sampled.items.filter((item) => item.outcome === 'BROKEN');
    const brokenStatus: SeoCheckStatus =
      sampled.brokenCount === 0
        ? 'PASSED'
        : sampled.brokenCount === 1 && verifiedCount >= 4
          ? 'WARNING'
          : 'FAILED';
    checks.push({
      id: 'links.broken',
      name: 'Broken Links Check (Sampled)',
      category: 'links',
      status: brokenStatus,
      severity:
        brokenStatus === 'PASSED' ? 'INFO' : brokenStatus === 'WARNING' ? 'MEDIUM' : 'HIGH',
      measuredValue: `${sampled.brokenCount} broken / ${verifiedCount} verified (${sampled.unverifiedCount} unverified)`,
      expectedRule: 'Zero confirmed HTTP 404/410/5xx links',
      evidence:
        brokenItems.length === 0
          ? `Verified ${verifiedCount} sampled links (${sampled.okCount} HTTP 2xx, ${sampled.redirectedCount} redirected, 0 broken${sampled.unverifiedCount > 0 ? `, ${sampled.unverifiedCount} unverified` : ''}).`
          : `Confirmed broken links: ${brokenItems.map((i) => `${i.url} (HTTP ${i.statusCode ?? 'err'})`).join('; ')}.`,
      explanation:
        sampled.brokenCount === 0
          ? 'No confirmed broken links were found in the sampled public URLs.'
          : 'Broken links create dead ends for visitors and waste search crawler budget.',
      recommendedFix:
        sampled.brokenCount === 0
          ? 'No action required.'
          : 'Fix or remove broken link targets returning HTTP 404/410/5xx, or implement 301 redirects.',
      source: 'TECHNICAL_CRAWL',
      weight: 2.5,
    });
  }

  // 6. Redirecting Sampled Links
  if (!sampled || verifiedCount === 0) {
    checks.push({
      id: 'links.redirects',
      name: 'Redirecting Links (Sampled)',
      category: 'links',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Link directly to final canonical URLs without unnecessary redirects',
      evidence: 'No verified sampled links available to measure redirect behavior.',
      explanation: 'Requires verified live link samples.',
      recommendedFix: 'Update internal links to point directly to canonical HTTPS URLs.',
      source: 'TECHNICAL_CRAWL',
      weight: 1,
    });
  } else {
    const redirectedItems = sampled.items.filter((i) => i.outcome === 'REDIRECTED');
    checks.push({
      id: 'links.redirects',
      name: 'Redirecting Links (Sampled)',
      category: 'links',
      status: sampled.redirectedCount === 0 ? 'PASSED' : 'WARNING',
      severity: 'LOW',
      measuredValue: `${sampled.redirectedCount} redirecting / ${verifiedCount} verified`,
      expectedRule: 'Point internal links directly to final 200 OK URLs',
      evidence:
        redirectedItems.length === 0
          ? `All ${verifiedCount} verified sampled links resolved directly without redirects.`
          : `Redirecting sample links: ${redirectedItems.slice(0, 3).map((i) => `${i.url} (${i.statusCode})`).join('; ')}.`,
      explanation:
        sampled.redirectedCount === 0
          ? 'Sampled links point directly to live destinations without extra redirect latency.'
          : 'Links that redirect add unnecessary round trips for users and crawlers.',
      recommendedFix:
        sampled.redirectedCount === 0
          ? 'No action required.'
          : 'Update anchor hrefs to the final canonical destination URL.',
      source: 'TECHNICAL_CRAWL',
      weight: 1,
    });
  }

  return checks;
}

// ============================================================================
// G. MOBILE USABILITY
// ============================================================================

function runMobileUsabilityChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { snapshot, pageSpeed } = input;
  const domSource = getDomSource(snapshot);
  const checks: SeoAuditCheck[] = [];

  // 1. Viewport Meta Tag
  const vp = snapshot.viewportContent ?? null;
  if (!snapshot.hasViewportMeta) {
    checks.push({
      id: 'mobile.viewport',
      name: 'Responsive Viewport Meta Tag',
      category: 'mobile_usability',
      status: 'FAILED',
      severity: 'HIGH',
      measuredValue: 'Missing',
      expectedRule: '<meta name="viewport" content="width=device-width, initial-scale=1">',
      evidence: 'No <meta name="viewport"> tag was detected in the document <head>.',
      explanation:
        'Without a responsive viewport meta tag, mobile browsers zoom out to desktop widths, making text illegible and failing mobile-first indexing.',
      recommendedFix:
        'Add <meta name="viewport" content="width=device-width, initial-scale=1" /> inside <head>.',
      source: domSource,
      weight: 3,
    });
  } else {
    const hasDeviceWidth = vp ? /width\s*=\s*device-width/i.test(vp) : true;
    checks.push({
      id: 'mobile.viewport',
      name: 'Responsive Viewport Meta Tag',
      category: 'mobile_usability',
      status: hasDeviceWidth ? 'PASSED' : 'WARNING',
      severity: hasDeviceWidth ? 'INFO' : 'MEDIUM',
      measuredValue: vp ?? 'Present',
      expectedRule: 'Include width=device-width in <meta name="viewport">',
      evidence: `Found <meta name="viewport" content="${vp ?? 'present'}">.`,
      explanation: hasDeviceWidth
        ? 'The viewport meta tag configures responsive scaling for mobile screens.'
        : 'The viewport meta tag is present but does not set width=device-width.',
      recommendedFix: hasDeviceWidth
        ? 'No action required.'
        : 'Update viewport meta content to "width=device-width, initial-scale=1".',
      source: domSource,
      weight: 3,
    });
  }

  // 2. Pinch-to-Zoom Friendliness
  if (!snapshot.hasViewportMeta) {
    checks.push({
      id: 'mobile.zoom_friendly',
      name: 'Mobile Pinch-to-Zoom Accessibility',
      category: 'mobile_usability',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'No viewport meta tag',
      expectedRule: 'Do not disable pinch-to-zoom (avoid user-scalable=no or maximum-scale=1)',
      evidence: 'Viewport meta tag is missing; zoom restrictions could not be evaluated separately.',
      explanation: 'Requires a viewport meta tag to inspect scaling directives.',
      recommendedFix: 'Add a standard viewport tag without disabling user zoom.',
      source: domSource,
      weight: 1.5,
    });
  } else {
    const blocksZoom = snapshot.viewportBlocksZoom === true;
    checks.push({
      id: 'mobile.zoom_friendly',
      name: 'Mobile Pinch-to-Zoom Accessibility',
      category: 'mobile_usability',
      status: blocksZoom ? 'FAILED' : 'PASSED',
      severity: blocksZoom ? 'MEDIUM' : 'INFO',
      measuredValue: blocksZoom ? 'Zoom disabled' : 'Zoom allowed',
      expectedRule: 'Allow mobile visitors to zoom (no user-scalable=no or maximum-scale <= 1)',
      evidence: `Viewport content: "${vp ?? ''}".`,
      explanation: blocksZoom
        ? 'Disabling pinch-to-zoom prevents low-vision mobile users from enlarging text and fails WCAG accessibility checks.'
        : 'Mobile visitors can freely zoom in on content.',
      recommendedFix: blocksZoom
        ? 'Remove user-scalable=no and maximum-scale=1 from the viewport meta tag.'
        : 'No action required.',
      source: domSource,
      weight: 1.5,
    });
  }

  // 3. Mobile Lighthouse SEO Score (unique signal — NOT scored in performance category!)
  const mobileSeo =
    pageSpeed?.mobile.status === 'COMPLETED' ? pageSpeed.mobile.scores.seo : null;
  if (mobileSeo === null) {
    checks.push({
      id: 'mobile.lighthouse_seo',
      name: 'Mobile Lighthouse SEO Audit',
      category: 'mobile_usability',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Google Lighthouse Mobile SEO score >= 90',
      evidence:
        pageSpeed?.mobile.error ??
        'Mobile PageSpeed Insights audit was unavailable; not penalized.',
      explanation: 'Mobile Lighthouse SEO verifies crawlability, tap-friendly metadata, and mobile indexing basics.',
      recommendedFix: 'Re-run when PageSpeed Insights mobile audit is available.',
      source: 'PAGESPEED_MOBILE',
      weight: 2.5,
    });
  } else {
    checks.push({
      id: 'mobile.lighthouse_seo',
      name: 'Mobile Lighthouse SEO Audit',
      category: 'mobile_usability',
      status: mobileSeo >= 90 ? 'PASSED' : mobileSeo >= 70 ? 'WARNING' : 'FAILED',
      severity: mobileSeo >= 90 ? 'INFO' : mobileSeo >= 70 ? 'MEDIUM' : 'HIGH',
      measuredValue: `${mobileSeo}/100`,
      expectedRule: 'Lighthouse Mobile SEO >= 90 (Good), 70–89 (Needs Improvement), < 70 (Poor)',
      evidence: `Google PageSpeed Insights (mobile) SEO score: ${mobileSeo}/100.`,
      explanation:
        mobileSeo >= 90
          ? 'Google mobile crawler checks passed with high SEO compliance.'
          : 'Mobile Lighthouse flagged technical SEO or mobile crawlability gaps.',
      recommendedFix:
        mobileSeo >= 90
          ? 'No action required.'
          : 'Review crawlable links, descriptive link text, legible mobile font sizes, and meta directives.',
      source: 'PAGESPEED_MOBILE',
      weight: 2.5,
      scoreRatio: mobileSeo / 100,
    });
  }

  // 4. Mobile vs Desktop Responsiveness Parity (only flags mobile-specific degradation)
  const mobilePerf =
    pageSpeed?.mobile.status === 'COMPLETED' ? pageSpeed.mobile.scores.performance : null;
  const desktopPerf =
    pageSpeed?.desktop.status === 'COMPLETED' ? pageSpeed.desktop.scores.performance : null;
  if (mobilePerf === null || desktopPerf === null) {
    checks.push({
      id: 'mobile.desktop_parity',
      name: 'Mobile vs Desktop Speed Parity',
      category: 'mobile_usability',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'Mobile performance within 25 points of desktop (or >= 75 overall)',
      evidence: 'Requires both Mobile and Desktop PageSpeed Insights measurements.',
      explanation: 'Compares mobile experience against desktop to detect mobile-specific bottlenecks.',
      recommendedFix: 'Re-run when both Mobile and Desktop PageSpeed strategies succeed.',
      source: 'PAGESPEED_MOBILE',
      weight: 1.5,
    });
  } else {
    const gap = desktopPerf - mobilePerf;
    const severeLag = mobilePerf < 70 && gap > 25;
    checks.push({
      id: 'mobile.desktop_parity',
      name: 'Mobile vs Desktop Speed Parity',
      category: 'mobile_usability',
      status: severeLag ? 'WARNING' : 'PASSED',
      severity: severeLag ? 'MEDIUM' : 'INFO',
      measuredValue: `Mobile ${mobilePerf} vs Desktop ${desktopPerf} (Δ ${gap >= 0 ? '-' : '+'}${Math.abs(gap)})`,
      expectedRule: 'Mobile score >= 70 or within 25 points of Desktop score',
      evidence: `Mobile Performance ${mobilePerf}/100 compared against Desktop Performance ${desktopPerf}/100.`,
      explanation: severeLag
        ? 'Mobile performance lags significantly behind desktop, typically due to heavy client-side JS or unoptimized mobile hero media.'
        : 'Mobile performance is aligned with desktop responsiveness benchmarks.',
      recommendedFix: severeLag
        ? 'Serve smaller mobile responsive images (srcset) and reduce JavaScript hydration cost on mobile CPUs.'
        : 'No action required.',
      source: 'PAGESPEED_MOBILE',
      weight: 1.5,
    });
  }

  return checks;
}

// ============================================================================
// H. SECURITY
// ============================================================================

function runSecurityChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { probe } = input;
  const checks: SeoAuditCheck[] = [];

  // 1. SSL / HTTPS Validity
  checks.push({
    id: 'sec.ssl_valid',
    name: 'SSL / TLS Certificate Validity',
    category: 'security',
    status: probe.sslValid ? 'PASSED' : 'FAILED',
    severity: probe.sslValid ? 'INFO' : 'HIGH',
    measuredValue: probe.sslValid ? 'Valid HTTPS' : 'Invalid / Unavailable',
    expectedRule: 'Valid, trusted TLS certificate matching the audited hostname',
    evidence: probe.sslValid
      ? `Trusted certificate issued by ${probe.sslIssuer ?? 'CA'} (${probe.sslProtocol ?? 'TLS'}).`
      : probe.sslError ?? 'TLS handshake failed or certificate is untrusted.',
    explanation: probe.sslValid
      ? 'Valid HTTPS protects visitor traffic and satisfies Google HTTPS ranking requirements.'
      : 'Broken or missing SSL causes browser security warnings and harms search trust.',
    recommendedFix: probe.sslValid
      ? 'No action required.'
      : 'Provision a valid TLS certificate (e.g., Let’s Encrypt or managed cloud TLS) covering the domain.',
    source: 'TLS_HTTP_PROBE',
    weight: 3,
  });

  // 2. SSL Certificate Expiry
  if (!probe.sslValid || probe.sslDaysRemaining === null) {
    checks.push({
      id: 'sec.ssl_expiry',
      name: 'SSL Certificate Expiry Window',
      category: 'security',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Unavailable',
      expectedRule: 'At least 30 days remaining before certificate expiration',
      evidence: 'Certificate expiry could not be inspected because no valid TLS certificate was presented.',
      explanation: 'Expiry window is only checked when a valid SSL certificate is present (avoids double-penalizing invalid SSL).',
      recommendedFix: 'Enable automated TLS certificate renewal once HTTPS is active.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  } else {
    const days = probe.sslDaysRemaining;
    const status: SeoCheckStatus = days >= 30 ? 'PASSED' : days >= 14 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'sec.ssl_expiry',
      name: 'SSL Certificate Expiry Window',
      category: 'security',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'MEDIUM' : 'HIGH',
      measuredValue: `${days} day(s) remaining`,
      expectedRule: '>= 30 days remaining (auto-renew enabled)',
      evidence: `Certificate expires ${probe.sslExpiresAt ?? 'unknown'} (${days} days remaining).`,
      explanation:
        status === 'PASSED'
          ? 'Certificate expiration is safely distant.'
          : 'An expiring certificate risks sudden HTTPS downtime and browser warnings.',
      recommendedFix:
        status === 'PASSED'
          ? 'No action required; keep automated renewal active.'
          : 'Renew the TLS certificate immediately and verify automated renewal jobs.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  }

  // 3. TLS Protocol Version
  if (!probe.sslValid || !probe.sslProtocol) {
    checks.push({
      id: 'sec.tls_version',
      name: 'TLS Protocol Version',
      category: 'security',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Unavailable',
      expectedRule: 'TLSv1.2 or TLSv1.3',
      evidence: 'TLS protocol version was unavailable.',
      explanation: 'TLS version requires an established TLS handshake.',
      recommendedFix: 'Configure server TLS to support TLSv1.3 and TLSv1.2 only.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  } else {
    const modernTls = probe.sslProtocol === 'TLSv1.3' || probe.sslProtocol === 'TLSv1.2';
    checks.push({
      id: 'sec.tls_version',
      name: 'TLS Protocol Version',
      category: 'security',
      status: modernTls ? 'PASSED' : 'FAILED',
      severity: modernTls ? 'INFO' : 'HIGH',
      measuredValue: probe.sslProtocol,
      expectedRule: 'Modern TLSv1.2 or TLSv1.3',
      evidence: `Negotiated protocol: ${probe.sslProtocol}.`,
      explanation: modernTls
        ? 'The server negotiates a modern, cryptographically secure TLS protocol.'
        : 'Legacy TLS/SSL protocols contain known cryptographic vulnerabilities.',
      recommendedFix: modernTls
        ? 'No action required.'
        : 'Disable TLS 1.0/1.1 and enable TLS 1.2 + TLS 1.3 on your web server or CDN.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  }

  // 4. HTTP -> HTTPS Redirect Enforcement
  const h2s = probe.httpToHttpsRedirect;
  if (!h2s || !h2s.tested) {
    checks.push({
      id: 'sec.http_to_https',
      name: 'HTTP to HTTPS Redirect',
      category: 'security',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Not tested',
      expectedRule: 'http:// requests should 301/308 redirect to https://',
      evidence: h2s?.error ?? 'Plain HTTP (port 80) redirect probe was not executed.',
      explanation: 'HTTP-to-HTTPS redirect enforcement was not tested in this run.',
      recommendedFix: 'Ensure port 80 redirects permanently to HTTPS.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  } else if (h2s.redirectsToHttps) {
    checks.push({
      id: 'sec.http_to_https',
      name: 'HTTP to HTTPS Redirect',
      category: 'security',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `HTTP ${h2s.statusCode} → HTTPS`,
      expectedRule: 'http:// requests redirect to https://',
      evidence: `http://${input.hostname}/ responded HTTP ${h2s.statusCode} → ${h2s.location ?? 'https://'}.`,
      explanation: 'Plain HTTP traffic is automatically upgraded to encrypted HTTPS.',
      recommendedFix: 'No action required.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  } else {
    checks.push({
      id: 'sec.http_to_https',
      name: 'HTTP to HTTPS Redirect',
      category: 'security',
      status: 'WARNING',
      severity: 'MEDIUM',
      measuredValue: h2s.statusCode ? `HTTP ${h2s.statusCode} (no HTTPS redirect)` : 'Port 80 unreachable',
      expectedRule: 'http:// requests should 301/308 redirect to https://',
      evidence:
        h2s.error ??
        `http://${input.hostname}/ returned HTTP ${String(h2s.statusCode)} (Location: ${h2s.location ?? 'none'}).`,
      explanation:
        'Without an HTTP-to-HTTPS redirect, users typing bare domains or following legacy HTTP links can land on unencrypted pages or connection errors.',
      recommendedFix:
        'Configure a permanent 301/308 redirect from http:// to https:// at your CDN or reverse proxy.',
      source: 'TLS_HTTP_PROBE',
      weight: 1.5,
    });
  }

  // 5. Security Headers
  const headers = probe.responseHeaders;
  if (!headers) {
    checks.push({
      id: 'sec.headers',
      name: 'HTTP Security Headers',
      category: 'security',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: 'Headers unavailable',
      expectedRule: 'Include HSTS, CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy',
      evidence: 'HTTP response headers were not captured.',
      explanation: 'Security headers require captured HTTP headers.',
      recommendedFix: 'Configure standard browser security headers on your CDN or app server.',
      source: 'TLS_HTTP_PROBE',
      weight: 2,
    });
  } else {
    const presentHeaders: string[] = [];
    const missingHeaders: string[] = [];

    const checkHeader = (name: string, val: string | null): void => {
      if (val) presentHeaders.push(name);
      else missingHeaders.push(name);
    };

    checkHeader('Strict-Transport-Security', headers.strictTransportSecurity);
    checkHeader('Content-Security-Policy', headers.contentSecurityPolicy);
    checkHeader('X-Frame-Options', headers.xFrameOptions);
    checkHeader('X-Content-Type-Options', headers.xContentTypeOptions);
    checkHeader('Referrer-Policy', headers.referrerPolicy);
    checkHeader('Permissions-Policy', headers.permissionsPolicy);

    const count = presentHeaders.length;
    const status: SeoCheckStatus = count >= 4 ? 'PASSED' : count >= 2 ? 'WARNING' : 'FAILED';
    checks.push({
      id: 'sec.headers',
      name: 'HTTP Security Headers',
      category: 'security',
      status,
      severity: status === 'PASSED' ? 'INFO' : status === 'WARNING' ? 'LOW' : 'MEDIUM',
      measuredValue: `${count}/6 security headers present`,
      expectedRule: 'At least 4 of 6 recommended headers (HSTS, CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy)',
      evidence: `Present: ${presentHeaders.length > 0 ? presentHeaders.join(', ') : 'none'}. Missing: ${missingHeaders.length > 0 ? missingHeaders.join(', ') : 'none'}.`,
      explanation:
        status === 'PASSED'
          ? 'Strong HTTP security headers harden the site against XSS, clickjacking, and protocol downgrade attacks.'
          : 'Missing browser security headers leave visitors more exposed to clickjacking, MIME sniffing, or script injection.',
      recommendedFix:
        missingHeaders.length === 0
          ? 'No action required.'
          : `Configure the missing headers (${missingHeaders.join(', ')}) at your CDN or web server.`,
      source: 'TLS_HTTP_PROBE',
      weight: 2,
    });
  }

  return checks;
}

// ============================================================================
// I. SOCIAL METADATA
// ============================================================================

function runSocialMetadataChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { snapshot } = input;
  const domSource = getDomSource(snapshot);
  const checks: SeoAuditCheck[] = [];

  // 1. Open Graph
  const og = snapshot.openGraph;
  const ogCorePresent: string[] = [];
  const ogCoreMissing: string[] = [];
  if (og?.title) ogCorePresent.push('og:title');
  else ogCoreMissing.push('og:title');
  if (og?.description) ogCorePresent.push('og:description');
  else ogCoreMissing.push('og:description');
  if (og?.image) ogCorePresent.push('og:image');
  else ogCoreMissing.push('og:image');

  const ogExtras: string[] = [];
  if (og?.url) ogExtras.push('og:url');
  if (og?.type) ogExtras.push('og:type');

  const ogStatus: SeoCheckStatus =
    ogCorePresent.length === 3
      ? 'PASSED'
      : ogCorePresent.length >= 1
        ? 'WARNING'
        : 'FAILED';

  checks.push({
    id: 'social.open_graph',
    name: 'Open Graph Metadata',
    category: 'social_metadata',
    status: ogStatus,
    severity: ogStatus === 'PASSED' ? 'INFO' : ogStatus === 'WARNING' ? 'LOW' : 'MEDIUM',
    measuredValue: `${ogCorePresent.length}/3 core OG tags`,
    expectedRule: 'Include og:title, og:description, and og:image (plus og:url and og:type)',
    evidence: `Present: ${[...ogCorePresent, ...ogExtras].join(', ') || 'none'}. Missing core: ${ogCoreMissing.join(', ') || 'none'}.`,
    explanation:
      ogStatus === 'PASSED'
        ? 'Open Graph tags ensure rich, branded previews when shared on LinkedIn, Facebook, Slack, and messaging apps.'
        : 'Incomplete Open Graph tags result in plain or broken link previews on social networks.',
    recommendedFix:
      ogCoreMissing.length === 0
        ? 'No action required.'
        : `Add the missing Open Graph tags (${ogCoreMissing.join(', ')}) to the document <head>.`,
    source: domSource,
    weight: 2,
  });

  // 2. Twitter / X Card
  const tw = snapshot.twitterCard;
  const twPresent: string[] = [];
  if (tw?.card) twPresent.push(`twitter:card=${tw.card}`);
  if (tw?.title) twPresent.push('twitter:title');
  if (tw?.description) twPresent.push('twitter:description');
  if (tw?.image) twPresent.push('twitter:image');

  // Note: X/Twitter falls back to og:title/og:description/og:image when twitter:card is declared
  const hasEffectiveTwPreview =
    Boolean(tw?.card) && (twPresent.length >= 2 || ogCorePresent.length >= 2);
  const twStatus: SeoCheckStatus = hasEffectiveTwPreview
    ? 'PASSED'
    : twPresent.length >= 1
      ? 'WARNING'
      : 'FAILED';

  checks.push({
    id: 'social.twitter_card',
    name: 'Twitter / X Card Metadata',
    category: 'social_metadata',
    status: twStatus,
    severity: twStatus === 'PASSED' ? 'INFO' : 'LOW',
    measuredValue: tw?.card ? `Card: ${tw.card}` : 'Missing',
    expectedRule: 'Declare twitter:card (e.g., summary_large_image) with title, description, and image',
    evidence:
      twPresent.length > 0
        ? `Detected tags: ${twPresent.join(', ')}.`
        : 'No twitter:card / twitter:* meta tags were detected.',
    explanation:
      twStatus === 'PASSED'
        ? 'Twitter/X Card markup ensures high-visibility rich card previews when links are shared.'
        : 'Without twitter:card metadata, X/Twitter renders minimal plain-link previews.',
    recommendedFix:
      twStatus === 'PASSED'
        ? 'No action required.'
        : 'Add <meta name="twitter:card" content="summary_large_image" /> along with title, description, and image tags.',
    source: domSource,
    weight: 1.5,
  });

  return checks;
}

// ============================================================================
// J. STRUCTURED DATA
// ============================================================================

function runStructuredDataChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  const { snapshot } = input;
  const domSource = getDomSource(snapshot);
  const sd = snapshot.structuredData;
  const checks: SeoAuditCheck[] = [];

  const hasAny =
    snapshot.hasStructuredData ||
    Boolean(sd && (sd.hasJsonLd || sd.hasMicrodata || sd.hasRdfa));
  const schemaTypes = sd?.schemaTypes ?? [];
  const validJsonLd = sd?.validJsonLdCount ?? 0;
  const invalidJsonLd = sd?.invalidJsonLdCount ?? 0;
  const totalJsonLd = sd?.jsonLdBlockCount ?? 0;

  // 1. Structured Data Presence
  const formats: string[] = [];
  if (sd?.hasJsonLd) formats.push(`JSON-LD (${totalJsonLd})`);
  if (sd?.hasMicrodata) formats.push('Microdata');
  if (sd?.hasRdfa) formats.push('RDFa');

  checks.push({
    id: 'schema.presence',
    name: 'Structured Data Markup (Schema.org)',
    category: 'structured_data',
    status: hasAny ? 'PASSED' : 'WARNING',
    severity: hasAny ? 'INFO' : 'MEDIUM',
    measuredValue: hasAny
      ? `${formats.join(', ') || 'Detected'}${schemaTypes.length > 0 ? ` · ${schemaTypes.slice(0, 4).join(', ')}` : ''}`
      : 'None detected',
    expectedRule: 'Schema.org structured data (prefer JSON-LD) describing Organization, WebSite, Product, or Article',
    evidence: hasAny
      ? `Detected ${formats.join(' + ') || 'structured data'}${schemaTypes.length > 0 ? ` with @type: ${schemaTypes.join(', ')}` : ''}.`
      : 'No JSON-LD (<script type="application/ld+json">), Microdata (itemscope), or RDFa (vocab/typeof) markup found.',
    explanation: hasAny
      ? 'Structured data helps search engines understand brand entities and unlocks rich result eligibility.'
      : 'Adding Schema.org JSON-LD clarifies business identity, offerings, and eligibility for rich search snippets.',
    recommendedFix: hasAny
      ? 'No action required; validate schema changes in Google Rich Results Test.'
      : 'Add a JSON-LD <script type="application/ld+json"> block with Organization and WebSite schema.',
    source: domSource,
    weight: 2,
  });

  // 2. JSON-LD Syntax Validity
  if (totalJsonLd === 0) {
    checks.push({
      id: 'schema.jsonld_valid',
      name: 'JSON-LD Syntax Validation',
      category: 'structured_data',
      status: 'NOT_TESTED',
      severity: 'INFO',
      measuredValue: '0 JSON-LD blocks',
      expectedRule: 'All JSON-LD blocks must parse cleanly as valid JSON objects/arrays',
      evidence: 'No <script type="application/ld+json"> blocks were present to parse.',
      explanation: 'JSON-LD syntax validation runs whenever JSON-LD script blocks are present.',
      recommendedFix: 'Add valid JSON-LD markup when implementing structured data.',
      source: domSource,
      weight: 2,
    });
  } else if (invalidJsonLd > 0) {
    checks.push({
      id: 'schema.jsonld_valid',
      name: 'JSON-LD Syntax Validation',
      category: 'structured_data',
      status: 'FAILED',
      severity: 'HIGH',
      measuredValue: `${invalidJsonLd} invalid of ${totalJsonLd} block(s)`,
      expectedRule: '100% of JSON-LD script blocks must be valid JSON',
      evidence: `Parsed ${validJsonLd} valid and ${invalidJsonLd} invalid JSON-LD block(s): ${(sd?.jsonLdErrors ?? []).slice(0, 2).join('; ')}.`,
      explanation:
        'Malformed JSON-LD is ignored completely by search engines, preventing rich results from appearing.',
      recommendedFix:
        'Fix JSON syntax errors (trailing commas, unescaped quotes, or broken template variables) in your ld+json scripts.',
      source: domSource,
      weight: 2,
    });
  } else {
    checks.push({
      id: 'schema.jsonld_valid',
      name: 'JSON-LD Syntax Validation',
      category: 'structured_data',
      status: 'PASSED',
      severity: 'INFO',
      measuredValue: `${validJsonLd}/${totalJsonLd} valid`,
      expectedRule: '100% of JSON-LD script blocks parse as valid JSON',
      evidence: `All ${validJsonLd} JSON-LD block(s) parsed cleanly${schemaTypes.length > 0 ? ` (types: ${schemaTypes.slice(0, 5).join(', ')})` : ''}.`,
      explanation: 'All JSON-LD structured data blocks are syntactically valid and machine-readable.',
      recommendedFix: 'No action required.',
      source: domSource,
      weight: 2,
    });
  }

  return checks;
}

/**
 * Executes all 10 modular SEO audit categories deterministically from real measured inputs.
 * Zero domain-specific hardcoding and zero fabricated values.
 */
export function runAllSeoChecks(input: SeoCheckEngineInput): SeoAuditCheck[] {
  return [
    ...runOnPageChecks(input),
    ...runContentChecks(input),
    ...runTechnicalSeoChecks(input),
    ...runPerformanceChecks(input),
    ...runImageChecks(input),
    ...runLinkChecks(input),
    ...runMobileUsabilityChecks(input),
    ...runSecurityChecks(input),
    ...runSocialMetadataChecks(input),
    ...runStructuredDataChecks(input),
  ];
}
