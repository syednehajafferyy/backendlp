import { describe, expect, it } from 'vitest';
import {
  createLeadBodySchema,
  listLeadsQuerySchema,
  normalizeAndValidateDomain,
  updateLeadBodySchema,
} from '../../src/schemas/lead.schema';

describe('Lead Zod schemas and domain normalization', () => {
  it('normalizes valid public domains and strips URL schemes, paths, and trailing dots', () => {
    expect(normalizeAndValidateDomain('acme-school.org')).toBe('acme-school.org');
    expect(normalizeAndValidateDomain('  HTTPS://Sub.Acme-School.ORG./about?q=1 ')).toBe(
      'sub.acme-school.org',
    );
    expect(normalizeAndValidateDomain('http://Example.COM')).toBe('example.com');
  });

  it('rejects IP literals, localhost, internal suffixes, ports, credentials, and malformed hosts', () => {
    const blocked = [
      'localhost',
      'sub.localhost',
      '127.0.0.1',
      '169.254.169.254',
      '10.0.0.1',
      '192.168.1.1',
      '::1',
      '[::1]',
      'intranet.local',
      'service.internal',
      'user:pass@acme.com',
      'acme.com:8080',
      'not a domain',
      'singlelabel',
      '123.456',
    ];

    for (const candidate of blocked) {
      expect(normalizeAndValidateDomain(candidate), `Expected blocked: ${candidate}`).toBeNull();
    }
  });

  it('sanitizes XSS in companyName and blocks mass-assignment fields on create/update', () => {
    const valid = createLeadBodySchema.safeParse({
      companyName: '<script>alert(1)</script>Acme <b>Academy</b>',
      domain: 'HTTPS://Acme-School.ORG/',
      contactEmail: 'IT@Acme-School.ORG',
    });

    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.companyName).toBe('Acme Academy');
      expect(valid.data.domain).toBe('acme-school.org');
      expect(valid.data.contactEmail).toBe('it@acme-school.org');
    }

    const withWorkspaceId = createLeadBodySchema.safeParse({
      companyName: 'Acme Academy',
      domain: 'acme-school.org',
      contactEmail: 'it@acme-school.org',
      workspaceId: '550e8400-e29b-41d4-a716-446655440000',
    });
    expect(withWorkspaceId.success).toBe(false);

    const emptyPatch = updateLeadBodySchema.safeParse({});
    expect(emptyPatch.success).toBe(false);
  });

  it('applies pagination/sorting defaults and rejects invalid or unknown query params', () => {
    const defaults = listLeadsQuerySchema.parse({});
    expect(defaults).toEqual({
      page: 1,
      limit: 10,
      sortBy: 'createdAt',
      sortOrder: 'desc',
    });

    expect(listLeadsQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(listLeadsQuerySchema.safeParse({ page: '0' }).success).toBe(false);
    expect(listLeadsQuerySchema.safeParse({ status: 'UNKNOWN' }).success).toBe(false);
    expect(listLeadsQuerySchema.safeParse({ sortBy: 'passwordHash' }).success).toBe(false);
    expect(listLeadsQuerySchema.safeParse({ sortOrder: 'up' }).success).toBe(false);
    expect(listLeadsQuerySchema.safeParse({ workspaceId: 'evil' }).success).toBe(false);
  });
});

