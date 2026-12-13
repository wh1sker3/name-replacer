import { formsForRule, type FormPair } from './grammar.ts';
import type { CaseMode, Lang, Rule, Settings } from './types.ts';

/** A replacement inside a string, in the coordinates of the original string. */
export interface Match {
  start: number;
  end: number;
  replacement: string;
}

interface Entry {
  pair: FormPair;
  caseMode: CaseMode;
}

interface Compiled {
  re: RegExp | null;
  entries: Entry[];
}

const WORD_CHAR = '[\\p{L}\\p{M}\\p{N}_]';
const NOT_AFTER_WORD = `(?<!${WORD_CHAR})`;
const NOT_BEFORE_WORD = `(?!${WORD_CHAR})`;

// Only syntax characters: in unicode-mode regexes, escaping anything else (like "-") is an error.
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

const WS = '[\\s\\u00a0]+';

/** Literal pattern; any whitespace in the name matches any run of whitespace (incl. NBSP). */
function literal(s: string): string {
  return s.split(/\s+/).map(escapeRegex).join(WS);
}

function caseInsensitive(s: string): string {
  let out = '';
  let inWhitespace = false;
  for (const ch of s) {
    if (/\s/.test(ch)) {
      if (!inWhitespace) out += WS;
      inWhitespace = true;
      continue;
    }
    inWhitespace = false;
    const lo = ch.toLowerCase();
    const up = ch.toUpperCase();
    // Skip classes for chars whose case mapping isn't 1:1 (e.g. ß → SS).
    out += lo !== up && [...lo].length === 1 && [...up].length === 1 ? `[${lo}${up}]` : escapeRegex(ch);
  }
  return out;
}

function corePattern(from: string, mode: CaseMode): string {
  if (mode === 'preserve') return caseInsensitive(from);
  if (mode === 'exact') return literal(from);
  const upper = from.toUpperCase();
  return upper === from ? literal(from) : `${literal(from)}|${literal(upper)}`;
}

type CaseStyle = 'upper' | 'lower' | 'capitalized' | 'uncapitalized' | 'none';

function caseStyle(word: string): CaseStyle {
  const letters = word.match(/\p{L}/gu);
  if (!letters) return 'none';
  const isUpper = word === word.toUpperCase() && word !== word.toLowerCase();
  const isLower = word === word.toLowerCase() && word !== word.toUpperCase();
  if (isUpper && letters.length > 1) return 'upper';
  if (isLower) return 'lower';
  const first = letters[0];
  return first === first.toUpperCase() ? 'capitalized' : 'uncapitalized';
}

/** Applies a style to a word; "capitalized" only touches the first letter so "McDonald" survives. */
function applyStyle(word: string, style: CaseStyle): string {
  switch (style) {
    case 'upper':
      return word.toUpperCase();
    case 'lower':
      return word.toLowerCase();
    case 'capitalized':
      return word.replace(/\p{L}/u, (c) => c.toUpperCase());
    case 'uncapitalized':
      return word.replace(/\p{L}/u, (c) => c.toLowerCase());
    default:
      return word;
  }
}

export function adaptCase(matched: string, pair: FormPair, mode: CaseMode): string {
  if (mode === 'exact' || matched === pair.from) return pair.to;
  const whole = caseStyle(matched);
  if (whole === 'upper') return pair.to.toUpperCase();
  if (mode !== 'preserve') return pair.to;
  if (whole === 'lower') return pair.to.toLowerCase();

  // Mixed: mirror word by word when the word counts line up ("Alice smith" → "Zelda quark").
  const mWords = matched.split(/[\s\u00a0]+/);
  const tWords = pair.to.split(/(\s+)/);
  const tOnly = tWords.filter((_, i) => i % 2 === 0);
  if (mWords.length === tOnly.length) {
    let wi = 0;
    return tWords.map((w, i) => (i % 2 === 1 ? w : applyStyle(w, caseStyle(mWords[wi++])))).join('');
  }
  return applyStyle(pair.to, caseStyle(mWords[0]));
}

export type LangKey = Lang | 'any';

export class Matcher {
  private readonly settings: Settings;
  private readonly cache = new Map<LangKey, Compiled>();
  readonly rules: Rule[];

  constructor(settings: Settings) {
    this.settings = settings;
    this.rules = settings.rules.filter((r) => r.enabled && r.from.trim() !== '' && r.to.trim() !== '');
  }

