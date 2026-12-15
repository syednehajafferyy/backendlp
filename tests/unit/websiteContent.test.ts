import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/utils/ApiError';
import {
  extractWebsiteContentSignals,
  fetchWebsiteSnapshot,
} from '../../src/utils/websiteContent';
import type { ValidatedResolvedHost } from '../../src/utils/ssrf';

const SAMPLE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <title>Northwind Logistics — Regional Freight Solutions</title>
    <meta name="description" content="Reliable regional freight and warehouse management for B2B distributors." />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="canonical" href="https://northwind.example/" />
    <script type="application/ld+json">{"@type":"Organization"}</script>
    <style>.hidden { display: none; }</style>
  </head>
  <body>
    <script>console.log('should not appear in text excerpt');</script>
    <h1>Modern B2B Freight &amp; Logistics</h1>
    <h2>Same-Day Regional Delivery</h2>
    <h2>Warehouse Distribution</h2>
    <h3>Cold-Chain Support</h3>
    <p>Northwind Logistics helps industrial manufacturers ship palletized inventory across twelve regional hubs with live tracking and guaranteed delivery windows.</p>
    <a href="/quote">Request a Quote</a>
    <a href="https://partner.example.org/docs">Partner Docs</a>
    <a href="mailto:sales@northwind.example">Email Sales</a>
    <a href="tel:+15550109999">Call Us</a>
    <form action="/contact"><input type="email" /></form>
    <img src="/truck.jpg" alt="Freight truck" />
    <img src="/logo.png" />
  </body>
</html>`;

describe('websiteContent extractor & SSRF-hardened fetcher', () => {
  it('extracts structured HTML metadata and visible text while stripping scripts and styles', () => {
    const snapshot = extractWebsiteContentSignals({
      finalUrl: 'https://northwind.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: SAMPLE_HTML.length,
      html: SAMPLE_HTML,
    });

    expect(snapshot.sufficientContent).toBe(true);
    expect(snapshot.insufficientReason).toBeNull();
    expect(snapshot.title).toBe('Northwind Logistics — Regional Freight Solutions');
    expect(snapshot.metaDescription).toContain('Reliable regional freight');
    expect(snapshot.lang).toBe('en');
    expect(snapshot.h1Count).toBe(1);
    expect(snapshot.h2Count).toBe(2);
    expect(snapshot.h3Count).toBe(1);
    expect(snapshot.h1Headings).toEqual(['Modern B2B Freight & Logistics']);
    expect(snapshot.h3Headings).toEqual(['Cold-Chain Support']);
    expect(snapshot.linkCount).toBe(4);
    expect(snapshot.internalLinkCount).toBe(1);
    expect(snapshot.externalLinkCount).toBe(1);
    expect(snapshot.hasMailtoLink).toBe(true);
    expect(snapshot.hasTelLink).toBe(true);
    expect(snapshot.formCount).toBe(1);
    expect(snapshot.hasContactForm).toBe(true);
    expect(snapshot.imageCount).toBe(2);
    expect(snapshot.imagesMissingAlt).toBe(1);
    expect(snapshot.hasViewportMeta).toBe(true);
    expect(snapshot.hasCanonicalLink).toBe(true);
    expect(snapshot.hasStructuredData).toBe(true);
    expect(snapshot.textExcerpt).not.toContain('should not appear');
    expect(snapshot.textExcerpt).toContain('industrial manufacturers');
    expect(snapshot.wordCount).toBeGreaterThanOrEqual(20);
  });

  it('marks HTTP errors, non-HTML types, and minimal text as insufficient content', () => {
    const notFound = extractWebsiteContentSignals({
      finalUrl: 'https://missing.example/',
      httpStatus: 404,
      contentType: 'text/html',
      bytesRead: 50,
      html: '<html><body>Not found</body></html>',
    });
    expect(notFound.sufficientContent).toBe(false);
    expect(notFound.insufficientReason).toContain('HTTP 404');

    const pdf = extractWebsiteContentSignals({
      finalUrl: 'https://files.example/report.pdf',
      httpStatus: 200,
      contentType: 'application/pdf',
      bytesRead: 0,
      html: '',
    });
    expect(pdf.sufficientContent).toBe(false);
    expect(pdf.insufficientReason).toContain('Unsupported content type');

    const sparse = extractWebsiteContentSignals({
      finalUrl: 'https://sparse.example/',
      httpStatus: 200,
      contentType: 'text/html',
      bytesRead: 40,
      html: '<html><body><p>Coming soon.</p></body></html>',
    });
    expect(sparse.sufficientContent).toBe(false);
    expect(sparse.insufficientReason).toContain('below the minimum threshold');
  });

  it('revalidates redirects and blocks SSRF redirect targets', async () => {
    const target: ValidatedResolvedHost = {
      hostname: 'northwind.example',
      protocol: 'https:',
      port: 443,
      path: '/',
      normalizedUrl: 'https://northwind.example/',
      resolvedIp: '93.184.216.34',
      family: 4,
      allResolvedIps: ['93.184.216.34'],
    };

    await expect(
      fetchWebsiteSnapshot(target, {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        singleContentHopImpl: async () => ({
          statusCode: 302,
          locationHeader: 'http://127.0.0.1:6379/',
          contentType: 'text/html',
          body: '',
          bytesRead: 0,
        }),
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'SSRF_BLOCKED',
    } satisfies Partial<ApiError>);
  });
});
