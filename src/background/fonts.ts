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
import type { FaceSpec, FamilyStatus, FontsRequest, FontsResponse, PatchedFace } from '../shared/storage.ts';
import type { Settings } from '../shared/types.ts';
import { idbGet, idbPut } from './idb.ts';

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

function remember(url: string, bytes: Uint8Array) {
  memory.delete(url);
  memory.set(url, bytes);
  while (memory.size > 40) memory.delete(memory.keys().next().value!);
  idbPut('raw', url, bytes).catch(() => {});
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
    if (!anyFontMode() || !fontModeOn(hostOf(d.documentUrl ?? d.originUrl))) return {};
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
      if (size <= MAX_FONT) remember(d.url, concat(chunks, size));
      log('captured', d.url, size);
    };
    filter.onerror = () => {};
    return {};
  },
  { urls: ['<all_urls>'], types: ['font'] },
  ['blocking'],
);

/**
 * The font as the page got it. Fonts served from the browser's memory cache never pass
 * through webRequest, so as a last resort we download them (visible to the font server).
 */
async function fontBytes(urls: string[]): Promise<Uint8Array> {
  for (const url of urls) {
    const m = memory.get(url);
    if (m) return m;
  }
  log('not in memory', urls[0]);
  for (const url of urls) {
    const stored = await idbGet<Uint8Array>('raw', url).catch((e) => (log('idb get failed', e), undefined));
    log('idb raw lookup', !!stored);
    if (stored) {
      memory.set(url, stored);
      return stored;
    }
  }
  let lastError: unknown = new Error('no URL');
  for (const url of urls) {
    try {
      const res = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      remember(url, bytes);
      return bytes;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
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

async function patched(bytes: Uint8Array, rules: string, s: Settings): Promise<StoredPatch> {
  const key = (await sha256(bytes)) + ':' + rules;
  let p = patching.get(key);
  if (!p) {
    p = (async () => {
      const cached = await idbGet<StoredPatch>('patched', key).catch(() => undefined);
      log('idb patched lookup', !!cached);
      if (cached) return cached;
      const r = await patchFont(bytes, s);
      const out: StoredPatch = { bytes: r.bytes, format: r.format, missing: r.missing };
      idbPut('patched', key, out).catch(() => {});
      return out;
    })();
    patching.set(key, p);
    if (patching.size > 100) patching.delete(patching.keys().next().value!);
    p.catch(() => patching.delete(key));
  }
  return p;
}

// ---- 3. answering the content script ----

async function facesFromSheet(href: string): Promise<FaceSpec[]> {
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

export async function handleFontsRequest(msg: FontsRequest, host: string): Promise<FontsResponse> {
  const s = settings;
  if (!s || !fontModeOn(host)) return { families: {}, faces: [] };
  log('request', { faces: msg.faces.length, sheets: msg.sheets });
  const extra = (await Promise.all(msg.sheets.slice(0, 20).map(facesFromSheet))).flat();
  const faces = [...new Map([...msg.faces, ...extra].map((f) => [faceKey(f), f])).values()];
  const rules = await rulesHash(s);

  const families: Record<string, FamilyStatus> = {};
  const out: PatchedFace[] = [];
  await Promise.all(
    faces.map(async (face) => {
      const status = (families[face.family] ??= { ok: true, missing: [] });
      try {
        const bytes = await fontBytes(face.urls);
        log('bytes', face.urls[0], bytes.length);
        const p = await patched(bytes, rules, s);
        log('patched', face.urls[0], p.bytes?.length ?? null);
        if (p.missing.length) status.missing = [...new Set([...status.missing, ...p.missing])];
        if (p.bytes) out.push({ spec: face, bytes: p.bytes });
        else status.ok = false;
      } catch (e) {
        log('font failed', face.urls[0], e);
        status.ok = false;
      }
    }),
  );
  log('done', families);
  return { families, faces: out };
}
