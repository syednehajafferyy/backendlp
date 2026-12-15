import { describe, expect, it } from 'vitest';
import { renderAuditOutreachEmail } from '../../src/utils/emailTemplate';

describe('Branded HTML audit email template', () => {
  it('renders responsive HTML and plain-text fallback with all diagnostic metrics', () => {
    const rendered = renderAuditOutreachEmail({
      workspaceName: 'LeadPulse Demo Agency',
      companyName: 'Acme Academy Group',
      domain: 'acme-school.org',
      performanceScore: 42,
      seoScore: 58,
      sslValid: true,
      httpStatus: 200,
      responseTimeMs: 1450,
      opportunityScore: 74,
      executedAtIso: '2026-12-11T08:00:00.000Z',
      customMessage: 'We noticed slow mobile load times on your admissions page.',
    });

    expect(rendered.subject).toBe(
      'Website Performance & Security Audit for Acme Academy Group (acme-school.org)',
    );
    expect(rendered.html).toContain('<!doctype html>');
    expect(rendered.html).toContain('42/100');
    expect(rendered.html).toContain('58/100');
    expect(rendered.html).toContain('Valid HTTPS');
    expect(rendered.html).toContain('1450 ms');
    expect(rendered.html).toContain('Opportunity Index: 74/100');
    expect(rendered.html).toContain('We noticed slow mobile load times');
    expect(rendered.text).toContain('Performance Score : 42/100');
    expect(rendered.text).toContain('SEO Score         : 58/100');
    expect(rendered.text).toContain('Opportunity Index : 74/100');
  });

  it('escapes XSS/HTML payloads and neutralizes CRLF header injection in subjects', () => {
    const rendered = renderAuditOutreachEmail({
      workspaceName: 'Agency <b>Pro</b>',
      companyName: '<script>alert(1)</script>Evil\r\nBcc: leak@evil.test',
      domain: 'evil.example.org',
      performanceScore: 20,
      seoScore: 30,
      sslValid: false,
      httpStatus: null,
      responseTimeMs: 2200,
      opportunityScore: 92,
      executedAtIso: '2026-12-11T08:00:00.000Z',
      customMessage: '<img src=x onerror="alert(1)">',
    });

    expect(rendered.subject).not.toContain('\r');
    expect(rendered.subject).not.toContain('\n');
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).not.toContain('<img src=x');
    expect(rendered.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(rendered.html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(rendered.html).toContain('Attention Required');
  });

  it('renders Gemini-primary audit outreach emails with real findings and zero fake Lighthouse scores', () => {
    const rendered = renderAuditOutreachEmail({
      workspaceName: 'LeadPulse Demo Agency',
      companyName: 'Northwind Logistics',
      domain: 'northwind.example',
      performanceScore: 0,
      seoScore: 0,
      sslValid: true,
      httpStatus: 200,
      responseTimeMs: 410,
      opportunityScore: 26,
      executedAtIso: '2026-12-14T08:00:00.000Z',
      auditEngine: 'GEMINI',
      aiSummary: 'Clear regional freight offering with missing image alt text and canonical tag.',
      aiOutreachAngle: 'Quick SEO and accessibility improvements can lift B2B quote requests.',
      aiFindings: [
        {
          category: 'ACCESSIBILITY',
          severity: 'MEDIUM',
          title: 'Images missing alt text',
          evidence: '2 of 3 images lack alt attributes.',
          recommendation: 'Add descriptive alt attributes to all content images.',
        },
      ],
    });

    expect(rendered.subject).toBe(
      'Website Audit & Optimization Report for Northwind Logistics (northwind.example)',
    );
    expect(rendered.html).toContain('AI Website Audit Findings (Gemini)');
    expect(rendered.html).toContain('Images missing alt text');
    expect(rendered.html).toContain('2 of 3 images lack alt attributes.');
    expect(rendered.html).toContain('Valid HTTPS');
    expect(rendered.html).not.toContain('Performance Score');
    expect(rendered.html).not.toContain('0/100');
    expect(rendered.text).not.toContain('Performance Score');
    expect(rendered.text).toContain('AI Website Audit Summary (Gemini):');
  });
});

