/**
 * Font patching, verified with HarfBuzz (the shaping engine Firefox uses):
 * shaping "Alice" with the patched font must give exactly the glyphs AND positions
 * (incl. kerning) that the original font gives for "Zelda".
 */
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as hb from 'harfbuzzjs';
import { defaultSettings, newRule } from '../../src/shared/defaults.ts';
import type { Rule, Settings } from '../../src/shared/types.ts';
import { patchFont } from '../../src/font/patch.ts';
import { parseSfnt, buildSfnt } from '../../src/font/sfnt.ts';
import { toSfnt } from '../../src/font/woff.ts';
import { parseCmap } from '../../src/font/cmap.ts';
import { Reader } from '../../src/font/binary.ts';

const dir = path.join(import.meta.dirname, '../fixtures/fonts');
const ttf = new Uint8Array(readFileSync(path.join(dir, 'Lato-Regular.ttf')));

function settings(rules: Partial<Rule>[], extra: Partial<Settings> = {}): Settings {
  return { ...defaultSettings(), ...extra, rules: rules.map((r) => newRule(r)) };
}

function shaper(bytes: Uint8Array) {
  const font = new hb.Font(new hb.Face(new hb.Blob(bytes)));
  return (text: string, lang?: string) => {
    const buf = new hb.Buffer();
    buf.addText(text);
    buf.guessSegmentProperties();
    if (lang) buf.setLanguage(lang);
    hb.shape(font, buf);
    return buf.getGlyphInfosAndPositions().map((g) => [g.codepoint, g.xAdvance, g.xOffset, g.yOffset].join(':')).join(' ');
  };
}

const original = shaper(ttf);

async function patched(rules: Partial<Rule>[], extra: Partial<Settings> = {}) {
  const r = await patchFont(ttf, settings(rules, extra));
  assert.ok(r.bytes, 'font was patched');
  return { shape: shaper(r.bytes!), result: r };
}

/** Patched font shows `text` exactly like the original font shows `expected`. */
function looksLike(shape: (t: string, l?: string) => string, text: string, expected: string, lang?: string) {
  assert.equal(shape(text, lang), original(expected, lang), `"${text}" should render as "${expected}"`);
}

describe('container formats', () => {
  for (const ext of ['woff', 'woff2', 'hmtx.woff2']) {
    test(`${ext} decodes to the same font as the TTF`, async () => {
      const ref = parseSfnt(ttf);
      const font = await toSfnt(new Uint8Array(readFileSync(path.join(dir, `Lato-Regular.${ext}`))));
      assert.deepEqual([...font.tables.keys()].sort(), [...ref.tables.keys()].sort());
      for (const [tag, data] of ref.tables) {
        if (tag === 'glyf' || tag === 'loca' || tag === 'head') continue; // re-encoded by WOFF2
        assert.deepEqual(font.tables.get(tag), data, `${ext} ${tag}`);
      }
      // Outlines: every glyph draws the same path.
      const a = new hb.Font(new hb.Face(new hb.Blob(ttf)));
      const b = new hb.Font(new hb.Face(new hb.Blob(buildSfnt(font))));
      const numGlyphs = new Reader(ref.tables.get('maxp')!).u16(4);
      for (let g = 0; g < numGlyphs; g++) assert.equal(b.glyphToPath(g), a.glyphToPath(g), `glyph ${g}`);
    });
  }

  test('sfnt round trip keeps every table', () => {
    const a = parseSfnt(ttf);
    const b = parseSfnt(buildSfnt(a));
    assert.deepEqual([...b.tables.keys()].sort(), [...a.tables.keys()].sort());
    for (const [tag, data] of a.tables) if (tag !== 'head') assert.deepEqual(b.tables.get(tag), data, tag);
  });

  test('cmap', () => {
    const cmap = parseCmap(parseSfnt(ttf).tables.get('cmap')!);
    assert.ok(cmap.get('A'.codePointAt(0)!));
    assert.ok(cmap.get('ü'.codePointAt(0)!));
    assert.equal(cmap.get(0x540d), undefined); // 名
  });
});

describe('name rules in the font', () => {
  let shape: Awaited<ReturnType<typeof patched>>['shape'];
  before(async () => {
    ({ shape } = await patched([
      { from: 'Alice', to: 'Zelda' },
      { from: 'Alice Smith', to: 'Zelda Quark' },
      { from: 'Anna', to: 'Moritz' },
      { from: 'Steffi', to: 'Bo' },
    ]));
  });

  test('replaces a name, with the target font kerning', () => {
    looksLike(shape, 'Hello Alice, how are you?', 'Hello Zelda, how are you?');
  });

  test('keeps capitalization (default case mode)', () => {
    looksLike(shape, 'Alice ALICE alice', 'Zelda ZELDA zelda');
  });

  test('whole words only', () => {
    for (const t of ['Malice', 'Alicex', 'xAlice', 'Alice2', 'malice']) looksLike(shape, t, t);
    looksLike(shape, 'Alice-like (Alice)', 'Zelda-like (Zelda)');
  });

  test('multi-word name wins over its first word', () => {
    looksLike(shape, 'Alice Smith and Alice', 'Zelda Quark and Zelda');
  });

  test('possessives', () => {
    looksLike(shape, "Alice's cat and Alice’s dog", "Zelda's cat and Zelda’s dog");
  });

  test('language-dependent forms follow the page language', () => {
    looksLike(shape, 'Annas Buch', "Moritz' Buch", 'de');
    looksLike(shape, 'Annas', 'Moritzes', 'en');
    looksLike(shape, 'Annas', 'Moritzes'); // unknown language: fallback English
  });

  test("names the font's own ligatures would have merged", () => {
    looksLike(shape, 'Steffi', 'Bo');
  });

  test("the font's own features still work", () => {
    for (const t of ['office', 'AVATAR', 'fi fl ff', 'Wave']) looksLike(shape, t, t);
  });
});

describe('edge cases', () => {
  test('fonts without a GSUB table', async () => {
    const font = parseSfnt(ttf);
    font.tables.delete('GSUB');
    const r = await patchFont(buildSfnt(font), settings([{ from: 'Alice', to: 'Zelda' }]));
    assert.equal(shaper(r.bytes!)('Hi Alice'), original('Hi Zelda'));
  });

  test('forms with characters the font lacks are reported, the rest still works', async () => {
    const r = await patchFont(ttf, settings([{ from: 'Alice', to: 'Zelda' }, { from: 'Bob', to: '名前' }]));
    assert.ok(r.missing.includes('Bob'));
    assert.equal(shaper(r.bytes!)('Alice Bob'), original('Zelda Bob'));
  });

  test('nothing to do', async () => {
    const r = await patchFont(ttf, settings([]));
    assert.equal(r.bytes, null);
  });

  test('single-letter names and single-letter targets', async () => {
    const { shape } = await patched([{ from: 'X', to: 'Yvonne', caseMode: 'exact' }, { from: 'Bob', to: 'Q', caseMode: 'exact' }]);
    looksLike(shape, 'X and Bob', 'Yvonne and Q');
  });

  test('exact case mode', async () => {
    const { shape } = await patched([{ from: 'Alice', to: 'Zelda', caseMode: 'exact' }]);
    looksLike(shape, 'Alice ALICE', 'Zelda ALICE');
  });

  test('swaps do not chain', async () => {
    const { shape } = await patched([{ from: 'Alice', to: 'Bob' }, { from: 'Bob', to: 'Alice' }]);
    looksLike(shape, 'Alice met Bob', 'Bob met Alice');
  });
});
