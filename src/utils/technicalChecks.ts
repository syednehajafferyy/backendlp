import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import zlib from 'node:zlib';
import {
  defaultDnsLookup,
  resolveAndValidateHost,
  type DnsLookupFn,
  type ValidatedResolvedHost,
} from './ssrf';

export const TECHNICAL_PROBE_TIMEOUT_MS = 3_500;
export const MAX_ROBOTS_BYTES = 65_536;
export const MAX_SITEMAP_BYTES = 262_144;
export const MAX_SAMPLED_LINKS = 6;
const REDIRECT_STATUSES = new Set<number>([301, 302, 303, 307, 308]);

export interface RobotsTxtResult {
  readonly tested: boolean;
  readonly url: string;
  readonly httpStatus: number | null;
  readonly exists: boolean;
  readonly blocksAllCrawlers: boolean;
  readonly disallowedPathCount: number;
  readonly sitemapUrls: ReadonlyArray<string>;
  readonly error: string | null;
}

export interface SitemapXmlResult {
  readonly tested: boolean;
  readonly url: string;
  readonly httpStatus: number | null;
  readonly exists: boolean;
  readonly validXml: boolean;
  readonly sitemapType: 'urlset' | 'sitemapindex' | 'unknown';
  readonly urlCount: number;
  readonly error: string | null;
}

export interface SampledLinkCheckItem {
  readonly url: string;
  readonly linkType: 'internal' | 'external';
  readonly statusCode: number | null;
  readonly redirected: boolean;
  readonly finalUrl: string | null;
  readonly outcome: 'OK' | 'REDIRECTED' | 'BROKEN' | 'UNVERIFIED';
  readonly note: string | null;
}

export interface SampledLinksResult {
  readonly testedCount: number;
  readonly okCount: number;
  readonly redirectedCount: number;
  readonly brokenCount: number;
  readonly unverifiedCount: number;
  readonly items: ReadonlyArray<SampledLinkCheckItem>;
}

export interface TechnicalCrawlSignals {
  readonly robotsTxt: RobotsTxtResult;
  readonly sitemapXml: SitemapXmlResult;
  readonly sampledLinks: SampledLinksResult;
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

interface BoundedTextFetchResult {
  readonly statusCode: number;
  readonly location: string | null;
  readonly contentType: string | null;
  readonly text: string;
}

function fetchBoundedTextHop(
  target: ValidatedResolvedHost,
  method: 'GET' | 'HEAD',
  timeoutMs: number,
  maxBytes: number,
): Promise<BoundedTextFetchResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishOk = (res: BoundedTextFetchResult): void => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const pinnedLookup = createPinnedLookup(target.resolvedIp, target.family);
    const headers = {
      Host: target.hostname,
      'User-Agent': 'LeadPulse-AuditBot/2.0',
      Accept: 'text/plain,application/xml,text/xml,text/html,*/*;q=0.5',
      'Accept-Encoding': 'gzip, deflate, br, identity',
    };

