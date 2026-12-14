/**
 * Outgoing-request guard: the backstop in case some page API slipped through.
 * Looks for replacement names in URLs, headers and request bodies, unless the site
 * itself showed that name or you typed it in this tab.
 */
import { effectiveSettings, normalizeSettings } from '../shared/defaults.ts';
import { targetTerms, termsRegex } from '../shared/matcher.ts';
import { loadSettings, onSettingsChanged, saveSettings, type GuardEvent, type Message, type StatusResponse } from '../shared/storage.ts';
import type { Settings } from '../shared/types.ts';
import { clearFontCache, fontCacheInfo, fontLog, handleFontsRequest, setFontSettings } from './fonts.ts';
import { closeForTest } from './idb.ts';

type WR = typeof browser.webRequest;
type BeforeRequest = Parameters<WR['onBeforeRequest']['addListener']>[0] extends (d: infer D) => any ? D : never;
type BeforeHeaders = Parameters<WR['onBeforeSendHeaders']['addListener']>[0] extends (d: infer D) => any ? D : never;

let settings: Settings | null = null;
let termRes: { term: string; re: RegExp }[] = [];
/** tabId → terms the guard lets through. Persisted so an event-page restart keeps them. */
let allow: Record<string, string[]> = {};
let events: Record<string, GuardEvent[]> = {};

function setSettings(s: Settings) {
  settings = s;
  setFontSettings(s);
  termRes = targetTerms(s).map((term) => ({ term, re: termsRegex([term])! }));
}

const ready = (async () => {
  setSettings(await loadSettings());
  const stored = await browser.storage.session.get(['allow', 'events']);
  allow = (stored.allow as typeof allow) ?? {};
  events = (stored.events as typeof events) ?? {};
})();

onSettingsChanged(setSettings);

function persist() {
  browser.storage.session.set({ allow, events }).catch(() => {});
}

// ---- building the text to search ----

const decoder = new TextDecoder('utf-8', { fatal: false });
const MAX_BODY = 2 * 1024 * 1024;

function decodeVariants(s: string): string {
  let out = s;
  try {
    out += '\n' + decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    /* malformed % sequences */
  }
  if (s.includes('\\u')) out += '\n' + s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return out;
}

