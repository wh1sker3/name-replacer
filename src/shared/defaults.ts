import type { Rule, Settings } from './types.ts';

export const SETTINGS_KEY = 'settings';

export function newRule(partial: Partial<Rule> = {}): Rule {
  return {
    id: Math.random().toString(36).slice(2, 10),
    enabled: true,
    from: '',
    to: '',
    caseMode: 'smart',
    wholeWord: true,
    grammar: { en: true, de: true },
    compoundPrefix: false,
    extraForms: [],
    ...partial,
  };
}

export function defaultSettings(): Settings {
  return {
    enabled: true,
    rules: [],
    englishSibilantPossessive: "s's",
    fallbackLanguage: 'en',
    copyMode: 'original',
    guard: 'block',
    excludedSites: [],
  };
}

/** Fills in fields missing from older/partial stored settings. */
export function normalizeSettings(raw: unknown): Settings {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object') return base;
  const s = { ...base, ...(raw as Partial<Settings>) };
  s.rules = Array.isArray(s.rules) ? s.rules.map((r) => newRule({ ...r, grammar: { ...newRule().grammar, ...r.grammar } })) : [];
  s.excludedSites = Array.isArray(s.excludedSites) ? s.excludedSites : [];
  return s;
}

export function isSiteExcluded(settings: Settings, hostname: string): boolean {
  const h = hostname.toLowerCase();
  return settings.excludedSites.some((raw) => {
    const e = raw.trim().toLowerCase();
    return e !== '' && (h === e || h.endsWith('.' + e));
  });
}
