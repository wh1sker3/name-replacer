/**
 * Adds our lookups to a font's GSUB table without disturbing anything else.
 *
 * Strategy:
 *  - The old GSUB bytes are copied verbatim. All old subtables stay where they are.
 *  - ScriptList, FeatureList and LookupList are rebuilt in front of them. Every lookup
 *    (old and new) becomes an Extension lookup whose 32-bit offsets point at the real
 *    subtables, so nothing can overflow 16-bit offsets no matter how big the font is.
 *  - Our lookups come FIRST (index 0..n-1). Lookups run in index order, so ours see the
 *    original glyphs before the font's own ligatures ("ff", "fi") or contextual
 *    alternates change them. Every reference to an old lookup is shifted by n:
 *    feature lookup lists, nested lookup records inside the old (chain) contextual
 *    subtables, and FeatureVariations.
 */
import { Reader, Writer } from './binary.ts';

export interface LangSys {
  required: number;
  features: number[];
}
export interface Script {
  tag: string;
  dflt: LangSys | null;
  langs: { tag: string; sys: LangSys }[];
}
export interface Feature {
  tag: string;
  lookups: number[];
  params: Uint8Array | null;
}
interface OldLookup {
  type: number;
  flag: number;
  markSet?: number;
  /** Absolute offsets (in the old GSUB) of the real, non-extension subtables. */
  subtables: number[];
}

export interface Gsub {
  minor: number;
  scripts: Script[];
  features: Feature[];
  lookups: OldLookup[];
  /** Absolute offset of FeatureVariations in the old GSUB, or 0. */
  featureVariations: number;
  raw: Uint8Array;
}

/** A lookup we add: its subtables live in `blob` at `entries`. */
export interface NewLookup {
  type: number;
  blob: Uint8Array;
  entries: number[];
}

export type Attach = { kind: 'default' } | { kind: 'lang'; lang: string };

