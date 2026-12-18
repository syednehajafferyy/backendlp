import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import tls from 'node:tls';
import { ApiError } from './ApiError';
import {
  defaultDnsLookup,
  resolveAndValidateHost,
  type DnsLookupFn,
  type ValidatedResolvedHost,
} from './ssrf';

export const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
export const MAX_AUDIT_REDIRECTS = 3;

const REDIRECT_STATUS_CODES = new Set<number>([301, 302, 303, 307, 308]);

export interface CapturedResponseHeaders {
  readonly strictTransportSecurity: string | null;
  readonly contentSecurityPolicy: string | null;
  readonly xFrameOptions: string | null;
  readonly xContentTypeOptions: string | null;
  readonly referrerPolicy: string | null;
  readonly permissionsPolicy: string | null;
  readonly xRobotsTag: string | null;
  readonly contentEncoding: string | null;
  readonly cacheControl: string | null;
  readonly server: string | null;
}

export interface HttpToHttpsRedirectResult {
  readonly tested: boolean;
  readonly redirectsToHttps: boolean;
  readonly statusCode: number | null;
  readonly location: string | null;
  readonly error: string | null;
}

export interface TlsProbeResult {
  readonly sslValid: boolean;
  readonly sslExpiresAt: string | null;
  readonly sslDaysRemaining: number | null;
  readonly sslProtocol: string | null;
  readonly sslIssuer: string | null;
  readonly sslError: string | null;
}

export interface HttpProbeResult {
  readonly httpStatus: number | null;
  readonly responseTimeMs: number;
  readonly finalUrl: string;
  readonly redirectChain: ReadonlyArray<string>;
  readonly httpError: string | null;
  readonly responseHeaders?: CapturedResponseHeaders;
  readonly httpToHttpsRedirect?: HttpToHttpsRedirectResult;
}

export interface DomainHealthProbeResult extends TlsProbeResult, HttpProbeResult {}

export interface DomainProbeOptions {
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly dnsLookup?: DnsLookupFn;
  readonly tlsProbeImpl?: (
    target: ValidatedResolvedHost,
    timeoutMs: number,
  ) => Promise<TlsProbeResult>;
  readonly singleHttpHopImpl?: (
    target: ValidatedResolvedHost,
    timeoutMs: number,
  ) => Promise<SingleHttpHopResult>;
  readonly skipHttpToHttpsCheck?: boolean;
}

export interface SingleHttpHopResult {
  readonly statusCode: number;
  readonly locationHeader: string | null;
  readonly elapsedMs: number;
  readonly headers?: CapturedResponseHeaders;
}

function readSingleHeader(
  headers: http.IncomingHttpHeaders,
  name: string,
): string | null {
  const val = headers[name.toLowerCase()];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed.slice(0, 500) : null;
  }
  if (Array.isArray(val) && val.length > 0) {
    const joined = val.join(', ').trim();
    return joined.length > 0 ? joined.slice(0, 500) : null;
  }
  return null;
}

