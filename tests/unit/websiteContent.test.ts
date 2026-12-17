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
  shouldAttemptBrowserFallback,
} from '../../src/utils/websiteContent';

const SAMPLE_STATIC_HTML = `<!doctype html>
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
    <div style="display: none">Hidden SEO spam text that must not count as visible words</div>
    <div hidden>Another hidden section</div>
    <div aria-hidden="true">Decorative icon text</div>
    <svg><title>SVG Icon Title</title></svg>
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
    <a href="javascript:void(0)">Ignored JS Link</a>
    <form action="/contact"><input type="email" /></form>
    <img src="/truck.jpg" alt="Freight truck" />
    <img src="/divider.svg" alt="" role="presentation" />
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

describe('Domain-independent HTML5 DOM extraction & streaming HTTP fetcher (Stage 1)', () => {
  it('extracts static HTML metadata, H1-H6 headings, links, images, and visible text while excluding scripts and hidden nodes', () => {
    const snapshot = extractWebsiteContentSignals({
      finalUrl: 'https://northwind.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: SAMPLE_STATIC_HTML.length,
      html: SAMPLE_STATIC_HTML,
    });

    expect(snapshot.sufficientContent).toBe(true);
    expect(snapshot.insufficientReason).toBeNull();
    expect(snapshot.extractionQuality).toBe('COMPLETE_HTML');
    expect(snapshot.extractionSource).toBe('HTTP_STATIC');
    expect(snapshot.decodedOk).toBe(true);
    expect(snapshot.htmlDetected).toBe(true);
    expect(snapshot.domInspectable).toBe(true);
    expect(snapshot.botBlocked).toBe(false);
    expect(snapshot.jsRenderedShell).toBe(false);
    expect(snapshot.extractionWarnings).toEqual([]);
    expect(shouldAttemptBrowserFallback(snapshot)).toBe(false);

    expect(snapshot.title).toBe('Northwind Logistics — Regional Freight Solutions');
    expect(snapshot.metaDescription).toContain('Reliable regional freight');
    expect(snapshot.lang).toBe('en');
    expect(snapshot.h1Count).toBe(1);
    expect(snapshot.h2Count).toBe(2);
    expect(snapshot.h3Count).toBe(1);
    expect(snapshot.h4Count).toBe(1);
    expect(snapshot.h5Count).toBe(1);
    expect(snapshot.h6Count).toBe(1);
    expect(snapshot.h1Headings).toEqual(['Modern B2B Freight & Logistics']);
    expect(snapshot.h4Headings).toEqual(['Temperature Monitoring']);
    expect(snapshot.h5Headings).toEqual(['Regional Fleet Specs']);
    expect(snapshot.h6Headings).toEqual(['Compliance Standards']);

    // javascript: link excluded; mailto & tel counted in linkCount and flags
    expect(snapshot.linkCount).toBe(4);
    expect(snapshot.internalLinkCount).toBe(1);
    expect(snapshot.externalLinkCount).toBe(1);
    expect(snapshot.hasMailtoLink).toBe(true);
    expect(snapshot.hasTelLink).toBe(true);
    expect(snapshot.formCount).toBe(1);
    expect(snapshot.hasContactForm).toBe(true);

    // 3 images total: 1 with alt, 1 decorative (alt="" + role="presentation"), 1 missing alt
    expect(snapshot.imageCount).toBe(3);
    expect(snapshot.imagesMissingAlt).toBe(1);
    expect(snapshot.hasViewportMeta).toBe(true);
    expect(snapshot.hasCanonicalLink).toBe(true);
    expect(snapshot.hasStructuredData).toBe(true);

    // Hidden & script text strictly excluded
    expect(snapshot.textExcerpt).not.toContain('should not appear');
    expect(snapshot.textExcerpt).not.toContain('Hidden SEO spam');
    expect(snapshot.textExcerpt).not.toContain('Another hidden section');
    expect(snapshot.textExcerpt).not.toContain('Decorative icon text');
    expect(snapshot.textExcerpt).not.toContain('SVG Icon Title');
    expect(snapshot.textExcerpt).toContain('industrial manufacturers');
    expect(snapshot.wordCount).toBeGreaterThanOrEqual(20);
  });

  it('parses malformed HTML and unusual nested heading/link/attribute structures accurately via HTML5 DOM', () => {
    const malformedHtml = `<!doctype html>
      <html lang=en>
      <head>
        <meta charset=utf-8>
        <base href="https://docs.vendor.example/v2/">
        <meta name=viewport content="width=device-width,initial-scale=1">
      </head>
      <body>
        <svg><title>Icon Only Title Should Not Become Page Title</title></svg>
        <header>
          <a title="Compare A > B plans" href="pricing">
            <div>
              <h1><span>Enterprise</span> <strong>Cloud</strong> Platform</h1>
            </div>
          </a>
        </header>
        <main>
          <ul>
            <li><a href="//docs.vendor.example/guides">Protocol-Relative Internal Guide</a>
            <li><span>Unclosed list item</span>
          </ul>
          <p>Unclosed paragraph describing our multi-region cloud orchestration platform for distributed engineering organizations with automated failover and telemetry.
          <p>Second unclosed paragraph confirming zero tag-fusion issues between adjacent elements.
          <footer><a href="https://external-partner.org/spec">External Spec
      `;

    const snapshot = extractWebsiteContentSignals({
      finalUrl: 'https://vendor.example/',
      httpStatus: 200,
      contentType: 'text/html',
      bytesRead: malformedHtml.length,
      html: malformedHtml,
    });

    // <svg><title> must NOT be mistaken for document <title>
    expect(snapshot.title).toBeNull();
    expect(snapshot.lang).toBe('en');
    expect(snapshot.hasViewportMeta).toBe(true);
    // Nested inline elements inside <h1> inside <a> with `>` inside attribute value
    expect(snapshot.h1Count).toBe(1);
    expect(snapshot.h1Headings).toEqual(['Enterprise Cloud Platform']);
    // Unclosed <a> / <li> tags parsed cleanly + <base href> respected
    expect(snapshot.linkCount).toBe(3);
    expect(snapshot.internalLinkCount).toBe(2);
    expect(snapshot.externalLinkCount).toBe(1);
    expect(snapshot.sufficientContent).toBe(true);
    expect(snapshot.textExcerpt).toContain('multi-region cloud orchestration');
    expect(snapshot.textExcerpt).toContain('Second unclosed paragraph');
  });

  it('detects single-bundle Vite/module SPA shells and low-content JS-enhanced pages as browser-fallback candidates', () => {
    // 1. Single <script type="module"> SPA shell (e.g. React/Vite/Vue/Svelte CSR app)
    const moduleSpaHtml = `<!doctype html>
      <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <meta name="description" content="Modern digital studio building web platforms." />
          <title>Studio Portal</title>
          <script type="module" crossorigin src="/assets/index-abc123.js"></script>
        </head>
        <body>
          <div id="app-shell"></div>
        </body>
      </html>`;

    const spaSnapshot = extractWebsiteContentSignals({
      finalUrl: 'https://studio.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: moduleSpaHtml.length,
      html: moduleSpaHtml,
    });

    expect(spaSnapshot.jsRenderedShell).toBe(true);
    expect(spaSnapshot.extractionQuality).toBe('JS_RENDERED_SHELL');
    expect(spaSnapshot.domInspectable).toBe(false);
    expect(spaSnapshot.title).toBe('Studio Portal');
    expect(spaSnapshot.metaDescription).toContain('Modern digital studio');
    expect(shouldAttemptBrowserFallback(spaSnapshot)).toBe(true);

    // 2. Hybrid minimal static HTML + external script injecting DOM elements at runtime
    const hybridJsHtml = `<!doctype html>
      <html lang="en">
        <head><title>Minimal Portal</title><meta name="viewport" content="width=device-width,initial-scale=1"></head>
        <body>
          <p>This page renders additional navigation, headings, and localized copy using an external runtime script.</p>
          <script src="/enhance.js"></script>
        </body>
      </html>`;

    const hybridSnapshot = extractWebsiteContentSignals({
      finalUrl: 'https://minimal.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: hybridJsHtml.length,
      html: hybridJsHtml,
    });

    expect(hybridSnapshot.wordCount).toBeGreaterThanOrEqual(12);
    expect(hybridSnapshot.h1Count).toBe(0);
    expect(hybridSnapshot.linkCount).toBe(0);
    expect(shouldAttemptBrowserFallback(hybridSnapshot)).toBe(true);
  });

  it('streams and decompresses large (>512KB) gzip and brotli HTML responses cleanly', async () => {
    const preloadFiller = '<link rel="preload" as="style" href="/chunks/theme.css"/>'.repeat(12_500);
    const largeSpaHtml = `<!DOCTYPE html><html lang="en"><head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Large Compressed Application</title>
      <meta name="description" content="High-scale consumer web platform with dynamic visual discovery." />
      <link rel="canonical" href="https://large-app.example/" />
      <script type="application/ld+json">{"@type":"WebSite"}</script>
      ${preloadFiller}
    </head><body>
      <div data-reactcontainer="true" id="root"></div>
      <script src="/static/runtime.js"></script>
      <script src="/static/main.js"></script>
    </body></html>`;

    expect(Buffer.byteLength(largeSpaHtml, 'utf8')).toBeGreaterThan(700_000);

    // 1. Gzip > 512 KB decompressed
    const gzipped = zlib.gzipSync(Buffer.from(largeSpaHtml, 'utf8'));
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
        expect(hop.truncated).toBe(false);
        expect(hop.contentEncoding).toBe('gzip');
        expect(hop.decompressedBytes).toBe(Buffer.byteLength(largeSpaHtml, 'utf8'));

        const snapshot = extractWebsiteContentSignals({
          finalUrl: 'https://large-app.example/',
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
        expect(snapshot.title).toBe('Large Compressed Application');
        expect(snapshot.hasViewportMeta).toBe(true);
        expect(snapshot.hasCanonicalLink).toBe(true);
        expect(snapshot.hasStructuredData).toBe(true);
        expect(snapshot.extractionQuality).toBe('JS_RENDERED_SHELL');
        expect(snapshot.domInspectable).toBe(false);
        expect(snapshot.wordCount).toBe(0);
      },
    );

    // 2. Brotli streaming
    const brotlied = zlib.brotliCompressSync(Buffer.from(largeSpaHtml, 'utf8'));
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
        expect(hop.body).toContain('<title>Large Compressed Application</title>');
      },
    );
  });

  it('rejects corrupt compressed streams, unsupported encodings, and binary payloads without fabricating words', async () => {
    const corruptGzip = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);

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
        expect(snapshot.wordCount).toBe(0);
        expect(shouldAttemptBrowserFallback(snapshot)).toBe(false);
      },
    );

    const unsupported = decodeResponseBuffer(Buffer.from('payload'), 'zstd');
    expect(unsupported.decodedOk).toBe(false);
    expect(unsupported.decodeError).toContain('Unsupported HTTP Content-Encoding');

    const binaryGibberish = `\u001f\uFFFD\b\u0000${'abc \uFFFD\uFFFD '.repeat(600)}`;
    const rejected = extractWebsiteContentSignals({
      finalUrl: 'https://corrupt.example/',
      httpStatus: 200,
      contentType: 'text/html',
      bytesRead: binaryGibberish.length,
      html: binaryGibberish,
    });
    expect(rejected.sufficientContent).toBe(false);
    expect(rejected.extractionQuality).toBe('DECODE_FAILED');
    expect(rejected.wordCount).toBe(0);
  });

  it('decodes ISO-8859-1 / Windows-1252 and UTF-16LE BOM character encodings accurately', () => {
    const latin1Html =
      '<!doctype html><html lang="fr"><head><meta charset="iso-8859-1"><title>Café Résumé</title></head><body><h1>Café &amp; Boulangerie</h1><p>Visitez notre café artisanal à Montréal pour déguster des pâtisseries fraîches chaque matin avec un service rapide et chaleureux.</p></body></html>';
    const latin1Buf = Buffer.from(latin1Html, 'latin1');
    const decodedLatin1 = decodeHtmlBuffer(latin1Buf, 'iso-8859-1');
    expect(decodedLatin1.text).toContain('Café Résumé');
    expect(decodedLatin1.text).not.toContain('\uFFFD');

    // UTF-16LE with BOM
    const utf16Html =
      '<!doctype html><html><head><title>UTF16 Portal</title></head><body><h1>Global Trade</h1><p>Enterprise shipping and logistics automation across international maritime corridors.</p></body></html>';
    const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Html, 'utf16le')]);
    const decodedUtf16 = decodeHtmlBuffer(utf16Buf, null);
    expect(decodedUtf16.charset).toBe('utf-16le');
    expect(decodedUtf16.text).toContain('UTF16 Portal');
  });

  it('handles streaming truncation cleanly as PARTIAL_HTML and detects bot-blocked challenge pages', async () => {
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
        const hop = await defaultSingleContentHop(target, 5000, 524_288, 4_096);
        expect(hop.decodedOk).toBe(true);
        expect(hop.truncated).toBe(true);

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
        expect(snapshot.extractionWarnings?.some((w) => w.includes('truncated'))).toBe(true);
      },
    );

    const botWall = `<!doctype html><html lang="en"><head><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></head><body><h1>Checking your browser</h1><p>Enable JavaScript and cookies to continue.</p></body></html>`;
    const blocked = extractWebsiteContentSignals({
      finalUrl: 'https://protected.example/',
      httpStatus: 200,
      contentType: 'text/html',
      bytesRead: botWall.length,
      html: botWall,
    });
    expect(blocked.sufficientContent).toBe(false);
    expect(blocked.botBlocked).toBe(true);
    expect(blocked.extractionQuality).toBe('BOT_BLOCKED');
    expect(shouldAttemptBrowserFallback(blocked)).toBe(false);
  });

  it('marks HTTP errors, non-HTML types, minimal static text as insufficient, and blocks SSRF redirects', async () => {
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
