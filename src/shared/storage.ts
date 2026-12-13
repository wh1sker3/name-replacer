import { SETTINGS_KEY, normalizeSettings } from './defaults.ts';
import type { Settings } from './types.ts';

/** Injected by the build: initial settings for the test build, null otherwise. */
declare const __TEST_SETTINGS__: unknown;

export async function loadSettings(): Promise<Settings> {
  const r = await browser.storage.local.get(SETTINGS_KEY);
  return normalizeSettings(r[SETTINGS_KEY] ?? __TEST_SETTINGS__);
}

export async function saveSettings(s: Settings): Promise<void> {
  await browser.storage.local.set({ [SETTINGS_KEY]: s });
}

export function onSettingsChanged(cb: (s: Settings) => void) {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[SETTINGS_KEY]) cb(normalizeSettings(changes[SETTINGS_KEY].newValue));
  });
}

// ---- messages between content scripts / popup and the background ----

export type Message =
  /** Names that the site itself shows or that the user typed: the guard lets them through for that tab. */
  | { type: 'allow'; terms: string[] }
  | { type: 'status'; tabId: number };

export interface GuardEvent {
  time: number;
  url: string;
  term: string;
  action: 'blocked' | 'flagged';
}

export interface StatusResponse {
  events: GuardEvent[];
}
