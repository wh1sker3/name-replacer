export type CaseMode = 'smart' | 'exact' | 'insensitive';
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
   * smart: matches the name as written and in ALL CAPS, keeps the case style.
   * exact: matches only exactly as written.
   * insensitive: matches any casing, adapts the output casing (ALL CAPS / lowercase).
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
  rules: Rule[];
  /** How to write the possessive of target names ending in s: "James's" or "James'". */
  englishSibilantPossessive: "s's" | "s'";
  /** Grammar to prefer when the page language is unknown and en/de forms conflict. */
  fallbackLanguage: Lang;
  /** What lands in the clipboard when copying/dragging replaced text. */
  copyMode: 'original' | 'displayed';
  /** Outgoing-request guard: cancel requests containing a replacement name, only flag them, or do nothing. */
  guard: 'block' | 'warn' | 'off';
  /** Hostnames (incl. subdomains) where nothing happens. */
  excludedSites: string[];
}