export function extractCapturedHeaders(
  headers: http.IncomingHttpHeaders,
): CapturedResponseHeaders {
  return {
    strictTransportSecurity: readSingleHeader(headers, 'strict-transport-security'),
    contentSecurityPolicy: readSingleHeader(headers, 'content-security-policy'),
    xFrameOptions: readSingleHeader(headers, 'x-frame-options'),
    xContentTypeOptions: readSingleHeader(headers, 'x-content-type-options'),
    referrerPolicy: readSingleHeader(headers, 'referrer-policy'),
    permissionsPolicy: readSingleHeader(headers, 'permissions-policy'),
    xRobotsTag: readSingleHeader(headers, 'x-robots-tag'),
    contentEncoding: readSingleHeader(headers, 'content-encoding'),
    cacheControl: readSingleHeader(headers, 'cache-control'),
    server: readSingleHeader(headers, 'server'),
  };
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

/**
 * Performs an IP-pinned TLS handshake against port 443 using SNI=hostname
 * so the OS never executes a second DNS lookup (mitigating DNS rebinding).
 */
export function defaultTlsProbe(
  target: ValidatedResolvedHost,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<TlsProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: TlsProbeResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const socket = tls.connect({
      host: target.resolvedIp,
      port: 443,
      servername: target.hostname,
      rejectUnauthorized: false,
      timeout: timeoutMs,
    });

    socket.setTimeout(timeoutMs);

    socket.once('secureConnect', () => {
      try {
        const peerCert = socket.getPeerCertificate(false);
        const protocol = socket.getProtocol();
        const hasCert = peerCert && Object.keys(peerCert).length > 0;

        let sslExpiresAt: string | null = null;
        let sslDaysRemaining: number | null = null;
        let isExpired = false;

        if (hasCert && typeof peerCert.valid_to === 'string') {
          const expiryDate = new Date(peerCert.valid_to);
          if (!Number.isNaN(expiryDate.getTime())) {
            sslExpiresAt = expiryDate.toISOString();
            const diffMs = expiryDate.getTime() - Date.now();
            sslDaysRemaining = Math.floor(diffMs / (1000 * 60 * 60 * 24));
            isExpired = diffMs <= 0;
          }
        }

        const identityError = hasCert
          ? tls.checkServerIdentity(target.hostname, peerCert)
          : new Error('No TLS certificate presented by server');

        const issuerOrg =
          hasCert && peerCert.issuer && typeof peerCert.issuer.O === 'string'
            ? peerCert.issuer.O
            : hasCert && peerCert.issuer && typeof peerCert.issuer.CN === 'string'
              ? peerCert.issuer.CN
              : null;

        const sslValid =
          socket.authorized === true && !identityError && !isExpired && hasCert;

        const authErrMessage = socket.authorizationError
          ? String(socket.authorizationError)
          : identityError
            ? identityError.message
            : isExpired
              ? 'Certificate expired'
              : null;

        socket.end();
        finish({
          sslValid,
          sslExpiresAt,
          sslDaysRemaining,
          sslProtocol: protocol,
          sslIssuer: issuerOrg,
          sslError: sslValid ? null : authErrMessage,
        });
      } catch (err: unknown) {
        socket.destroy();
        finish({
          sslValid: false,
          sslExpiresAt: null,
          sslDaysRemaining: null,
          sslProtocol: null,
          sslIssuer: null,
          sslError: err instanceof Error ? err.message : 'TLS inspection failed',
        });
      }
    });

    socket.once('timeout', () => {
      socket.destroy();
      finish({
        sslValid: false,
        sslExpiresAt: null,
        sslDaysRemaining: null,
        sslProtocol: null,
        sslIssuer: null,
        sslError: `TLS handshake timed out after ${timeoutMs}ms`,
      });
    });

    socket.once('error', (err: Error) => {
      socket.destroy();
      finish({
        sslValid: false,
        sslExpiresAt: null,
        sslDaysRemaining: null,
        sslProtocol: null,
        sslIssuer: null,
        sslError: err.message || 'TLS connection failed',
      });
    });
  });
}

/**
 * Executes a single IP-pinned HTTP/HTTPS GET request without following redirects.
 */
export function defaultSingleHttpHop(
  target: ValidatedResolvedHost,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<SingleHttpHopResult> {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    let settled = false;

    const finishOk = (result: SingleHttpHopResult): void => {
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
      'User-Agent': 'LeadPulse-AuditBot/2.0',
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br',
    };

    const onResponse = (res: http.IncomingMessage): void => {
      const elapsedMs = Math.max(1, Date.now() - startMs);
      const statusCode = res.statusCode ?? 0;
      const rawLocation = res.headers.location;
      const locationHeader =
        typeof rawLocation === 'string' && rawLocation.length > 0
          ? rawLocation
          : null;
      const headers = extractCapturedHeaders(res.headers);

      res.resume();
      res.destroy();

      finishOk({ statusCode, locationHeader, elapsedMs, headers });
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
      req.destroy(new Error(`HTTP probe timed out after ${timeoutMs}ms`));
    });

    req.once('error', (err: Error) => {
      finishErr(err);
    });

    req.end();
  });
}

/**
 * Probes port 80 (`http://`) on the validated host to verify whether plaintext HTTP
 * redirects cleanly to HTTPS (never throws; returns honest `tested: false` on timeout).
 */
