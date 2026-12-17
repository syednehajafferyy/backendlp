import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';
import * as cheerio from 'cheerio';
import { ApiError } from './ApiError';
import {
  defaultDnsLookup,
  resolveAndValidateHost,
  type DnsLookupFn,
  type ValidatedResolvedHost,
} from './ssrf';

export const DEFAULT_CONTENT_TIMEOUT_MS = 8_000;
export const MAX_CONTENT_REDIRECTS = 3;
export const MAX_HTML_BYTES = 524_288; // 512 KB compressed / wire ceiling
export const MAX_DECOMPRESSED_BYTES = 2_097_152; // 2 MB decompressed HTML zip-bomb ceiling
export const MAX_TEXT_EXCERPT_CHARS = 4_000;
export const MIN_SUFFICIENT_TEXT_CHARS = 80;
export const MIN_SUFFICIENT_WORDS = 12;

const REDIRECT_STATUS_CODES = new Set<number>([301, 302, 303, 307, 308]);

export type ExtractionQualityStatus =
  | 'COMPLETE_HTML'
  | 'RENDERED_DOM'
  | 'PARTIAL_HTML'
  | 'JS_RENDERED_SHELL'
  | 'BOT_BLOCKED'
  | 'DECODE_FAILED'
  | 'NON_HTML'
  | 'UNREACHABLE';

export type ExtractionSource = 'HTTP_STATIC' | 'BROWSER_RENDERED';

export interface OpenGraphMetadata {
  readonly title: string | null;
  readonly description: string | null;
  readonly image: string | null;
  readonly url: string | null;
  readonly type: string | null;
}

export interface TwitterCardMetadata {
  readonly card: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly image: string | null;
}

export interface StructuredDataSummary {
  readonly hasJsonLd: boolean;
  readonly hasMicrodata: boolean;
  readonly hasRdfa: boolean;
  readonly jsonLdBlockCount: number;
  readonly validJsonLdCount: number;
  readonly invalidJsonLdCount: number;
  readonly jsonLdErrors: ReadonlyArray<string>;
  readonly schemaTypes: ReadonlyArray<string>;
}

export interface ContentReadabilitySignals {
  readonly sentenceCount: number;
  readonly avgWordsPerSentence: number | null;
  readonly fleschReadingEase: number | null;
}

export interface LinkCandidate {
  readonly url: string;
  readonly linkType: 'internal' | 'external';
}

export interface WebsiteContentSummary {
  readonly finalUrl: string;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly bytesRead: number;
  readonly title: string | null;
  readonly metaDescription: string | null;
  readonly lang: string | null;
  readonly h1Count: number;
  readonly h2Count: number;
  readonly h3Count: number;
  readonly h4Count?: number;
  readonly h5Count?: number;
  readonly h6Count?: number;
  readonly wordCount: number;
  readonly staticWordCount?: number;
  readonly renderedWordCount?: number | null;
  readonly mainContentWordCount?: number | null;
  readonly linkCount: number;
  readonly internalLinkCount: number;
  readonly externalLinkCount: number;
  readonly nofollowLinkCount?: number;
  readonly sponsoredLinkCount?: number;
  readonly ugcLinkCount?: number;
  readonly emptyOrInvalidLinkCount?: number;
  readonly imageCount: number;
  readonly imagesMissingAlt: number;
  readonly imagesEmptyAlt?: number;
  readonly imagesDescriptiveAlt?: number;
  readonly imagesWithDimensions?: number;
  readonly modernImageFormatCount?: number;
  readonly legacyImageFormatCount?: number;
  readonly formCount: number;
  readonly hasContactForm: boolean;
  readonly hasMailtoLink: boolean;
  readonly hasTelLink: boolean;
  readonly hasViewportMeta: boolean;
  readonly viewportContent?: string | null;
  readonly viewportBlocksZoom?: boolean;
  readonly hasCanonicalLink: boolean;
  readonly canonicalUrl?: string | null;
  readonly metaRobots?: string | null;
  readonly isNoindex?: boolean;
  readonly isNofollow?: boolean;
  readonly hasStructuredData: boolean;
  readonly structuredData?: StructuredDataSummary;
  readonly openGraph?: OpenGraphMetadata;
  readonly twitterCard?: TwitterCardMetadata;
  readonly duplicateHeadings?: ReadonlyArray<string>;
  readonly headingHierarchyIssues?: ReadonlyArray<string>;
  readonly duplicateParagraphCount?: number;
  readonly readability?: ContentReadabilitySignals;
  readonly sufficientContent: boolean;
  readonly insufficientReason: string | null;
  readonly fetchError: string | null;
  readonly charset?: string | null;
  readonly contentEncoding?: string | null;
  readonly decompressedBytes?: number;
  readonly truncated?: boolean;
  readonly decodedOk?: boolean;
  readonly htmlDetected?: boolean;
  readonly botBlocked?: boolean;
  readonly jsRenderedShell?: boolean;
  readonly domInspectable?: boolean;
  readonly extractionQuality?: ExtractionQualityStatus;
  readonly extractionSource?: ExtractionSource;
  readonly browserFallbackAttempted?: boolean;
  readonly browserFallbackUsed?: boolean;
  readonly browserProvider?: string | null;
  readonly extractionWarnings?: ReadonlyArray<string>;
  readonly uninspectableElements?: ReadonlyArray<string>;
  readonly extractedAt?: string;
}

export interface WebsiteContentSnapshot extends WebsiteContentSummary {
  readonly h1Headings: ReadonlyArray<string>;
  readonly h2Headings: ReadonlyArray<string>;
  readonly h3Headings: ReadonlyArray<string>;
  readonly h4Headings?: ReadonlyArray<string>;
  readonly h5Headings?: ReadonlyArray<string>;
  readonly h6Headings?: ReadonlyArray<string>;
  readonly sampleLinks: ReadonlyArray<string>;
  readonly sampledLinkCandidates?: ReadonlyArray<LinkCandidate>;
  readonly textExcerpt: string;
  readonly scriptCount?: number;
  readonly externalScriptCount?: number;
  readonly moduleScriptCount?: number;
}

export interface SingleContentHopResult {
  readonly statusCode: number;
  readonly locationHeader: string | null;
  readonly contentType: string | null;
  readonly body: string;
  readonly bytesRead: number;
  readonly charset?: string | null;
  readonly contentEncoding?: string | null;
  readonly decompressedBytes?: number;
  readonly truncated?: boolean;
  readonly decodedOk?: boolean;
  readonly decodeError?: string | null;
}

export interface FetchWebsiteSnapshotOptions {
  readonly protocol?: 'https' | 'http';
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxBytes?: number;
  readonly maxDecompressedBytes?: number;
  readonly dnsLookup?: DnsLookupFn;
  readonly singleContentHopImpl?: (
    target: ValidatedResolvedHost,
    timeoutMs: number,
    maxBytes: number,
    maxDecompressedBytes?: number,
  ) => Promise<SingleContentHopResult>;
}

function createPinnedLookup(resolvedIp: string, family: 4 | 6): LookupFunction {
  return (
    _hostname: string,
    options: unknown,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ): void => {
    const wantsAll =
      typeof options === 'object' &&
      options !== null &&
      'all' in options &&
      options.all === true;

    if (wantsAll) {
      callback(null, [{ address: resolvedIp, family }]);
      return;
    }
    callback(null, resolvedIp, family);
  };
}

function normalizeWhitespace(input: string): string {
  return input.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
}

export function extractCharsetFromContentType(
  rawContentType: string | null | undefined,
): string | null {
  if (!rawContentType) return null;
  const match = /\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i.exec(rawContentType);
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim().toLowerCase();
  return raw.length > 0 ? raw : null;
}

