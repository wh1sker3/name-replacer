/**
 * Settings page and popup, rendered from the build with a mocked `browser` API (WebDriver
 * can't open moz-extension pages). Pages are shown in an iframe of a fixed size, like the
 * popup or a phone, with classic space-taking scrollbars (macOS "always show scrollbars").
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { By, type WebDriver } from 'selenium-webdriver';
import { startFirefox } from './harness.ts';

const dist = path.resolve(import.meta.dirname, '../../dist-test');

const settings = {
  enabled: true,
  renderMode: 'font',
  copyMode: 'original',
  guard: 'block',
  englishSibilantPossessive: "s's",
  fallbackLanguage: 'en',
  rules: [
    { id: 'a', enabled: true, from: 'Alice Smith', to: 'Zelda Quark' },
    { id: 'b', enabled: true, from: 'Anna', to: 'Moritz' },
  ],
  sites: { 'example.com': { enabled: false }, 'news.very-long-subdomain.example.org': { renderMode: 'dom', guard: 'warn' } },
};

// A busy font-mode page: many families, several faces each (like a real web app).
const families = ['inter', 'intervariable', 'opendyslexic', 'atkinson hyperlegible next', 'arizona', 'sofia sans condensed', 'katex_main'];
const status = {
  host: 'app.example.com',
  enabled: true,
  mode: 'font',
  domNames: 1,
  fontNames: 7,
  fonts: [...families.map((family) => ({ family, state: 'active', missing: 0 })), { family: 'icons', state: 'failed', missing: 0 }],
  timings: {
    firstPassMs: 152,
    updates: 218,
    updatesMs: 38,
    reads: 2275,
    readsMs: 0.4,
    fontReadyMs: 110,
    fonts: [
      ...families.flatMap((family, i) =>
        Array.from({ length: 1 + (i % 3) }, (_, j) => ({ family, url: `https://cdn.example/${family}-${j}.woff2`, source: 'disk', patch: 'cache', ms: 20 - i })),
      ),
      { family: 'icons', url: 'https://cdn.example/icons.woff2', source: 'not loaded by page', patch: 'failed', ms: 0.3 },
    ],
  },
};

/** The mocked extension API; every call is recorded in window.__calls. */
const mock = `<script>
window.__calls = [];
const S = ${JSON.stringify(settings)};
const call = (name, ...args) => { window.__calls.push([name, ...args]); };
window.browser = {
  storage: { local: { get: async () => ({ settings: S }), set: async (v) => call('set', v) }, onChanged: { addListener() {} } },
  runtime: {
    sendMessage: async (m) => {
      call('runtime', m);
      if (m.type === 'fontCache') return { fonts: 3, patched: 3 };
      if (m.type === 'clearFontCache') return { fonts: 3, patched: 3 };
      return { events: [{ time: 0, url: 'https://tracker.example.net/c?name=Zelda&x=1', term: 'zelda', action: 'blocked' }] };
    },
    openOptionsPage: async () => {},
  },
  tabs: {
    query: async () => [{ id: 7, url: 'https://app.example.com/chat' }],
    sendMessage: async () => (${JSON.stringify(status)}),
    reload: async (id, opts) => call('reload', id, opts),
  },
};
</script>`;

let driver: WebDriver;
let server: http.Server;
let base = '';

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/frame') {
      const [page, w, h] = [url.searchParams.get('p'), url.searchParams.get('w'), url.searchParams.get('h')];
      res.setHeader('content-type', 'text/html');
      res.end(`<body style="margin:0"><iframe id="f" src="/${page}" style="width:${w}px;height:${h}px;border:0;display:block"></iframe></body>`);
      return;
    }
    const file = path.join(dist, path.normalize(url.pathname));
    if (!file.startsWith(dist) || !existsSync(file)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    let body: string | Buffer = readFileSync(file);
    if (file.endsWith('.html')) body = body.toString().replace('<head>', '<head>' + mock);
    res.setHeader('content-type', file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'text/javascript');
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  driver = await startFirefox(false, { 'ui.useOverlayScrollbars': 0 });
});

after(async () => {
  await driver?.quit();
  server?.close();
});

/** Opens `page` in a w×h frame and switches into it. */
async function open(page: string, w: number, h: number) {
  await driver.manage().window().setRect({ width: Math.max(w, 520) + 40, height: h + 160 });
  await driver.get(`${base}/frame?p=${page}&w=${w}&h=${h}`);
  await driver.switchTo().frame(await driver.findElement(By.id('f')));
  await driver.wait(async () => (await driver.findElements(By.css('main'))).length > 0, 5000);
  await driver.sleep(200);
}

