/**
 * End-to-end: the real extension in real Firefox against "hostile" test pages.
 *
 * Two views of the same page:
 *  - what you SEE: WebDriver's element text (read with privileged access to the real DOM)
 *  - what the PAGE sees: everything page scripts can read and send (must be originals only)
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { By, Key, type WebDriver } from 'selenium-webdriver';
import { pageStatus, realTexts, setSettings, startFirefox, startServer, waitFor, type Collected } from './harness.ts';

const TARGETS = /zelda|moritz/i;

let driver: WebDriver;
let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  server = await startServer();
  driver = await startFirefox();
});

after(async () => {
  await driver?.quit();
  server?.close();
});

const seen = async (id: string) => (await driver.findElement(By.id(id)).getText()).trim();

describe('probe page', () => {
  let R: Record<string, any>;

  before(async () => {
    await driver.get(server.base + '/probe.html');
    R = await waitFor(() => driver.executeScript<Record<string, any> | null>('return window.__done ? window.__results : null'));
  });

  test('you see the replacements', async () => {
    const real = await realTexts(driver, server, ['p2', 'p3', 'dyn', 'p1', 'sh', 'edit', '#title']);
    assert.deepEqual(real, {
      p2: "Zelda and ZELDA and zelda. Zelda Quark's cat.",
      p3: "Moritz' Buch und die Merkel'sche Politik.",
      dyn: 'Zelda dynamic',
      p1: 'Hi Zelda again', // text the page changed later is replaced again
      sh: null, // inside a shadow root, checked below
      edit: 'Alice in an editor',
      '#title': "Zelda's page",
    });
  });

  test('editable content and form fields are left alone', async () => {
    assert.equal(await seen('edit'), 'Alice in an editor');
    assert.equal(await driver.findElement(By.id('inp')).getAttribute('value'), 'Alice prefilled');
    assert.equal(await seen('sel'), 'Alice');
  });

  test('page reads only see originals', () => {
    const leaks = Object.entries(R).filter(([, v]) => TARGETS.test(JSON.stringify(v)));
    assert.deepEqual(leaks, [], 'no probe result may contain a replacement name');
  });

  test('read APIs return exactly the original text', () => {
    assert.equal(R.textContent, 'Hello Alice, how are you?');
    assert.equal(R.innerText, 'Hello Alice, how are you?');
    assert.equal(R.innerHTML, "<b>Alice</b> and ALICE and alice. Alice Smith's cat.");
    assert.equal(R.data, 'Hello Alice, how are you?');
    assert.equal(R.nodeValue, 'Hello Alice, how are you?');
    assert.equal(R.length, 25);
    assert.equal(R.substringData, 'Alice');
    assert.equal(R.wholeText, 'Hello Alice, how are you?');
    assert.equal(R.title, "Alice's page");
    assert.equal(R.titleText, "Alice's page");
    assert.equal(R.german, "Annas Buch und die Merkel'sche Politik.");
    assert.deepEqual(R.rangeToString, ['Alice', 6, 11]);
    assert.deepEqual(R.rangeDifferentLength, ['Buch', 6, 10, 39]);
    assert.equal(R.rangeCloneContents, 'Hello Alice, how are you?');
    assert.deepEqual(R.selection, ['Hello Alice, how are you?', 1]);
    assert.equal(R.cloneNode, 'Hello Alice, how are you?');
    assert.equal(R.cloneNodeHTML, 'Hello Alice, how are you?');
    assert.equal(R.isEqualNode, true);
    assert.match(R.xmlSerializer, /Hello Alice, how are you\?/);
    assert.equal(R.xpathCount, 2);
    assert.deepEqual(R.xpathIterator, ['p1', 'p2']);
    assert.equal(R.xpathString, 'Hello Alice, how are you?');
    assert.equal(R.shadowOpen, '<span id="sh">Alice in shadow</span>');
    assert.equal(R.shadowClosed, 'Alice in closed shadow');
    assert.deepEqual(R.iframeBypass, ['Hello Alice, how are you?', 'Hello Alice, how are you?']);
    // Functions kept from a frame that is gone: no "can't access dead object", no replaced text.
    assert.deepEqual(R.goneFrameReads, [
      "Alice and ALICE and alice. Alice Smith's cat.",
      "<b>Alice</b> and ALICE and alice. Alice Smith's cat.",
      "Alice and ALICE and alice. Alice Smith's cat.",
      'Alice in a frame',
      'Alice in a frame',
      '[object MutationObserver]',
    ]);
    assert.equal(R.afterPageWrite, 'Hi Alice again');
    assert.equal(R.afterPageWriteLater, 'Hi Alice again');
    assert.equal(R.dynamic, 'Alice dynamic');
  });

  test('patched functions look native', () => {
    for (const [k, [src, name, , fromOtherFrame]] of Object.entries<[string, string, number, string]>(R.toStrings)) {
      // Native getters print without "get ".
      const native = `function ${name.replace(/^get /, '')}() {\n    [native code]\n}`;
      assert.equal(src, native, k);
      if (fromOtherFrame) assert.equal(fromOtherFrame, native, k + ' (toString of another frame)');
    }
    // The toString of a frame that is gone still works, and still knows every patch.
    const nat = (name: string) => `function ${name}() {\n    [native code]\n}`;
    assert.deepEqual(R.goneFrameToString, [nat('toString'), nat('cloneNode'), nat('cloneNode'), nat('textContent'), 'function f() {}']);
    assert.deepEqual(R.toStrings.textContent.slice(1, 3), ['get textContent', 0]);
    assert.deepEqual(R.toStrings.cloneNode.slice(1, 3), ['cloneNode', 0]);
    assert.deepEqual(R.toStrings.MutationObserver.slice(1, 3), ['MutationObserver', 1]);
    assert.deepEqual(R.moConstructor, [true, true]);
    // A page-side TypeError, not an opaque error from our sandbox.
    assert.deepEqual(R.moBadCallback, [true, 'MutationObserver constructor: Argument 1 is not an object.']);
  });

  test('MutationObserver sees only the page’s own changes', () => {
    const recs: any[] = R.mutationRecords;
    const charData = recs.filter((r) => r.type === 'characterData');
    assert.deepEqual(
      charData.map((r) => [r.text, r.oldValue]),
      [
        ['Changed by page', 'Nothing to see.'],
        ['Hi Alice again', 'Hello Alice, how are you?'],
      ],
    );
    // childList for the page's own iframe and span, nothing else
    assert.ok(recs.filter((r) => r.type === 'childList').length <= 3);
  });

  test('copying puts the original names in the clipboard', async () => {
    const mod = process.platform === 'darwin' ? Key.META : Key.CONTROL;
    await driver.executeScript(`
      const s = getSelection(); s.removeAllRanges();
      const r = document.createRange(); r.selectNodeContents(document.getElementById('p2')); s.addRange(r);`);
    await driver.actions().keyDown(mod).sendKeys('c').keyUp(mod).perform();
    const ta = await driver.findElement(By.id('ta'));
    await driver.executeScript("document.getElementById('ta').value = ''");
    await ta.click();
    await driver.actions().keyDown(mod).sendKeys('v').keyUp(mod).perform();
    assert.equal(await ta.getAttribute('value'), "Alice and ALICE and alice. Alice Smith's cat.");
    const real = await realTexts(driver, server, ['p2']);
    assert.equal(real.p2, "Zelda and ZELDA and zelda. Zelda Quark's cat.", 'replacements are back after copying');
  });

  test('exfiltrated data contains no replacement names', async () => {
    await waitFor(async () => server.received.filter((r) => r.path.startsWith('/collect/')).length >= 3);
    const fromProbe = server.received.filter((r) => /\/collect\/(fetch|beacon|pixel)/.test(r.path));
    assert.equal(fromProbe.length, 3, 'all three channels arrived (nothing needed blocking)');
    for (const r of fromProbe) assert.ok(!TARGETS.test(r.path + r.body), r.path);
  });
});

describe('request guard', () => {
  const got = (p: string) => server.received.filter((r: Collected) => r.path.startsWith('/collect/' + p));

  before(async () => {
    await driver.get(server.base + '/guard.html');
    await waitFor(async () => got('natural').length > 0);
    await driver.sleep(300);
  });

  test('blocks a hardcoded leak in body, URL and headers', () => {
    assert.equal(got('leak').length, 0);
    assert.equal(got('leakpixel').length, 0);
    assert.equal(got('leakheader').length, 0);
  });

  test('lets through names the site itself shows', () => {
    assert.equal(got('natural')[0].body, 'Moritz');
  });

  test('lets through names you typed', async () => {
    await driver.findElement(By.id('name')).sendKeys('Zelda');
    await driver.findElement(By.id('send')).click();
    await waitFor(async () => got('typed').length > 0);
    assert.equal(got('typed')[0].body, 'Zelda');
  });
});

describe('site settings', () => {
  test('a site switched off is left alone', async () => {
    await setSettings(driver, server.base, { sites: { '127.0.0.1': { enabled: false } } });
    await driver.get(server.base + '/probe.html');
    await waitFor(() => driver.executeScript<boolean>('return !!window.__done'));
    const real = await realTexts(driver, server, ['p1', 'p2']);
    assert.deepEqual(real, { p1: 'Hi Alice again', p2: "Alice and ALICE and alice. Alice Smith's cat." });
    const status = await pageStatus(driver, server);
    assert.equal(status.enabled, false);
    await setSettings(driver, server.base, {});
  });
});