export interface Additions {
  /** Get indices 0..n-1; nested lookup records in their subtables must use those. */
  lookups: NewLookup[];
  features: { tag: string; lookups: number[]; attach: Attach }[];
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

function featureParams(r: Reader, tag: string, o: number): Uint8Array | null {
  try {
    if (tag === 'size') return r.slice(o, 10);
    if (/^ss\d\d$/.test(tag)) return r.slice(o, 4);
    if (/^cv\d\d$/.test(tag)) return r.slice(o, 14 + 3 * r.u16(o + 12));
  } catch {
    /* malformed: drop */
  }
  return null;
}

export function parseGsub(raw: Uint8Array): Gsub {
  const r = new Reader(raw);
  const minor = r.u16(2);
  const slo = r.u16(4);
  const flo = r.u16(6);
  const llo = r.u16(8);
  const fv = minor >= 1 ? r.u32(10) : 0;

  const langSys = (o: number): LangSys => ({
    required: r.u16(o + 2),
    features: range(r.u16(o + 4)).map((i) => r.u16(o + 6 + 2 * i)),
  });

  const scripts: Script[] = slo
    ? range(r.u16(slo)).map((i) => {
        const tag = r.tag(slo + 2 + 6 * i);
        const so = slo + r.u16(slo + 6 + 6 * i);
        const d = r.u16(so);
        return {
          tag,
          dflt: d ? langSys(so + d) : null,
          langs: range(r.u16(so + 2)).map((j) => ({
            tag: r.tag(so + 4 + 6 * j),
            sys: langSys(so + r.u16(so + 8 + 6 * j)),
          })),
        };
      })
    : [];

  const features: Feature[] = flo
    ? range(r.u16(flo)).map((i) => {
        const tag = r.tag(flo + 2 + 6 * i);
        const fo = flo + r.u16(flo + 6 + 6 * i);
        const po = r.u16(fo);
        return {
          tag,
          lookups: range(r.u16(fo + 2)).map((j) => r.u16(fo + 4 + 2 * j)),
          params: po ? featureParams(r, tag, fo + po) : null,
        };
      })
    : [];

  const lookups: OldLookup[] = llo
    ? range(r.u16(llo)).map((i) => {
        const lo = llo + r.u16(llo + 2 + 2 * i);
        const type = r.u16(lo);
        const flag = r.u16(lo + 2);
        const count = r.u16(lo + 4);
        let realType = type;
        const subtables = range(count).map((j) => {
          const so = lo + r.u16(lo + 6 + 2 * j);
          if (type !== 7) return so;
          realType = r.u16(so + 2);
          return so + r.u32(so + 4);
        });
        return {
          type: realType,
          flag,
          markSet: flag & 0x10 ? r.u16(lo + 6 + 2 * count) : undefined,
          subtables,
        };
      })
    : [];

  return { minor, scripts, features, lookups, featureVariations: fv, raw };
}

// ---- shifting nested lookup indices inside old subtables (patched in a copy of raw) ----

function shiftNestedLookups(g: Gsub, raw: Uint8Array, by: number) {
  const r = new Reader(raw);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const done = new Set<number>(); // subtables can be shared; patch each record once
  const records = (o: number, count: number) => {
    for (let i = 0; i < count; i++) {
      const at = o + i * 4 + 2;
      if (done.has(at)) continue;
      done.add(at);
      view.setUint16(at, r.u16(at) + by);
    }
  };
  const ruleSets = (o: number, setsAt: number, rule: (ro: number) => void) => {
    const n = r.u16(setsAt);
    for (let i = 0; i < n; i++) {
      const so = r.u16(setsAt + 2 + 2 * i);
      if (!so) continue;
      const set = o + so;
      for (let j = 0; j < r.u16(set); j++) rule(set + r.u16(set + 2 + 2 * j));
    }
  };
  const chainRule = (ro: number) => {
    let p = ro;
    p += 2 + 2 * r.u16(p); // backtrack
    p += 2 + 2 * (r.u16(p) - 1); // input (first glyph implied)
    p += 2 + 2 * r.u16(p); // lookahead
    records(p + 2, r.u16(p));
  };

  for (const lk of g.lookups) {
    if (lk.type !== 5 && lk.type !== 6) continue;
    for (const o of lk.subtables) {
      const format = r.u16(o);
      if (lk.type === 5) {
        if (format === 1 || format === 2) {
          // SubRule / SubClassRule: glyphCount, substCount, input[glyphCount-1], records
          ruleSets(o, o + (format === 1 ? 4 : 6), (ro) => records(ro + 4 + 2 * (r.u16(ro) - 1), r.u16(ro + 2)));
        } else if (format === 3) {
          const glyphCount = r.u16(o + 2);
          records(o + 6 + 2 * glyphCount, r.u16(o + 4));
        }
      } else {
        if (format === 1) ruleSets(o, o + 4, chainRule);
        else if (format === 2) ruleSets(o, o + 10, chainRule);
        else if (format === 3) {
          let p = o + 2;
          p += 2 + 2 * r.u16(p);
          p += 2 + 2 * r.u16(p);
          p += 2 + 2 * r.u16(p);
          records(p + 2, r.u16(p));
        }
      }
    }
  }

  // FeatureVariations: alternate feature tables list lookup indices too.
  if (g.featureVariations) {
    const fv = g.featureVariations;
    for (let i = 0; i < r.u32(fv + 4); i++) {
      const ftsOff = r.u32(fv + 8 + i * 8 + 4);
      if (!ftsOff) continue;
      const fts = fv + ftsOff;
      for (let j = 0; j < r.u16(fts + 4); j++) {
        const feat = fts + r.u32(fts + 6 + j * 6 + 2);
        const n = r.u16(feat + 2);
        for (let k = 0; k < n; k++) {
          const at = feat + 4 + 2 * k;
          if (done.has(at)) continue;
          done.add(at);
          view.setUint16(at, r.u16(at) + by);
        }
      }
    }
  }
}

/** FeatureVariations name the features they substitute by index. */
function remapVariationFeatures(g: Gsub, raw: Uint8Array, newIndex: Map<number, number>) {
  const r = new Reader(raw);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const fv = g.featureVariations;
  const done = new Set<number>();
  for (let i = 0; i < r.u32(fv + 4); i++) {
    const ftsOff = r.u32(fv + 8 + i * 8 + 4);
    if (!ftsOff) continue;
    const fts = fv + ftsOff;
    for (let j = 0; j < r.u16(fts + 4); j++) {
      const at = fts + 6 + j * 6;
      if (done.has(at)) continue;
      done.add(at);
      view.setUint16(at, newIndex.get(r.u16(at)) ?? r.u16(at));
    }
  }
}

// ---- building ----

type Target = { old: number } | { lookup: number; entry: number };

interface OutLookup {
  type: number;
  flag: number;
  markSet?: number;
  targets: Target[];
}

function cloneScripts(scripts: Script[]): Script[] {
  const ls = (s: LangSys): LangSys => ({ required: s.required, features: [...s.features] });
  return scripts.map((s) => ({
    tag: s.tag,
    dflt: s.dflt ? ls(s.dflt) : null,
    langs: s.langs.map((l) => ({ tag: l.tag, sys: ls(l.sys) })),
  }));
}

export function buildGsub(old: Gsub | null, add: Additions): Uint8Array {
  const n = add.lookups.length;
  const oldFeatureCount = old?.features.length ?? 0;

  const features: Feature[] = [
    ...(old?.features ?? []).map((f) => ({ ...f, lookups: f.lookups.map((i) => i + n) })),
    ...add.features.map((f) => ({ tag: f.tag, lookups: f.lookups, params: null })),
  ];

  // Scripts: attach our features.
  const scripts = cloneScripts(old?.scripts ?? []);
  if (!scripts.some((s) => s.tag === 'DFLT' || s.tag === 'latn')) {
    scripts.push({ tag: 'DFLT', dflt: { required: 0xffff, features: [] }, langs: [] });
  }
  const langTargets = new Set(add.features.flatMap((f) => (f.attach.kind === 'lang' ? [f.attach.lang] : [])));
  for (const s of scripts) {
    const base = s.dflt ?? { required: 0xffff, features: [] };
    s.dflt = base;
    for (const lang of langTargets) {
      if (!s.langs.some((l) => l.tag === lang)) {
        s.langs.push({ tag: lang, sys: { required: base.required, features: [...base.features] } });
      }
    }
    add.features.forEach((f, k) => {
      const idx = oldFeatureCount + k;
      if (f.attach.kind === 'default') {
        s.dflt!.features.push(idx);
        for (const l of s.langs) if (!langTargets.has(l.tag)) l.sys.features.push(idx);
      } else {
        const lang = f.attach.lang;
        for (const l of s.langs) if (l.tag === lang) l.sys.features.push(idx);
      }
    });
    s.langs.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  }
  scripts.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  // The spec (and OTS) want FeatureRecords sorted by tag: reorder and remap every index.
  const order = features
    .map((f, i) => ({ f, i }))
    .sort((a, b) => (a.f.tag < b.f.tag ? -1 : a.f.tag > b.f.tag ? 1 : a.i - b.i));
  const newIndex = new Map(order.map((o, k) => [o.i, k]));
  features.splice(0, features.length, ...order.map((o) => o.f));
  const remap = (l: LangSys) => {
    l.features = l.features.map((i) => newIndex.get(i)!).sort((a, b) => a - b);
    if (l.required !== 0xffff) l.required = newIndex.get(l.required) ?? 0xffff;
  };
  for (const s of scripts) {
    if (s.dflt) remap(s.dflt);
    for (const l of s.langs) remap(l.sys);
  }

  const lookups: OutLookup[] = [
    ...add.lookups.map((l, i) => ({ type: l.type, flag: 0, targets: l.entries.map((entry) => ({ lookup: i, entry })) })),
    ...(old?.lookups ?? []).map((l) => ({ type: l.type, flag: l.flag, markSet: l.markSet, targets: l.subtables.map((o) => ({ old: o })) })),
  ];

  const raw = old ? old.raw.slice() : null;
  if (old && raw && n) shiftNestedLookups(old, raw, n);
  if (old && raw && old.featureVariations) remapVariationFeatures(old, raw, newIndex);

  const w = new Writer();
  const hasFv = !!old && old.featureVariations > 0;
  w.u16(1);
  w.u16(hasFv ? 1 : 0);
  const setScriptList = w.reserve16();
  const setFeatureList = w.reserve16();
  const setLookupList = w.reserve16();
  const setFv = hasFv ? w.reserve32() : null;

  const writeLangSys = (l: LangSys) => {
    w.u16(0);
    w.u16(l.required);
    w.u16(l.features.length);
    for (const f of l.features) w.u16(f);
  };

  // ScriptList
  const sl = w.pos;
  setScriptList(sl);
  w.u16(scripts.length);
  const scriptSetters = scripts.map((s) => {
    w.tag(s.tag);
    return w.reserve16();
  });
  scripts.forEach((s, i) => {
    const so = w.pos;
    scriptSetters[i](so - sl);
    const setDflt = w.reserve16();
    w.u16(s.langs.length);
    const langSetters = s.langs.map((l) => {
      w.tag(l.tag);
      return w.reserve16();
    });
    if (s.dflt) {
      setDflt(w.pos - so);
      writeLangSys(s.dflt);
    }
    s.langs.forEach((l, j) => {
      langSetters[j](w.pos - so);
      writeLangSys(l.sys);
    });
  });

  // FeatureList
  const fl = w.pos;
  setFeatureList(fl);
  w.u16(features.length);
  const featureSetters = features.map((f) => {
    w.tag(f.tag);
    return w.reserve16();
  });
  features.forEach((f, i) => {
    const fo = w.pos;
    featureSetters[i](fo - fl);
    const setParams = w.reserve16();
    w.u16(f.lookups.length);
    for (const l of f.lookups) w.u16(l);
    if (f.params) {
      setParams(w.pos - fo);
      w.bytes(f.params);
      w.pad(2);
    }
  });

  // LookupList: everything as Extension lookups
  const ll = w.pos;
  setLookupList(ll);
  w.u16(lookups.length);
  const lookupSetters = lookups.map(() => w.reserve16());
  const fixups: { pos: number; target: Target; set: (v: number) => void }[] = [];
  lookups.forEach((lk, i) => {
    const lo = w.pos;
    lookupSetters[i](lo - ll);
    w.u16(7);
    w.u16(lk.flag);
    w.u16(lk.targets.length);
    const subSetters = lk.targets.map(() => w.reserve16());
    if (lk.flag & 0x10) w.u16(lk.markSet ?? 0);
    lk.targets.forEach((t, j) => {
      const eo = w.pos;
      subSetters[j](eo - lo);
      w.u16(1);
      w.u16(lk.type);
      fixups.push({ pos: eo, target: t, set: w.reserve32() });
    });
  });

  // Old GSUB verbatim, then our subtables.
  w.pad(4);
  const oldBase = w.pos;
  if (raw) w.bytes(raw);
  const blobPos = add.lookups.map((l) => {
    w.pad(2);
    const p = w.pos;
    w.bytes(l.blob);
    return p;
  });

  for (const f of fixups) {
    const abs = 'old' in f.target ? oldBase + f.target.old : blobPos[f.target.lookup] + f.target.entry;
    f.set(abs - f.pos);
  }
  if (setFv && old) setFv(oldBase + old.featureVariations);
  return w.done();
}

// ---- subtable builders ----

/** Coverage table for a set of glyphs (format 1 or 2, whichever is smaller). */
export function writeCoverage(w: Writer, glyphs: Iterable<number>) {
  const gids = [...new Set(glyphs)].sort((a, b) => a - b);
  const ranges: [number, number, number][] = [];
  gids.forEach((g, i) => {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === g - 1) last[1] = g;
    else ranges.push([g, g, i]);
  });
  if (ranges.length * 6 < gids.length * 2) {
    w.u16(2);
    w.u16(ranges.length);
    for (const [s, e, idx] of ranges) {
      w.u16(s);
      w.u16(e);
      w.u16(idx);
    }
  } else {
    w.u16(1);
    w.u16(gids.length);
    for (const g of gids) w.u16(g);
  }
}

