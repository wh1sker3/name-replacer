/**
 * Font mode end-to-end: names are drawn by patched copies of the site's web font,
 * the page's text stays untouched, system-font text falls back to DOM replacement,
 * and the page can't see our fonts.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import type { WebDriver } from 'selenium-webdriver';
import { fontCache, pageStatus, realTexts, setSettings, startFirefox, startServer, waitFor } from './harness.ts';

let driver: WebDriver;
let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  server = await startServer();
  driver = await startFirefox();
  await driver.get(server.base + '/font.html');
  // Default stays "text"; font mode comes from a site setting for the test server.
  await setSettings(driver, server.base, { renderMode: 'dom', sites: { '127.0.0.1': { renderMode: 'font' } } });
});

after(async () => {
  await driver?.quit();
  server?.close();
});

const widths = () =>
  driver.executeScript<Record<string, number>>(
    `return Object.fromEntries([...document.querySelectorAll('span[id]')].map((s) => [s.id, s.getBoundingClientRect().width]))`,
  );

/** Same rendered width, give or take layout rounding noise. */
const same = (a: number, b: number) => Math.abs(a - b) < 0.05;

/**
 * Loads the font page and waits until font mode took over: the DOM fallback (which
 * replaces text first) has stepped back and the patched font draws "Alice" like "Zelda".
 */
async function loadFontPage(query = '') {
  await driver.get(server.base + '/font.html' + query);
  return fontModeActive();
}

async function fontModeActive() {
  return waitFor(async () => {
    const real = await realTexts(driver, server, ['fa']);
    if (real.fa !== 'Hello Alice') return null;
    const w = await widths();
    return same(w.fa, w.fref) ? w : null;
  }, 10000);
}

