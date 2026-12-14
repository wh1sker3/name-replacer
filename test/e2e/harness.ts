import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Builder, type WebDriver } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';

const root = path.resolve(import.meta.dirname, '../..');
const pagesDir = path.join(import.meta.dirname, 'pages');
const fontsDir = path.join(import.meta.dirname, '../fixtures/fonts');

export interface Collected {
  path: string;
  body: string;
  headers: http.IncomingHttpHeaders;
}

/** Serves the test pages and records everything the pages send back. */
export async function startServer() {
  const received: Collected[] = [];
  /** Every path the server was asked for (to check what was NOT requested). */
  const requested: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    requested.push(url.pathname);
    if (url.pathname.startsWith('/collect/')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: url.pathname + url.search, body, headers: req.headers });
        res.end('ok');
      });
      return;
    }
    const isFont = url.pathname.startsWith('/fonts/');
    const dir = isFont ? fontsDir : pagesDir;
    const file = path.join(dir, path.normalize(url.pathname.replace(/^\/fonts\//, '/')).replace(/^\/+/, ''));
    if (!file.startsWith(dir) || !existsSync(file)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (isFont) {
      res.setHeader('content-type', 'font/' + path.extname(file).slice(1));
      res.setHeader('cache-control', 'max-age=3600');
      res.setHeader('access-control-allow-origin', '*'); // fonts from another origin need CORS
    } else res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8');
    // ?csp: a strict policy like many real sites (no data: fonts, no inline styles from elsewhere).
    if (url.searchParams.has('csp')) res.setHeader('content-security-policy', "default-src 'self' 'unsafe-inline'; font-src 'self'");
    res.end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, received, requested, close: () => server.close() };
}

/** Packs dist-test/ (built with --test) into an .xpi. */
export function packExtension(): string {
  const dir = path.join(root, 'dist-test');
  if (!existsSync(path.join(dir, 'manifest.json'))) throw new Error('Run `node build.mjs --test` first');
  const xpi = path.join(root, 'dist-test.xpi');
  rmSync(xpi, { force: true });
  execFileSync('zip', ['-q', '-r', xpi, '.'], { cwd: dir });
  return xpi;
}

export async function startFirefox(withExtension = true, prefs: Record<string, string | number | boolean> = {}): Promise<WebDriver> {
  const opts = new firefox.Options();
  if (!process.env.HEADFUL) opts.addArguments('-headless');
  for (const [k, v] of Object.entries(prefs)) opts.setPreference(k, v);
  const bin = process.env.FIREFOX_BIN ?? '/Applications/Firefox.app/Contents/MacOS/firefox';
  if (existsSync(bin)) opts.setBinary(bin);
  const driver = await new Builder().forBrowser('firefox').setFirefoxOptions(opts).build();
  if (withExtension) {
    await (driver as firefox.Driver).installAddon(packExtension(), true);
    await driver.sleep(500); // let the background script start
  }
  return driver;
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeout = 5000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * What is really in the DOM (what you see). The test build's background reads it from the
 * extension's isolated world, which bypasses every page-side patch, and posts it to the server.
 */
export async function realTexts(
  driver: WebDriver,
  server: { received: Collected[] },
  ids: string[],
): Promise<Record<string, string | null>> {
  const before = server.received.length;
  const qs = ids.map((id) => 'id=' + encodeURIComponent(id)).join('&');
  await driver.executeScript(`fetch('/__realdom?${qs}').catch(() => {})`);
  const hit = await waitFor(async () => server.received.slice(before).find((r) => r.path === '/collect/realdom'));
  return JSON.parse(hit.body);
}

/** Test build only: replaces the extension's settings (merged into the test settings). */
export async function setSettings(driver: WebDriver, base: string, patch: Record<string, unknown>) {
  const json = JSON.stringify({ ...JSON.parse(readFileSync(path.join(import.meta.dirname, 'test-settings.json'), 'utf8')), ...patch });
  await driver.executeScript(`fetch(arguments[0]).catch(() => {})`, `${base}/__settings?json=${encodeURIComponent(json)}`);
  await driver.sleep(300);
}

/** Test build only: the font cache for the test site, or clear it (returns what was there). */
export async function fontCache(driver: WebDriver, server: { received: Collected[] }, clear = false): Promise<{ fonts: number; patched: number }> {
  const before = server.received.length;
  const name = clear ? 'clearfontcache' : 'fontcache';
  await driver.executeScript(`fetch('/__${name}').catch(() => {})`);
  const hit = await waitFor(async () => server.received.slice(before).find((r) => r.path === '/collect/' + name));
  return JSON.parse(hit.body);
}

/** Test build only: the background's font-mode log. */
export async function fontLog(driver: WebDriver, server: { received: Collected[] }): Promise<string[]> {
  const before = server.received.length;
  await driver.executeScript(`fetch('/__fontlog').catch(() => {})`);
  const hit = await waitFor(async () => server.received.slice(before).find((r) => r.path === '/collect/fontlog'));
  return JSON.parse(hit.body);
}

/** Test build only: what the popup would show for the current tab. */
export async function pageStatus(driver: WebDriver, server: { received: Collected[] }): Promise<any> {
  const before = server.received.length;
  await driver.executeScript(`fetch('/__pagestatus').catch(() => {})`);
  const hit = await waitFor(async () => server.received.slice(before).find((r) => r.path === '/collect/pagestatus'));
  return JSON.parse(hit.body);
}
