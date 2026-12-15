import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import zlib from 'node:zlib';
import { ApiError } from './ApiError';
import {
  defaultDnsLookup,
  resolveAndValidateHost,
  type DnsLookupFn,
  type ValidatedResolvedHost,
} from './ssrf';

export const DEFAULT_CONTENT_TIMEOUT_MS = 8_000;
export const MAX_CONTENT_REDIRECTS = 3;
export const MAX_HTML_BYTES = 262_144; // 256 KB
export const MAX_DECOMPRESSED_BYTES = 524_288; // 512 KB zip-bomb ceiling
export const MAX_TEXT_EXCERPT_CHARS = 4_000;
export const MIN_SUFFICIENT_TEXT_CHARS = 80;
export const MIN_SUFFICIENT_WORDS = 12;

const REDIRECT_STATUS_CODES = new Set<number>([301, 302, 303, 307, 308]);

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
}

export interface WebsiteContentSnapshot extends WebsiteContentSummary {
  readonly h1Headings: ReadonlyArray<string>;
  readonly h2Headings: ReadonlyArray<string>;
  readonly h3Headings: ReadonlyArray<string>;
  readonly sampleLinks: ReadonlyArray<string>;
  readonly textExcerpt: string;
}

export interface SingleContentHopResult {
  readonly statusCode: number;
  readonly locationHeader: string | null;
  readonly contentType: string | null;
  readonly body: string;
  readonly bytesRead: number;
}

export interface FetchWebsiteSnapshotOptions {
  readonly protocol?: 'https' | 'http';
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxBytes?: number;
  readonly dnsLookup?: DnsLookupFn;
  readonly singleContentHopImpl?: (
    target: ValidatedResolvedHost,
    timeoutMs: number,
    maxBytes: number,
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

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    });
}

function normalizeWhitespace(input: string): string {
  return decodeHtmlEntities(input).replace(/\s+/g, ' ').trim();
}

function stripTags(input: string): string {
  return normalizeWhitespace(input.replace(/<[^>]+>/g, ' '));
}

function extractMetaAttribute(html: string, namePattern: RegExp): string | null {
  const metaTagRegex = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaTagRegex.exec(html)) !== null) {
    const tag = match[0];
    const nameMatch = /\b(?:name|property)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
    const attrName = nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '';
    if (!namePattern.test(attrName)) {
      continue;
    }
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
    const content = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? '';
    const cleaned = normalizeWhitespace(content);
    if (cleaned.length > 0) {
      return cleaned.slice(0, 500);
    }
  }
  return null;
}

function extractHeadings(html: string, tagName: 'h1' | 'h2' | 'h3', maxCount: number): string[] {
  const regex = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const text = stripTags(match[1] ?? '');
    if (text.length > 0) {
      results.push(text.slice(0, 200));
      if (results.length >= maxCount) {
        break;
      }
    }
  }
  return results;
}

function countAllHeadings(html: string, tagName: 'h1' | 'h2' | 'h3'): number {
  const regex = new RegExp(`<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`, 'gi');
  const matches = html.match(regex);
  return matches ? matches.length : 0;
}

