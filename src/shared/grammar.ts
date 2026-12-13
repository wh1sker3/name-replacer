import type { Lang, Rule, Settings } from './types.ts';

/** One concrete surface form of a name and what it becomes. */
export interface FormPair {
  from: string;
  to: string;
  /** Where the pair came from, shown in the options preview. */
  tag: string;
}

const APOSTROPHES = ["'", '’'];
/** German names that take an apostrophe instead of -s in the genitive. */
const DE_SIBILANT = /(s|ß|x|z|ce)$/i;
/** English plural takes -es after these. */
const EN_ES_PLURAL = /(s|x|z|ch|sh)$/i;
const DE_ADJ_ENDINGS = ['', 'e', 'en', 'er', 'es', 'em'];

type GrammarOpts = Pick<Settings, 'englishSibilantPossessive'>;

export function englishForms(n: string, t: string, opts: GrammarOpts): FormPair[] {
  const out: FormPair[] = [];
  const poss = (x: string, a: string) =>
    /s$/i.test(x) && opts.englishSibilantPossessive === "s'" ? x + a : x + a + 's';
  const plural = (x: string) => (EN_ES_PLURAL.test(x) ? x + 'es' : x + 's');

  for (const a of APOSTROPHES) {
    out.push({ from: n + a + 's', to: poss(t, a), tag: 'en: possessive' });
    if (/s$/i.test(n)) out.push({ from: n + a, to: poss(t, a), tag: 'en: possessive' });
    out.push({ from: plural(n) + a, to: plural(t) + a, tag: 'en: plural possessive' });
  }
  out.push({ from: plural(n), to: plural(t), tag: 'en: plural' });
  return out;
}

export function germanForms(n: string, t: string): FormPair[] {
  const out: FormPair[] = [];
  const genitive = (x: string, a: string) => (DE_SIBILANT.test(x) ? x + a : x + 's');

  for (const a of APOSTROPHES) {
    if (DE_SIBILANT.test(n)) {
      // "Hans' Auto"
      out.push({ from: n + a, to: genitive(t, a), tag: 'de: Genitiv' });
    } else {
      // "Anna's Buch" (colloquial apostrophe genitive)
      out.push({ from: n + a + 's', to: DE_SIBILANT.test(t) ? t + a : t + a + 's', tag: 'de: Genitiv (Apostroph)' });
    }
    // "die Merkel'sche Politik"
    for (const e of DE_ADJ_ENDINGS) {
      out.push({ from: n + a + 'sch' + e, to: t + a + 'sch' + e, tag: 'de: Adjektiv' });
    }
  }
  if (!DE_SIBILANT.test(n)) {
    // "Annas Buch", also plural of family names "die Müllers"
    out.push({ from: n + 's', to: genitive(t, "'"), tag: 'de: Genitiv' });
  }
  // "die merkelsche Politik" (lowercase since the 2006 spelling reform) and "die Merkelsche Politik"
  for (const e of DE_ADJ_ENDINGS) {
    out.push({ from: n + 'sch' + e, to: t + 'sch' + e, tag: 'de: Adjektiv' });
    out.push({ from: n.toLowerCase() + 'sch' + e, to: t.toLowerCase() + 'sch' + e, tag: 'de: Adjektiv' });
  }
  return out;
}

/**
 * All surface forms for a rule in the given language context.
 * `lang` undefined = page language unknown: both languages' forms, conflicts resolved by `fallback`.
 */
export function formsForRule(rule: Rule, opts: GrammarOpts, lang: Lang | undefined, fallback: Lang): FormPair[] {
  const n = rule.from.trim();
  const t = rule.to.trim();
  if (!n) return [];

  const langs: Lang[] = lang ? [lang] : fallback === 'en' ? ['en', 'de'] : ['de', 'en'];
  const byFrom = new Map<string, FormPair>();
  const add = (p: FormPair, override: boolean) => {
    if (override || !byFrom.has(p.from)) byFrom.set(p.from, p);
  };

  // Highest priority first; later adds don't override.
  for (const x of rule.extraForms) {
    if (x.from.trim()) add({ from: x.from.trim(), to: x.to.trim(), tag: 'custom' }, true);
  }
  add({ from: n, to: t, tag: 'name' }, false);
  for (const l of langs) {
    if (!rule.grammar[l]) continue;
    for (const p of l === 'en' ? englishForms(n, t, opts) : germanForms(n, t)) add(p, false);
  }
  return [...byFrom.values()];
}
