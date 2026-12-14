import type { Settings, SiteSettings } from '../shared/types.ts';

export type Update = (fn: (s: Settings) => Settings) => void;

export const LABELS = {
  enabled: { true: 'On', false: 'Off' },
  renderMode: { dom: 'Text', font: 'Font' },
  copyMode: { original: 'Original names', displayed: 'What you see' },
  guard: { block: 'Block', warn: 'Flag only', off: 'Off' },
} as const;

const TITLES: Record<keyof SiteSettings, string> = {
  enabled: 'Replace names',
  renderMode: 'Method',
  copyMode: 'Copying gives',
  guard: 'Request guard',
};

/** Sets (or with undefined: clears) site overrides; drops the entry once it overrides nothing. */
export function setSite(update: Update, key: string, patch: Partial<Record<keyof SiteSettings, unknown>>) {
  update((s) => {
    const next: SiteSettings = { ...s.sites[key] };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k as keyof SiteSettings];
      else (next as Record<string, unknown>)[k] = v;
    }
    const sites = { ...s.sites };
    if (Object.keys(next).length) sites[key] = next;
    else delete sites[key];
    return { ...s, sites };
  });
}

/**
 * One select per overridable setting; "Default (…)" means: use the default.
 * `cells`: render as table cells (settings page) instead of a labelled grid (popup).
 */
export function SiteControls({ settings, siteKey, update, cells }: { settings: Settings; siteKey: string; update: Update; cells?: boolean }) {
  const site = settings.sites[siteKey] ?? {};
  const keys = Object.keys(TITLES) as (keyof SiteSettings)[];

  const controls = keys.map((k) => {
    const labels = LABELS[k] as Record<string, string>;
    const current = site[k];
    const select = (
      <select
        title={TITLES[k]}
        class={current === undefined ? 'inherited' : ''}
        value={current === undefined ? '' : String(current)}
        onChange={(e) => {
          const v = e.currentTarget.value;
          setSite(update, siteKey, { [k]: v === '' ? undefined : k === 'enabled' ? v === 'true' : v });
        }}
      >
        <option value="">Default ({labels[String(settings[k])]})</option>
        {Object.entries(labels).map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
      </select>
    );
    return cells ? (
      <td key={k} data-label={TITLES[k]}>
        {select}
      </td>
    ) : (
      <label key={k}>
        {TITLES[k]}
        {select}
      </label>
    );
  });

  return cells ? <>{controls}</> : <div class="site-controls">{controls}</div>;
}