function analyzeLinks(
  html: string,
  baseUrl: string,
): {
  readonly linkCount: number;
  readonly internalLinkCount: number;
  readonly externalLinkCount: number;
  readonly hasMailtoLink: boolean;
  readonly hasTelLink: boolean;
  readonly sampleLinks: ReadonlyArray<string>;
} {
  let baseHostname = '';
  try {
    baseHostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    baseHostname = '';
  }

  const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let linkCount = 0;
  let internalLinkCount = 0;
  let externalLinkCount = 0;
  let hasMailtoLink = false;
  let hasTelLink = false;
  const sampleLinks: string[] = [];

  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    const href = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    const label = stripTags(match[4] ?? '').slice(0, 60);
    if (!href) continue;

    linkCount += 1;
    const lowerHref = href.toLowerCase();
    if (lowerHref.startsWith('mailto:')) {
      hasMailtoLink = true;
    } else if (lowerHref.startsWith('tel:')) {
      hasTelLink = true;
    } else if (
      lowerHref.startsWith('/') ||
      lowerHref.startsWith('#') ||
      (!lowerHref.startsWith('http://') && !lowerHref.startsWith('https://'))
    ) {
      internalLinkCount += 1;
    } else {
      try {
        const parsedHost = new URL(href).hostname.toLowerCase();
        if (baseHostname && (parsedHost === baseHostname || parsedHost.endsWith(`.${baseHostname}`))) {
          internalLinkCount += 1;
        } else {
          externalLinkCount += 1;
        }
      } catch {
        externalLinkCount += 1;
      }
    }

    if (sampleLinks.length < 15 && !lowerHref.startsWith('javascript:')) {
      const display = label ? `${label} (${href.slice(0, 80)})` : href.slice(0, 80);
      sampleLinks.push(display);
    }
  }

  return {
    linkCount,
    internalLinkCount,
    externalLinkCount,
    hasMailtoLink,
    hasTelLink,
    sampleLinks,
  };
}

