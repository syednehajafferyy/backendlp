import fs from 'node:fs';
import type { Browser, Route } from 'playwright-core';
import {
  defaultDnsLookup,
  resolveAndValidateHost,
  validateAuditTargetUrl,
  type DnsLookupFn,
} from './ssrf';
import {
  extractWebsiteContentSignals,
  MAX_DECOMPRESSED_BYTES,
  shouldAttemptBrowserFallback,
  type WebsiteContentSnapshot,
} from './websiteContent';

export const DEFAULT_BROWSER_RENDER_TIMEOUT_MS = 10_000;
const DEFAULT_CONTENT_STABILIZE_WAIT_MS = 5_000;
const POST_CONTENT_SETTLE_MS = 350;
const BLOCKED_RESOURCE_TYPES = new Set<string>(['image', 'media', 'font']);

export type BrowserRenderProvider = 'cloudflare' | 'cdp' | 'local' | 'none';

export interface BrowserRendererConfig {
  readonly enabled?: boolean;
  readonly timeoutMs?: number;
  readonly cloudflareAccountId?: string;
  readonly cloudflareApiToken?: string;
  readonly browserWsEndpoint?: string;
  readonly executablePath?: string;
  readonly allowLocalSystemBrowser?: boolean;
  readonly maxHtmlBytes?: number;
  readonly dnsLookup?: DnsLookupFn;
  readonly fetchImpl?: typeof fetch;
}

export interface BrowserRenderResult {
  readonly ok: boolean;
  readonly provider: BrowserRenderProvider;
  readonly finalUrl: string;
  readonly httpStatus: number | null;
  readonly html: string;
  readonly durationMs: number;
  readonly contentStabilized: boolean;
  readonly error: string | null;
}

export type BrowserRenderFn = (url: string) => Promise<BrowserRenderResult>;

const LOCAL_CHROME_CANDIDATES: ReadonlyArray<string> = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