  get isEmpty(): boolean {
    return this.rules.length === 0;
  }

  private compile(lang: LangKey): Compiled {
    const entries: Entry[] = [];
    const alternatives: { pattern: string; len: number; idx: number }[] = [];
    const seen = new Set<string>();

    for (const rule of this.rules) {
      const forms = formsForRule(rule, this.settings, lang === 'any' ? undefined : lang, this.settings.fallbackLanguage);
      for (const pair of forms) {
        const key = pair.from + '\u0000' + rule.caseMode;
        if (seen.has(key)) continue; // earlier rule wins for identical forms
        seen.add(key);
        const isBase = pair.from === rule.from.trim();
        const before = rule.wholeWord ? NOT_AFTER_WORD : '';
        const after = rule.wholeWord && !(isBase && rule.compoundPrefix) ? NOT_BEFORE_WORD : '';
        const idx = entries.length;
        entries.push({ pair, caseMode: rule.caseMode });
        alternatives.push({ pattern: `${before}(${corePattern(pair.from, rule.caseMode)})${after}`, len: pair.from.length, idx });
      }
    }
    if (!alternatives.length) return { re: null, entries };

    // Longest forms first so "Alice's" wins over "Alice" and "Alice Smith" over "Alice".
    // Every alternative has exactly one capturing group, in order of `entries`, so we
    // reorder the alternatives but remember which entry each group belongs to.
    alternatives.sort((a, b) => b.len - a.len);
    const ordered = alternatives.map((a) => entries[a.idx]);
    const re = new RegExp(alternatives.map((a) => a.pattern).join('|'), 'gu');
    return { re, entries: ordered };
  }

  private compiled(lang: LangKey): Compiled {
    let c = this.cache.get(lang);
    if (!c) {
      c = this.compile(lang);
      this.cache.set(lang, c);
    }
    return c;
  }

  find(text: string, lang: LangKey = 'any'): Match[] {
    const { re, entries } = this.compiled(lang);
    if (!re) return [];
    const out: Match[] = [];
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      let gi = 1;
      while (gi < m.length && m[gi] === undefined) gi++;
      const entry = entries[gi - 1];
      if (!entry) continue;
      const replacement = adaptCase(m[0], entry.pair, entry.caseMode);
      if (replacement !== m[0]) out.push({ start: m.index, end: m.index + m[0].length, replacement });
    }
    return out;
  }

  replace(text: string, lang: LangKey = 'any'): string {
    let out = '';
    let pos = 0;
    for (const m of this.find(text, lang)) {
      out += text.slice(pos, m.start) + m.replacement;
      pos = m.end;
    }
    return out + text.slice(pos);
  }
}

/**
 * The names we show instead of the real ones. Every replacement form starts with one of
 * these (case-insensitively), so finding none of them in a string proves that the string
 * contains no replaced text. That makes it a cheap fast path and the basis of the request guard.
 */
export function targetTerms(settings: Settings): string[] {
  const terms = new Set<string>();
  for (const r of settings.rules) {
    if (!r.enabled || !r.from.trim() || !r.to.trim()) continue;
    terms.add(r.to.trim().toLowerCase());
    for (const x of r.extraForms) if (x.to.trim()) terms.add(x.to.trim().toLowerCase());
  }
  // Drop terms that contain a shorter term; the shorter one already covers them.
  const list = [...terms].sort((a, b) => a.length - b.length);
  return list.filter((t, i) => !list.slice(0, i).some((s) => t.includes(s)));
}

/**
 * Matches any term as a whole word, also with the suffixes our grammar generates
 * ("Max's", "Maxes", "Moritz'", "Scholzsche"), but not inside other words ("maximum").
 */
export function termsRegex(terms: string[]): RegExp | null {
  if (!terms.length) return null;
  const suffix = `(?:['\u2019]?s|es|['\u2019]|['\u2019]?sch(?:e|en|er|es|em)?)?`;
  return new RegExp(`(?<!${WORD_CHAR})(?:${terms.map((t) => literal(t)).join('|')})${suffix}(?!${WORD_CHAR})`, 'iu');
}

/** Case-insensitive substring test without word boundaries (fast path for DOM reads). */
export function containsRegex(terms: string[]): RegExp | null {
  if (!terms.length) return null;
  return new RegExp(terms.map((t) => literal(t)).join('|'), 'iu');
}
