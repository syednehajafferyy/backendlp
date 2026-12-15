import dns from 'node:dns';
import ipaddr from 'ipaddr.js';
import { ApiError } from './ApiError';

const HOSTNAME_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const BLOCKED_EXACT_HOSTNAMES = new Set<string>([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
]);

const BLOCKED_HOSTNAME_SUFFIXES: ReadonlyArray<string> = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.lan',
  '.localdomain',
];

const ALLOWED_PROTOCOLS = new Set<string>(['http:', 'https:']);

export interface ResolvedAddressRecord {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<ResolvedAddressRecord>>;

export interface ValidatedUrlTarget {
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: number;
  readonly path: string;
  readonly normalizedUrl: string;
}

export interface ValidatedResolvedHost extends ValidatedUrlTarget {
  readonly resolvedIp: string;
  readonly family: 4 | 6;
  readonly allResolvedIps: ReadonlyArray<string>;
}

/**
 * Returns true ONLY when the IP address is a globally routable public unicast IP.
 * Rejects loopback, RFC1918 private, link-local / cloud metadata (169.254.0.0/16),
 * CGNAT (100.64.0.0/10), unspecified (0.0.0.0/8, ::), IPv6 ULA (fc00::/7),
 * multicast, broadcast, reserved ranges, and IPv4-mapped IPv6 addresses pointing
 * to any non-public IPv4 range (e.g. ::ffff:127.0.0.1, ::ffff:169.254.169.254).
 */
export function isPublicIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '');
  // Strip IPv6 zone ID (e.g. fe80::1%eth0) — zone-scoped addresses are never public
  if (cleaned.includes('%') || !ipaddr.isValid(cleaned)) {
    return false;
  }

  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(cleaned);
  } catch {
    return false;
  }

  if (parsed instanceof ipaddr.IPv6) {
    if (parsed.isIPv4MappedAddress()) {
      const mappedV4 = parsed.toIPv4Address();
      return mappedV4.range() === 'unicast';
    }
    return parsed.range() === 'unicast';
  }

  return parsed.range() === 'unicast';
}

function isSafeStandardPort(protocol: 'http:' | 'https:', rawPort: string): boolean {
  if (rawPort === '') return true;
  if (protocol === 'https:' && rawPort === '443') return true;
  if (protocol === 'http:' && rawPort === '80') return true;
  return false;
}

/**
 * Validates protocol, absence of embedded credentials, safe default port (80/443 only),
 * non-IP public RFC-1123 hostname syntax, and blocked internal hostnames/suffixes.
 */
export function validateAuditTargetUrl(input: string): ValidatedUrlTarget {
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || /[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    throw ApiError.badRequest('Invalid audit target URL or hostname', 'SSRF_BLOCKED');
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw ApiError.badRequest('Malformed audit target URL', 'SSRF_BLOCKED');
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw ApiError.badRequest(
      `Unsupported protocol "${parsed.protocol}" in audit target`,
      'SSRF_BLOCKED',
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw ApiError.badRequest(
      'Embedded credentials are not permitted in audit target URLs',
      'SSRF_BLOCKED',
    );
  }

  const protocol: 'http:' | 'https:' = parsed.protocol === 'http:' ? 'http:' : 'https:';
  if (!isSafeStandardPort(protocol, parsed.port)) {
    throw ApiError.badRequest(
      `Port "${parsed.port}" is not permitted for domain auditing (only standard HTTP/HTTPS ports 80 and 443 are allowed)`,
      'SSRF_BLOCKED',
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const unbracketed = hostname.replace(/^\[|\]$/g, '');

  if (hostname.length < 4 || hostname.length > 253) {
    throw ApiError.badRequest('Invalid target hostname length', 'SSRF_BLOCKED');
  }

  // Reject direct IP literals (including decimal/hex/octal normalized by URL parser and IPv6)
  if (ipaddr.isValid(unbracketed)) {
    throw ApiError.badRequest(
      'Direct IP address literals are blocked by SSRF policy',
      'SSRF_BLOCKED',
    );
  }

  if (
    BLOCKED_EXACT_HOSTNAMES.has(hostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw ApiError.badRequest(
      `Target hostname "${hostname}" is blocked by SSRF policy`,
      'SSRF_BLOCKED',
    );
  }

  const labels = hostname.split('.');
  if (labels.length < 2) {
    throw ApiError.badRequest('Target hostname must be a fully qualified domain name', 'SSRF_BLOCKED');
  }

  for (const label of labels) {
    if (!HOSTNAME_LABEL_REGEX.test(label)) {
      throw ApiError.badRequest('Target hostname contains invalid characters', 'SSRF_BLOCKED');
    }
  }

  const tld = labels[labels.length - 1] ?? '';
  if (tld.length < 2 || /^\d+$/.test(tld)) {
    throw ApiError.badRequest('Target hostname has an invalid top-level domain', 'SSRF_BLOCKED');
  }

  const port = protocol === 'https:' ? 443 : 80;
  const path = `${parsed.pathname || '/'}${parsed.search || ''}`;

  return {
    protocol,
    hostname,
    port,
    path,
    normalizedUrl: `${protocol}//${hostname}${path}`,
  };
}

export async function defaultDnsLookup(
  hostname: string,
): Promise<ReadonlyArray<ResolvedAddressRecord>> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));
}

/**
 * Full SSRF + DNS rebinding validation:
 * 1. Validates URL syntax, protocol, port, credentials, and hostname policy.
 * 2. Resolves ALL DNS A & AAAA records.
 * 3. Rejects if zero records or if ANY resolved address is non-public.
 * 4. Returns a pinned public IP + family to bind directly to the outbound socket,
 *    preventing TOCTOU DNS rebinding.
 */
export async function resolveAndValidateHost(
  target: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<ValidatedResolvedHost> {
  const validatedUrl = validateAuditTargetUrl(target);

  let records: ReadonlyArray<ResolvedAddressRecord>;
  try {
    records = await dnsLookup(validatedUrl.hostname);
  } catch {
    throw ApiError.badRequest(
      `Unable to resolve DNS for target hostname "${validatedUrl.hostname}"`,
      'DNS_RESOLUTION_FAILED',
    );
  }

  if (records.length === 0) {
    throw ApiError.badRequest(
      `No DNS records found for target hostname "${validatedUrl.hostname}"`,
      'DNS_RESOLUTION_FAILED',
    );
  }

  for (const record of records) {
    if (!isPublicIpAddress(record.address)) {
      throw ApiError.badRequest(
        `Target hostname "${validatedUrl.hostname}" resolves to a restricted/private IP address and is blocked by SSRF policy`,
        'SSRF_BLOCKED',
      );
    }
  }

  const preferred =
    records.find((r) => r.family === 4) ??
    records.find((r) => r.family === 6) ??
    records[0];

  if (!preferred || (preferred.family !== 4 && preferred.family !== 6)) {
    throw ApiError.badRequest('Unable to determine valid IP family for target host', 'SSRF_BLOCKED');
  }

  return {
    ...validatedUrl,
    resolvedIp: preferred.address,
    family: preferred.family,
    allResolvedIps: records.map((r) => r.address),
  };
}