export function detectLocalBrowserExecutable(explicitPath?: string): string | null {
  if (explicitPath && explicitPath.trim().length > 0 && fs.existsSync(explicitPath.trim())) {
    return explicitPath.trim();
  }
  for (const candidate of LOCAL_CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveBrowserRenderProvider(
  config: BrowserRendererConfig,
): { readonly provider: BrowserRenderProvider; readonly localExecutable: string | null } {
  if (config.enabled === false) {
    return { provider: 'none', localExecutable: null };
  }

  if (config.cloudflareAccountId?.trim() && config.cloudflareApiToken?.trim()) {
    return { provider: 'cloudflare', localExecutable: null };
  }

  if (config.browserWsEndpoint?.trim()) {
    return { provider: 'cdp', localExecutable: null };
  }

  if (config.executablePath?.trim() || config.allowLocalSystemBrowser) {
    const exe = detectLocalBrowserExecutable(config.executablePath);
    if (exe) {
      return { provider: 'local', localExecutable: exe };
    }
  }

  return { provider: 'none', localExecutable: null };
}

function redactSecret(message: string, secret: string | undefined): string {
  const cleaned = secret && secret.length > 0 ? message.split(secret).join('[REDACTED]') : message;
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, 240);
}

/**
 * Renders a target URL using Cloudflare Browser Rendering REST API (/browser-rendering/content).
 * Adds zero Chromium binaries or extra RAM pressure to Vercel serverless functions.
 */
async function renderViaCloudflareRest(
  url: string,
  config: BrowserRendererConfig,
): Promise<BrowserRenderResult> {
  const startedAt = Date.now();
  const accountId = config.cloudflareAccountId?.trim() ?? '';
  const apiToken = config.cloudflareApiToken?.trim() ?? '';
  const timeoutMs = config.timeoutMs ?? DEFAULT_BROWSER_RENDER_TIMEOUT_MS;
  const maxHtmlBytes = config.maxHtmlBytes ?? MAX_DECOMPRESSED_BYTES;
  const fetchFn = config.fetchImpl ?? fetch;

  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/browser-rendering/content`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs + 3_000);

  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        url,
        gotoOptions: {
          waitUntil: 'networkidle2',
          timeout: timeoutMs,
        },
        rejectResourceTypes: ['image', 'media', 'font'],
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      return {
        ok: false,
        provider: 'cloudflare',
        finalUrl: url,
        httpStatus: null,
        html: '',
        durationMs: Date.now() - startedAt,
        contentStabilized: false,
        error: redactSecret(
          `Cloudflare Browser Rendering HTTP ${response.status}: ${errText}`,
          apiToken,
        ),
      };
    }

    const rawJson = (await response.json().catch(() => null)) as {
      readonly success?: boolean;
      readonly result?: unknown;
      readonly errors?: ReadonlyArray<{ readonly message?: string }>;
    } | null;

    if (!rawJson || rawJson.success !== true || typeof rawJson.result !== 'string') {
      const errMsg = rawJson?.errors?.[0]?.message ?? 'Unexpected Cloudflare Browser Rendering response';
      return {
        ok: false,
        provider: 'cloudflare',
        finalUrl: url,
        httpStatus: null,
        html: '',
        durationMs: Date.now() - startedAt,
        contentStabilized: false,
        error: redactSecret(errMsg, apiToken),
      };
    }

    const html = rawJson.result.slice(0, maxHtmlBytes);
    return {
      ok: true,
      provider: 'cloudflare',
      finalUrl: url,
      httpStatus: 200,
      html,
      durationMs: Date.now() - startedAt,
      contentStabilized: true,
      error: null,
    };
  } catch (err: unknown) {
    clearTimeout(timer);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      provider: 'cloudflare',
      finalUrl: url,
      httpStatus: null,
      html: '',
      durationMs: Date.now() - startedAt,
      contentStabilized: false,
      error: isAbort
        ? `Cloudflare Browser Rendering timed out after ${timeoutMs}ms`
        : redactSecret(
            err instanceof Error ? err.message : 'Cloudflare Browser Rendering failed',
            apiToken,
          ),
    };
  }
}

/**
 * Renders a target URL using playwright-core (either over remote CDP WebSocket or
 * a local Chromium/Chrome/Edge executable). Enforces SSRF request interception,
 * non-DOM resource blocking, meaningful-content waiting, and strict cleanup.
 */
async function renderViaPlaywright(
  url: string,
  provider: 'cdp' | 'local',
  localExecutable: string | null,
  config: BrowserRendererConfig,
): Promise<BrowserRenderResult> {
  const startedAt = Date.now();
  const timeoutMs = config.timeoutMs ?? DEFAULT_BROWSER_RENDER_TIMEOUT_MS;
  const maxHtmlBytes = config.maxHtmlBytes ?? MAX_DECOMPRESSED_BYTES;
  const dnsLookup = config.dnsLookup ?? defaultDnsLookup;
  const wsEndpoint = config.browserWsEndpoint?.trim();

  let browser: Browser | null = null;
  try {
    const { chromium } = await import('playwright-core');

    browser =
      provider === 'cdp' && wsEndpoint
        ? await chromium.connectOverCDP(wsEndpoint, { timeout: Math.min(timeoutMs, 8_000) })
        : await chromium.launch({
            executablePath: localExecutable ?? undefined,
            headless: true,
            timeout: Math.min(timeoutMs, 8_000),
            args: [
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-gpu',
              '--disable-extensions',
              '--disable-background-networking',
              '--mute-audio',
            ],
          });

    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (compatible; LeadPulse-AuditBot/1.0; +https://leadpulse.local) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
      javaScriptEnabled: true,
      ignoreHTTPSErrors: false,
    });

    const page = await context.newPage();
    page.setDefaultNavigationTimeout(timeoutMs);
    page.setDefaultTimeout(timeoutMs);

    // Track validated public hosts so repeated subresource requests on the same host are fast
    const validatedHostsCache = new Map<string, boolean>();

    await page.route('**/*', async (route: Route) => {
      const request = route.request();
      const resourceType = request.resourceType();
      if (BLOCKED_RESOURCE_TYPES.has(resourceType)) {
        await route.abort('blockedbyclient');
        return;
      }

      const reqUrl = request.url();
      // Allow browser-internal data/blob URLs for inline scripts/styles, block file:// etc.
      if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
        await route.continue();
        return;
      }

      try {
        const parsed = validateAuditTargetUrl(reqUrl);
        let allowed = validatedHostsCache.get(parsed.hostname);
        if (allowed === undefined) {
          await resolveAndValidateHost(reqUrl, dnsLookup);
          allowed = true;
          validatedHostsCache.set(parsed.hostname, true);
        }
        if (allowed) {
          await route.continue();
          return;
        }
      } catch {
        // SSRF blocked: abort any navigation/request targeting private/loopback/metadata hosts
      }
      await route.abort('blockedbyclient');
    });

    const navResponse = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });

    // Wait for meaningful DOM content rather than relying purely on a fixed sleep
    let contentStabilized = false;
    const waitBudgetMs = Math.max(
      1_500,
      Math.min(DEFAULT_CONTENT_STABILIZE_WAIT_MS, timeoutMs - (Date.now() - startedAt) - 800),
    );
    try {
      await page.waitForFunction(
        `(() => {
          const body = document.body;
          if (!body) return false;
          const textLen = (body.innerText || '').trim().length;
          const headings = document.querySelectorAll('h1, h2, h3').length;
          const links = document.querySelectorAll('a[href]').length;
          return textLen >= 80 || (textLen >= 30 && (headings >= 1 || links >= 2));
        })()`,
        undefined,
        { timeout: waitBudgetMs },
      );
      contentStabilized = true;
      await page.waitForTimeout(POST_CONTENT_SETTLE_MS);
    } catch {
      // Timed out waiting for dynamic content; still capture whatever rendered cleanly
      contentStabilized = false;
    }

    const rawHtml = await page.content();
    const finalUrl = page.url() || url;
    const httpStatus = navResponse ? navResponse.status() : 200;

    // Re-validate final URL after any client-side/JS redirect
    validateAuditTargetUrl(finalUrl);

    await context.close();

    return {
      ok: true,
      provider,
      finalUrl,
      httpStatus,
      html: rawHtml.slice(0, maxHtmlBytes),
      durationMs: Date.now() - startedAt,
      contentStabilized,
      error: null,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      provider,
      finalUrl: url,
      httpStatus: null,
      html: '',
      durationMs: Date.now() - startedAt,
      contentStabilized: false,
      error: redactSecret(
        err instanceof Error ? err.message : 'Playwright browser rendering failed',
        wsEndpoint,
      ),
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }
  }
}

/**
 * Creates a Stage 2 browser rendering function configured from environment/options.
 * Performs SSRF validation before launching any browser request.
 */
export function createBrowserRenderer(config: BrowserRendererConfig = {}): BrowserRenderFn {
  const dnsLookup = config.dnsLookup ?? defaultDnsLookup;

  return async (url: string): Promise<BrowserRenderResult> => {
    const startedAt = Date.now();
    // Mandatory SSRF check before any browser navigation
    await resolveAndValidateHost(url, dnsLookup);

    const { provider, localExecutable } = resolveBrowserRenderProvider(config);
    if (provider === 'none') {
      return {
        ok: false,
        provider: 'none',
        finalUrl: url,
        httpStatus: null,
        html: '',
        durationMs: Date.now() - startedAt,
        contentStabilized: false,
        error:
          'Browser rendering fallback is not configured in this environment (configure CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN or BROWSER_WS_ENDPOINT for production JS rendering).',
      };
    }

    if (provider === 'cloudflare') {
      return renderViaCloudflareRest(url, config);
    }

    return renderViaPlaywright(url, provider, localExecutable, config);
  };
}

/**
 * Evaluates whether a Stage 2 rendered snapshot materially improved upon Stage 1 static HTTP
 * extraction (more rendered body words, headings, links, or images without becoming bot-blocked).
 */
function isRenderedSnapshotImprovement(
  httpSnapshot: WebsiteContentSnapshot,
  renderedSnapshot: WebsiteContentSnapshot,
): boolean {
  if (
    renderedSnapshot.decodedOk === false ||
    renderedSnapshot.htmlDetected === false ||
    renderedSnapshot.botBlocked === true
  ) {
    return false;
  }

  if (renderedSnapshot.wordCount > httpSnapshot.wordCount) {
    return true;
  }

  const httpStructure =
    httpSnapshot.h1Count +
    httpSnapshot.h2Count +
    httpSnapshot.h3Count +
    httpSnapshot.linkCount +
    httpSnapshot.imageCount +
    httpSnapshot.formCount;
  const renderedStructure =
    renderedSnapshot.h1Count +
    renderedSnapshot.h2Count +
    renderedSnapshot.h3Count +
    renderedSnapshot.linkCount +
    renderedSnapshot.imageCount +
    renderedSnapshot.formCount;

  return renderedStructure > httpStructure;
}

/**
 * Stage 2 + Stage 3 coordinator:
 * Takes a Stage 1 HTTP snapshot and, when domain-independent heuristics indicate a
 * JavaScript-rendered shell or under-rendered page, executes Stage 2 browser rendering
 * and re-extracts the rendered DOM through the same HTML5 parser.
 */
export async function enhanceSnapshotWithBrowserFallback(
  httpSnapshot: WebsiteContentSnapshot,
  browserRender: BrowserRenderFn | null | undefined,
): Promise<WebsiteContentSnapshot> {
  if (!shouldAttemptBrowserFallback(httpSnapshot)) {
    return {
      ...httpSnapshot,
      extractionSource: httpSnapshot.extractionSource ?? 'HTTP_STATIC',
      browserFallbackAttempted: false,
      browserFallbackUsed: false,
      browserProvider: null,
    };
  }

  if (!browserRender) {
    return {
      ...httpSnapshot,
      extractionSource: 'HTTP_STATIC',
      browserFallbackAttempted: false,
      browserFallbackUsed: false,
      browserProvider: null,
    };
  }

  const renderResult = await browserRender(httpSnapshot.finalUrl);

  if (!renderResult.ok || renderResult.html.trim().length === 0) {
    const existingWarnings = httpSnapshot.extractionWarnings ?? [];
    const fallbackNote = renderResult.error
      ? `Browser rendering fallback (${renderResult.provider}) did not complete: ${renderResult.error}`
      : 'Browser rendering fallback did not produce rendered HTML.';
    const combinedWarnings = existingWarnings.includes(fallbackNote)
      ? existingWarnings
      : [...existingWarnings, fallbackNote];

    return {
      ...httpSnapshot,
      extractionSource: 'HTTP_STATIC',
      browserFallbackAttempted: true,
      browserFallbackUsed: false,
      browserProvider: renderResult.provider === 'none' ? null : renderResult.provider,
      extractionWarnings: combinedWarnings,
    };
  }

  const renderedBytes = Buffer.byteLength(renderResult.html, 'utf8');
  const renderedSnapshot = extractWebsiteContentSignals({
    finalUrl: renderResult.finalUrl || httpSnapshot.finalUrl,
    httpStatus: renderResult.httpStatus ?? httpSnapshot.httpStatus ?? 200,
    contentType: 'text/html; charset=utf-8',
    bytesRead: renderedBytes,
    html: renderResult.html,
    charset: 'utf-8',
    contentEncoding: null,
    decompressedBytes: renderedBytes,
    truncated: renderedBytes >= MAX_DECOMPRESSED_BYTES,
    decodedOk: true,
    extractionSource: 'BROWSER_RENDERED',
  });

  // If browser rendering revealed a bot-protection interstitial, report BOT_BLOCKED honestly
  if (renderedSnapshot.botBlocked) {
    return {
      ...renderedSnapshot,
      browserFallbackAttempted: true,
      browserFallbackUsed: true,
      browserProvider: renderResult.provider,
    };
  }

  if (isRenderedSnapshotImprovement(httpSnapshot, renderedSnapshot)) {
    const note =
      'Page required client-side JavaScript rendering; DOM signals were extracted after browser execution (Stage 2).';
    const warnings = [...(renderedSnapshot.extractionWarnings ?? []), note];

    return {
      ...renderedSnapshot,
      staticWordCount: httpSnapshot.staticWordCount ?? httpSnapshot.wordCount,
      renderedWordCount: renderedSnapshot.wordCount,
      extractionSource: 'BROWSER_RENDERED',
      extractionQuality: renderedSnapshot.truncated ? 'PARTIAL_HTML' : 'RENDERED_DOM',
      domInspectable: true,
      jsRenderedShell: false,
      browserFallbackAttempted: true,
      browserFallbackUsed: true,
      browserProvider: renderResult.provider,
      extractionWarnings: warnings,
    };
  }

  // Rendered DOM did not yield richer content than Stage 1 HTTP
  const existingWarnings = httpSnapshot.extractionWarnings ?? [];
  const noGainNote =
    'Browser rendering fallback executed but did not produce additional visible content beyond static HTML.';
  return {
    ...httpSnapshot,
    extractionSource: 'HTTP_STATIC',
    browserFallbackAttempted: true,
    browserFallbackUsed: false,
    browserProvider: renderResult.provider,
    extractionWarnings: existingWarnings.includes(noGainNote)
      ? existingWarnings
      : [...existingWarnings, noGainNote],
  };
}