function bodyText(d: BeforeRequest): string {
  const body = d.requestBody;
  if (!body) return '';
  const parts: string[] = [];
  if (body.formData) {
    for (const [k, vs] of Object.entries(body.formData)) parts.push(k, ...(vs as string[]));
  }
  if (body.raw) {
    let size = 0;
    for (const r of body.raw) {
      if (!r.bytes || size > MAX_BODY) continue;
      size += r.bytes.byteLength;
      parts.push(decoder.decode(r.bytes));
    }
  }
  return decodeVariants(parts.join('\n'));
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

/** The guard mode for this request (site settings applied), or null if it isn't checked. */
function guardMode(d: { url: string; type: string; originUrl?: string; documentUrl?: string }): 'block' | 'warn' | null {
  if (!settings || !termRes.length) return null;
  if (d.originUrl?.startsWith('moz-extension:') || d.documentUrl?.startsWith('moz-extension:')) return null;
  // Typed into the address bar / bookmarks: no page initiated it.
  if (d.type === 'main_frame' && !d.originUrl) return null;
  const eff = effectiveSettings(settings, hostOf(d.documentUrl ?? d.originUrl ?? d.url));
  return eff.enabled && eff.guard !== 'off' ? eff.guard : null;
}

function findTerm(tabId: number, text: string): string | null {
  const allowed = new Set([...(allow[tabId] ?? []), ...(tabId < 0 ? Object.values(allow).flat() : [])]);
  for (const { term, re } of termRes) {
    if (allowed.has(term)) continue;
    if (re.test(text)) return term;
  }
  return null;
}

function record(tabId: number, url: string, term: string, mode: 'block' | 'warn'): browser.webRequest.BlockingResponse {
  const action = mode === 'block' ? 'blocked' : 'flagged';
  const list = (events[tabId] ??= []);
  list.unshift({ time: Date.now(), url, term, action });
  list.length = Math.min(list.length, 50);
  persist();
  if (tabId >= 0) {
    browser.action.setBadgeBackgroundColor({ tabId, color: action === 'blocked' ? '#c62828' : '#ef6c00' }).catch(() => {});
    browser.action.setBadgeText({ tabId, text: String(list.length) }).catch(() => {});
  }
  console.warn(`[name-replacer] ${action} request containing "${term}":`, url);
  return action === 'blocked' ? { cancel: true } : {};
}

function checkRequest(d: BeforeRequest): browser.webRequest.BlockingResponse {
  const mode = guardMode(d);
  if (!mode) return {};
  const term = findTerm(d.tabId, decodeVariants(d.url) + '\n' + bodyText(d));
  return term ? record(d.tabId, d.url, term, mode) : {};
}

function checkHeaders(d: BeforeHeaders): browser.webRequest.BlockingResponse {
  const mode = guardMode(d);
  if (!mode) return {};
  const values = (d.requestHeaders ?? []).map((h) => h.value ?? '').join('\n');
  const term = findTerm(d.tabId, decodeVariants(values));
  return term ? record(d.tabId, d.url, term, mode) : {};
}

browser.webRequest.onBeforeRequest.addListener(
  (d) => (settings ? checkRequest(d) : ready.then(() => checkRequest(d))),
  { urls: ['<all_urls>'] },
  ['blocking', 'requestBody'],
);
browser.webRequest.onBeforeSendHeaders.addListener(
  (d) => (settings ? checkHeaders(d) : ready.then(() => checkHeaders(d))),
  { urls: ['<all_urls>'] },
  ['blocking', 'requestHeaders'],
);

browser.runtime.onMessage.addListener(async (msg: Message, sender) => {
  await ready;
  if (msg.type === 'allow') {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return;
    const set = new Set(allow[tabId] ?? []);
    const before = set.size;
    for (const t of msg.terms) if (typeof t === 'string') set.add(t.toLowerCase());
    if (set.size !== before) {
      allow[tabId] = [...set];
      persist();
    }
    return;
  }
  if (msg.type === 'fonts') {
    return handleFontsRequest(msg, sender.url);
  }
  // Only the extension's own pages (the popup) manage the cache, never a content script.
  if ((msg.type === 'fontCache' || msg.type === 'clearFontCache') && !sender.tab && typeof msg.site === 'string' && msg.site) {
    return msg.type === 'fontCache' ? fontCacheInfo(msg.site) : clearFontCache(msg.site);
  }
  if (msg.type === 'status') {
    return { events: events[msg.tabId] ?? [] } satisfies StatusResponse;
  }
});

browser.tabs.onRemoved.addListener((tabId) => {
  delete allow[tabId];
  delete events[tabId];
  persist();
});

// ---- test build only (removed from the real build): lets the e2e suite read the real DOM ----
declare const __TEST_BUILD__: boolean;
if (__TEST_BUILD__) {
  browser.webRequest.onBeforeRequest.addListener(
    (d) => {
      const url = new URL(d.url);
      if (url.pathname === '/__settings') {
        saveSettings(normalizeSettings(JSON.parse(url.searchParams.get('json') ?? '{}')));
        return { cancel: true };
      }
      if (url.pathname === '/__pagestatus') {
        browser.tabs
          .sendMessage(d.tabId, { type: 'pageStatus' }, { frameId: 0 })
          .then((s) => fetch(url.origin + '/collect/pagestatus', { method: 'POST', body: JSON.stringify(s) }));
        return { cancel: true };
      }
      if (url.pathname === '/__fontcache' || url.pathname === '/__clearfontcache') {
        const clear = url.pathname === '/__clearfontcache';
        (clear ? clearFontCache : fontCacheInfo)(url.hostname).then(async (r) => {
          await fetch(url.origin + '/collect/' + url.pathname.slice(3), { method: 'POST', body: JSON.stringify(r) });
          if (clear) browser.tabs.reload(d.tabId, { bypassCache: true }); // as the popup does
        });
        return { cancel: true };
      }
      if (url.pathname === '/__idbv1') {
        // Replace the font cache with one as 0.1.0 left it (version 1, no site lists).
        (async () => {
          await closeForTest();
          await new Promise((r) => (indexedDB.deleteDatabase('name-replacer-fonts').onsuccess = r));
          const open = indexedDB.open('name-replacer-fonts', 1);
          open.onupgradeneeded = () => {
            for (const s of ['raw', 'patched']) open.result.createObjectStore(s).createIndex('time', 'time');
          };
          const db = await new Promise<IDBDatabase>((r) => (open.onsuccess = () => r(open.result)));
          const tx = db.transaction(['raw', 'patched'], 'readwrite');
          tx.objectStore('raw').put({ value: new Uint8Array(8), time: Date.now() }, 'https://old.example/font.woff2');
          tx.objectStore('patched').put({ value: { bytes: null, format: 'truetype', missing: [] }, time: Date.now() }, 'abc:def');
          await new Promise((r) => (tx.oncomplete = r));
          db.close();
          await fetch(url.origin + '/collect/idbv1', { method: 'POST', body: 'ok' });
        })();
        return { cancel: true };
      }
      if (url.pathname === '/__fontlog') {
        fetch(url.origin + '/collect/fontlog', { method: 'POST', body: JSON.stringify([...fontLog, ...((globalThis as any).__errors ?? []).map((e: string) => 'console.error ' + e)]) });
        return { cancel: true };
      }
      if (url.pathname !== '/__realdom') return {};
      const ids = url.searchParams.getAll('id');
      browser.scripting
        .executeScript({
          target: { tabId: d.tabId },
          func: (ids: string[]) =>
            Object.fromEntries(
              ids.map((id) => [
                id,
                id === '#title' ? document.title : id === '#fonts' ? String(document.fonts.size) : (document.getElementById(id)?.textContent ?? null),
              ]),
            ),
          args: [ids],
        })
        .then(([res]) => fetch(url.origin + '/collect/realdom', { method: 'POST', body: JSON.stringify(res.result) }));
      return { cancel: true };
    },
    { urls: ['http://127.0.0.1/*'] },
    ['blocking'],
  );
}
