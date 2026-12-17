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
  readonly linkCount: number;
  readonly internalLinkCount: number;
  readonly externalLinkCount: number;
  readonly imageCount: number;
  readonly imagesMissingAlt: number;
  readonly formCount: number;
  readonly hasContactForm: boolean;
  readonly hasMailtoLink: boolean;
  readonly hasTelLink: boolean;
  readonly hasViewportMeta: boolean;
  readonly hasCanonicalLink: boolean;
  readonly hasStructuredData: boolean;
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
}

export interface WebsiteContentSnapshot extends WebsiteContentSummary {
  readonly h1Headings: ReadonlyArray<string>;
  readonly h2Headings: ReadonlyArray<string>;
  readonly h3Headings: ReadonlyArray<string>;
  readonly h4Headings?: ReadonlyArray<string>;
  readonly h5Headings?: ReadonlyArray<string>;
  readonly h6Headings?: ReadonlyArray<string>;
  readonly sampleLinks: ReadonlyArray<string>;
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

  // Script telemetry (excluding non-executable JSON/LD data blocks)
  let scriptCount = 0;
  let externalScriptCount = 0;
  let moduleScriptCount = 0;
  let hasStructuredData = false;
  $('script').each((_idx, el) => {
    const typeAttr = ($(el).attr('type') ?? '').trim().toLowerCase();
    if (typeAttr === 'application/ld+json') {
      hasStructuredData = true;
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
  $('meta').each((_idx, el) => {
    const nameAttr = ($(el).attr('name') ?? $(el).attr('property') ?? '').trim().toLowerCase();
    const contentAttr = normalizeWhitespace($(el).attr('content') ?? '');
    if (nameAttr === 'description' && contentAttr.length > 0 && metaDescription === null) {
      metaDescription = contentAttr.slice(0, 500);
    }
    if (nameAttr === 'viewport' && contentAttr.length > 0) {
      hasViewportMeta = true;
    }
  });

  let hasCanonicalLink = false;
  $('link[rel]').each((_idx, el) => {
    const relTokens = ($(el).attr('rel') ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (relTokens.includes('canonical')) {
      hasCanonicalLink = true;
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

  // Links (using real DOM + URL resolution against effectiveBaseUrl)
  let linkCount = 0;
  let internalLinkCount = 0;
  let externalLinkCount = 0;
  let hasMailtoLink = false;
  let hasTelLink = false;
  const sampleLinks: string[] = [];

  $clean('a[href]').each((_idx, el) => {
    const href = ($clean(el).attr('href') ?? '').trim();
    if (!href) return;
    const lowerHref = href.toLowerCase();
    if (lowerHref.startsWith('javascript:')) return;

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
        const parsedHost = resolved.hostname.toLowerCase();
        if (
          baseHostname &&
          (parsedHost === baseHostname || parsedHost.endsWith(`.${baseHostname}`))
        ) {
          internalLinkCount += 1;
        } else {
          externalLinkCount += 1;
        }
      } catch {
        internalLinkCount += 1;
      }
    }

    if (sampleLinks.length < 15) {
      sampleLinks.push(label ? `${label} (${href.slice(0, 80)})` : href.slice(0, 80));
    }
  });

  // Images & alt attribute accessibility (respecting role="presentation" / role="none")
  let imageCount = 0;
  let imagesMissingAlt = 0;
  $clean('img').each((_idx, el) => {
    imageCount += 1;
    const altAttr = $clean(el).attr('alt');
    const roleAttr = ($clean(el).attr('role') ?? '').trim().toLowerCase();
    const isExplicitlyDecorative =
      altAttr !== undefined &&
      altAttr.trim() === '' &&
      (roleAttr === 'presentation' || roleAttr === 'none');
    if (altAttr === undefined || (altAttr.trim().length === 0 && !isExplicitlyDecorative)) {
      imagesMissingAlt += 1;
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
    textExcerpt,
    wordCount,
    linkCount,
    internalLinkCount,
    externalLinkCount,
    imageCount,
    imagesMissingAlt,
    formCount,
    hasContactForm,
    hasMailtoLink,
    hasTelLink,
    hasViewportMeta,
    hasCanonicalLink,
    hasStructuredData,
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
    linkCount: snapshot.linkCount,
    internalLinkCount: snapshot.internalLinkCount,
    externalLinkCount: snapshot.externalLinkCount,
    imageCount: snapshot.imageCount,
    imagesMissingAlt: snapshot.imagesMissingAlt,
    formCount: snapshot.formCount,
    hasContactForm: snapshot.hasContactForm,
    hasMailtoLink: snapshot.hasMailtoLink,
    hasTelLink: snapshot.hasTelLink,
    hasViewportMeta: snapshot.hasViewportMeta,
    hasCanonicalLink: snapshot.hasCanonicalLink,
    hasStructuredData: snapshot.hasStructuredData,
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
