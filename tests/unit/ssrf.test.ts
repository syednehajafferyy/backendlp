import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/utils/ApiError';
import { probeHttpSafely } from '../../src/utils/domainProbe';
import {
  isPublicIpAddress,
  resolveAndValidateHost,
  validateAuditTargetUrl,
  type DnsLookupFn,
} from '../../src/utils/ssrf';

describe('SSRF, DNS rebinding, and redirect revalidation protection', () => {
  it('blocks loopback, private, link-local, metadata, CGNAT, ULA, and IPv4-mapped IPv6 addresses', () => {
    const blockedIps = [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fe80::1',
      'fe80::1%eth0',
      'fc00::1',
      'fd12:3456:789a::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.5',
      '::ffff:192.168.0.10',
    ];

    for (const ip of blockedIps) {
      expect(isPublicIpAddress(ip), `Expected blocked IP: ${ip}`).toBe(false);
    }

    expect(isPublicIpAddress('93.184.216.34')).toBe(true);
    expect(isPublicIpAddress('1.1.1.1')).toBe(true);
    expect(isPublicIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);
  });

  it('rejects localhost, internal hosts, IP literals, unsafe ports, credentials, and bad protocols', () => {
    const blockedTargets = [
      'localhost',
      'http://localhost/',
      'https://sub.localhost',
      'metadata.google.internal',
      'redis.internal',
      'printer.local',
      'http://127.0.0.1',
      'http://2130706433',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'gopher://example.com:70',
      'https://user:pass@example.com',
      'https://example.com:6379',
      'https://example.com:5432',
      'http://example.com:8080',
    ];

    for (const target of blockedTargets) {
      expect(() => validateAuditTargetUrl(target), `Expected blocked: ${target}`).toThrowError(
        ApiError,
      );
    }

    const valid = validateAuditTargetUrl('https://Acme-School.org:443/about');
    expect(valid.hostname).toBe('acme-school.org');
    expect(valid.port).toBe(443);
    expect(valid.protocol).toBe('https:');
  });

  it('validates EVERY resolved DNS record and pins a public IP for outbound connections', async () => {
    const publicDns: DnsLookupFn = vi.fn(async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    const resolved = await resolveAndValidateHost('example.com', publicDns);
    expect(resolved.resolvedIp).toBe('93.184.216.34');
    expect(resolved.family).toBe(4);

    // Dual-record DNS poisoning: one public IP + one loopback IP -> MUST block
    const mixedDns: DnsLookupFn = vi.fn(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
    await expect(resolveAndValidateHost('rebind.example.com', mixedDns)).rejects.toThrow(
      /SSRF/i,
    );

    // IPv4-mapped metadata IPv6 returned by DNS -> MUST block
    const mappedMetadataDns: DnsLookupFn = vi.fn(async () => [
      { address: '::ffff:169.254.169.254', family: 6 },
    ]);
    await expect(resolveAndValidateHost('meta.example.com', mappedMetadataDns)).rejects.toThrow(
      /SSRF/i,
    );

    // Empty DNS result -> DNS_RESOLUTION_FAILED
    const emptyDns: DnsLookupFn = vi.fn(async () => []);
    await expect(resolveAndValidateHost('missing.example.com', emptyDns)).rejects.toThrow(
      /No DNS records/i,
    );
  });

  it('revalidates every redirect destination and blocks redirect SSRF and DNS rebinding attacks', async () => {
    const initialDns: DnsLookupFn = async (hostname: string) => {
      if (hostname === 'public.example.com') {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      if (hostname === 'rebind-target.example.com') {
        return [{ address: '10.0.0.42', family: 4 }];
      }
      if (hostname === 'www.public.example.com') {
        return [{ address: '93.184.216.35', family: 4 }];
      }
      return [];
    };

    const initialTarget = await resolveAndValidateHost('public.example.com', initialDns);

    // 1. Redirect directly to AWS metadata endpoint -> BLOCKED before second hop
    const hopSpyMetadata = vi.fn(async () => ({
      statusCode: 302,
      locationHeader: 'http://169.254.169.254/latest/meta-data/',
      elapsedMs: 12,
    }));
    await expect(
      probeHttpSafely(initialTarget, {
        dnsLookup: initialDns,
        singleHttpHopImpl: hopSpyMetadata,
      }),
    ).rejects.toThrow(/SSRF/i);
    expect(hopSpyMetadata).toHaveBeenCalledTimes(1);

    // 2. Redirect to hostname whose DNS resolves to private 10.0.0.42 -> BLOCKED
    const hopSpyRebind = vi.fn(async () => ({
      statusCode: 301,
      locationHeader: 'https://rebind-target.example.com/secret',
      elapsedMs: 15,
    }));
    await expect(
      probeHttpSafely(initialTarget, {
        dnsLookup: initialDns,
        singleHttpHopImpl: hopSpyRebind,
      }),
    ).rejects.toThrow(/SSRF/i);
    expect(hopSpyRebind).toHaveBeenCalledTimes(1);

    // 3. Safe public redirect -> allowed, pinned IP updated, chain recorded
    const hopSpySafe = vi
      .fn()
      .mockResolvedValueOnce({
        statusCode: 301,
        locationHeader: 'https://www.public.example.com/home',
        elapsedMs: 25,
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        locationHeader: null,
        elapsedMs: 40,
      });

    const okResult = await probeHttpSafely(initialTarget, {
      dnsLookup: initialDns,
      singleHttpHopImpl: hopSpySafe,
    });
    expect(okResult.httpStatus).toBe(200);
    expect(okResult.responseTimeMs).toBe(65);
    expect(okResult.redirectChain).toEqual(['https://www.public.example.com/home']);
    expect(hopSpySafe).toHaveBeenCalledTimes(2);
    expect(hopSpySafe.mock.calls[1]?.[0].resolvedIp).toBe('93.184.216.35');

    // 4. Connection failure handled cleanly without crashing
    const failedProbe = await probeHttpSafely(initialTarget, {
      dnsLookup: initialDns,
      singleHttpHopImpl: async () => {
        throw new Error('HTTP probe timed out after 8000ms');
      },
    });
    expect(failedProbe.httpStatus).toBeNull();
    expect(failedProbe.httpError).toContain('timed out');
  });
});

