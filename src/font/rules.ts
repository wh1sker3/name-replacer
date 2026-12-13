/**
 * Turns name rules into OpenType substitutions for one particular font.
 *
 * Per surface form ("Alice's" → "Zelda's") and casing variant:
 *   lookup L: ligature   A l i c e ' s  →  Z          (only if the form has ≥ 2 glyphs)
 *   lookup M: multiple   Z  →  Z e l d a ' s
 * Per language (any / English / German) one chain-context lookup applies them:
 *   1. "a name can't start right after a letter": skip one glyph (whole words only)
 *   2. per form, longest first:
 *        "this form followed by a letter": skip it (whole words only)
 *        "this form": apply L then M
 * German pages (lang="de") use the German lookup via the font's DEU language system,
 * English ones ENG, everything else the default.
 */
import { formsForRule } from '../shared/grammar.ts';
import { adaptCase } from '../shared/matcher.ts';
import type { CaseMode, Lang, Settings } from '../shared/types.ts';
import { chainContextLookup, ligatureSubtable, multipleSubtable, type Additions, type ChainRule, type Cov, type NewLookup } from './gsub.ts';

export interface FontPair {
  from: string;
  to: string;
  wholeWord: boolean;
  /** German compound prefix: no "followed by a letter" protection. */
  allowAfter: boolean;
}

type LangKey = Lang | 'any';
const LANG_KEYS: LangKey[] = ['any', 'en', 'de'];
const OT_LANG: Record<Lang, string> = { en: 'ENG ', de: 'DEU ' };

function titleCase(s: string) {
  return s
    .split(' ')
    .map((w) => {
      const chars = [...w.toLowerCase()];
      return chars.length ? chars[0].toUpperCase() + chars.slice(1).join('') : w;
    })
    .join(' ');
}

/** Concrete spellings to match for a form under a case mode (fonts can't match "any case"). */
export function caseVariants(from: string, mode: CaseMode): string[] {
  if (mode === 'exact') return [from];
  if (mode === 'smart') return [...new Set([from, from.toUpperCase()])];
  return [...new Set([from, from.toUpperCase(), from.toLowerCase(), titleCase(from)])];
}

export function fontPairs(settings: Settings, lang: LangKey): FontPair[] {
  const out: FontPair[] = [];
  const seen = new Set<string>();
  for (const rule of settings.rules) {
    if (!rule.enabled || !rule.from.trim() || !rule.to.trim()) continue;
    const base = rule.from.trim();
    for (const pair of formsForRule(rule, settings, lang === 'any' ? undefined : lang, settings.fallbackLanguage)) {
      const normalized = { ...pair, from: pair.from.replace(/\s+/g, ' '), to: pair.to.replace(/\s+/g, ' ') };
      for (const v of caseVariants(normalized.from, rule.caseMode)) {
        if (seen.has(v)) continue;
        seen.add(v);
        const to = adaptCase(v, normalized, rule.caseMode);
        if (to === v) continue;
        out.push({ from: v, to, wholeWord: rule.wholeWord, allowAfter: rule.compoundPrefix && pair.from === base });
      }
    }
  }
  return out;
}

export interface FontPlan {
  additions: Additions;
  /** Forms this font can do. */
  applied: number;
  /** Forms skipped because the font lacks a character (the DOM fallback has to handle those). */
  missing: string[];
}

const LETTER = /[\p{L}\p{M}\p{N}_]/u;

export function planFont(settings: Settings, cmap: Map<number, number>): FontPlan {
  const glyphsOf = (s: string): number[] | null => {
    const out: number[] = [];
    for (const ch of s) {
      const g = cmap.get(ch.codePointAt(0)!);
      if (g === undefined) return null;
      out.push(g);
    }
    return out;
  };

  const letters: number[] = [];
  for (const [cp, gid] of cmap) if (LETTER.test(String.fromCodePoint(cp))) letters.push(gid);
  const LET: Cov = { key: 'LET', glyphs: letters };
  const glyphCov = (g: number): Cov => ({ key: 'g' + g, glyphs: [g] });

  const lookups: NewLookup[] = [];
  // Index 0..2 are the three chain lookups, filled in at the end.
  const CHAIN_COUNT = LANG_KEYS.length;
  const pairLookups = new Map<string, [number, number][]>(); // "from\0to" → records
  const missing = new Set<string>();
  let applied = 0;

  const recordsFor = (from: number[], to: number[]): [number, number][] => {
    const recs: [number, number][] = [];
    if (from.length > 1) {
      lookups.push(ligatureSubtable(from, to[0]));
      recs.push([0, CHAIN_COUNT + lookups.length - 1]);
      if (to.length > 1) {
        lookups.push(multipleSubtable(to[0], to));
        recs.push([0, CHAIN_COUNT + lookups.length - 1]);
      }
    } else {
      lookups.push(multipleSubtable(from[0], to));
      recs.push([0, CHAIN_COUNT + lookups.length - 1]);
    }
    return recs;
  };

  const chains: ChainRule[][] = LANG_KEYS.map((lang) => {
    const pairs = fontPairs(settings, lang)
      .map((p) => ({ p, from: glyphsOf(p.from), to: glyphsOf(p.to) }))
      .filter((x) => {
        if (x.from && x.to) return true;
        missing.add(x.p.from);
        return false;
      }) as { p: FontPair; from: number[]; to: number[] }[];
    pairs.sort((a, b) => b.from.length - a.from.length);

    const rules: ChainRule[] = [];
    const loose = pairs.filter((x) => !x.p.wholeWord);
    const whole = pairs.filter((x) => x.p.wholeWord);
    const apply = (x: (typeof pairs)[number]): ChainRule => {
      const key = x.p.from + '\0' + x.p.to;
      let recs = pairLookups.get(key);
      if (!recs) {
        recs = recordsFor(x.from, x.to);
        pairLookups.set(key, recs);
      }
      return { backtrack: [], input: x.from.map(glyphCov), lookahead: [], records: recs };
    };
    for (const x of loose) rules.push(apply(x));
    if (whole.length) {
      const starts: Cov = { key: 'starts-' + lang, glyphs: whole.map((x) => x.from[0]) };
      rules.push({ backtrack: [LET], input: [starts], lookahead: [], records: [] });
      for (const x of whole) {
        if (!x.p.allowAfter) rules.push({ backtrack: [], input: x.from.map(glyphCov), lookahead: [LET], records: [] });
        rules.push(apply(x));
      }
    }
    applied += pairs.length;
    return rules;
  });

  const chainLookups = chains.map((rules) => chainContextLookup(rules));
  return {
    additions: {
      lookups: [...chainLookups, ...lookups],
      features: [
        { tag: 'rlig', lookups: [0], attach: { kind: 'default' } },
        { tag: 'rlig', lookups: [1], attach: { kind: 'lang', lang: OT_LANG.en } },
        { tag: 'rlig', lookups: [2], attach: { kind: 'lang', lang: OT_LANG.de } },
      ],
    },
    applied,
    missing: [...missing],
  };
}