/** Ligature substitution: `components` (≥2 glyphs) → `ligature`. */
export function ligatureSubtable(components: number[], ligature: number): NewLookup {
  const w = new Writer();
  w.u16(1);
  const setCov = w.reserve16();
  w.u16(1);
  const setSet = w.reserve16();
  const set = w.pos;
  setSet(set);
  w.u16(1);
  const setLig = w.reserve16();
  setLig(w.pos - set);
  w.u16(ligature);
  w.u16(components.length);
  for (const g of components.slice(1)) w.u16(g);
  setCov(w.pos);
  writeCoverage(w, [components[0]]);
  return { type: 4, blob: w.done(), entries: [0] };
}

/** Multiple substitution: `glyph` → `sequence`. */
export function multipleSubtable(glyph: number, sequence: number[]): NewLookup {
  const w = new Writer();
  w.u16(1);
  const setCov = w.reserve16();
  w.u16(1);
  const setSeq = w.reserve16();
  setSeq(w.pos);
  w.u16(sequence.length);
  for (const g of sequence) w.u16(g);
  setCov(w.pos);
  writeCoverage(w, [glyph]);
  return { type: 2, blob: w.done(), entries: [0] };
}

/** A coverage at one position of a chain rule: a named, shared glyph set. */
export interface Cov {
  key: string;
  glyphs: number[];
}

