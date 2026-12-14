/**
 * Font mode, background side:
 *  1. copies every web font download as it passes by (no extra requests),
 *  2. patches fonts on request from a page's content script (cached),
 *  3. hands the patched copies back; the content script adds them with the FontFace API
 *     (no URL involved, so a site's CSP font-src can't block them).
 */
import { patchFont, type PatchResult } from '../font/patch.ts';
import { effectiveSettings } from '../shared/defaults.ts';
import { faceKey, facesFromRules } from '../shared/fontfaces.ts';
import { isPrivateHost } from '../shared/net.ts';
import type { FaceSpec, FamilyStatus, FontCacheInfo, FontTiming, FontsRequest, FontsResponse, PatchedFace } from '../shared/storage.ts';
import type { Settings } from '../shared/types.ts';
import { idbAddHost, idbDelete, idbGet, idbKeysForSite, idbPut } from './idb.ts';

let settings: Settings | null = null;

declare const __TEST_BUILD__: boolean;

/** Recent font-mode events, for debugging. Test builds only (read by the e2e suite). */
export const fontLog: string[] = [];
function log(...parts: unknown[]) {
  if (!__TEST_BUILD__) return;
  const line = parts.map((p) => (p instanceof Error ? `${p.name}: ${p.message}` : typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  fontLog.push(new Date().toISOString().slice(11, 23) + ' ' + line);
  if (fontLog.length > 200) fontLog.shift();
}
export function setFontSettings(s: Settings) {
  settings = s;
}
function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

/** Is font mode on for this site (site settings applied)? */
function fontModeOn(host: string): boolean {
  if (!settings) return false;
  const eff = effectiveSettings(settings, host);
  return eff.enabled && eff.renderMode === 'font';
}

/** Any site at all in font mode? (Cheap check before looking at the request.) */
const anyFontMode = () =>
  !!settings && settings.enabled && (settings.renderMode === 'font' || Object.values(settings.sites).some((s) => s.renderMode === 'font'));

// ---- 1. capture ----

const MAX_FONT = 20 * 1024 * 1024;
const memory = new Map<string, Uint8Array>();

function remember(url: string, bytes: Uint8Array, host: string) {
  memory.delete(url);
  memory.set(url, bytes);
  while (memory.size > 40) memory.delete(memory.keys().next().value!);
  idbPut('raw', url, bytes, host).catch(() => {});
}

function concat(chunks: Uint8Array[], size: number) {
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

browser.webRequest.onBeforeRequest.addListener(
  (d) => {
    const host = hostOf(d.documentUrl ?? d.originUrl);
    if (!anyFontMode() || !fontModeOn(host)) return {};
    const filter = browser.webRequest.filterResponseData(d.requestId);
    const chunks: Uint8Array[] = [];
    let size = 0;
    filter.ondata = (e) => {
      if (size <= MAX_FONT) chunks.push(new Uint8Array(e.data));
      size += e.data.byteLength;
      filter.write(e.data);
    };
    filter.onstop = () => {
      filter.close();
      if (size <= MAX_FONT) remember(d.url, concat(chunks, size), host);
      log('captured', d.url, size);
    };
    filter.onerror = () => {};
    return {};
  },
  { urls: ['<all_urls>'], types: ['font'] },
  ['blocking'],
);

/** May the background download `url` for this page? */
type FetchPolicy = (url: string) => boolean;

const withoutHash = (url: string) => url.replace(/#.*$/, '');

/**
 * Downloads happen only for what the page itself already downloaded (its resource timing
 * list), only over http(s) (data: needs no network), and never to the local machine or a
 * private network from a public page. So a page can't use us to fetch URLs it declared but
 * never loaded (which would reveal the extension), or to reach past its own restrictions.
 */
function fetchPolicy(msg: FontsRequest, pageUrl: string | undefined): FetchPolicy {
  const loaded = new Set((Array.isArray(msg.loaded) ? msg.loaded : []).filter((u) => typeof u === 'string').map(withoutHash));
  const pagePrivate = isPrivateHost(hostOf(pageUrl));
  return (url) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    if (u.protocol === 'data:') return true;
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (!loaded.has(withoutHash(u.href))) return false;
    return pagePrivate || !isPrivateHost(u.hostname);
  };
}

/**
 * The font as the page got it: our copy of its download, else (fonts from the browser's
 * memory cache never pass through webRequest) a download, if the policy allows one.
 */
async function fontBytes(urls: string[], canFetch: FetchPolicy, host: string): Promise<{ bytes: Uint8Array; source: FontTiming['source'] }> {
  for (const url of urls) {
    const m = memory.get(url);
    if (m) {
      idbAddHost('raw', url, host).catch(() => {});
      return { bytes: m, source: 'memory' };
    }
  }
  log('not in memory', urls[0]);
  for (const url of urls) {
    const stored = await idbGet<Uint8Array>('raw', url).catch((e) => (log('idb get failed', e), undefined));
    log('idb raw lookup', !!stored);
    if (stored) {
      memory.set(url, stored);
      idbAddHost('raw', url, host).catch(() => {});
      return { bytes: stored, source: 'disk' };
    }
  }
  let lastError: unknown = new NotLoaded();
  for (const url of urls) {
    if (!canFetch(url)) {
      log('not fetching (not loaded by the page)', url);
      continue;
    }
    try {
      const res = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > MAX_FONT) throw new Error('font too large');
      remember(url, bytes, host);
      return { bytes, source: 'network' };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

class NotLoaded extends Error {
  constructor() {
    super('font not loaded by the page');
  }
}

// ---- 2. patching ----

async function sha256(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
  return [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const PATCH_VERSION = 1; // bump when the patcher's output changes
async function rulesHash(s: Settings): Promise<string> {
  return sha256(JSON.stringify([PATCH_VERSION, s.rules, s.englishSibilantPossessive, s.fallbackLanguage]));
}

interface StoredPatch {
  bytes: Uint8Array | null;
  format: PatchResult['format'];
  missing: string[];
}

const patching = new Map<string, Promise<StoredPatch>>();

async function patched(bytes: Uint8Array, rules: string, s: Settings, host: string): Promise<StoredPatch & { fromCache: boolean }> {
  const key = (await sha256(bytes)) + ':' + rules;
  let p = patching.get(key);
  if (!p) {
    let fresh = false;
    p = (async () => {
      const cached = await idbGet<StoredPatch>('patched', key).catch(() => undefined);
      log('idb patched lookup', !!cached);
      if (cached) {
        idbAddHost('patched', key, host).catch(() => {});
        return cached;
      }
      fresh = true;
      const r = await patchFont(bytes, s);
      const out: StoredPatch = { bytes: r.bytes, format: r.format, missing: r.missing };
      idbPut('patched', key, out, host).catch(() => {});
      return out;
    })();
    // Stored right away, so concurrent requests for the same font share one patch.
    patching.set(key, p);
    if (patching.size > 100) patching.delete(patching.keys().next().value!);
    p.catch(() => patching.delete(key));
    const result = await p;
    return { ...result, fromCache: !fresh };
  }
  idbAddHost('patched', key, host).catch(() => {});
  return { ...(await p), fromCache: true };
}

// ---- per-site cache control (popup) ----

export async function fontCacheInfo(site: string): Promise<FontCacheInfo> {
  const [raw, pat] = await Promise.all([idbKeysForSite('raw', site), idbKeysForSite('patched', site)]);
  return { fonts: raw.length, patched: pat.length };
}

/**
 * Forgets every font this site (or its subdomains) used: the captured originals and the
 * patched copies, on disk and in memory. Fonts other sites share are dropped too; those
 * sites simply capture and patch them again.
 */
export async function clearFontCache(site: string): Promise<FontCacheInfo> {
  const [raw, pat] = await Promise.all([idbKeysForSite('raw', site), idbKeysForSite('patched', site)]);
  await Promise.all([idbDelete('raw', raw), idbDelete('patched', pat)]);
  for (const url of raw) memory.delete(url);
  for (const key of pat) patching.delete(key);
  log('cache cleared', site, raw.length, pat.length);
  return { fonts: raw.length, patched: pat.length };
}

// ---- 3. answering the content script ----

async function facesFromSheet(href: string, canFetch: FetchPolicy): Promise<FaceSpec[]> {
  if (!canFetch(href)) return [];
  try {
    const res = await fetch(href, { credentials: 'omit', cache: 'force-cache' });
    const sheet = new CSSStyleSheet();
    await sheet.replace(await res.text());
    const out: FaceSpec[] = [];
    facesFromRules(sheet.cssRules, href, out, []);
    return out;
  } catch {
    return [];
  }
}

export async function handleFontsRequest(msg: FontsRequest, pageUrl: string | undefined): Promise<FontsResponse> {
  const s = settings;
  if (!s || !fontModeOn(hostOf(pageUrl))) return { families: {}, faces: [], timings: [] };
  log('request', { faces: msg.faces.length, sheets: msg.sheets });
  const canFetch = fetchPolicy(msg, pageUrl);
  const host = hostOf(pageUrl);
  const extra = (await Promise.all(msg.sheets.slice(0, 20).map((href) => facesFromSheet(href, canFetch)))).flat();
  const faces = [...new Map([...msg.faces, ...extra].map((f) => [faceKey(f), f])).values()];
  const rules = await rulesHash(s);

  const families: Record<string, FamilyStatus> = {};
  const out: PatchedFace[] = [];
  const timings: FontTiming[] = [];
  await Promise.all(
    faces.map(async (face) => {
      const status = (families[face.family] ??= { ok: true, missing: [] });
      const start = performance.now();
      const timing: FontTiming = { family: face.family, url: face.urls[0] ?? '', source: 'not loaded by page', patch: 'failed', ms: 0 };
      try {
        const { bytes, source } = await fontBytes(face.urls, canFetch, host);
        timing.source = source;
        log('bytes', face.urls[0], bytes.length);
        const p = await patched(bytes, rules, s, host);
        timing.patch = p.fromCache ? 'cache' : 'new';
        log('patched', face.urls[0], p.bytes?.length ?? null);
        if (p.missing.length) status.missing = [...new Set([...status.missing, ...p.missing])];
        if (p.bytes) out.push({ spec: face, bytes: p.bytes });
        else status.ok = false;
      } catch (e) {
        log('font failed', face.urls[0], e);
        status.ok = false;
      }
      timing.ms = performance.now() - start;
      timings.push(timing);
    }),
  );
  log('done', families);
  return { families, faces: out, timings };
}