function detectContactForm(html: string): boolean {
  const formRegex = /<form\b[^>]*>[\s\S]*?<\/form>/gi;
  let match: RegExpExecArray | null;
  while ((match = formRegex.exec(html)) !== null) {
    const formHtml = match[0];
    if (
      /\btype\s*=\s*["']?email["']?/i.test(formHtml) ||
      /<textarea\b/i.test(formHtml) ||
      /\b(?:contact|message|inquiry|quote|demo|consult|phone)\b/i.test(formHtml)
    ) {
      return true;
    }
  }
  return false;
}

function isReadableContentType(contentType: string | null, body: string): boolean {
  if (!contentType) {
    return /<(?:!doctype\s+html|html|head|body|title)\b/i.test(body);
  }
  const normalized = contentType.toLowerCase();
  return (
    normalized.includes('text/html') ||
    normalized.includes('application/xhtml+xml') ||
    normalized.includes('text/plain')
  );
}

/**
 * Pure deterministic HTML signal extractor for real fetched website markup.
 * Never executes scripts or fabricates scores.
 */
export function extractWebsiteContentSignals(params: {
  readonly finalUrl: string;
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly bytesRead: number;
  readonly html: string;
  readonly fetchError?: string | null;
}): WebsiteContentSnapshot {
  const fetchError = params.fetchError ?? null;
  const html = params.html;

  if (fetchError || params.httpStatus === null) {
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
      h1Headings: [],
      h2Headings: [],
      h3Headings: [],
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
      insufficientReason: fetchError ?? 'Unable to retrieve website HTML content',
      fetchError,
    };
  }

  if (params.httpStatus < 200 || params.httpStatus >= 400) {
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
      h1Headings: [],
      h2Headings: [],
      h3Headings: [],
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
      insufficientReason: `Target website returned HTTP ${params.httpStatus}; insufficient live content for AI analysis`,
      fetchError: null,
    };
  }

  if (!isReadableContentType(params.contentType, html)) {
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
      h1Headings: [],
      h2Headings: [],
      h3Headings: [],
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
      insufficientReason: `Unsupported content type (${params.contentType ?? 'unknown'}) for AI content analysis`,
      fetchError: null,
    };
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const titleRaw = titleMatch?.[1] ? stripTags(titleMatch[1]) : '';
  const title = titleRaw.length > 0 ? titleRaw.slice(0, 300) : null;

  const metaDescription = extractMetaAttribute(html, /^description$/i);
  const hasViewportMeta = extractMetaAttribute(html, /^viewport$/i) !== null;
  const hasCanonicalLink = /<link\b[^>]*\brel\s*=\s*(?:"[^"]*\bcanonical\b[^"]*"|'[^']*\bcanonical\b[^']*'|canonical\b)/i.test(
    html,
  );
  const hasStructuredData = /<script\b[^>]*\btype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json')/i.test(
    html,
  );

  const langMatch = /<html\b[^>]*\blang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(html);
  const langRaw = (langMatch?.[1] ?? langMatch?.[2] ?? langMatch?.[3] ?? '').trim();
  const lang = langRaw.length > 0 ? langRaw.slice(0, 32) : null;

  const h1Count = countAllHeadings(html, 'h1');
  const h2Count = countAllHeadings(html, 'h2');
  const h3Count = countAllHeadings(html, 'h3');
  const h1Headings = extractHeadings(html, 'h1', 6);
  const h2Headings = extractHeadings(html, 'h2', 10);
  const h3Headings = extractHeadings(html, 'h3', 10);

  const linkMetrics = analyzeLinks(html, params.finalUrl);
  const formCount = (html.match(/<form\b/gi) ?? []).length;
  const hasContactForm = detectContactForm(html);

  const imgTags = html.match(/<img\b[^>]*>/gi) ?? [];
  const imageCount = imgTags.length;
  let imagesMissingAlt = 0;
  for (const imgTag of imgTags) {
    const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(imgTag);
    const altVal = (altMatch?.[1] ?? altMatch?.[2] ?? altMatch?.[3] ?? '').trim();
    if (!altMatch || altVal.length === 0) {
      imagesMissingAlt += 1;
    }
  }

  // Strip non-visible blocks before computing visible body text
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const visibleSource = bodyMatch?.[1] ?? html;
  const stripped = visibleSource
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const visibleText = stripTags(stripped);
  const words = visibleText.length > 0 ? visibleText.split(/\s+/).filter(Boolean) : [];
  const wordCount = words.length;
  const textExcerpt = visibleText.slice(0, MAX_TEXT_EXCERPT_CHARS);

  const sufficientContent =
    textExcerpt.length >= MIN_SUFFICIENT_TEXT_CHARS && wordCount >= MIN_SUFFICIENT_WORDS;

  const insufficientReason = sufficientContent
    ? null
    : `Extracted visible text (${textExcerpt.length} chars, ${wordCount} words) is below the minimum threshold (${MIN_SUFFICIENT_TEXT_CHARS} chars, ${MIN_SUFFICIENT_WORDS} words) required for grounded AI content analysis`;

  return {
    finalUrl: params.finalUrl,
    httpStatus: params.httpStatus,
    contentType: params.contentType,
    bytesRead: params.bytesRead,
    title,
    metaDescription,
    lang,
    h1Count,
    h2Count,
    h3Count,
    h1Headings,
    h2Headings,
    h3Headings,
    sampleLinks: linkMetrics.sampleLinks,
    textExcerpt,
    wordCount,
    linkCount: linkMetrics.linkCount,
    internalLinkCount: linkMetrics.internalLinkCount,
    externalLinkCount: linkMetrics.externalLinkCount,
    imageCount,
    imagesMissingAlt,
    formCount,
    hasContactForm,
    hasMailtoLink: linkMetrics.hasMailtoLink,
    hasTelLink: linkMetrics.hasTelLink,
    hasViewportMeta,
    hasCanonicalLink,
    hasStructuredData,
    sufficientContent,
    insufficientReason,
    fetchError: null,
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
  };
}