export async function probeHttpToHttpsRedirect(
  target: ValidatedResolvedHost,
  timeoutMs = 3_500,
  singleHop: (
    hopTarget: ValidatedResolvedHost,
    hopTimeoutMs: number,
  ) => Promise<SingleHttpHopResult> = defaultSingleHttpHop,
): Promise<HttpToHttpsRedirectResult> {
  const httpTarget: ValidatedResolvedHost = {
    ...target,
    protocol: 'http:',
    port: 80,
    normalizedUrl: `http://${target.hostname}${target.path}`,
  };

  try {
    const hop = await singleHop(httpTarget, timeoutMs);
    const isRedirect = REDIRECT_STATUS_CODES.has(hop.statusCode) && hop.locationHeader !== null;
    let redirectsToHttps = false;
    if (isRedirect && hop.locationHeader) {
      try {
        const resolved = new URL(hop.locationHeader, httpTarget.normalizedUrl);
        redirectsToHttps = resolved.protocol === 'https:';
      } catch {
        redirectsToHttps = hop.locationHeader.trim().toLowerCase().startsWith('https://');
      }
    }

    return {
      tested: true,
      redirectsToHttps,
      statusCode: hop.statusCode,
      location: hop.locationHeader,
      error: null,
    };
  } catch (err: unknown) {
    return {
      tested: false,
      redirectsToHttps: false,
      statusCode: null,
      location: null,
      error: err instanceof Error ? err.message : 'HTTP port 80 unreachable',
    };
  }
}

/**
 * Executes an IP-pinned HTTP/HTTPS probe while re-running full SSRF + DNS validation
 * on every redirect hop (blocking redirects to localhost, private networks, metadata IPs,
 * unsafe ports, or non-HTTP(S) protocols).
 */
export async function probeHttpSafely(
  initialTarget: ValidatedResolvedHost,
  options: DomainProbeOptions = {},
): Promise<HttpProbeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_AUDIT_REDIRECTS;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const singleHop = options.singleHttpHopImpl ?? defaultSingleHttpHop;

  let currentTarget = initialTarget;
  const redirectChain: string[] = [];
  let totalElapsedMs = 0;
  let lastHeaders: CapturedResponseHeaders | undefined;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let response: SingleHttpHopResult;
    try {
      response = await singleHop(currentTarget, timeoutMs);
    } catch (err: unknown) {
      return {
        httpStatus: null,
        responseTimeMs: Math.max(1, totalElapsedMs),
        finalUrl: currentTarget.normalizedUrl,
        redirectChain,
        httpError: err instanceof Error ? err.message : 'HTTP probe failed',
        ...(lastHeaders ? { responseHeaders: lastHeaders } : {}),
      };
    }

    totalElapsedMs += response.elapsedMs;
    if (response.headers) {
      lastHeaders = response.headers;
    }

    if (REDIRECT_STATUS_CODES.has(response.statusCode) && response.locationHeader) {
      if (hop >= maxRedirects) {
        return {
          httpStatus: response.statusCode,
          responseTimeMs: totalElapsedMs,
          finalUrl: currentTarget.normalizedUrl,
          redirectChain,
          httpError: `Exceeded maximum redirect limit (${maxRedirects})`,
          ...(lastHeaders ? { responseHeaders: lastHeaders } : {}),
        };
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

      const nextTarget = await resolveAndValidateHost(nextAbsoluteUrl, dnsLookup);
      redirectChain.push(nextTarget.normalizedUrl);
      currentTarget = nextTarget;
      continue;
    }

    return {
      httpStatus: response.statusCode,
      responseTimeMs: totalElapsedMs,
      finalUrl: currentTarget.normalizedUrl,
      redirectChain,
      httpError: null,
      ...(lastHeaders ? { responseHeaders: lastHeaders } : {}),
    };
  }

  return {
    httpStatus: null,
    responseTimeMs: Math.max(1, totalElapsedMs),
    finalUrl: currentTarget.normalizedUrl,
    redirectChain,
    httpError: 'Redirect loop terminated',
    ...(lastHeaders ? { responseHeaders: lastHeaders } : {}),
  };
}

export async function probeDomainHealth(
  target: ValidatedResolvedHost,
  options: DomainProbeOptions = {},
): Promise<DomainHealthProbeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const tlsProbe = options.tlsProbeImpl ?? defaultTlsProbe;
  const singleHop = options.singleHttpHopImpl ?? defaultSingleHttpHop;

  const [tlsResult, httpResult, httpToHttpsRedirect] = await Promise.all([
    tlsProbe(target, timeoutMs),
    probeHttpSafely(target, options),
    options.skipHttpToHttpsCheck
      ? Promise.resolve<HttpToHttpsRedirectResult | undefined>(undefined)
      : probeHttpToHttpsRedirect(target, Math.min(timeoutMs, 3_500), singleHop),
  ]);

  return {
    ...tlsResult,
    ...httpResult,
    ...(httpToHttpsRedirect ? { httpToHttpsRedirect } : {}),
  };
}