const layout = () =>
  driver.executeScript<{ scrollWidth: number; clientWidth: number; scrollHeight: number; text: string }>(
    `const e = document.documentElement; return { scrollWidth: e.scrollWidth, clientWidth: e.clientWidth, scrollHeight: e.scrollHeight, text: document.body.innerText }`,
  );

async function shot(name: string) {
  if (!process.env.SCREENSHOT_DIR) return;
  await driver.switchTo().defaultContent();
  writeFileSync(path.join(process.env.SCREENSHOT_DIR, name + '.png'), await driver.takeScreenshot(), 'base64');
  await driver.switchTo().frame(await driver.findElement(By.id('f')));
}

describe('settings page', () => {
  test('fits a phone screen (no sideways scrolling), with the rule options open', async () => {
    await open('options.html', 375, 900);
    await driver.findElement(By.xpath("//button[text()='Options']")).click();
    await driver.sleep(100);
    const l = await layout();
    assert.ok(l.scrollWidth <= l.clientWidth, `content ${l.scrollWidth}px in ${l.clientWidth}px`);
    // The name fields use the whole width instead of being squeezed.
    const nameWidth = await driver.executeScript<number>(`return document.querySelector('input.name').getBoundingClientRect().width`);
    assert.ok(nameWidth > 250, `name field is ${nameWidth}px wide`);
    assert.match(l.text, /news\.very-long-subdomain\.example\.org/);
    await shot('options-phone');
  });

  test('desktop layout keeps the site table', async () => {
    await open('options.html', 1000, 1000);
    const l = await layout();
    assert.ok(l.scrollWidth <= l.clientWidth);
    assert.equal((await driver.findElements(By.css('table.sites thead th'))).length > 0, true);
    assert.equal(await driver.executeScript(`return getComputedStyle(document.querySelector('table.sites thead')).display`), 'table-header-group');
    await shot('options-desktop');
  });
});

describe('popup', () => {
  test('a long font list does not make it scroll sideways', async () => {
    await open('popup.html', 340, 500);
    await driver.findElement(By.css('details summary')).click(); // expand the font list
    await driver.sleep(100);
    const l = await layout();
    assert.ok(l.scrollHeight > 500, 'tall enough to need a vertical scrollbar');
    assert.ok(l.clientWidth < 340, 'with a classic scrollbar taking space');
    assert.ok(l.scrollWidth <= l.clientWidth, `content ${l.scrollWidth}px in ${l.clientWidth}px`);
    await shot('popup');
  });

  test('shows page status, timings and one line per font family', async () => {
    await open('popup.html', 340, 900);
    const { text } = await layout();
    assert.match(text, /7 names drawn by patched fonts/);
    assert.match(text, /7 of 8 web fonts patched/);
    assert.match(text, /First pass\s+152 ms/);
    assert.match(text, /Page changes \(218\)\s+38 ms/);
    assert.match(text, /Fonts ready\s+110 ms/);
    await driver.findElement(By.css('details summary')).click();
    const rows = await driver.executeScript<string[]>(`return [...document.querySelectorAll('ul.fonts li')].map((li) => li.innerText.replace(/\\s+/g, ' '))`);
    assert.equal(rows.length, 8, 'one line per family, not per face');
    assert.ok(rows.some((r) => /opendyslexic 3 faces · cached/.test(r)), rows.join(' | '));
    assert.ok(rows.some((r) => /icons not loaded by page, using text/.test(r)), rows.join(' | '));
  });

  test('"Clear & reload" clears this site\'s font cache and hard-reloads the tab', async () => {
    await open('popup.html', 340, 900);
    assert.match((await layout()).text, /Font cache: 3 fonts, 3 patched/);
    await driver.findElement(By.xpath("//button[contains(., 'Clear')]")).click();
    await driver.sleep(200);
    const calls = await driver.executeScript<any[]>('return window.__calls');
    assert.ok(calls.some(([n, m]) => n === 'runtime' && m.type === 'clearFontCache' && m.site === 'example.com'), JSON.stringify(calls)); // the site entry covering app.example.com
    assert.ok(calls.some(([n, id, opts]) => n === 'reload' && id === 7 && opts?.bypassCache === true), 'reload bypasses the cache');
    assert.match((await layout()).text, /Cleared, page reloaded/);
  });
});
