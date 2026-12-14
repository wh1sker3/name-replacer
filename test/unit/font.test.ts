/**
 * Font patching, verified with HarfBuzz (the shaping engine Firefox uses):
 * shaping "Alice" with the patched font must give exactly the glyphs AND positions
 * (incl. kerning) that the original font gives for "Zelda".
 */
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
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

describe('hostile fonts (from web pages) are refused without exhausting memory', () => {
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const u16 = (v: number) => [(v >>> 8) & 255, v & 255];
  const base128 = (v: number) => {
    const out = [v & 0x7f];
    for (v >>>= 7; v; v >>>= 7) out.unshift((v & 0x7f) | 0x80);
    return out;
  };

  /** WOFF 1.0 with one 'name' table. */
  function woff1(data: Uint8Array, origLength: number) {
    const head = [...[0x77, 0x4f, 0x46, 0x46], ...u32(0x00010000), ...u32(64 + data.length), ...u16(1), ...new Array(30).fill(0)];
    const entry = [...[0x6e, 0x61, 0x6d, 0x65], ...u32(64), ...u32(data.length), ...u32(origLength), ...u32(0)];
    return new Uint8Array([...head, ...entry, ...data]);
  }

  /** WOFF2 with the given table directory and brotli-compressed data. */
  function woff2(directory: number[], compressed: Uint8Array, numTables: number) {
    const head = [...[0x77, 0x4f, 0x46, 0x32], ...u32(0x00010000), ...u32(0), ...u16(numTables), ...u16(0), ...u32(0), ...u32(compressed.length), ...new Array(24).fill(0)];
    return new Uint8Array([...head, ...directory, ...compressed]);
  }

  const bomb = (n: number) => new Uint8Array(Buffer.alloc(n));

  test('WOFF: deflate bomb stops at the declared table size', async () => {
    const data = new Uint8Array(zlib.deflateSync(bomb(16 * 1024 * 1024)));
    await assert.rejects(toSfnt(woff1(data, 100_000)), /exceeds 100000 bytes/);
  });

  test('WOFF: absurd declared size', async () => {
    const data = new Uint8Array(zlib.deflateSync(bomb(10)));
    await assert.rejects(toSfnt(woff1(data, 0xffffffff)), /too large/);
  });

  test('WOFF2: brotli bomb stops at the declared table sizes', async () => {
    const compressed = new Uint8Array(zlib.brotliCompressSync(bomb(16 * 1024 * 1024)));
    const directory = [5, ...base128(1000)]; // 'name', untransformed
    await assert.rejects(toSfnt(woff2(directory, compressed, 1)), /exceeds 1000 bytes/);
  });

  test('WOFF2: absurd declared size', async () => {
    const compressed = new Uint8Array(zlib.brotliCompressSync(bomb(10)));
    const directory = [5, ...base128(0xfffffff)];
    await assert.rejects(toSfnt(woff2(directory, compressed, 1)), /too large/);
  });

  test('WOFF2: glyph claiming millions of points without data', async () => {
    // One glyph with 1000 contours of 65535 points each, but no flag bytes at all.
    const nContours = u16(1000);
    const nPoints = new Array(1000).fill([253, 0xff, 0xff]).flat();
    const bbox = [0, 0, 0, 0];
    const sizes = [nContours.length, nPoints.length, 0, 0, 0, bbox.length, 0];
    const glyf = [...u16(0), ...u16(0), ...u16(1), ...u16(0), ...sizes.flatMap(u32), ...nContours, ...nPoints, ...bbox];
    const directory = [10, ...base128(0), ...base128(glyf.length), 11, ...base128(0), ...base128(0)]; // transformed glyf + loca
    const compressed = new Uint8Array(zlib.brotliCompressSync(new Uint8Array(glyf)));
    await assert.rejects(toSfnt(woff2(directory, compressed, 2)), /more points than flags/);
  });
});