function decodeResponseBuffer(rawBuffer: Buffer, encodingHeader: string | undefined): string {
  const encoding = (encodingHeader ?? '').trim().toLowerCase();
  try {
    if (encoding === 'gzip') {
      return zlib.gunzipSync(rawBuffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8');
    }
    if (encoding === 'deflate') {
      return zlib.inflateSync(rawBuffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8');
    }
    if (encoding === 'br') {
      return zlib
        .brotliDecompressSync(rawBuffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
        .toString('utf8');
    }
  } catch {
    // Fall back to raw UTF-8 decoding if decompression fails on truncated/malformed stream
  }
  return rawBuffer.toString('utf8');
}

/**
 * Executes a single IP-pinned HTTP/HTTPS GET request reading at most `maxBytes`
 * of response body so untrusted servers cannot exhaust memory.
 */
export function defaultSingleContentHop(
  target: ValidatedResolvedHost,
  timeoutMs: number = DEFAULT_CONTENT_TIMEOUT_MS,
  maxBytes: number = MAX_HTML_BYTES,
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
      'Accept-Encoding': 'gzip, deflate, identity',
    };

    const onResponse = (res: http.IncomingMessage): void => {
      const statusCode = res.statusCode ?? 0;
      const rawLocation = res.headers.location;
      const locationHeader =
        typeof rawLocation === 'string' && rawLocation.length > 0 ? rawLocation : null;
      const rawContentType = res.headers['content-type'];
      const contentType =
        typeof rawContentType === 'string' && rawContentType.length > 0
          ? rawContentType.split(';')[0]?.trim() ?? rawContentType
          : null;
      const contentEncoding =
        typeof res.headers['content-encoding'] === 'string'
          ? res.headers['content-encoding']
          : undefined;

      // Do not buffer redirect bodies or non-readable binary payloads
      if (REDIRECT_STATUS_CODES.has(statusCode) && locationHeader) {
        res.resume();
        res.destroy();
        finishOk({
          statusCode,
          locationHeader,
          contentType,
          body: '',
          bytesRead: 0,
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
        });
        return;
      }

      const chunks: Buffer[] = [];
      let bytesRead = 0;

      const completeBody = (): void => {
        const buffer = Buffer.concat(chunks, bytesRead);
        const body = decodeResponseBuffer(buffer, contentEncoding);
        finishOk({
          statusCode,
          locationHeader: null,
          contentType,
          body,
          bytesRead,
        });
      };

      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maxBytes - bytesRead;
        if (remaining <= 0) {
          res.destroy();
          completeBody();
          return;
        }
        if (buf.length > remaining) {
          chunks.push(buf.subarray(0, remaining));
          bytesRead += remaining;
          res.destroy();
          completeBody();
          return;
        }
        chunks.push(buf);
        bytesRead += buf.length;
      });

      res.once('end', completeBody);
      res.once('close', completeBody);
      res.once('error', (err: Error) => {
        if (bytesRead > 0) {
          completeBody();
          return;
        }
        finishErr(err);
      });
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
 * Fetches bounded real HTML content from a validated public host while
 * enforcing IP pinning and full SSRF + DNS revalidation on every redirect hop.
 */
export async function fetchWebsiteSnapshot(
  initialTarget: ValidatedResolvedHost,
  options: FetchWebsiteSnapshotOptions = {},
): Promise<WebsiteContentSnapshot> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTENT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_CONTENT_REDIRECTS;
  const maxBytes = options.maxBytes ?? MAX_HTML_BYTES;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const singleHop = options.singleContentHopImpl ?? defaultSingleContentHop;

  let currentTarget = options.protocol
    ? buildProtocolTarget(initialTarget, options.protocol)
    : initialTarget;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let response: SingleContentHopResult;
    try {
      response = await singleHop(currentTarget, timeoutMs, maxBytes);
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

      // Mandatory SSRF + DNS revalidation of EVERY redirect hop
      currentTarget = await resolveAndValidateHost(nextAbsoluteUrl, dnsLookup);
      continue;
    }

    return extractWebsiteContentSignals({
      finalUrl: currentTarget.normalizedUrl,
      httpStatus: response.statusCode,
      contentType: response.contentType,
      bytesRead: response.bytesRead,
      html: response.body,
    });
  }

  return extractWebsiteContentSignals({
    finalUrl: currentTarget.normalizedUrl,
    httpStatus: null,
    contentType: null,
    bytesRead: 0,
    html: '',
    fetchError: 'Redirect loop terminated',
  });
}