export interface ChainRule {
  backtrack: Cov[]; // nearest glyph first, as in the font format
  input: Cov[];
  lookahead: Cov[];
  /** [sequenceIndex, lookupIndex] applied when the rule matches; empty = "skip these glyphs". */
  records: [number, number][];
}

/**
 * Chain context (format 3) subtables, one per rule, in order. Coverage tables are shared
 * within blocks of < ~48 KB so 16-bit offsets always fit.
 */
export function chainContextLookup(rules: ChainRule[]): NewLookup {
  const w = new Writer();
  const entries: number[] = [];
  let i = 0;
  while (i < rules.length) {
    const blockStart = w.pos;
    const pending: { from: number; cov: Cov; set: (v: number) => void }[] = [];
    while (i < rules.length && w.pos - blockStart < 48_000) {
      const rule = rules[i++];
      const st = w.pos;
      entries.push(st);
      w.u16(3);
      for (const list of [rule.backtrack, rule.input, rule.lookahead]) {
        w.u16(list.length);
        for (const cov of list) pending.push({ from: st, cov, set: w.reserve16() });
      }
      w.u16(rule.records.length);
      for (const [seq, lookup] of rule.records) {
        w.u16(seq);
        w.u16(lookup);
      }
    }
    const placed = new Map<string, number>();
    for (const p of pending) {
      let at = placed.get(p.cov.key);
      if (at === undefined) {
        at = w.pos;
        placed.set(p.cov.key, at);
        writeCoverage(w, p.cov.glyphs);
      }
      p.set(at - p.from);
    }
  }
  return { type: 6, blob: w.done(), entries };
}
