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

interface Alternative {
  /** Sticky: matches this form exactly at lastIndex. */
  re: RegExp;
  /** Must not follow / be followed by a word character. */
  before: boolean;
  after: boolean;
  entry: Entry;
}

interface Compiled {
  /** Any form, without boundary checks: finds candidate positions. */
  scan: RegExp | null;
  /** Longest forms first. */
  alternatives: Alternative[];
}

const WORD_CHAR = '[\\p{L}\\p{M}\\p{N}_]';
/*
 * Word boundaries are checked in code, not with lookarounds in the big pattern: every
 * \p{…} class makes compiling a regex expensive, Firefox recompiles regexes after garbage
 * collection, and a pattern with two classes per name form took hundreds of ms per compile.
 * These two are compiled once and stay small. Two code units cover a surrogate pair.
 */
const WORD_ENDS = new RegExp(`${WORD_CHAR}$`, 'u');
const WORD_STARTS = new RegExp(`^${WORD_CHAR}`, 'u');
const wordBefore = (text: string, i: number) => i > 0 && WORD_ENDS.test(text.slice(Math.max(0, i - 2), i));
const wordAfter = (text: string, i: number) => i < text.length && WORD_STARTS.test(text.slice(i, i + 2));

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
    const alternatives: { pattern: string; len: number; before: boolean; after: boolean; entry: Entry }[] = [];
    const seen = new Set<string>();

    for (const rule of this.rules) {
      const forms = formsForRule(rule, this.settings, lang === 'any' ? undefined : lang, this.settings.fallbackLanguage);
      for (const pair of forms) {
        const key = pair.from + '\u0000' + rule.caseMode;
        if (seen.has(key)) continue; // earlier rule wins for identical forms
        seen.add(key);
        const isBase = pair.from === rule.from.trim();
        alternatives.push({
          pattern: `(?:${corePattern(pair.from, rule.caseMode)})`,
          len: pair.from.length,
          before: rule.wholeWord,
          after: rule.wholeWord && !(isBase && rule.compoundPrefix),
          entry: { pair, caseMode: rule.caseMode },
        });
      }
    }
    if (!alternatives.length) return { scan: null, alternatives: [] };

    // Longest forms first so "Alice's" wins over "Alice" and "Alice Smith" over "Alice".
    alternatives.sort((a, b) => b.len - a.len);
    return {
      scan: new RegExp(alternatives.map((a) => a.pattern).join('|'), 'gu'),
      alternatives: alternatives.map((a) => ({ re: new RegExp(a.pattern, 'uy'), before: a.before, after: a.after, entry: a.entry })),
    };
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
    const { scan, alternatives } = this.compiled(lang);
    if (!scan) return [];
    const out: Match[] = [];
    scan.lastIndex = 0;
    // Same result as one regex with lookarounds: the leftmost position where some form
    // matches with its boundaries, and there the first (longest) such form.
    for (let m = scan.exec(text); m; m = scan.exec(text)) {
      const start = m.index;
      let found: { a: Alternative; text: string } | null = null;
      for (const a of alternatives) {
        if (a.before && wordBefore(text, start)) continue;
        a.re.lastIndex = start;
        const r = a.re.exec(text);
        if (!r || (a.after && wordAfter(text, start + r[0].length))) continue;
        found = { a, text: r[0] };
        break;
      }
      if (!found) {
        scan.lastIndex = start + ((text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
        continue;
      }
      const end = start + found.text.length;
      const replacement = adaptCase(found.text, found.a.entry.pair, found.a.entry.caseMode);
      if (replacement !== found.text) out.push({ start, end, replacement });
      scan.lastIndex = end;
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