function sniffCharsetFromHtmlPrefix(buffer: Buffer): string | null {
  if (buffer.length >= 2) {
    if (buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf-16le';
    if (buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf-16be';
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return 'utf-8';
  }

  const prefix = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1');
  const directMeta = /<meta\b[^>]*\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`/;]+))/i.exec(
    prefix,
  );
  const directValue = (directMeta?.[1] ?? directMeta?.[2] ?? directMeta?.[3] ?? '')
    .trim()
    .toLowerCase();
  if (directValue.length > 0) {
    return directValue;
  }

  const httpEquivMeta = /<meta\b[^>]*\bcontent\s*=\s*["'][^"']*\bcharset\s*=\s*([^\s;"']+)/i.exec(
    prefix,
  );
  const httpEquivValue = (httpEquivMeta?.[1] ?? '').trim().toLowerCase();
  return httpEquivValue.length > 0 ? httpEquivValue : null;
}

export function decodeHtmlBuffer(
  buffer: Buffer,
  headerCharset: string | null = null,
): { readonly text: string; readonly charset: string } {
  const candidate = (headerCharset ?? sniffCharsetFromHtmlPrefix(buffer) ?? 'utf-8')
    .trim()
    .toLowerCase();
  const normalizedLabel =
    candidate === 'utf8'
      ? 'utf-8'
      : candidate === 'latin1' || candidate === 'latin-1'
        ? 'windows-1252'
        : candidate;

  try {
    const decoder = new TextDecoder(normalizedLabel, { fatal: false });
    return {
      text: decoder.decode(buffer),
      charset: decoder.encoding || normalizedLabel,
    };
  } catch {
    const fallbackDecoder = new TextDecoder('utf-8', { fatal: false });
    return {
      text: fallbackDecoder.decode(buffer),
      charset: 'utf-8',
    };
  }
}

function isGzipMagicBuffer(buffer: Buffer): boolean {
  return buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

/**
 * Pure helper to decompress a raw response buffer with strict output ceiling
 * and NO silent fallback to UTF-8 binary gibberish when decompression fails.
 */
export function decodeResponseBuffer(
  rawBuffer: Buffer,
  encodingHeader: string | undefined,
  headerCharset: string | null = null,
  maxDecompressedBytes: number = MAX_DECOMPRESSED_BYTES,
): {
  readonly text: string;
  readonly charset: string | null;
  readonly decompressedBytes: number;
  readonly decodedOk: boolean;
  readonly decodeError: string | null;
} {
  const rawEncoding = (encodingHeader ?? '').trim().toLowerCase();
  const encoding = rawEncoding.split(',')[0]?.trim() ?? '';

  if (encoding === '' || encoding === 'identity') {
    if (isGzipMagicBuffer(rawBuffer)) {
      try {
        const inflated = zlib.gunzipSync(rawBuffer, { maxOutputLength: maxDecompressedBytes });
        const decoded = decodeHtmlBuffer(inflated, headerCharset);
        return {
          text: decoded.text,
          charset: decoded.charset,
          decompressedBytes: inflated.length,
          decodedOk: true,
          decodeError: null,
        };
      } catch (err: unknown) {
        return {
          text: '',
          charset: null,
          decompressedBytes: 0,
          decodedOk: false,
          decodeError: `Received compressed gzip payload without valid decompression: ${
            err instanceof Error ? err.message : 'decompression failed'
          }`,
        };
      }
    }

    const decoded = decodeHtmlBuffer(rawBuffer, headerCharset);
    return {
      text: decoded.text,
      charset: decoded.charset,
      decompressedBytes: rawBuffer.length,
      decodedOk: true,
      decodeError: null,
    };
  }

  try {
    let decompressed: Buffer;
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      decompressed = zlib.gunzipSync(rawBuffer, { maxOutputLength: maxDecompressedBytes });
    } else if (encoding === 'deflate') {
      try {
        decompressed = zlib.inflateSync(rawBuffer, { maxOutputLength: maxDecompressedBytes });
      } catch {
        decompressed = zlib.inflateRawSync(rawBuffer, { maxOutputLength: maxDecompressedBytes });
      }
    } else if (encoding === 'br') {
      decompressed = zlib.brotliDecompressSync(rawBuffer, {
        maxOutputLength: maxDecompressedBytes,
      });
    } else {
      return {
        text: '',
        charset: null,
        decompressedBytes: 0,
        decodedOk: false,
        decodeError: `Unsupported HTTP Content-Encoding "${encoding}" cannot be decoded safely`,
      };
    }

    const decoded = decodeHtmlBuffer(decompressed, headerCharset);
    return {
      text: decoded.text,
      charset: decoded.charset,
      decompressedBytes: decompressed.length,
      decodedOk: true,
      decodeError: null,
    };
  } catch (err: unknown) {
    return {
      text: '',
      charset: null,
      decompressedBytes: 0,
      decodedOk: false,
      decodeError: `Failed to decompress "${encoding}" HTTP response: ${
        err instanceof Error ? err.message : 'invalid compressed stream'
      }`,
    };
  }
}

function looksLikeBinaryOrCorruptText(text: string): {
  readonly corrupt: boolean;
  readonly reason: string | null;
} {
  if (text.length === 0) {
    return { corrupt: false, reason: null };
  }

  if (text.startsWith('\u001f\uFFFD') || text.startsWith('\u001f\x8b')) {
    return {
      corrupt: true,
      reason: 'Response body contains raw compressed gzip binary data instead of decoded HTML.',
    };
  }

  const sample = text.slice(0, 8192);
  let nulCount = 0;
  let controlCount = 0;
  let replacementCount = 0;

  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    if (code === 0) {
      nulCount += 1;
    } else if (code === 0xfffd) {
      replacementCount += 1;
    } else if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      controlCount += 1;
    }
  }

  if (nulCount > 0) {
    return {
      corrupt: true,
      reason: 'Response body contains binary NUL bytes rather than valid text/HTML.',
    };
  }

  const controlRatio = controlCount / sample.length;
  if (controlCount >= 8 && controlRatio > 0.01) {
    return {
      corrupt: true,
      reason: 'Response body contains excessive non-printable binary control characters.',
    };
  }

  const replacementRatio = replacementCount / sample.length;
  if (replacementCount >= 16 && replacementRatio > 0.02) {
    return {
      corrupt: true,
      reason:
        'Response body contains excessive Unicode replacement characters indicating failed decompression or character decoding.',
    };
  }

  return { corrupt: false, reason: null };
}

function hasRecognizableHtmlMarkup(html: string): boolean {
  return /<(?:!doctype\s+html|html|head|body|title|meta|main|section|article|div|p|h[1-6]|a|form|img)\b/i.test(
    html,
  );
}

function isReadableContentType(contentType: string | null, body: string): boolean {
  if (!contentType) {
    return hasRecognizableHtmlMarkup(body);
  }
  const normalized = contentType.toLowerCase();
  return (
    normalized.includes('text/html') ||
    normalized.includes('application/xhtml+xml') ||
    normalized.includes('text/plain')
  );
}

function isInlineHiddenStyle(styleAttr: string | undefined): boolean {
  if (!styleAttr) return false;
  return /\bdisplay\s*:\s*none\b|\bvisibility\s*:\s*hidden\b/i.test(styleAttr);
}

function detectBotChallengePage(params: {
  readonly title: string | null;
  readonly html: string;
  readonly visibleText: string;
  readonly wordCount: number;
}): string | null {
  if (params.wordCount > 220) {
    return null;
  }

  const lowerTitle = (params.title ?? '').toLowerCase();
  const lowerText = params.visibleText.toLowerCase();
  const lowerHtml = params.html.slice(0, 32_768).toLowerCase();

  if (
    lowerTitle.includes('just a moment') ||
    lowerTitle.includes('attention required! | cloudflare') ||
    lowerHtml.includes('/cdn-cgi/challenge-platform') ||
    lowerHtml.includes('cf-browser-verification') ||
    lowerText.includes('checking your browser before accessing') ||
    lowerText.includes('enable javascript and cookies to continue')
  ) {
    return 'Target website returned a Cloudflare or browser-verification challenge interstitial rather than the live page.';
  }

  if (
    lowerTitle.includes('access denied') ||
    lowerTitle.includes('pardon our interruption') ||
    lowerText.includes('pardon our interruption') ||
    lowerText.includes('verify you are human') ||
    lowerText.includes('are you a robot') ||
    lowerText.includes('please complete the security check') ||
    lowerHtml.includes('px-captcha') ||
    lowerHtml.includes('geo.captcha-delivery.com')
  ) {
    return 'Target website returned an anti-bot or CAPTCHA challenge page rather than the live page.';
  }

  return null;
}

function detectJsRenderedShell(params: {
  readonly $: cheerio.CheerioAPI;
  readonly scriptCount: number;
  readonly externalScriptCount: number;
  readonly moduleScriptCount: number;
  readonly wordCount: number;
  readonly textExcerptLength: number;
}): boolean {
  if (
    params.wordCount >= MIN_SUFFICIENT_WORDS &&
    params.textExcerptLength >= MIN_SUFFICIENT_TEXT_CHARS
  ) {
    return false;
  }

  const { $ } = params;
  const hasKnownSpaRoot =
    $(
      '#root, #app, #__next, #__nuxt, #__pws_root__, [data-reactroot], [data-reactcontainer], [ng-version], [data-v-app], app-root',
    ).length > 0;

  // Empty single-element body container paired with a script tag (e.g. <div id="main"></div> + <script type="module">)
  const bodyChildren = $('body').children().not('script, style, noscript, link');
  const hasEmptyMountContainer =
    bodyChildren.length > 0 &&
    bodyChildren.length <= 3 &&
    normalizeWhitespace(bodyChildren.text()).length === 0 &&
    params.scriptCount >= 1;

  return (
    hasKnownSpaRoot ||
    hasEmptyMountContainer ||
    params.moduleScriptCount >= 1 ||
    params.externalScriptCount >= 1 ||
    params.scriptCount >= 2
  );
}

/**
 * Domain-independent predicate determining whether Stage 2 browser rendering
 * should be attempted after Stage 1 static HTTP extraction.
 */
export function shouldAttemptBrowserFallback(snapshot: WebsiteContentSnapshot): boolean {
  if (
    snapshot.fetchError !== null ||
    snapshot.httpStatus === null ||
    snapshot.httpStatus < 200 ||
    snapshot.httpStatus >= 400 ||
    snapshot.decodedOk === false ||
    snapshot.htmlDetected === false ||
    snapshot.botBlocked === true
  ) {
    return false;
  }

  if (snapshot.jsRenderedShell === true || snapshot.domInspectable === false) {
    return true;
  }

  const hasActiveScripts =
    (snapshot.externalScriptCount ?? 0) > 0 ||
    (snapshot.moduleScriptCount ?? 0) > 0 ||
    (snapshot.scriptCount ?? 0) >= 2;

  // Trigger browser fallback for under-rendered / JS-enhanced pages whose static HTML
  // has sparse copy and zero structural headings/links despite loading active scripts.
  if (
    hasActiveScripts &&
    snapshot.wordCount < 60 &&
    snapshot.h1Count === 0 &&
    snapshot.h2Count === 0 &&
    snapshot.linkCount === 0
  ) {
    return true;
  }

  return false;
}

function buildEmptySnapshot(params: {
  readonly finalUrl: string;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly bytesRead: number;
  readonly charset: string | null;
  readonly contentEncoding: string | null;
  readonly decompressedBytes: number;
  readonly truncated: boolean;
  readonly decodedOk: boolean;
  readonly htmlDetected: boolean;
  readonly botBlocked: boolean;
  readonly extractionQuality: ExtractionQualityStatus;
  readonly extractionSource: ExtractionSource;
  readonly insufficientReason: string;
  readonly fetchError: string | null;
  readonly warnings?: ReadonlyArray<string>;
}): WebsiteContentSnapshot {
  const warnings = params.warnings ?? [params.insufficientReason];
  return {
    finalUrl: params.finalUrl,
    httpStatus: params.httpStatus,
    contentType: params.contentType,
    bytesRead: params.bytesRead,
    title: null,
    metaDescription: null,
    lang: null,
    h1Count: 0,
    h2Count: 0,
    h3Count: 0,
    h4Count: 0,
    h5Count: 0,
    h6Count: 0,
    h1Headings: [],
    h2Headings: [],
    h3Headings: [],
    h4Headings: [],
    h5Headings: [],
    h6Headings: [],
    sampleLinks: [],
    textExcerpt: '',
    wordCount: 0,
    linkCount: 0,
    internalLinkCount: 0,
    externalLinkCount: 0,
    imageCount: 0,
    imagesMissingAlt: 0,
    formCount: 0,
    hasContactForm: false,
    hasMailtoLink: false,
    hasTelLink: false,
    hasViewportMeta: false,
    hasCanonicalLink: false,
    hasStructuredData: false,
    sufficientContent: false,
    insufficientReason: params.insufficientReason,
    fetchError: params.fetchError,
    charset: params.charset,
    contentEncoding: params.contentEncoding,
    decompressedBytes: params.decompressedBytes,
    truncated: params.truncated,
    decodedOk: params.decodedOk,
    htmlDetected: params.htmlDetected,
    botBlocked: params.botBlocked,
    jsRenderedShell: false,
    domInspectable: false,
    extractionQuality: params.extractionQuality,
    extractionSource: params.extractionSource,
    extractionWarnings: warnings,
    uninspectableElements: [
      'page metadata and title',
      'H1-H6 headings',
      'internal and external links',
      'images and alt attributes',
      'forms and contact pathways',
      'visible body copy',
    ],
    scriptCount: 0,
    externalScriptCount: 0,
    moduleScriptCount: 0,
  };
}

/**
 * Pure deterministic WHATWG HTML5 DOM signal extractor powered by cheerio/parse5.
 * Validates decoding, HTML structure, bot-protection challenges, and SPA shells
 * across arbitrary HTML structures (including malformed markup) without executing scripts.
 */
export function extractWebsiteContentSignals(params: {
  readonly finalUrl: string;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly bytesRead: number;
  readonly html: string;
  readonly fetchError?: string | null;
  readonly charset?: string | null;
  readonly contentEncoding?: string | null;
  readonly decompressedBytes?: number;
  readonly truncated?: boolean;
  readonly decodedOk?: boolean;
  readonly decodeError?: string | null;
  readonly extractionSource?: ExtractionSource;
}): WebsiteContentSnapshot {
  const fetchError = params.fetchError ?? null;
  const html = params.html;
  const charset = params.charset ?? extractCharsetFromContentType(params.contentType);
  const contentEncoding = params.contentEncoding ?? null;
  const decompressedBytes = params.decompressedBytes ?? Buffer.byteLength(html, 'utf8');
  const truncated = params.truncated ?? false;
  const extractionSource: ExtractionSource = params.extractionSource ?? 'HTTP_STATIC';

  if (fetchError || params.httpStatus === null) {
    return buildEmptySnapshot({
      finalUrl: params.finalUrl,
      httpStatus: params.httpStatus,
      contentType: params.contentType,
      bytesRead: params.bytesRead,
      charset,
      contentEncoding,
      decompressedBytes,
      truncated,
      decodedOk: false,
      htmlDetected: false,
      botBlocked: false,
      extractionQuality: 'UNREACHABLE',
      extractionSource,
      insufficientReason: fetchError ?? 'Unable to retrieve website HTML content',
      fetchError,
    });
  }

  if (params.decodedOk === false || params.decodeError) {
    return buildEmptySnapshot({
      finalUrl: params.finalUrl,
      httpStatus: params.httpStatus,
      contentType: params.contentType,
      bytesRead: params.bytesRead,
      charset,
      contentEncoding,
      decompressedBytes,
      truncated,
      decodedOk: false,
      htmlDetected: false,
      botBlocked: false,
      extractionQuality: 'DECODE_FAILED',
      extractionSource,
      insufficientReason:
        params.decodeError ??
        'Failed to decompress or decode HTTP response body into readable HTML.',
      fetchError: null,
    });
  }

  if (params.httpStatus < 200 || params.httpStatus >= 400) {
    return buildEmptySnapshot({
      finalUrl: params.finalUrl,
      httpStatus: params.httpStatus,
      contentType: params.contentType,
      bytesRead: params.bytesRead,
      charset,
      contentEncoding,
      decompressedBytes,
      truncated,
      decodedOk: true,
      htmlDetected: false,
      botBlocked: params.httpStatus === 403 || params.httpStatus === 429,
      extractionQuality:
        params.httpStatus === 403 || params.httpStatus === 429 ? 'BOT_BLOCKED' : 'UNREACHABLE',
      extractionSource,
      insufficientReason: `Target website returned HTTP ${params.httpStatus}; insufficient live content for AI analysis`,
      fetchError: null,
    });
  }

  if (!isReadableContentType(params.contentType, html)) {
    return buildEmptySnapshot({
      finalUrl: params.finalUrl,
      httpStatus: params.httpStatus,
      contentType: params.contentType,
      bytesRead: params.bytesRead,
      charset,
      contentEncoding,
      decompressedBytes,
      truncated,
      decodedOk: true,
      htmlDetected: false,
      botBlocked: false,
      extractionQuality: 'NON_HTML',
      extractionSource,
      insufficientReason: `Unsupported content type (${params.contentType ?? 'unknown'}) for AI content analysis`,
      fetchError: null,
    });
  }

  const binaryCheck = looksLikeBinaryOrCorruptText(html);
  if (binaryCheck.corrupt) {
    return buildEmptySnapshot({
      finalUrl: params.finalUrl,
      httpStatus: params.httpStatus,
      contentType: params.contentType,
      bytesRead: params.bytesRead,
      charset,
      contentEncoding,
      decompressedBytes,
      truncated,
      decodedOk: false,
      htmlDetected: false,
      botBlocked: false,
      extractionQuality: 'DECODE_FAILED',
      extractionSource,
      insufficientReason:
        binaryCheck.reason ?? 'Response body could not be decoded as valid HTML text.',
      fetchError: null,
    });
  }

  const isPlainTextContentType = (params.contentType ?? '').toLowerCase().includes('text/plain');
  const htmlDetected = hasRecognizableHtmlMarkup(html);
  if (!htmlDetected && !isPlainTextContentType) {
    return buildEmptySnapshot({
      finalUrl: params.finalUrl,
      httpStatus: params.httpStatus,
      contentType: params.contentType,
      bytesRead: params.bytesRead,
      charset,
      contentEncoding,
      decompressedBytes,
      truncated,
      decodedOk: true,
      htmlDetected: false,
      botBlocked: false,
      extractionQuality: 'NON_HTML',
      extractionSource,
      insufficientReason:
        'Response did not contain recognizable HTML markup suitable for DOM inspection.',
      fetchError: null,
    });
  }

  // Parse using spec-compliant WHATWG HTML5 parser (cheerio/parse5)
  const $ = cheerio.load(html);

function estimateSyllables(word: string): number {
  const cleaned = word.toLowerCase().replace(/[^a-z]/g, '');
  if (cleaned.length <= 3) return 1;
  const trimmed = cleaned.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const groups = trimmed.match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

function computeReadabilitySignals(
  visibleText: string,
  words: ReadonlyArray<string>,
): ContentReadabilitySignals {
  const sentences = visibleText
    .split(/[.!?]+(?:\s+|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 3);
  const sentenceCount = Math.max(words.length > 0 ? 1 : 0, sentences.length);
  if (words.length < 30 || sentenceCount === 0) {
    return {
      sentenceCount,
      avgWordsPerSentence: sentenceCount > 0 ? Number((words.length / sentenceCount).toFixed(1)) : null,
      fleschReadingEase: null,
    };
  }

  let totalSyllables = 0;
  for (const w of words) {
    totalSyllables += estimateSyllables(w);
  }
  const avgWordsPerSentence = words.length / sentenceCount;
  const avgSyllablesPerWord = totalSyllables / words.length;
  const rawFlesch = 206.835 - 1.015 * avgWordsPerSentence - 84.6 * avgSyllablesPerWord;
  const fleschReadingEase = Math.max(0, Math.min(100, Math.round(rawFlesch)));

  return {
    sentenceCount,
    avgWordsPerSentence: Number(avgWordsPerSentence.toFixed(1)),
    fleschReadingEase,
  };
}

function collectJsonLdSchemaTypes(node: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectJsonLdSchemaTypes(item, out, depth + 1);
    }
    return;
  }
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    const rawType = rec['@type'];
    if (typeof rawType === 'string' && rawType.trim().length > 0) {
      out.add(rawType.trim().slice(0, 80));
    } else if (Array.isArray(rawType)) {
      for (const entry of rawType) {
        if (typeof entry === 'string' && entry.trim().length > 0) {
          out.add(entry.trim().slice(0, 80));
        }
      }
    }
    if (Array.isArray(rec['@graph'])) {
      collectJsonLdSchemaTypes(rec['@graph'], out, depth + 1);
    }
  }
}

function classifyImageFormat(urlCandidate: string): 'modern' | 'legacy' | 'other' {
  const clean = urlCandidate.split('?')[0]?.split('#')[0]?.trim().toLowerCase() ?? '';
  if (clean.endsWith('.webp') || clean.endsWith('.avif')) {
    return 'modern';
  }
  if (
    clean.endsWith('.jpg') ||
    clean.endsWith('.jpeg') ||
    clean.endsWith('.png') ||
    clean.endsWith('.gif') ||
    clean.endsWith('.bmp')
  ) {
    return 'legacy';
  }
  return 'other';
}

function extractHeadingHierarchyAndDuplicates(
  $clean: cheerio.CheerioAPI,
): {
  readonly duplicateHeadings: string[];
  readonly headingHierarchyIssues: string[];
} {
  const seenHeadingText = new Map<string, { readonly raw: string; count: number }>();
  const levelsInOrder: number[] = [];

  $clean('h1, h2, h3, h4, h5, h6').each((_idx, el) => {
    const tagName = (el.tagName ?? '').toLowerCase();
    const level = Number.parseInt(tagName.slice(1), 10);
    if (Number.isFinite(level) && level >= 1 && level <= 6) {
      levelsInOrder.push(level);
    }
    const text = normalizeWhitespace($clean(el).text());
    if (text.length >= 3) {
      const key = text.toLowerCase();
      const prev = seenHeadingText.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        seenHeadingText.set(key, { raw: text.slice(0, 120), count: 1 });
      }
    }
  });

  const duplicateHeadings: string[] = [];
  for (const entry of seenHeadingText.values()) {
    if (entry.count > 1 && duplicateHeadings.length < 10) {
      duplicateHeadings.push(`${entry.raw} (x${entry.count})`);
    }
  }

  const hierarchyIssues: string[] = [];
  let prevLevel = 0;
  for (const level of levelsInOrder) {
    if (prevLevel > 0 && level > prevLevel + 1) {
      const issue = `Heading level jumped from H${prevLevel} directly to H${level}`;
      if (!hierarchyIssues.includes(issue) && hierarchyIssues.length < 6) {
        hierarchyIssues.push(issue);
      }
    }
    prevLevel = level;
  }

  return { duplicateHeadings, headingHierarchyIssues: hierarchyIssues };
}

  // Script & JSON-LD structured data telemetry
  let scriptCount = 0;
  let externalScriptCount = 0;
  let moduleScriptCount = 0;
  let jsonLdBlockCount = 0;
  let validJsonLdCount = 0;
  let invalidJsonLdCount = 0;
  const jsonLdErrors: string[] = [];
  const schemaTypeSet = new Set<string>();

  $('script').each((_idx, el) => {
    const typeAttr = ($(el).attr('type') ?? '').trim().toLowerCase();
    if (typeAttr === 'application/ld+json') {
      jsonLdBlockCount += 1;
      const rawJsonText = ($(el).html() ?? '').trim();
      if (rawJsonText.length === 0) {
        invalidJsonLdCount += 1;
        if (jsonLdErrors.length < 4) {
          jsonLdErrors.push('Empty JSON-LD script block');
        }
        return;
      }
      try {
        const parsed: unknown = JSON.parse(rawJsonText);
        validJsonLdCount += 1;
        collectJsonLdSchemaTypes(parsed, schemaTypeSet);
      } catch (err: unknown) {
        invalidJsonLdCount += 1;
        if (jsonLdErrors.length < 4) {
          jsonLdErrors.push(
            err instanceof Error ? `Invalid JSON-LD syntax: ${err.message.slice(0, 120)}` : 'Invalid JSON-LD JSON',
          );
        }
      }
      return;
    }
    if (
      typeAttr !== '' &&
      typeAttr !== 'module' &&
      !typeAttr.includes('javascript') &&
      !typeAttr.includes('ecmascript')
    ) {
      return;
    }
    scriptCount += 1;
    if (typeAttr === 'module') {
      moduleScriptCount += 1;
    }
    if (($(el).attr('src') ?? '').trim().length > 0) {
      externalScriptCount += 1;
    }
  });

  // Microdata & RDFa detection
  const microdataNodes = $('[itemscope][itemtype]');
  const hasMicrodata = microdataNodes.length > 0;
  microdataNodes.each((_idx, el) => {
    const itemType = ($(el).attr('itemtype') ?? '').trim();
    if (itemType) {
      const shortName = itemType.split('/').pop()?.trim() || itemType;
      schemaTypeSet.add(shortName.slice(0, 80));
    }
  });
  const rdfaNodes = $('[typeof][vocab], [typeof][prefix]');
  const hasRdfa = rdfaNodes.length > 0;
  rdfaNodes.each((_idx, el) => {
    const typeofVal = ($(el).attr('typeof') ?? '').trim();
    if (typeofVal) {
      for (const token of typeofVal.split(/\s+/)) {
        if (token.trim().length > 0) {
          schemaTypeSet.add(token.trim().slice(0, 80));
        }
      }
    }
  });

  const hasStructuredData = jsonLdBlockCount > 0 || hasMicrodata || hasRdfa;
  const structuredData: StructuredDataSummary = {
    hasJsonLd: jsonLdBlockCount > 0,
    hasMicrodata,
    hasRdfa,
    jsonLdBlockCount,
    validJsonLdCount,
    invalidJsonLdCount,
    jsonLdErrors,
    schemaTypes: Array.from(schemaTypeSet).slice(0, 15),
  };

  // Document-level <head> metadata (never confuse <svg><title> with document <title>)
  const headTitleRaw = normalizeWhitespace($('head > title').first().text());
  const nonSvgTitleRaw =
    headTitleRaw.length > 0
      ? headTitleRaw
      : normalizeWhitespace(
          $('title')
            .filter((_idx, el) => $(el).closest('svg').length === 0)
            .first()
            .text(),
        );
  const title = nonSvgTitleRaw.length > 0 ? nonSvgTitleRaw.slice(0, 300) : null;

  let metaDescription: string | null = null;
  let hasViewportMeta = false;
  let viewportContent: string | null = null;
  let metaRobots: string | null = null;
  let ogTitle: string | null = null;
  let ogDescription: string | null = null;
  let ogImage: string | null = null;
  let ogUrl: string | null = null;
  let ogType: string | null = null;
  let twitterCardType: string | null = null;
  let twitterTitle: string | null = null;
  let twitterDescription: string | null = null;
  let twitterImage: string | null = null;

  $('meta').each((_idx, el) => {
    const nameAttr = ($(el).attr('name') ?? $(el).attr('property') ?? '').trim().toLowerCase();
    const contentAttr = normalizeWhitespace($(el).attr('content') ?? '');
    if (!contentAttr) return;

    if (nameAttr === 'description' && metaDescription === null) {
      metaDescription = contentAttr.slice(0, 500);
    } else if (nameAttr === 'viewport') {
      hasViewportMeta = true;
      viewportContent = contentAttr.slice(0, 200);
    } else if (nameAttr === 'robots' && metaRobots === null) {
      metaRobots = contentAttr.slice(0, 200);
    } else if (nameAttr === 'og:title' && ogTitle === null) {
      ogTitle = contentAttr.slice(0, 300);
    } else if (nameAttr === 'og:description' && ogDescription === null) {
      ogDescription = contentAttr.slice(0, 500);
    } else if ((nameAttr === 'og:image' || nameAttr === 'og:image:secure_url') && ogImage === null) {
      ogImage = contentAttr.slice(0, 500);
    } else if (nameAttr === 'og:url' && ogUrl === null) {
      ogUrl = contentAttr.slice(0, 500);
    } else if (nameAttr === 'og:type' && ogType === null) {
      ogType = contentAttr.slice(0, 100);
    } else if (nameAttr === 'twitter:card' && twitterCardType === null) {
      twitterCardType = contentAttr.slice(0, 100);
    } else if (nameAttr === 'twitter:title' && twitterTitle === null) {
      twitterTitle = contentAttr.slice(0, 300);
    } else if (nameAttr === 'twitter:description' && twitterDescription === null) {
      twitterDescription = contentAttr.slice(0, 500);
    } else if (nameAttr === 'twitter:image' && twitterImage === null) {
      twitterImage = contentAttr.slice(0, 500);
    }
  });

  const viewportBlocksZoom = viewportContent
    ? /\buser-scalable\s*=\s*(?:no|0)\b|\bmaximum-scale\s*=\s*1(?:\.0+)?(?:\b|,|\s|$)/i.test(
        viewportContent,
      )
    : false;
  const robotsLower = (metaRobots ?? '').toLowerCase();
  const isNoindex = /\bnoindex\b|\bnone\b/.test(robotsLower);
  const isNofollow = /\bnofollow\b|\bnone\b/.test(robotsLower);

  const openGraph: OpenGraphMetadata = {
    title: ogTitle,
    description: ogDescription,
    image: ogImage,
    url: ogUrl,
    type: ogType,
  };
  const twitterCard: TwitterCardMetadata = {
    card: twitterCardType,
    title: twitterTitle,
    description: twitterDescription,
    image: twitterImage,
  };

  let hasCanonicalLink = false;
  let canonicalUrl: string | null = null;
  $('link[rel]').each((_idx, el) => {
    const relTokens = ($(el).attr('rel') ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (relTokens.includes('canonical')) {
      hasCanonicalLink = true;
      const hrefVal = ($(el).attr('href') ?? '').trim();
      if (hrefVal.length > 0 && canonicalUrl === null) {
        canonicalUrl = hrefVal.slice(0, 500);
      }
    }
  });

  const langRaw = ($('html').first().attr('lang') ?? '').trim();
  const lang = langRaw.length > 0 ? langRaw.slice(0, 32) : null;

  // Resolve effective base URL (respecting <base href="..."> when present)
  let effectiveBaseUrl = params.finalUrl;
  const baseHref = ($('base[href]').first().attr('href') ?? '').trim();
  if (baseHref.length > 0) {
    try {
      effectiveBaseUrl = new URL(baseHref, params.finalUrl).toString();
    } catch {
      effectiveBaseUrl = params.finalUrl;
    }
  }
  let baseHostname = '';
  try {
    baseHostname = new URL(effectiveBaseUrl).hostname.toLowerCase();
  } catch {
    baseHostname = '';
  }

  // Clone body (or root) and strip non-content / hidden elements before DOM metrics & visible text
  const $clean = cheerio.load($('body').length > 0 ? ($('body').html() ?? '') : html);
  $clean('script, style, noscript, template, svg, iframe, [hidden], [aria-hidden="true"]').remove();
  $clean('[style]').each((_idx, el) => {
    if (isInlineHiddenStyle($clean(el).attr('style'))) {
      $clean(el).remove();
    }
  });

  const extractHeadingGroup = (
    tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6',
    maxSamples: number,
  ): { readonly count: number; readonly samples: string[] } => {
    const elements = $clean(tag);
    const samples: string[] = [];
    elements.each((_idx, el) => {
      const text = normalizeWhitespace($clean(el).text());
      if (text.length > 0 && samples.length < maxSamples) {
        samples.push(text.slice(0, 200));
      }
    });
    return { count: elements.length, samples };
  };

  const h1 = extractHeadingGroup('h1', 6);
  const h2 = extractHeadingGroup('h2', 10);
  const h3 = extractHeadingGroup('h3', 10);
  const h4 = extractHeadingGroup('h4', 8);
  const h5 = extractHeadingGroup('h5', 6);
  const h6 = extractHeadingGroup('h6', 6);
  const { duplicateHeadings, headingHierarchyIssues } =
    extractHeadingHierarchyAndDuplicates($clean);

  // Links (using real DOM + URL resolution against effectiveBaseUrl)
  let linkCount = 0;
  let internalLinkCount = 0;
  let externalLinkCount = 0;
  let nofollowLinkCount = 0;
  let sponsoredLinkCount = 0;
  let ugcLinkCount = 0;
  let emptyOrInvalidLinkCount = 0;
  let hasMailtoLink = false;
  let hasTelLink = false;
  const sampleLinks: string[] = [];
  const sampledLinkCandidates: LinkCandidate[] = [];
  const seenCandidateUrls = new Set<string>();

  $clean('a').each((_idx, el) => {
    const rawHref = $clean(el).attr('href');
    const href = (rawHref ?? '').trim();
    const lowerHref = href.toLowerCase();

    if (!href || href === '#' || lowerHref.startsWith('javascript:')) {
      emptyOrInvalidLinkCount += 1;
      return;
    }

    const relTokens = ($clean(el).attr('rel') ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (relTokens.includes('nofollow')) nofollowLinkCount += 1;
    if (relTokens.includes('sponsored')) sponsoredLinkCount += 1;
    if (relTokens.includes('ugc')) ugcLinkCount += 1;

    linkCount += 1;
    const label = normalizeWhitespace($clean(el).text()).slice(0, 60);

    if (lowerHref.startsWith('mailto:')) {
      hasMailtoLink = true;
    } else if (lowerHref.startsWith('tel:')) {
      hasTelLink = true;
    } else if (lowerHref.startsWith('#')) {
      internalLinkCount += 1;
    } else {
      try {
        const resolved = new URL(href, effectiveBaseUrl);
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
          emptyOrInvalidLinkCount += 1;
          return;
        }
        const parsedHost = resolved.hostname.toLowerCase();
        const isInternal =
          Boolean(baseHostname) &&
          (parsedHost === baseHostname || parsedHost.endsWith(`.${baseHostname}`));
        if (isInternal) {
          internalLinkCount += 1;
        } else {
          externalLinkCount += 1;
        }

        // Collect unique public URLs (ignoring self-page hash-only URLs) for bounded live link testing
        resolved.hash = '';
        const normalizedCandidate = resolved.toString();
        if (
          normalizedCandidate !== params.finalUrl &&
          !seenCandidateUrls.has(normalizedCandidate) &&
          sampledLinkCandidates.length < 20
        ) {
          seenCandidateUrls.add(normalizedCandidate);
          sampledLinkCandidates.push({
            url: normalizedCandidate,
            linkType: isInternal ? 'internal' : 'external',
          });
        }
      } catch {
        emptyOrInvalidLinkCount += 1;
      }
    }

    if (sampleLinks.length < 15) {
      sampleLinks.push(label ? `${label} (${href.slice(0, 80)})` : href.slice(0, 80));
    }
  });

  // Images & alt attribute accessibility (separating missing alt vs empty alt="" vs descriptive alt)
  let imageCount = 0;
  let imagesMissingAlt = 0;
  let imagesEmptyAlt = 0;
  let imagesDescriptiveAlt = 0;
  let imagesWithDimensions = 0;
  let modernImageFormatCount = 0;
  let legacyImageFormatCount = 0;

  $clean('img').each((_idx, el) => {
    const imgNode = $clean(el);
    imageCount += 1;
    const altAttr = imgNode.attr('alt');
    if (altAttr === undefined) {
      imagesMissingAlt += 1;
    } else if (altAttr.trim().length === 0) {
      imagesEmptyAlt += 1;
    } else if (altAttr.trim().length >= 3) {
      imagesDescriptiveAlt += 1;
    }

    const widthAttr = (imgNode.attr('width') ?? '').trim();
    const heightAttr = (imgNode.attr('height') ?? '').trim();
    if (widthAttr.length > 0 && heightAttr.length > 0) {
      imagesWithDimensions += 1;
    }

    const src = imgNode.attr('src') ?? imgNode.attr('data-src') ?? '';
    const parentPicture = imgNode.closest('picture');
    const hasModernSource =
      parentPicture.length > 0 &&
      parentPicture
        .find('source')
        .toArray()
        .some((sourceEl) => {
          const typeVal = ($clean(sourceEl).attr('type') ?? '').toLowerCase();
          const srcsetVal = ($clean(sourceEl).attr('srcset') ?? '').toLowerCase();
          return (
            typeVal.includes('webp') ||
            typeVal.includes('avif') ||
            srcsetVal.includes('.webp') ||
            srcsetVal.includes('.avif')
          );
        });

    if (hasModernSource) {
      modernImageFormatCount += 1;
    } else {
      const fmt = classifyImageFormat(src);
      if (fmt === 'modern') modernImageFormatCount += 1;
      else if (fmt === 'legacy') legacyImageFormatCount += 1;
    }
  });

  // Forms & contact pathways
  const forms = $clean('form');
  const formCount = forms.length;
  let hasContactForm = false;
  forms.each((_idx, el) => {
    const formNode = $clean(el);
    const hasEmailInput = formNode.find('input[type="email"]').length > 0;
    const hasTextarea = formNode.find('textarea').length > 0;
    const formMarkup = ($clean.html(el) ?? '').toLowerCase();
    if (
      hasEmailInput ||
      hasTextarea ||
      /\b(?:contact|message|inquiry|quote|demo|consult|phone)\b/i.test(formMarkup)
    ) {
      hasContactForm = true;
    }
  });

  // Main-content word count (strictly when semantic <main>, <article>, or [role="main"] exists)
  let mainContentWordCount: number | null = null;
  const mainContainer = $clean('main, article, [role="main"]').first();
  if (mainContainer.length > 0) {
    const mainText = normalizeWhitespace(mainContainer.text());
    mainContentWordCount = mainText.length > 0 ? mainText.split(/\s+/).filter(Boolean).length : 0;
  }

  // Duplicate paragraph detection (non-trivial paragraphs >= 40 chars repeated on the same page)
  const seenParagraphs = new Map<string, number>();
  let duplicateParagraphCount = 0;
  $clean('p').each((_idx, el) => {
    const pText = normalizeWhitespace($clean(el).text()).toLowerCase();
    if (pText.length >= 40) {
      const count = (seenParagraphs.get(pText) ?? 0) + 1;
      seenParagraphs.set(pText, count);
      if (count === 2) {
        duplicateParagraphCount += 1;
      }
    }
  });

  // Insert spaces between block/element boundaries before reading visible text so adjacent
  // tags like `<h1>Hello</h1><p>World</p>` never fuse into `"HelloWorld"`.
  $clean('p, div, li, h1, h2, h3, h4, h5, h6, br, tr, td, th, section, article, header, footer, nav, a, button, span').each(
    (_idx, el) => {
      $clean(el).append(' ');
    },
  );
  const visibleText = normalizeWhitespace($clean.root().text());
  const words = visibleText.length > 0 ? visibleText.split(/\s+/).filter(Boolean) : [];
  const wordCount = words.length;
  const textExcerpt = visibleText.slice(0, MAX_TEXT_EXCERPT_CHARS);
  const readability = computeReadabilitySignals(visibleText, words);

  // Bot-protection / challenge interstitial check
  const botChallengeReason = detectBotChallengePage({
    title,
    html,
    visibleText,
    wordCount,
  });
  if (botChallengeReason) {
    return buildEmptySnapshot({
      finalUrl: params.finalUrl,
      httpStatus: params.httpStatus,
      contentType: params.contentType,
      bytesRead: params.bytesRead,
      charset,
      contentEncoding,
      decompressedBytes,
      truncated,
      decodedOk: true,
      htmlDetected,
      botBlocked: true,
      extractionQuality: 'BOT_BLOCKED',
      extractionSource,
      insufficientReason: botChallengeReason,
      fetchError: null,
    });
  }

  const jsRenderedShell =
    extractionSource === 'HTTP_STATIC' &&
    detectJsRenderedShell({
      $,
      scriptCount,
      externalScriptCount,
      moduleScriptCount,
      wordCount,
      textExcerptLength: textExcerpt.length,
    });

  const warnings: string[] = [];
  const uninspectableElements: string[] = [];

  if (truncated) {
    warnings.push(
      'HTML response exceeded the safe download/decompression limit and was truncated; elements appearing later in the document could not be fully inspected.',
    );
    uninspectableElements.push('tail sections of truncated HTML body');
  }

  const hasVerifiedHeadMetadata =
    Boolean(title) &&
    Boolean(metaDescription || hasViewportMeta || hasCanonicalLink || hasStructuredData);

  if (jsRenderedShell) {
    warnings.push(
      'Target page appears to be a client-side JavaScript application (SPA shell). Static HTML head metadata was extracted, but rendered body elements (headings, links, images, forms, and visible copy) require JavaScript execution and could not be inspected.',
    );
    uninspectableElements.push(
      'H1-H6 headings',
      'internal and external links',
      'images and alt attributes',
      'forms and contact pathways',
      'rendered visible body copy',
    );
  }

  const hasSufficientBodyText =
    textExcerpt.length >= MIN_SUFFICIENT_TEXT_CHARS && wordCount >= MIN_SUFFICIENT_WORDS;

  const sufficientContent =
    hasSufficientBodyText || (jsRenderedShell && hasVerifiedHeadMetadata);

  const extractionQuality: ExtractionQualityStatus = jsRenderedShell
    ? 'JS_RENDERED_SHELL'
    : truncated
      ? 'PARTIAL_HTML'
      : extractionSource === 'BROWSER_RENDERED'
        ? 'RENDERED_DOM'
        : 'COMPLETE_HTML';

  const domInspectable = !jsRenderedShell;

  const insufficientReason = sufficientContent
    ? null
    : jsRenderedShell
      ? 'Target page appears to be a client-side JavaScript application shell with no static visible body copy or verifiable head metadata; elements could not be inspected without executing JavaScript.'
      : `Extracted visible text (${textExcerpt.length} chars, ${wordCount} words) is below the minimum threshold (${MIN_SUFFICIENT_TEXT_CHARS} chars, ${MIN_SUFFICIENT_WORDS} words) required for grounded AI content analysis`;

  return {
    finalUrl: params.finalUrl,
    httpStatus: params.httpStatus,
    contentType: params.contentType,
    bytesRead: params.bytesRead,
    title,
    metaDescription,
    lang,
    h1Count: h1.count,
    h2Count: h2.count,
    h3Count: h3.count,
    h4Count: h4.count,
    h5Count: h5.count,
    h6Count: h6.count,
    h1Headings: h1.samples,
    h2Headings: h2.samples,
    h3Headings: h3.samples,
    h4Headings: h4.samples,
    h5Headings: h5.samples,
    h6Headings: h6.samples,
    sampleLinks,
    sampledLinkCandidates,
    textExcerpt,
    wordCount,
    staticWordCount: extractionSource === 'HTTP_STATIC' ? wordCount : undefined,
    renderedWordCount: extractionSource === 'BROWSER_RENDERED' ? wordCount : null,
    mainContentWordCount,
    linkCount,
    internalLinkCount,
    externalLinkCount,
    nofollowLinkCount,
    sponsoredLinkCount,
    ugcLinkCount,
    emptyOrInvalidLinkCount,
    imageCount,
    imagesMissingAlt,
    imagesEmptyAlt,
    imagesDescriptiveAlt,
    imagesWithDimensions,
    modernImageFormatCount,
    legacyImageFormatCount,
    formCount,
    hasContactForm,
    hasMailtoLink,
    hasTelLink,
    hasViewportMeta,
    viewportContent,
    viewportBlocksZoom,
    hasCanonicalLink,
    canonicalUrl,
    metaRobots,
    isNoindex,
    isNofollow,
    hasStructuredData,
    structuredData,
    openGraph,
    twitterCard,
    duplicateHeadings,
    headingHierarchyIssues,
    duplicateParagraphCount,
    readability,
    sufficientContent,
    insufficientReason,
    fetchError: null,
    charset,
    contentEncoding,
    decompressedBytes,
    truncated,
    decodedOk: true,
    htmlDetected,
    botBlocked: false,
    jsRenderedShell,
    domInspectable,
    extractionQuality,
    extractionSource,
    extractionWarnings: warnings,
    uninspectableElements,
    extractedAt: new Date().toISOString(),
    scriptCount,
    externalScriptCount,
    moduleScriptCount,
  };
}

export function toWebsiteContentSummary(
  snapshot: WebsiteContentSnapshot,
): WebsiteContentSummary {
  return {
    finalUrl: snapshot.finalUrl,
    httpStatus: snapshot.httpStatus,
    contentType: snapshot.contentType,
    bytesRead: snapshot.bytesRead,
    title: snapshot.title,
    metaDescription: snapshot.metaDescription,
    lang: snapshot.lang,
    h1Count: snapshot.h1Count,
    h2Count: snapshot.h2Count,
    h3Count: snapshot.h3Count,
    ...(snapshot.h4Count !== undefined ? { h4Count: snapshot.h4Count } : {}),
    ...(snapshot.h5Count !== undefined ? { h5Count: snapshot.h5Count } : {}),
    ...(snapshot.h6Count !== undefined ? { h6Count: snapshot.h6Count } : {}),
    wordCount: snapshot.wordCount,
    ...(snapshot.staticWordCount !== undefined
      ? { staticWordCount: snapshot.staticWordCount }
      : {}),
    ...(snapshot.renderedWordCount !== undefined
      ? { renderedWordCount: snapshot.renderedWordCount }
      : {}),
    ...(snapshot.mainContentWordCount !== undefined
      ? { mainContentWordCount: snapshot.mainContentWordCount }
      : {}),
    linkCount: snapshot.linkCount,
    internalLinkCount: snapshot.internalLinkCount,
    externalLinkCount: snapshot.externalLinkCount,
    ...(snapshot.nofollowLinkCount !== undefined
      ? { nofollowLinkCount: snapshot.nofollowLinkCount }
      : {}),
    ...(snapshot.sponsoredLinkCount !== undefined
      ? { sponsoredLinkCount: snapshot.sponsoredLinkCount }
      : {}),
    ...(snapshot.ugcLinkCount !== undefined ? { ugcLinkCount: snapshot.ugcLinkCount } : {}),
    ...(snapshot.emptyOrInvalidLinkCount !== undefined
      ? { emptyOrInvalidLinkCount: snapshot.emptyOrInvalidLinkCount }
      : {}),
    imageCount: snapshot.imageCount,
    imagesMissingAlt: snapshot.imagesMissingAlt,
    ...(snapshot.imagesEmptyAlt !== undefined ? { imagesEmptyAlt: snapshot.imagesEmptyAlt } : {}),
    ...(snapshot.imagesDescriptiveAlt !== undefined
      ? { imagesDescriptiveAlt: snapshot.imagesDescriptiveAlt }
      : {}),
    ...(snapshot.imagesWithDimensions !== undefined
      ? { imagesWithDimensions: snapshot.imagesWithDimensions }
      : {}),
    ...(snapshot.modernImageFormatCount !== undefined
      ? { modernImageFormatCount: snapshot.modernImageFormatCount }
      : {}),
    ...(snapshot.legacyImageFormatCount !== undefined
      ? { legacyImageFormatCount: snapshot.legacyImageFormatCount }
      : {}),
    formCount: snapshot.formCount,
    hasContactForm: snapshot.hasContactForm,
    hasMailtoLink: snapshot.hasMailtoLink,
    hasTelLink: snapshot.hasTelLink,
    hasViewportMeta: snapshot.hasViewportMeta,
    ...(snapshot.viewportContent !== undefined
      ? { viewportContent: snapshot.viewportContent }
      : {}),
    ...(snapshot.viewportBlocksZoom !== undefined
      ? { viewportBlocksZoom: snapshot.viewportBlocksZoom }
      : {}),
    hasCanonicalLink: snapshot.hasCanonicalLink,
    ...(snapshot.canonicalUrl !== undefined ? { canonicalUrl: snapshot.canonicalUrl } : {}),
    ...(snapshot.metaRobots !== undefined ? { metaRobots: snapshot.metaRobots } : {}),
    ...(snapshot.isNoindex !== undefined ? { isNoindex: snapshot.isNoindex } : {}),
    ...(snapshot.isNofollow !== undefined ? { isNofollow: snapshot.isNofollow } : {}),
    hasStructuredData: snapshot.hasStructuredData,
    ...(snapshot.structuredData !== undefined ? { structuredData: snapshot.structuredData } : {}),
    ...(snapshot.openGraph !== undefined ? { openGraph: snapshot.openGraph } : {}),
    ...(snapshot.twitterCard !== undefined ? { twitterCard: snapshot.twitterCard } : {}),
    ...(snapshot.duplicateHeadings !== undefined
      ? { duplicateHeadings: [...snapshot.duplicateHeadings] }
      : {}),
    ...(snapshot.headingHierarchyIssues !== undefined
      ? { headingHierarchyIssues: [...snapshot.headingHierarchyIssues] }
      : {}),
    ...(snapshot.duplicateParagraphCount !== undefined
      ? { duplicateParagraphCount: snapshot.duplicateParagraphCount }
      : {}),
    ...(snapshot.readability !== undefined ? { readability: snapshot.readability } : {}),
    sufficientContent: snapshot.sufficientContent,
    insufficientReason: snapshot.insufficientReason,
    fetchError: snapshot.fetchError,
    ...(snapshot.charset !== undefined ? { charset: snapshot.charset } : {}),
    ...(snapshot.contentEncoding !== undefined
      ? { contentEncoding: snapshot.contentEncoding }
      : {}),
    ...(snapshot.decompressedBytes !== undefined
      ? { decompressedBytes: snapshot.decompressedBytes }
      : {}),
    ...(snapshot.truncated !== undefined ? { truncated: snapshot.truncated } : {}),
    ...(snapshot.decodedOk !== undefined ? { decodedOk: snapshot.decodedOk } : {}),
    ...(snapshot.htmlDetected !== undefined ? { htmlDetected: snapshot.htmlDetected } : {}),
    ...(snapshot.botBlocked !== undefined ? { botBlocked: snapshot.botBlocked } : {}),
    ...(snapshot.jsRenderedShell !== undefined
      ? { jsRenderedShell: snapshot.jsRenderedShell }
      : {}),
    ...(snapshot.domInspectable !== undefined
      ? { domInspectable: snapshot.domInspectable }
      : {}),
    ...(snapshot.extractionQuality !== undefined
      ? { extractionQuality: snapshot.extractionQuality }
      : {}),
    ...(snapshot.extractionSource !== undefined
      ? { extractionSource: snapshot.extractionSource }
      : {}),
    ...(snapshot.browserFallbackAttempted !== undefined
      ? { browserFallbackAttempted: snapshot.browserFallbackAttempted }
      : {}),
    ...(snapshot.browserFallbackUsed !== undefined
      ? { browserFallbackUsed: snapshot.browserFallbackUsed }
      : {}),
    ...(snapshot.browserProvider !== undefined
      ? { browserProvider: snapshot.browserProvider }
      : {}),
    ...(snapshot.extractionWarnings !== undefined
      ? { extractionWarnings: [...snapshot.extractionWarnings] }
      : {}),
    ...(snapshot.uninspectableElements !== undefined
      ? { uninspectableElements: [...snapshot.uninspectableElements] }
      : {}),
    ...(snapshot.extractedAt !== undefined ? { extractedAt: snapshot.extractedAt } : {}),
  };
}

function createDecompressorForEncoding(encoding: string): Transform | null | 'UNSUPPORTED' {
  if (encoding === '' || encoding === 'identity') {
    return null;
  }
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return zlib.createGunzip();
  }
  if (encoding === 'deflate') {
    return zlib.createInflate();
  }
  if (encoding === 'br') {
    return zlib.createBrotliDecompress();
  }
  return 'UNSUPPORTED';
}

/**
 * Executes a single IP-pinned HTTP/HTTPS GET request using streaming decompression
 * (gzip, deflate, br) with strict wire and decompressed byte caps so untrusted
 * servers cannot exhaust memory and compressed streams are NEVER silently parsed as UTF-8.
 */
export function defaultSingleContentHop(
  target: ValidatedResolvedHost,
  timeoutMs: number = DEFAULT_CONTENT_TIMEOUT_MS,
  maxBytes: number = MAX_HTML_BYTES,
  maxDecompressedBytes: number = MAX_DECOMPRESSED_BYTES,
): Promise<SingleContentHopResult> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const finishOk = (result: SingleContentHopResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const pinnedLookup = createPinnedLookup(target.resolvedIp, target.family);
    const commonHeaders = {
      Host: target.hostname,
      'User-Agent': 'LeadPulse-AuditBot/1.0',
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br, identity',
    };

    const onResponse = (res: http.IncomingMessage): void => {
      const statusCode = res.statusCode ?? 0;
      const rawLocation = res.headers.location;
      const locationHeader =
        typeof rawLocation === 'string' && rawLocation.length > 0 ? rawLocation : null;
      const rawContentType =
        typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : null;
      const contentType =
        rawContentType && rawContentType.length > 0
          ? rawContentType.split(';')[0]?.trim() ?? rawContentType
          : null;
      const headerCharset = extractCharsetFromContentType(rawContentType);
      const rawContentEncoding =
        typeof res.headers['content-encoding'] === 'string'
          ? res.headers['content-encoding'].trim().toLowerCase()
          : '';
      const primaryEncoding = rawContentEncoding.split(',')[0]?.trim() ?? '';

      if (REDIRECT_STATUS_CODES.has(statusCode) && locationHeader) {
        res.resume();
        res.destroy();
        finishOk({
          statusCode,
          locationHeader,
          contentType,
          body: '',
          bytesRead: 0,
          charset: headerCharset,
          contentEncoding: primaryEncoding || null,
          decompressedBytes: 0,
          truncated: false,
          decodedOk: true,
          decodeError: null,
        });
        return;
      }

      if (
        contentType !== null &&
        !contentType.toLowerCase().includes('text/') &&
        !contentType.toLowerCase().includes('xhtml')
      ) {
        res.resume();
        res.destroy();
        finishOk({
          statusCode,
          locationHeader: null,
          contentType,
          body: '',
          bytesRead: 0,
          charset: headerCharset,
          contentEncoding: primaryEncoding || null,
          decompressedBytes: 0,
          truncated: false,
          decodedOk: true,
          decodeError: null,
        });
        return;
      }

      const decompressor = createDecompressorForEncoding(primaryEncoding);
      if (decompressor === 'UNSUPPORTED') {
        res.resume();
        res.destroy();
        finishOk({
          statusCode,
          locationHeader: null,
          contentType,
          body: '',
          bytesRead: 0,
          charset: headerCharset,
          contentEncoding: primaryEncoding,
          decompressedBytes: 0,
          truncated: false,
          decodedOk: false,
          decodeError: `Unsupported HTTP Content-Encoding "${primaryEncoding}" cannot be decoded safely`,
        });
        return;
      }

      const decodedChunks: Buffer[] = [];
      let wireBytesRead = 0;
      let decompressedBytesRead = 0;
      let truncated = false;
      let stoppedEarly = false;

      const finalizeSuccess = (): void => {
        const buffer = Buffer.concat(decodedChunks, decompressedBytesRead);
        if (!decompressor && isGzipMagicBuffer(buffer)) {
          const fallback = decodeResponseBuffer(
            buffer,
            'gzip',
            headerCharset,
            maxDecompressedBytes,
          );
          finishOk({
            statusCode,
            locationHeader: null,
            contentType,
            body: fallback.text,
            bytesRead: wireBytesRead,
            charset: fallback.charset,
            contentEncoding: 'gzip',
            decompressedBytes: fallback.decompressedBytes,
            truncated,
            decodedOk: fallback.decodedOk,
            decodeError: fallback.decodeError,
          });
          return;
        }

        const decoded = decodeHtmlBuffer(buffer, headerCharset);
        finishOk({
          statusCode,
          locationHeader: null,
          contentType,
          body: decoded.text,
          bytesRead: wireBytesRead,
          charset: decoded.charset,
          contentEncoding: primaryEncoding || null,
          decompressedBytes: decompressedBytesRead,
          truncated,
          decodedOk: true,
          decodeError: null,
        });
      };

      const finalizeDecodeError = (message: string): void => {
        finishOk({
          statusCode,
          locationHeader: null,
          contentType,
          body: '',
          bytesRead: wireBytesRead,
          charset: headerCharset,
          contentEncoding: primaryEncoding || null,
          decompressedBytes: 0,
          truncated,
          decodedOk: false,
          decodeError: message,
        });
      };

      const appendOutputChunk = (chunk: Buffer | string): void => {
        if (stoppedEarly) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maxDecompressedBytes - decompressedBytesRead;
        if (remaining <= 0) {
          truncated = true;
          stoppedEarly = true;
          if (decompressor) {
            decompressor.destroy();
          }
          res.destroy();
          finalizeSuccess();
          return;
        }
        if (buf.length > remaining) {
          decodedChunks.push(buf.subarray(0, remaining));
          decompressedBytesRead += remaining;
          truncated = true;
          stoppedEarly = true;
          if (decompressor) {
            decompressor.destroy();
          }
          res.destroy();
          finalizeSuccess();
          return;
        }
        decodedChunks.push(buf);
        decompressedBytesRead += buf.length;
      };

      if (decompressor) {
        decompressor.on('data', appendOutputChunk);
        decompressor.once('end', finalizeSuccess);
        decompressor.once('error', (err: Error) => {
          if (truncated && decompressedBytesRead > 0) {
            finalizeSuccess();
            return;
          }
          res.destroy();
          finalizeDecodeError(
            `Failed to decompress "${primaryEncoding}" HTTP response: ${err.message}`,
          );
        });

        res.on('data', (chunk: Buffer | string) => {
          if (stoppedEarly) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remainingWire = maxBytes - wireBytesRead;
          if (remainingWire <= 0) {
            truncated = true;
            stoppedEarly = true;
            res.destroy();
            decompressor.end();
            return;
          }
          if (buf.length > remainingWire) {
            const slice = buf.subarray(0, remainingWire);
            wireBytesRead += remainingWire;
            truncated = true;
            stoppedEarly = true;
            decompressor.write(slice);
            res.destroy();
            decompressor.end();
            return;
          }
          wireBytesRead += buf.length;
          decompressor.write(buf);
        });

        res.once('end', () => {
          if (!stoppedEarly) {
            decompressor.end();
          }
        });
        res.once('error', (err: Error) => {
          if (decompressedBytesRead > 0 && truncated) {
            finalizeSuccess();
            return;
          }
          decompressor.destroy();
          finishErr(err);
        });
      } else {
        res.on('data', (chunk: Buffer | string) => {
          if (stoppedEarly) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remainingWire = maxBytes - wireBytesRead;
          if (remainingWire <= 0) {
            truncated = true;
            stoppedEarly = true;
            res.destroy();
            finalizeSuccess();
            return;
          }
          if (buf.length > remainingWire) {
            wireBytesRead += remainingWire;
            truncated = true;
            appendOutputChunk(buf.subarray(0, remainingWire));
            stoppedEarly = true;
            res.destroy();
            finalizeSuccess();
            return;
          }
          wireBytesRead += buf.length;
          appendOutputChunk(buf);
        });

        res.once('end', finalizeSuccess);
        res.once('close', () => {
          if (!settled) {
            finalizeSuccess();
          }
        });
        res.once('error', (err: Error) => {
          if (decompressedBytesRead > 0) {
            finalizeSuccess();
            return;
          }
          finishErr(err);
        });
      }
    };

    const req =
      target.protocol === 'https:'
        ? https.request(
            {
              protocol: 'https:',
              hostname: target.hostname,
              port: target.port,
              path: target.path,
              method: 'GET',
              servername: target.hostname,
              lookup: pinnedLookup,
              rejectUnauthorized: false,
              timeout: timeoutMs,
              headers: commonHeaders,
            },
            onResponse,
          )
        : http.request(
            {
              protocol: 'http:',
              hostname: target.hostname,
              port: target.port,
              path: target.path,
              method: 'GET',
              lookup: pinnedLookup,
              timeout: timeoutMs,
              headers: commonHeaders,
            },
            onResponse,
          );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Content fetch timed out after ${timeoutMs}ms`));
    });

    req.once('error', (err: Error) => {
      finishErr(err);
    });

    req.end();
  });
}

