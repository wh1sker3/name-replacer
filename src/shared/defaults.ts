import { SITE_KEYS, type Rule, type SiteSettings, type Settings } from './types.ts';

export const SETTINGS_KEY = 'settings';

export function newRule(partial: Partial<Rule> = {}): Rule {
  return {
    id: Math.random().toString(36).slice(2, 10),
    enabled: true,
    from: '',
    to: '',
    caseMode: 'preserve',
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
    renderMode: 'font',
    rules: [],
    englishSibilantPossessive: "s's",
    fallbackLanguage: 'en',
    copyMode: 'original',
    guard: 'block',
    sites: {},
  };
}

/** Fills in fields missing from older/partial stored settings. */
export function normalizeSettings(raw: unknown): Settings {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object') return base;
  const s = { ...base, ...(raw as Partial<Settings>) };
  s.rules = Array.isArray(s.rules)
    ? s.rules.map((r) =>
        newRule({
          ...r,
          grammar: { ...newRule().grammar, ...r.grammar },
          // 'insensitive' was the old name of 'preserve'
          caseMode: !r.caseMode || (r.caseMode as string) === 'insensitive' ? newRule().caseMode : r.caseMode,
        }),
      )
    : [];
  s.sites = s.sites && typeof s.sites === 'object' ? { ...s.sites } : {};
  // Older versions had a plain list of disabled sites.
  const legacy = (raw as { excludedSites?: unknown }).excludedSites;
  if (Array.isArray(legacy)) {
    for (const e of legacy) {
      const host = normalizeHost(String(e));
      if (host && !s.sites[host]) s.sites[host] = { enabled: false };
    }
  }
  delete (s as { excludedSites?: unknown }).excludedSites;
  return s;
}

export function normalizeHost(input: string): string {
  let h = input.trim().toLowerCase();
  try {
    if (h.includes('/')) h = new URL(h.includes('://') ? h : 'https://' + h).hostname;
  } catch {
    /* keep as typed */
  }
  return h.replace(/^\.+|\.+$/g, '');
}

/** The site entry that applies to `hostname`: exact match or the closest parent domain. */
export function siteEntry(settings: Settings, hostname: string): { key: string; site: SiteSettings } | null {
  const h = hostname.toLowerCase();
  let best: { key: string; site: SiteSettings } | null = null;
  for (const [key, site] of Object.entries(settings.sites)) {
    if (!key || !(h === key || h.endsWith('.' + key))) continue;
    if (!best || key.length > best.key.length) best = { key, site };
  }
  return best;
}

/** Settings as they apply on `hostname` (defaults + the site's overrides). */
export function effectiveSettings(settings: Settings, hostname: string): Settings {
  const site = siteEntry(settings, hostname)?.site;
  if (!site) return settings;
  const out = { ...settings };
  for (const k of SITE_KEYS) if (site[k] !== undefined) (out as Record<string, unknown>)[k] = site[k];
  // Global off always wins.
  out.enabled = settings.enabled && (site.enabled ?? true);
  return out;
}