describe('font mode', () => {
  let w: Record<string, number>;
  before(async () => {
    w = await loadFontPage();
    if (process.env.SCREENSHOT) writeFileSync(process.env.SCREENSHOT, Buffer.from(await driver.takeScreenshot(), 'base64'));
  });

  test('names are drawn as their replacements (same width as the real thing)', () => {
    assert.ok(same(w.fa, w.fref), `${w.fa} vs ${w.fref}`);
    assert.ok(same(w.fc, w.fcref), 'case variants and multi-word names');
    assert.ok(same(w.fde, w.fderef), 'German genitive on a lang="de" element');
    assert.ok(same(w.mal, w.malref), 'not inside other words');
  });

  test('the page text itself is untouched; system-font text falls back to DOM replacement', async () => {
    const real = await realTexts(driver, server, ['fa', 'fc', 'fde', 'mal', 'sys', 'broken']);
    assert.deepEqual(real, {
      fa: 'Hello Alice',
      fc: 'ALICE alice Alice Smith',
      fde: 'Annas Buch',
      mal: 'Malice',
      sys: 'Zelda in monospace',
      broken: 'Zelda in a broken font', // web font that failed: DOM replacement stays in charge
    });
  });

  test('the popup status reports what is really happening', async () => {
    const s = await pageStatus(driver, server);
    assert.equal(s.enabled, true);
    assert.equal(s.mode, 'font');
    assert.equal(s.host, '127.0.0.1');
    assert.equal(s.domNames, 2, 'monospace + broken font lines are text-replaced');
    assert.equal(s.fontNames, 5, 'Alice | ALICE, alice, Alice Smith | Annas (Malice is not a name)');
    assert.deepEqual(
      s.fonts.map((f: any) => [f.family, f.state]).sort(),
      [
        ['broken', 'failed'],
        ['neverused', 'failed'],
        ['testfont', 'active'],
      ],
    );
  });

  test('the popup status has timings', async () => {
    const { timings: t } = await pageStatus(driver, server);
    assert.equal(typeof t.firstPassMs, 'number');
    assert.ok(t.updates >= 0 && t.reads >= 0 && t.updatesMs >= 0 && t.readsMs >= 0);
    assert.equal(typeof t.fontReadyMs, 'number', 'fonts became ready');
    const byFamily = Object.fromEntries(t.fonts.map((f: any) => [f.family, f]));
    assert.ok(['memory', 'disk', 'network'].includes(byFamily.testfont.source), byFamily.testfont.source);
    assert.ok(['new', 'cache'].includes(byFamily.testfont.patch));
    assert.equal(byFamily.neverused.source, 'not loaded by page');
  });

  test('fonts the page never loaded are never downloaded by the extension', () => {
    assert.ok(server.requested.includes('/fonts/Lato-Regular.woff2'), 'the used font was loaded');
    assert.ok(!server.requested.includes('/fonts/never-used.woff2'), 'the unused one never was');
  });

  test('the page cannot see our fonts', async () => {
    const seen = await driver.executeScript<any>(`return {
      size: document.fonts.size,
      families: [...document.fonts].map((f) => f.family),
      forEach: (() => { const a = []; document.fonts.forEach((f) => a.push(f.family)); return a; })(),
      // Firefox's own FontFaceSet iterators have next() but aren't iterable; must stay that way.
      entries: (() => { const it = document.fonts.entries(); let n = 0; while (!it.next().done) n++; return n; })(),
      iteratorKind: Object.prototype.toString.call(document.fonts.values()),
      iteratorIterable: typeof document.fonts.values()[Symbol.iterator],
      iteratorIsValues: FontFaceSet.prototype[Symbol.iterator] === FontFaceSet.prototype.values,
      sheets: document.styleSheets.length,
      events: window.fontEvents,
      toString: Function.prototype.toString.call(Object.getOwnPropertyDescriptor(FontFaceSet.prototype, 'size').get),
    }`);
    assert.deepEqual(seen.families, ['TestFont', 'Broken', 'NeverUsed']);
    assert.equal(seen.size, 3);
    assert.deepEqual(seen.forEach, ['TestFont', 'Broken', 'NeverUsed']);
    assert.equal(seen.entries, 3);
    assert.equal(seen.iteratorIsValues, true);
    assert.equal(seen.iteratorKind, '[object FontFaceSetIterator]');
    assert.equal(seen.iteratorIterable, 'undefined');
    assert.equal(seen.sheets, 1);
    assert.equal((await realTexts(driver, server, ['#fonts']))['#fonts'], '4', 'really there: 3 page faces + ours');
    assert.ok(seen.events.every((e: string) => /^loading(done|error)?:(TestFont|Broken)$/.test(e)), JSON.stringify(seen.events));
    assert.match(seen.toString, /\[native code\]/);
  });

  test('the page reads only original text', async () => {
    const t = await driver.executeScript<string>('return document.body.innerText');
    assert.ok(!/zelda in|moritz' buch und/i.test(t));
    assert.match(t, /Alice in monospace/);
  });

  test('page calling document.fonts.clear() does not remove our fonts', async () => {
    await driver.executeScript('document.fonts.clear()');
    await driver.sleep(200);
    const after = await widths();
    assert.ok(same(after.fa, after.fref));
    assert.equal((await realTexts(driver, server, ['fa'])).fa, 'Hello Alice');
    assert.equal(await driver.executeScript('return document.fonts.size'), 3, 'CSS-connected faces survive clear(), as natively');
  });

  test('works on a site whose CSP only allows its own fonts', async () => {
    const w2 = await loadFontPage('?csp');
    assert.ok(same(w2.fa, w2.fref));
    assert.ok(same(w2.fde, w2.fderef));
  });

  test('works again on reload, when the font comes from the browser cache', async () => {
    const again = await loadFontPage();
    assert.ok(same(again.fa, again.fref));
  });

  test('fonts that only download later (after the page loaded) get patched too', async () => {
    await driver.get(server.base + '/font-late.html');
    const w = await fontModeActive();
    assert.ok(same(w.fa, w.fref), `${w.fa} vs ${w.fref}`);
    await loadFontPage(); // back to the main page for the tests below
  });

  test('fonts from another origin, and from a stylesheet @imported from there', async () => {
    await driver.get(server.base + '/font-sources.html');
    const w = await waitFor(async () => {
      const real = await realTexts(driver, server, ['cross', 'import']);
      if (real.cross !== 'Hello Alice' || real.import !== 'Hello Alice') return null; // font mode took over
      const w = await widths();
      return same(w.cross, w.crossref) && same(w.import, w.importref) ? w : null;
    }, 10000);
    assert.ok(same(w.cross, w.crossref), 'cross-origin font');
    assert.ok(same(w.import, w.importref), 'font declared in a cross-origin @import');
    await loadFontPage();
  });

  test('turning font mode on for a page that is already open (no reload)', async () => {
    await setSettings(driver, server.base, { renderMode: 'dom', sites: {} });
    await waitFor(async () => (await realTexts(driver, server, ['fa'])).fa === 'Hello Zelda');
    await setSettings(driver, server.base, { renderMode: 'dom', sites: { '127.0.0.1': { renderMode: 'font' } } });
    const w = await fontModeActive();
    assert.ok(same(w.fa, w.fref));
  });

  test("clearing the site's font cache forgets its fonts, and font mode still works after", async () => {
    const before = await fontCache(driver, server);
    assert.ok(before.fonts >= 1 && before.patched >= 1, JSON.stringify(before));
    assert.deepEqual(await fontCache(driver, server, true), before, 'clear reports what it removed');
    // Clearing hard-reloads the page (Firefox's memory cache would otherwise keep the font from us).
    await driver.sleep(300);
    const again = await fontModeActive();
    assert.ok(same(again.fa, again.fref), 'patched again after the reload');
    assert.ok((await fontCache(driver, server)).patched >= 1, 'and cached again');
  });

  test('the font cache left by 0.1.0 (IndexedDB version 1) is upgraded without trouble', async () => {
    const before = server.received.length;
    await driver.executeScript(`fetch('/__idbv1').catch(() => {})`);
    await waitFor(async () => server.received.slice(before).some((r) => r.path === '/collect/idbv1'));
    // Old entries don't know their sites, so the upgrade drops them.
    assert.deepEqual(await fontCache(driver, server), { fonts: 0, patched: 0 });
    const w = await loadFontPage();
    assert.ok(same(w.fa, w.fref), 'font mode works on the upgraded cache');
  });

  test('switching back to DOM mode removes the fonts', async () => {
    await setSettings(driver, server.base, { renderMode: 'dom', sites: {} });
    const real = await waitFor(async () => {
      const r = await realTexts(driver, server, ['fa']);
      return r.fa === 'Hello Zelda' ? r : null;
    });
    assert.equal(real.fa, 'Hello Zelda');
    assert.equal((await realTexts(driver, server, ['#fonts']))['#fonts'], '3', 'our face is really gone');
  });
});