function buildProtocolTarget(
  target: ValidatedResolvedHost,
  protocol: 'https' | 'http',
): ValidatedResolvedHost {
  const desiredProtocol: 'https:' | 'http:' = protocol === 'http' ? 'http:' : 'https:';
  if (target.protocol === desiredProtocol) {
    return target;
  }
  const port = desiredProtocol === 'http:' ? 80 : 443;
  return {
    ...target,
    protocol: desiredProtocol,
    port,
    normalizedUrl: `${desiredProtocol}//${target.hostname}${target.path}`,
  };
}

/**
 * Stage 1 HTTP fetcher + HTML5 DOM extractor.
 * Enforces IP pinning and full SSRF + DNS revalidation on every redirect hop.
 */
export async function fetchWebsiteSnapshot(
  initialTarget: ValidatedResolvedHost,
  options: FetchWebsiteSnapshotOptions = {},
): Promise<WebsiteContentSnapshot> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTENT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_CONTENT_REDIRECTS;
  const maxBytes = options.maxBytes ?? MAX_HTML_BYTES;
  const maxDecompressedBytes = options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const singleHop = options.singleContentHopImpl ?? defaultSingleContentHop;

  let currentTarget = options.protocol
    ? buildProtocolTarget(initialTarget, options.protocol)
    : initialTarget;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let response: SingleContentHopResult;
    try {
      response = await singleHop(currentTarget, timeoutMs, maxBytes, maxDecompressedBytes);
    } catch (err: unknown) {
      return extractWebsiteContentSignals({
        finalUrl: currentTarget.normalizedUrl,
        httpStatus: null,
        contentType: null,
        bytesRead: 0,
        html: '',
        fetchError: err instanceof Error ? err.message : 'Website content fetch failed',
      });
    }

    if (REDIRECT_STATUS_CODES.has(response.statusCode) && response.locationHeader) {
      if (hop >= maxRedirects) {
        return extractWebsiteContentSignals({
          finalUrl: currentTarget.normalizedUrl,
          httpStatus: response.statusCode,
          contentType: response.contentType,
          bytesRead: 0,
          html: '',
          fetchError: `Exceeded maximum redirect limit (${maxRedirects})`,
        });
      }

      let nextAbsoluteUrl: string;
      try {
        nextAbsoluteUrl = new URL(
          response.locationHeader,
          currentTarget.normalizedUrl,
        ).toString();
      } catch {
        throw ApiError.badRequest(
          'Target returned a malformed redirect URL',
          'SSRF_BLOCKED',
        );
      }

      currentTarget = await resolveAndValidateHost(nextAbsoluteUrl, dnsLookup);
      continue;
    }

    return extractWebsiteContentSignals({
      finalUrl: currentTarget.normalizedUrl,
      httpStatus: response.statusCode,
      contentType: response.contentType,
      bytesRead: response.bytesRead,
      html: response.body,
      charset: response.charset,
      contentEncoding: response.contentEncoding,
      decompressedBytes: response.decompressedBytes,
      truncated: response.truncated,
      decodedOk: response.decodedOk,
      decodeError: response.decodeError,
    });
  }

  return extractWebsiteContentSignals({
    finalUrl: currentTarget.normalizedUrl,
    httpStatus: null,
    contentType: null,
    bytesRead: 0,
    html: '',
    fetchError: 'Website content fetch ended unexpectedly',
  });
}
