import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/utils/ApiError';
import {
  createBrowserRenderer,
  enhanceSnapshotWithBrowserFallback,
  resolveBrowserRenderProvider,
  type BrowserRenderFn,
} from '../../src/utils/browserRenderer';
import { extractWebsiteContentSignals } from '../../src/utils/websiteContent';

const SPA_SHELL_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="description" content="Enterprise SaaS design and engineering studio." />
    <title>Apex Digital Studio</title>
    <script type="module" src="/assets/app.js"></script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;

const RENDERED_SPA_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="description" content="Enterprise SaaS design and engineering studio." />
    <title>Apex Digital Studio</title>
  </head>
  <body>
    <div id="root">
      <nav>
        <a href="/services">Services</a>
        <a href="/work">Case Studies</a>
        <a href="https://github.com/apex-studio">GitHub</a>
      </nav>
      <main>
        <h1>Digital Products Built for Scale</h1>
        <h2>Branding, Web Engineering &amp; Growth</h2>
        <p>We partner with ambitious technology companies to design, engineer, and launch resilient digital experiences that convert enterprise prospects into long-term clients.</p>
        <img src="/hero.webp" alt="Product architecture showcase" />
        <img src="/badge.png" />
        <form action="/contact"><input type="email" name="email" /><textarea name="message"></textarea></form>
      </main>
    </div>
  </body>
