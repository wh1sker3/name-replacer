import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Builder, type WebDriver } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';

const root = path.resolve(import.meta.dirname, '../..');
const pagesDir = path.join(import.meta.dirname, 'pages');

export interface Collected {
  path: string;
  body: string;
  headers: http.IncomingHttpHeaders;
}

/** Serves the test pages and records everything the pages send back. */
export async function startServer() {
  const received: Collected[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.startsWith('/collect/')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: url.pathname + url.search, body, headers: req.headers });
        res.end('ok');
      });
      return;
    }
    const file = path.join(pagesDir, path.normalize(url.pathname).replace(/^\/+/, ''));
    if (!file.startsWith(pagesDir) || !existsSync(file)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8');
    res.end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, received, close: () => server.close() };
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

export async function startFirefox(withExtension = true): Promise<WebDriver> {
  const opts = new firefox.Options();
  if (!process.env.HEADFUL) opts.addArguments('-headless');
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
