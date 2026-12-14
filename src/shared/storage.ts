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
  /** Popup: how many fonts are cached for a site / forget them. */
  | { type: 'fontCache'; site: string }
  | { type: 'clearFontCache'; site: string }
  | FontsRequest;

export interface FontCacheInfo {
  /** Original font files from this site's pages. */
  fonts: number;
  /** Patched copies made for this site's pages. */
  patched: number;
}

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
  timings: PageTimings;
}

/** Where the time went on this page (content script side, plus font mode's background work). */
export interface PageTimings {
  /** First pass over the page (null: hasn't run). */
  firstPassMs: number | null;
  /** Keeping up with page changes. */
  updates: number;
  updatesMs: number;
  /** Page reads through our patches since replacing started, and the extra work they caused. */
  reads: number;
  readsMs: number;
  /** Font mode: from asking for patched fonts to having them active (null: not yet / not in use). */
  fontReadyMs: number | null;
  fonts: FontTiming[];
}

export interface FontTiming {
  family: string;
  url: string;
  /** Where the original font came from. */
  source: 'memory' | 'disk' | 'network' | 'not loaded by page';
  /** Patching: done now, or reused from the cache. */
  patch: 'new' | 'cache' | 'failed';
  /** Background time for this face (getting + patching). */
  ms: number;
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
  /**
   * URLs the page itself downloaded (resource timing). The background only downloads what is
   * on this list, so a page can't make it fetch anything the page didn't load itself.
   */
  loaded: string[];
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
  timings: FontTiming[];
}