</html>`;

describe('Stage 2 Pluggable Browser Renderer & Stage 3 Quality Validation', () => {
  it('resolves provider precedence cleanly (cloudflare > cdp > none when disabled)', () => {
    expect(resolveBrowserRenderProvider({ enabled: false, browserWsEndpoint: 'wss://b.example' }).provider).toBe('none');

    expect(
      resolveBrowserRenderProvider({
        cloudflareAccountId: 'acct-123',
        cloudflareApiToken: 'cf-token-secret',
        browserWsEndpoint: 'wss://cdp.example',
      }).provider,
    ).toBe('cloudflare');

    expect(
      resolveBrowserRenderProvider({
        browserWsEndpoint: 'wss://cdp.example',
      }).provider,
    ).toBe('cdp');

    expect(resolveBrowserRenderProvider({ allowLocalSystemBrowser: false }).provider).toBe('none');
  });

  it('calls Cloudflare Browser Rendering REST API cleanly and redacts tokens on errors', async () => {
    const secretToken = 'cf_SUPER_SECRET_TOKEN_NEVER_LEAK';
    const okFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toContain('/accounts/acct-999/browser-rendering/content');
      expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${secretToken}`);
      return new Response(
        JSON.stringify({ success: true, result: RENDERED_SPA_HTML }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const renderer = createBrowserRenderer({
      cloudflareAccountId: 'acct-999',
      cloudflareApiToken: secretToken,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: okFetch as unknown as typeof fetch,
    });

    const okResult = await renderer('https://apex.example/');
    expect(okResult.ok).toBe(true);
    expect(okResult.provider).toBe('cloudflare');
    expect(okResult.html).toContain('Digital Products Built for Scale');

    // Error path redacts token completely
    const errFetch = vi.fn(async () => {
      throw new Error(`Upstream failure for token=${secretToken}`);
    });
    const errRenderer = createBrowserRenderer({
      cloudflareAccountId: 'acct-999',
      cloudflareApiToken: secretToken,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: errFetch as unknown as typeof fetch,
    });
    const errResult = await errRenderer('https://apex.example/');
    expect(errResult.ok).toBe(false);
    expect(errResult.error).not.toContain(secretToken);
    expect(errResult.error).toContain('[REDACTED]');
  });

  it('enforces SSRF protection before launching any browser provider', async () => {
    const renderer = createBrowserRenderer({
      cloudflareAccountId: 'acct-999',
      cloudflareApiToken: 'token-123',
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
    });

    await expect(renderer('http://127.0.0.1/admin')).rejects.toMatchObject({
      statusCode: 400,
      code: 'SSRF_BLOCKED',
    } satisfies Partial<ApiError>);

    await expect(renderer('https://rebind.internal.example/')).rejects.toMatchObject({
      statusCode: 400,
      code: 'SSRF_BLOCKED',
    } satisfies Partial<ApiError>);
  });

  it('upgrades a JS-rendered SPA shell to verified RENDERED_DOM via Stage 2 browser fallback', async () => {
    const stage1 = extractWebsiteContentSignals({
      finalUrl: 'https://apex.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: SPA_SHELL_HTML.length,
      html: SPA_SHELL_HTML,
    });
    expect(stage1.extractionQuality).toBe('JS_RENDERED_SHELL');
    expect(stage1.domInspectable).toBe(false);
    expect(stage1.wordCount).toBe(0);

    const mockRender: BrowserRenderFn = vi.fn(async () => ({
      ok: true,
      provider: 'cloudflare',
      finalUrl: 'https://apex.example/',
      httpStatus: 200,
      html: RENDERED_SPA_HTML,
      durationMs: 1120,
      contentStabilized: true,
      error: null,
    }));

    const enhanced = await enhanceSnapshotWithBrowserFallback(stage1, mockRender);
    expect(mockRender).toHaveBeenCalledTimes(1);
    expect(enhanced.extractionQuality).toBe('RENDERED_DOM');
    expect(enhanced.extractionSource).toBe('BROWSER_RENDERED');
    expect(enhanced.domInspectable).toBe(true);
    expect(enhanced.jsRenderedShell).toBe(false);
    expect(enhanced.browserFallbackAttempted).toBe(true);
    expect(enhanced.browserFallbackUsed).toBe(true);
    expect(enhanced.browserProvider).toBe('cloudflare');
    expect(enhanced.h1Count).toBe(1);
    expect(enhanced.h1Headings).toEqual(['Digital Products Built for Scale']);
    expect(enhanced.h2Count).toBe(1);
    expect(enhanced.linkCount).toBe(3);
    expect(enhanced.internalLinkCount).toBe(2);
    expect(enhanced.externalLinkCount).toBe(1);
    expect(enhanced.imageCount).toBe(2);
    expect(enhanced.imagesMissingAlt).toBe(1);
    expect(enhanced.hasContactForm).toBe(true);
    expect(enhanced.wordCount).toBeGreaterThanOrEqual(25);
  });

  it('skips Stage 2 completely for ordinary static HTML pages that are already COMPLETE_HTML', async () => {
    const staticHtml = `<!doctype html><html lang="en"><head><title>Static Co</title></head><body><h1>Static Content</h1><p>Full server-rendered enterprise site describing industrial automation, cloud integration, and field service engineering.</p><a href="/contact">Contact</a></body></html>`;
    const stage1 = extractWebsiteContentSignals({
      finalUrl: 'https://static-co.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: staticHtml.length,
      html: staticHtml,
    });

    const mockRender = vi.fn();
    const result = await enhanceSnapshotWithBrowserFallback(stage1, mockRender);

    expect(mockRender).not.toHaveBeenCalled();
    expect(result.extractionQuality).toBe('COMPLETE_HTML');
    expect(result.extractionSource).toBe('HTTP_STATIC');
    expect(result.browserFallbackAttempted).toBe(false);
    expect(result.browserFallbackUsed).toBe(false);
  });

  it('degrades honestly to Stage 1 warnings when browser renderer is unavailable or hits a bot wall', async () => {
    const stage1 = extractWebsiteContentSignals({
      finalUrl: 'https://apex.example/',
      httpStatus: 200,
      contentType: 'text/html; charset=utf-8',
      bytesRead: SPA_SHELL_HTML.length,
      html: SPA_SHELL_HTML,
    });

    // Case A: Renderer unconfigured/unavailable
    const unavailableRenderer: BrowserRenderFn = async () => ({
      ok: false,
      provider: 'none',
      finalUrl: 'https://apex.example/',
      httpStatus: null,
      html: '',
      durationMs: 2,
      contentStabilized: false,
      error: 'Browser rendering fallback is not configured',
    });

    const fallback = await enhanceSnapshotWithBrowserFallback(stage1, unavailableRenderer);
    expect(fallback.extractionQuality).toBe('JS_RENDERED_SHELL');
    expect(fallback.domInspectable).toBe(false);
    expect(fallback.browserFallbackAttempted).toBe(true);
    expect(fallback.browserFallbackUsed).toBe(false);
    expect(fallback.extractionWarnings?.some((w) => w.includes('not configured'))).toBe(true);

    // Case B: Browser render reveals a Cloudflare challenge page
    const botWallRenderer: BrowserRenderFn = async () => ({
      ok: true,
      provider: 'cdp',
      finalUrl: 'https://apex.example/',
      httpStatus: 200,
      html: '<html><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing apex.example. Verify you are human.</p></body></html>',
      durationMs: 800,
      contentStabilized: false,
      error: null,
    });

    const botResult = await enhanceSnapshotWithBrowserFallback(stage1, botWallRenderer);
    expect(botResult.botBlocked).toBe(true);
    expect(botResult.extractionQuality).toBe('BOT_BLOCKED');
    expect(botResult.sufficientContent).toBe(false);
  });
});