    const onResponse = (res: http.IncomingMessage): void => {
      const statusCode = res.statusCode ?? 0;
      const location =
        typeof res.headers.location === 'string' && res.headers.location.length > 0
          ? res.headers.location
          : null;
      const contentType =
        typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : null;
      const encoding =
        typeof res.headers['content-encoding'] === 'string'
          ? res.headers['content-encoding'].trim().toLowerCase()
          : '';

      if (method === 'HEAD' || REDIRECT_STATUSES.has(statusCode) || maxBytes === 0) {
        res.resume();
        res.destroy();
        finishOk({ statusCode, location, contentType, text: '' });
        return;
      }

      const chunks: Buffer[] = [];
      let bytesRead = 0;

      const complete = (): void => {
        const raw = Buffer.concat(chunks, bytesRead);
        let decoded = raw;
        try {
          if (encoding === 'gzip' || encoding === 'x-gzip') {
            decoded = zlib.gunzipSync(raw, { maxOutputLength: maxBytes * 4 });
          } else if (encoding === 'br') {
            decoded = zlib.brotliDecompressSync(raw, { maxOutputLength: maxBytes * 4 });
          } else if (encoding === 'deflate') {
            decoded = zlib.inflateSync(raw, { maxOutputLength: maxBytes * 4 });
          }
        } catch {
          // Use raw prefix if truncated compressed stream on robots/sitemap
        }
        finishOk({
          statusCode,
          location,
          contentType,
          text: decoded.toString('utf8'),
        });
      };

      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maxBytes - bytesRead;
        if (remaining <= 0) {
          res.destroy();
          complete();
          return;
        }
        if (buf.length > remaining) {
          chunks.push(buf.subarray(0, remaining));
          bytesRead += remaining;
          res.destroy();
          complete();
          return;
        }
        chunks.push(buf);
        bytesRead += buf.length;
      });
      res.once('end', complete);
      res.once('close', complete);
      res.once('error', (err: Error) => {
        if (bytesRead > 0) {
          complete();
        } else {
          finishErr(err);
        }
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
              method,
              servername: target.hostname,
              lookup: pinnedLookup,
              rejectUnauthorized: false,
              timeout: timeoutMs,
              headers,
            },
            onResponse,
          )
        : http.request(
            {
              protocol: 'http:',
              hostname: target.hostname,
              port: target.port,
              path: target.path,
              method,
              lookup: pinnedLookup,
              timeout: timeoutMs,
              headers,
            },
            onResponse,
          );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Probe timed out after ${timeoutMs}ms`));
    });
    req.once('error', finishErr);
    req.end();
  });
}

async function fetchBoundedTextFollowingRedirects(
  url: string,
  method: 'GET' | 'HEAD',
  timeoutMs: number,
  maxBytes: number,
  dnsLookup: DnsLookupFn,
  maxRedirects = 2,
): Promise<{
  readonly finalUrl: string;
  readonly statusCode: number;
  readonly redirected: boolean;
  readonly contentType: string | null;
  readonly text: string;
}> {
  let current = await resolveAndValidateHost(url, dnsLookup);
  let redirected = false;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetchBoundedTextHop(current, method, timeoutMs, maxBytes);
    if (REDIRECT_STATUSES.has(res.statusCode) && res.location && hop < maxRedirects) {
      const nextUrl = new URL(res.location, current.normalizedUrl).toString();
      current = await resolveAndValidateHost(nextUrl, dnsLookup);
      redirected = true;
      continue;
    }
    return {
      finalUrl: current.normalizedUrl,
      statusCode: res.statusCode,
      redirected,
      contentType: res.contentType,
      text: res.text,
    };
  }

  return {
    finalUrl: current.normalizedUrl,
    statusCode: 0,
    redirected,
    contentType: null,
    text: '',
  };
}

export function parseRobotsTxt(rawText: string): {
  readonly blocksAllCrawlers: boolean;
  readonly disallowedPathCount: number;
  readonly sitemapUrls: string[];
} {
  const lines = rawText.split(/\r?\n/);

  interface AgentGroupState {
    disallowAll: boolean;
    allowRoot: boolean;
  }

  let currentAgents: string[] = [];
  let seenRuleInGroup = false;
  const groups = new Map<string, AgentGroupState>();

  let disallowedPathCount = 0;
  const sitemapSet = new Set<string>();

  const ensureGroup = (agent: string): AgentGroupState | null => {
    if (agent !== '*' && agent !== 'googlebot') {
      return null;
    }
    const existing = groups.get(agent);
    if (existing) return existing;
    const created: AgentGroupState = { disallowAll: false, allowRoot: false };
    groups.set(agent, created);
    return created;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const directive = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (directive === 'user-agent') {
      // RFC 9309: consecutive User-agent lines share one rule group;
      // a User-agent line after Allow/Disallow starts a new group.
      if (seenRuleInGroup) {
        currentAgents = [];
        seenRuleInGroup = false;
      }
      const normalizedAgent = value.toLowerCase();
      currentAgents.push(normalizedAgent);
      ensureGroup(normalizedAgent);
    } else if (directive === 'disallow') {
      seenRuleInGroup = true;
      if (value.length > 0) {
        disallowedPathCount += 1;
      }
      if (value === '/' || value === '/*') {
        for (const agent of currentAgents) {
          const grp = ensureGroup(agent);
          if (grp) grp.disallowAll = true;
        }
      }
    } else if (directive === 'allow') {
      seenRuleInGroup = true;
      // RFC 9309: Allow: / or Allow: /$ explicitly permits crawling the root page
      if (value === '/' || value === '/$') {
        for (const agent of currentAgents) {
          const grp = ensureGroup(agent);
          if (grp) grp.allowRoot = true;
        }
      }
    } else if (directive === 'sitemap' && /^https?:\/\//i.test(value)) {
      sitemapSet.add(value);
    }
  }

  // RFC 9309 precedence: if an explicit Googlebot group exists, it overrides User-agent: *
  const googlebotGroup = groups.get('googlebot');
  const wildcardGroup = groups.get('*');
  const blocksAllCrawlers = googlebotGroup
    ? googlebotGroup.disallowAll && !googlebotGroup.allowRoot
    : Boolean(wildcardGroup && wildcardGroup.disallowAll && !wildcardGroup.allowRoot);

  return {
    blocksAllCrawlers,
    disallowedPathCount,
    sitemapUrls: Array.from(sitemapSet).slice(0, 5),
  };
}

export function parseSitemapXml(rawText: string): {
  readonly validXml: boolean;
  readonly sitemapType: 'urlset' | 'sitemapindex' | 'unknown';
  readonly urlCount: number;
} {
  const trimmed = rawText.trim();
  const hasUrlset = /<(?:\w+:)?urlset\b/i.test(trimmed);
  const hasSitemapIndex = /<(?:\w+:)?sitemapindex\b/i.test(trimmed);
  const hasXmlDecl = trimmed.startsWith('<?xml') || hasUrlset || hasSitemapIndex;
  const locMatches = trimmed.match(/<(?:\w+:)?loc\b[^>]*>[\s\S]*?<\/(?:\w+:)?loc>/gi) ?? [];
  const sitemapType: 'urlset' | 'sitemapindex' | 'unknown' = hasSitemapIndex
    ? 'sitemapindex'
    : hasUrlset
      ? 'urlset'
      : 'unknown';
  const validXml = hasXmlDecl && (hasUrlset || hasSitemapIndex);

  return {
    validXml,
    sitemapType,
    urlCount: locMatches.length,
  };
}

export async function probeRobotsTxt(
  originUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
  timeoutMs: number = TECHNICAL_PROBE_TIMEOUT_MS,
): Promise<RobotsTxtResult> {
  const robotsUrl = new URL('/robots.txt', originUrl).toString();
  try {
    const res = await fetchBoundedTextFollowingRedirects(
      robotsUrl,
      'GET',
      timeoutMs,
      MAX_ROBOTS_BYTES,
      dnsLookup,
    );
    const looksLikeHtml = /<!doctype\s+html|<html\b/i.test(res.text.slice(0, 512));
    const exists = res.statusCode >= 200 && res.statusCode < 300 && !looksLikeHtml;
    const parsed = exists
      ? parseRobotsTxt(res.text)
      : { blocksAllCrawlers: false, disallowedPathCount: 0, sitemapUrls: [] };

    return {
      tested: true,
      url: res.finalUrl,
      httpStatus: res.statusCode,
      exists,
      blocksAllCrawlers: parsed.blocksAllCrawlers,
      disallowedPathCount: parsed.disallowedPathCount,
      sitemapUrls: parsed.sitemapUrls,
      error: null,
    };
  } catch (err: unknown) {
    return {
      tested: false,
      url: robotsUrl,
      httpStatus: null,
      exists: false,
      blocksAllCrawlers: false,
      disallowedPathCount: 0,
      sitemapUrls: [],
      error: err instanceof Error ? err.message : 'robots.txt probe failed',
    };
  }
}

export async function probeSitemapXml(
  originUrl: string,
  candidateSitemapUrls: ReadonlyArray<string> = [],
  dnsLookup: DnsLookupFn = defaultDnsLookup,
  timeoutMs: number = TECHNICAL_PROBE_TIMEOUT_MS,
): Promise<SitemapXmlResult> {
  const candidates = [
    ...candidateSitemapUrls.slice(0, 2),
    new URL('/sitemap.xml', originUrl).toString(),
  ];
  const uniqueCandidates = Array.from(new Set(candidates));
  let lastResult: SitemapXmlResult | null = null;

  for (const candidateUrl of uniqueCandidates) {
    try {
      const res = await fetchBoundedTextFollowingRedirects(
        candidateUrl,
        'GET',
        timeoutMs,
        MAX_SITEMAP_BYTES,
        dnsLookup,
      );
      const parsed = parseSitemapXml(res.text);
      const exists = res.statusCode >= 200 && res.statusCode < 300;
      const result: SitemapXmlResult = {
        tested: true,
        url: res.finalUrl,
        httpStatus: res.statusCode,
        exists,
        validXml: exists && parsed.validXml,
        sitemapType: exists ? parsed.sitemapType : 'unknown',
        urlCount: exists ? parsed.urlCount : 0,
        error: null,
      };
      if (result.validXml) {
        return result;
      }
      lastResult = result;
    } catch (err: unknown) {
      lastResult = {
        tested: false,
        url: candidateUrl,
        httpStatus: null,
        exists: false,
        validXml: false,
        sitemapType: 'unknown',
        urlCount: 0,
        error: err instanceof Error ? err.message : 'sitemap.xml probe failed',
      };
    }
  }

  return (
    lastResult ?? {
      tested: false,
      url: new URL('/sitemap.xml', originUrl).toString(),
      httpStatus: null,
      exists: false,
      validXml: false,
      sitemapType: 'unknown',
      urlCount: 0,
      error: 'No sitemap URL could be tested',
    }
  );
}

/**
 * Safely tests a bounded sample of extracted page links (up to MAX_SAMPLED_LINKS)
 * with SSRF validation. Only confirmed 404/410/5xx responses count as BROKEN;
 * bot-blocking 401/403/429 or timeouts are honestly recorded as UNVERIFIED.
 */
export async function probeSampledLinks(
  links: ReadonlyArray<{ readonly url: string; readonly linkType: 'internal' | 'external' }>,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
  timeoutMs: number = TECHNICAL_PROBE_TIMEOUT_MS,
): Promise<SampledLinksResult> {
  const internal = links.filter((l) => l.linkType === 'internal').slice(0, 4);
  const external = links.filter((l) => l.linkType === 'external').slice(0, 2);
  const selected = [...internal, ...external].slice(0, MAX_SAMPLED_LINKS);

  if (selected.length === 0) {
    return {
      testedCount: 0,
      okCount: 0,
      redirectedCount: 0,
      brokenCount: 0,
      unverifiedCount: 0,
      items: [],
    };
  }

  const items: SampledLinkCheckItem[] = await Promise.all(
    selected.map(async (entry): Promise<SampledLinkCheckItem> => {
      try {
        let res = await fetchBoundedTextFollowingRedirects(
          entry.url,
          'HEAD',
          timeoutMs,
          0,
          dnsLookup,
          2,
        );
        // Retry with GET when server rejects HEAD (405 Method Not Allowed / 501)
        if (res.statusCode === 405 || res.statusCode === 501) {
          res = await fetchBoundedTextFollowingRedirects(
            entry.url,
            'GET',
            timeoutMs,
            0,
            dnsLookup,
            2,
          );
        }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          return {
            url: entry.url,
            linkType: entry.linkType,
            statusCode: res.statusCode,
            redirected: res.redirected,
            finalUrl: res.finalUrl,
            outcome: res.redirected ? 'REDIRECTED' : 'OK',
            note: res.redirected ? `Redirected to ${res.finalUrl}` : null,
          };
        }

        if (res.statusCode === 404 || res.statusCode === 410 || res.statusCode >= 500) {
          return {
            url: entry.url,
            linkType: entry.linkType,
            statusCode: res.statusCode,
            redirected: res.redirected,
            finalUrl: res.finalUrl,
            outcome: 'BROKEN',
            note: `Returned HTTP ${res.statusCode}`,
          };
        }

        // 401/403/429 or remaining 3xx cannot be proven broken (often bot protection or auth-gated)
        return {
          url: entry.url,
          linkType: entry.linkType,
          statusCode: res.statusCode,
          redirected: res.redirected,
          finalUrl: res.finalUrl,
          outcome: 'UNVERIFIED',
          note: `Returned HTTP ${res.statusCode} (could not verify as broken)`,
        };
      } catch (err: unknown) {
        return {
          url: entry.url,
          linkType: entry.linkType,
          statusCode: null,
          redirected: false,
          finalUrl: null,
          outcome: 'UNVERIFIED',
          note: err instanceof Error ? err.message : 'Link check could not complete',
        };
      }
    }),
  );

  let okCount = 0;
  let redirectedCount = 0;
  let brokenCount = 0;
  let unverifiedCount = 0;

  for (const item of items) {
    if (item.outcome === 'OK') okCount += 1;
    else if (item.outcome === 'REDIRECTED') redirectedCount += 1;
    else if (item.outcome === 'BROKEN') brokenCount += 1;
    else unverifiedCount += 1;
  }

  return {
    testedCount: items.length,
    okCount,
    redirectedCount,
    brokenCount,
    unverifiedCount,
    items,
  };
}

export async function collectTechnicalCrawlSignals(params: {
  readonly baseUrl: string;
  readonly sampledLinkCandidates: ReadonlyArray<{
    readonly url: string;
    readonly linkType: 'internal' | 'external';
  }>;
  readonly dnsLookup?: DnsLookupFn;
  readonly timeoutMs?: number;
}): Promise<TechnicalCrawlSignals> {
  const dnsLookup = params.dnsLookup ?? defaultDnsLookup;
  const timeoutMs = params.timeoutMs ?? TECHNICAL_PROBE_TIMEOUT_MS;

  const [robotsTxt, sampledLinks] = await Promise.all([
    probeRobotsTxt(params.baseUrl, dnsLookup, timeoutMs),
    probeSampledLinks(params.sampledLinkCandidates, dnsLookup, timeoutMs),
  ]);

  const sitemapXml = await probeSitemapXml(
    params.baseUrl,
    robotsTxt.sitemapUrls,
    dnsLookup,
    timeoutMs,
  );

  return {
    robotsTxt,
    sitemapXml,
    sampledLinks,
  };
}
