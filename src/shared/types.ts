export type CaseMode = 'preserve' | 'smart' | 'exact';
export type Lang = 'en' | 'de';

export interface ExtraForm {
  from: string;
  to: string;
}

export interface Rule {
  id: string;
  enabled: boolean;
  /** Name as it appears on websites, e.g. "Alice" or "Alice Smith". */
  from: string;
  /** Name to show instead. */
  to: string;
  /**
   * preserve (default): matches any casing and mirrors it in the output
   *   (alice → zelda, ALICE → ZELDA, Alice → Zelda; word by word for multi-word names).
   * smart: matches only as written and in ALL CAPS (for names that are also ordinary
   *   words, like "Will" or "Mark"), mirrors ALL CAPS.
   * exact: matches only exactly as written, output exactly as written.
   */
  caseMode: CaseMode;
  /** Only match whole words (recommended). */
  wholeWord: boolean;
  /** Which languages' grammatical forms to generate (possessive, genitive, plural, …). */
  grammar: { en: boolean; de: boolean };
  /** German: also match at the start of compound words ("Merkelregierung"). Risky: "Anna" → "Annahme". */
  compoundPrefix: boolean;
  /** Hand-written extra pairs for irregular forms. These always win. */
  extraForms: ExtraForm[];
}

export interface Settings {
  enabled: boolean;
  /**
   * dom: replace names in the page text (page APIs are patched to hide it).
   * font: draw names differently via patched copies of the site's web fonts; the text
   *   itself is never changed. Text in fonts that can't be patched falls back to dom.
   */
  renderMode: 'dom' | 'font';
  rules: Rule[];
  /** How to write the possessive of target names ending in s: "James's" or "James'". */
  englishSibilantPossessive: "s's" | "s'";
  /** Grammar to prefer when the page language is unknown and en/de forms conflict. */
  fallbackLanguage: Lang;
  /** What lands in the clipboard when copying/dragging replaced text. */
  copyMode: 'original' | 'displayed';
  /** Outgoing-request guard: cancel requests containing a replacement name, only flag them, or do nothing. */
  guard: 'block' | 'warn' | 'off';
  /** Per-site overrides, keyed by hostname (also applies to its subdomains). */
  sites: Record<string, SiteSettings>;
}

/** Settings a site can override. Missing = use the default. */
export interface SiteSettings {
  enabled?: boolean;
  renderMode?: Settings['renderMode'];
  copyMode?: Settings['copyMode'];
  guard?: Settings['guard'];
}

export const SITE_KEYS = ['enabled', 'renderMode', 'copyMode', 'guard'] as const;
