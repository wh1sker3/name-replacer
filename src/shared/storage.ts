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
  | { type: 'status'; tabId: number }
  | FontsRequest;

/** Popup → content script of the tab's top frame. */
export interface PageStatusRequest {
  type: 'pageStatus';
}

export interface PageStatus {
  host: string;
  /** Replacing on this page at all (global switch + site settings). */
  enabled: boolean;
  /** Configured method for this site. */
  mode: 'dom' | 'font';
  /** Names currently replaced in the page text. */
  domNames: number;
  /** Names currently drawn by patched fonts. */
  fontNames: number;
  /** Web fonts the page uses, and what font mode made of them. */
  fonts: { family: string; state: 'active' | 'failed'; missing: number }[];
}

export interface GuardEvent {
  time: number;
  url: string;
  term: string;
  action: 'blocked' | 'flagged';
}

export interface StatusResponse {
  events: GuardEvent[];
}

// ---- font mode ----

/** One @font-face rule of the page, as the content script found it. */
export interface FaceSpec {
  family: string;
  /** Absolute URLs from `src`, in order. */
  urls: string[];
  weight: string;
  style: string;
  stretch: string;
  unicodeRange: string;
}

export interface FontsRequest {
  type: 'fonts';
  faces: FaceSpec[];
  /** Stylesheets the content script couldn't read (cross-origin); the background parses them. */
  sheets: string[];
}

export interface FamilyStatus {
  /** All faces of this family were patched. */
  ok: boolean;
  /** Forms (original spelling) the patched fonts can't draw. */
  missing: string[];
}

export interface PatchedFace {
  spec: FaceSpec;
  /** Patched font (plain TTF/OTF). */
  bytes: Uint8Array;
}

export interface FontsResponse {
  families: Record<string, FamilyStatus>;
  faces: PatchedFace[];
}
