import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/utils/ApiError';
import type { ValidatedResolvedHost } from '../../src/utils/ssrf';
import {
  decodeHtmlBuffer,
  decodeResponseBuffer,
  defaultSingleContentHop,
  extractWebsiteContentSignals,
  fetchWebsiteSnapshot,
} from '../../src/utils/websiteContent';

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
    <script>console.log('should not appear in text excerpt'); const fake = '<h1>Not a real heading</h1><img src="/fake.png" /><a href="/fake">Fake</a>';</script>
    <h1>Modern B2B Freight &amp; Logistics</h1>
    <h2>Same-Day Regional Delivery</h2>
    <h2>Warehouse Distribution</h2>
    <h3>Cold-Chain Support</h3>
    <h4>Temperature Monitoring</h4>
    <h5>Regional Fleet Specs</h5>
    <h6>Compliance Standards</h6>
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

async function withTestHttpServer(
  handler: http.RequestListener,
  run: (target: ValidatedResolvedHost) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const target: ValidatedResolvedHost = {
    hostname: 'test-site.example',
    protocol: 'http:',
    port,
    path: '/',
    normalizedUrl: `http://test-site.example:${port}/`,
    resolvedIp: '127.0.0.1',
    family: 4,
    allResolvedIps: ['127.0.0.1'],
  };

  try {
    await run(target);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('websiteContent extractor & SSRF-hardened fetcher', () => {
  it('extracts structured HTML metadata, H1-H6 headings, and visible text while ignoring script/style strings', () => {
    const snapshot = extractWebsiteContentSignals({
      finalUrl: 'https://northwind.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: SAMPLE_HTML.length,
      html: SAMPLE_HTML,
    });

    expect(snapshot.sufficientContent).toBe(true);
    expect(snapshot.insufficientReason).toBeNull();
    expect(snapshot.extractionQuality).toBe('COMPLETE_HTML');
    expect(snapshot.decodedOk).toBe(true);
    expect(snapshot.htmlDetected).toBe(true);
    expect(snapshot.domInspectable).toBe(true);
    expect(snapshot.botBlocked).toBe(false);
    expect(snapshot.jsRenderedShell).toBe(false);
    expect(snapshot.extractionWarnings).toEqual([]);
    expect(snapshot.title).toBe('Northwind Logistics — Regional Freight Solutions');
    expect(snapshot.metaDescription).toContain('Reliable regional freight');
    expect(snapshot.lang).toBe('en');
    // Verifies <h1>, <img>, <a> inside <script> were NOT counted
    expect(snapshot.h1Count).toBe(1);
    expect(snapshot.h2Count).toBe(2);
    expect(snapshot.h3Count).toBe(1);
    expect(snapshot.h4Count).toBe(1);
    expect(snapshot.h5Count).toBe(1);
    expect(snapshot.h6Count).toBe(1);
    expect(snapshot.h1Headings).toEqual(['Modern B2B Freight & Logistics']);
    expect(snapshot.h3Headings).toEqual(['Cold-Chain Support']);
    expect(snapshot.h4Headings).toEqual(['Temperature Monitoring']);
    expect(snapshot.h5Headings).toEqual(['Regional Fleet Specs']);
    expect(snapshot.h6Headings).toEqual(['Compliance Standards']);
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
    expect(snapshot.textExcerpt).not.toContain('Not a real heading');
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
    expect(pdf.extractionQuality).toBe('NON_HTML');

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

  it('streams and decompresses large (>512KB) gzip and brotli Pinterest-style SPA responses without binary corruption', async () => {
    // Build a realistic ~750 KB Pinterest-like SPA HTML shell (exceeds the old 512 KB cap!)
    const preloadFiller = '<link rel="preload" as="image" href="https://i.pinimg.com/img.jpg"/>'.repeat(
      11_000,
    );
    const pinterestLikeHtml = `<!DOCTYPE html><html lang="en"><head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Pinterest</title>
      <meta name="description" content="Discover recipes, home ideas, style inspiration and other ideas to try." />
      <link rel="canonical" href="https://www.pinterest.com/" />
      <script type="application/ld+json">{"@type":"WebSite","name":"Pinterest"}</script>
      ${preloadFiller}
    </head><body>
      <div data-reactcontainer="true" id="__PWS_ROOT__"></div>
      <script src="https://s.pinimg.com/webapp/runtime.js"></script>
      <script src="https://s.pinimg.com/webapp/vendor.js"></script>
      <script src="https://s.pinimg.com/webapp/app.js"></script>
    </body></html>`;

    expect(Buffer.byteLength(pinterestLikeHtml, 'utf8')).toBeGreaterThan(700_000);

    // 1. Verify Gzip streaming (>512KB decompressed)
    const gzipped = zlib.gzipSync(Buffer.from(pinterestLikeHtml, 'utf8'));
    await withTestHttpServer(
      (_req, res) => {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Encoding': 'gzip',
        });
        res.end(gzipped);
      },
      async (target) => {
        const hop = await defaultSingleContentHop(target);
        expect(hop.decodedOk).toBe(true);
        expect(hop.decodeError).toBeNull();
        expect(hop.truncated).toBe(false);
        expect(hop.contentEncoding).toBe('gzip');
        expect(hop.decompressedBytes).toBe(Buffer.byteLength(pinterestLikeHtml, 'utf8'));

        const snapshot = extractWebsiteContentSignals({
          finalUrl: 'https://www.pinterest.com/',
          httpStatus: hop.statusCode,
          contentType: hop.contentType,
          bytesRead: hop.bytesRead,
          html: hop.body,
          charset: hop.charset,
          contentEncoding: hop.contentEncoding,
          decompressedBytes: hop.decompressedBytes,
          truncated: hop.truncated,
          decodedOk: hop.decodedOk,
          decodeError: hop.decodeError,
        });

        expect(snapshot.decodedOk).toBe(true);
        expect(snapshot.htmlDetected).toBe(true);
        expect(snapshot.extractionQuality).toBe('JS_RENDERED_SHELL');
        expect(snapshot.jsRenderedShell).toBe(true);
        expect(snapshot.domInspectable).toBe(false);
        expect(snapshot.sufficientContent).toBe(true);
        expect(snapshot.title).toBe('Pinterest');
        expect(snapshot.metaDescription).toContain('Discover recipes');
        expect(snapshot.hasViewportMeta).toBe(true);
        expect(snapshot.hasCanonicalLink).toBe(true);
        expect(snapshot.hasStructuredData).toBe(true);
        expect(snapshot.wordCount).toBe(0);
        expect(snapshot.extractionWarnings?.length).toBeGreaterThan(0);
        expect(snapshot.extractionWarnings?.[0]).toContain('client-side JavaScript');
        expect(snapshot.uninspectableElements).toContain('H1-H6 headings');
      },
    );

    // 2. Verify Brotli streaming
    const brotlied = zlib.brotliCompressSync(Buffer.from(pinterestLikeHtml, 'utf8'));
    await withTestHttpServer(
      (req, res) => {
        expect(req.headers['accept-encoding']).toContain('br');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Encoding': 'br',
        });
        res.end(brotlied);
      },
      async (target) => {
        const hop = await defaultSingleContentHop(target);
        expect(hop.decodedOk).toBe(true);
        expect(hop.contentEncoding).toBe('br');
        expect(hop.body).toContain('<title>Pinterest</title>');
      },
    );
  });

  it('never falls back to parsing raw binary garbage when gzip decompression fails or raw gzip bytes arrive', async () => {
    const corruptGzip = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);

    // 1. Streaming hop rejects corrupted gzip cleanly
    await withTestHttpServer(
      (_req, res) => {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Encoding': 'gzip',
        });
        res.end(corruptGzip);
      },
      async (target) => {
        const hop = await defaultSingleContentHop(target);
        expect(hop.decodedOk).toBe(false);
        expect(hop.body).toBe('');
        expect(hop.decodeError).toContain('Failed to decompress');

        const snapshot = extractWebsiteContentSignals({
          finalUrl: target.normalizedUrl,
          httpStatus: hop.statusCode,
          contentType: hop.contentType,
          bytesRead: hop.bytesRead,
          html: hop.body,
          decodedOk: hop.decodedOk,
          decodeError: hop.decodeError,
        });

        expect(snapshot.sufficientContent).toBe(false);
        expect(snapshot.extractionQuality).toBe('DECODE_FAILED');
        expect(snapshot.decodedOk).toBe(false);
        expect(snapshot.domInspectable).toBe(false);
        expect(snapshot.wordCount).toBe(0);
      },
    );

    // 2. Direct buffer helper also refuses silent UTF-8 binary fallback
    const bufResult = decodeResponseBuffer(corruptGzip, 'gzip');
    expect(bufResult.decodedOk).toBe(false);
    expect(bufResult.text).toBe('');

    // 3. Binary gibberish text passed directly into extractor is rejected as DECODE_FAILED
    const binaryGibberish = `\u001f\uFFFD\b\u0000${'abc \uFFFD\uFFFD '.repeat(600)}`;
    const rejected = extractWebsiteContentSignals({
      finalUrl: 'https://corrupt.example/',
      httpStatus: 200,
      contentType: 'text/html',
      bytesRead: binaryGibberish.length,
      html: binaryGibberish,
    });
    expect(rejected.sufficientContent).toBe(false);
    expect(rejected.decodedOk).toBe(false);
    expect(rejected.extractionQuality).toBe('DECODE_FAILED');
    expect(rejected.wordCount).toBe(0);
  });

  it('decodes non-UTF-8 charsets (ISO-8859-1 / Windows-1252) accurately', () => {
    const latin1Html =
      '<!doctype html><html lang="fr"><head><meta charset="iso-8859-1"><title>Café Résumé</title></head><body><h1>Café &amp; Boulangerie</h1><p>Visitez notre café artisanal à Montréal pour déguster des pâtisseries fraîches chaque matin avec un service rapide et chaleureux.</p></body></html>';
    const latin1Buf = Buffer.from(latin1Html, 'latin1');

    const decoded = decodeHtmlBuffer(latin1Buf, 'iso-8859-1');
    expect(decoded.text).toContain('Café Résumé');
    expect(decoded.text).not.toContain('\uFFFD');

    const snapshot = extractWebsiteContentSignals({
      finalUrl: 'https://cafe.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=iso-8859-1',
      bytesRead: latin1Buf.length,
      html: decoded.text,
      charset: decoded.charset,
    });
    expect(snapshot.title).toBe('Café Résumé');
    expect(snapshot.sufficientContent).toBe(true);
    expect(snapshot.extractionQuality).toBe('COMPLETE_HTML');
  });

  it('detects truncated HTML responses cleanly with a PARTIAL_HTML warning and valid prefix', async () => {
    const largeStaticHtml = `<!doctype html><html lang="en"><head><title>Large Static Catalog</title><meta name="viewport" content="width=device-width, initial-scale=1"/></head><body><h1>Industrial Equipment Catalog</h1><p>Comprehensive B2B catalog of precision industrial valves, pumps, actuators, and pneumatic assemblies for plant engineers worldwide.</p>${'<p>Precision valve specification row with pressure rating and flange dimensions.</p>'.repeat(
      2_000,
    )}</body></html>`;
    const gzipped = zlib.gzipSync(Buffer.from(largeStaticHtml, 'utf8'));

    await withTestHttpServer(
      (_req, res) => {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Encoding': 'gzip',
        });
        res.end(gzipped);
      },
      async (target) => {
        // Force a tight 4 KB decompressed cap to verify clean streaming truncation
        const hop = await defaultSingleContentHop(target, 5000, 524_288, 4_096);
        expect(hop.decodedOk).toBe(true);
        expect(hop.truncated).toBe(true);
        expect(hop.body).toContain('<title>Large Static Catalog</title>');

        const snapshot = extractWebsiteContentSignals({
          finalUrl: target.normalizedUrl,
          httpStatus: hop.statusCode,
          contentType: hop.contentType,
          bytesRead: hop.bytesRead,
          html: hop.body,
          truncated: hop.truncated,
          decodedOk: hop.decodedOk,
        });

        expect(snapshot.extractionQuality).toBe('PARTIAL_HTML');
        expect(snapshot.truncated).toBe(true);
        expect(snapshot.sufficientContent).toBe(true);
        expect(snapshot.title).toBe('Large Static Catalog');
        expect(snapshot.extractionWarnings?.some((w) => w.includes('truncated'))).toBe(true);
      },
    );
  });

  it('detects Cloudflare and anti-bot challenge pages and refuses misleading extraction', () => {
    const cloudflareChallenge = `<!doctype html>
    <html lang="en">
      <head>
        <title>Just a moment...</title>
        <script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>
      </head>
      <body>
        <h1>Checking your browser before accessing example-protected.com</h1>
        <p>Enable JavaScript and cookies to continue. Please wait while we verify you are human.</p>
      </body>
    </html>`;

    const snapshot = extractWebsiteContentSignals({
      finalUrl: 'https://protected.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: cloudflareChallenge.length,
      html: cloudflareChallenge,
    });

    expect(snapshot.sufficientContent).toBe(false);
    expect(snapshot.botBlocked).toBe(true);
    expect(snapshot.domInspectable).toBe(false);
    expect(snapshot.extractionQuality).toBe('BOT_BLOCKED');
    expect(snapshot.insufficientReason).toContain('Cloudflare');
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
