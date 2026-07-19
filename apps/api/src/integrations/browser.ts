import { readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Headless-browser fetch, used where a plain HTTP client can't reach the data:
 *  - Codeforces submission source is behind Cloudflare's managed challenge. cf_clearance is bound
 *    to the browser's TLS fingerprint + User-Agent, so replaying the cookie from Node's fetch is
 *    rejected (403). A real Chromium (matching Chrome's TLS) with the cookie injected passes.
 * playwright-core + a Chromium binary are OPTIONAL: if either is missing this degrades to null and
 * the caller simply skips code fetching. A single browser is shared and closed after idle.
 */

export interface BrowserCookie { name: string; value: string; domain: string; path: string; }
export interface BrowserOpts { cookies?: BrowserCookie[]; userAgent?: string; }

// A real desktop-Chrome UA (NOT HeadlessChrome, which Cloudflare flags). Overridable per-call so
// we can match the exact UA that minted a cf_clearance token.
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IDLE_MS = 3 * 60_000;

let chromiumMod: any; // undefined = untried, null = unavailable
async function loadChromium(): Promise<any> {
  if (chromiumMod !== undefined) return chromiumMod;
  try { chromiumMod = (await import('playwright-core')).chromium; }
  catch { chromiumMod = null; }
  return chromiumMod;
}

/** Locate a full Chromium (NOT chrome-headless-shell — it can't clear Cloudflare). */
function chromiumPath(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_PATH) return process.env.PLAYWRIGHT_CHROMIUM_PATH;
  try {
    const base = join(homedir(), '.cache/ms-playwright');
    const dir = readdirSync(base).filter((d) => d.startsWith('chromium-') && !d.includes('headless_shell')).sort().pop();
    if (dir) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const p = join(base, dir, rel);
        if (existsSync(p)) return p;
      }
    }
  } catch { /* ignore */ }
  return undefined; // fall back to playwright-core's own resolution
}

let browserPromise: Promise<any> | null = null;
let idleTimer: NodeJS.Timeout | null = null;

async function getBrowser(): Promise<any> {
  const chromium = await loadChromium();
  if (!chromium) return null;
  if (browserPromise) {
    const b = await browserPromise.catch(() => null);
    if (b && b.isConnected()) return b;
    browserPromise = null;
  }
  browserPromise = chromium.launch({
    executablePath: chromiumPath(),
    headless: true,
    args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  }).catch(() => null);
  return browserPromise;
}

function touchIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { closeBrowser(); }, IDLE_MS);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

/** Close the shared browser (called on idle; safe to call anytime). */
export async function closeBrowser(): Promise<void> {
  const p = browserPromise; browserPromise = null;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (p) { const b = await p.catch(() => null); await b?.close().catch(() => {}); }
}

/** Whether a usable Chromium is available (drives the Settings hint). */
export async function browserAvailable(): Promise<boolean> {
  return (await loadChromium()) != null && (chromiumPath() != null || true);
}

/** Run `fn` with a page in a fresh, cookie-primed context. Returns null if no browser. */
export async function withPage<T>(opts: BrowserOpts, fn: (page: any) => Promise<T>): Promise<T | null> {
  const browser = await getBrowser();
  if (!browser) return null;
  let ctx: any = null;
  try {
    ctx = await browser.newContext({ userAgent: opts.userAgent || DEFAULT_UA, viewport: { width: 1400, height: 1000 } });
    // Passed as a string so it runs in the page (not type-checked against Node globals).
    await ctx.addInitScript('Object.defineProperty(navigator,"webdriver",{get:()=>undefined})');
    if (opts.cookies?.length) await ctx.addCookies(opts.cookies);
    const page = await ctx.newPage();
    return await fn(page);
  } catch { return null; }
  finally { await ctx?.close().catch(() => {}); touchIdle(); }
}

/** Navigate to `url` and return the trimmed textContent of `selector` (or null). */
export async function fetchPageText(url: string, selector: string, opts: BrowserOpts): Promise<string | null> {
  return withPage(opts, async (page) => {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
    if (!res || res.status() >= 400) return null;
    await page.waitForSelector(selector, { timeout: 8000 }).catch(() => {});
    const txt: string | null = await page.$eval(selector, (el: any) => el.textContent).catch(() => null);
    return txt && txt.trim() ? txt : null;
  });
}

/** Parse a "k=v; k2=v2" cookie string into browser cookie objects for a domain. */
export function cookiesForDomain(cookieStr: string, domain: string): BrowserCookie[] {
  return cookieStr.split(';').map((s) => s.trim()).filter(Boolean).map((kv) => {
    const i = kv.indexOf('=');
    return { name: kv.slice(0, i), value: kv.slice(i + 1), domain, path: '/' };
  }).filter((c) => c.name && c.value);
}
