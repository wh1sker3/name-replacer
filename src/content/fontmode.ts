/**
 * Font mode, content side: tells the background which web fonts the page declares,
 * waits until the patched copies are loaded, then reports which text the fonts handle,
 * so the DOM replacement can step back there. Anything else stays DOM-replaced.
 */
import { MARKER_FEATURE, facesFromRules, faceKey, firstFamily, normFamily } from '../shared/fontfaces.ts';
import type { FaceSpec, FamilyStatus, FontsRequest, FontsResponse, PatchedFace } from '../shared/storage.ts';
import { P, debug } from './env.ts';
import * as metrics from './metrics.ts';

declare function cloneInto<T>(obj: T, target: object): T;

/** Our FontFace objects currently in document.fonts. */
let ourFaces: FontFace[] = [];

export function currentOurFaces(): readonly FontFace[] {
  return ourFaces;
}

function removeOurFaces() {
  for (const f of ourFaces) document.fonts.delete(f);
  ourFaces = [];
}

const quote = (s: string) => '"' + s.replace(/["\\]/g, '\\$&') + '"';

/**
 * Adds patched faces through the FontFace API. A binary source has no URL, so the
 * page's CSP (font-src) doesn't apply. Faces added this way come after the page's
 * @font-face rules in matching order, so they win for identical descriptors.
 */
async function addFaces(faces: PatchedFace[]): Promise<Map<string, boolean>> {
  const loadedByFamily = new Map<string, boolean>();
  const created: FontFace[] = [];
  for (const { spec, bytes } of faces) {
    try {
      const face = new FontFace(quote(spec.family), cloneInto(bytes, P) as BufferSource, {
        weight: spec.weight,
        style: spec.style,
        stretch: spec.stretch,
        unicodeRange: spec.unicodeRange || 'U+0-10FFFF',
        featureSettings: `"${MARKER_FEATURE}" 1`,
        display: 'block',
      });
      created.push(face);
    } catch (e) {
      debug('FontFace failed', spec.family, e);
      loadedByFamily.set(spec.family, false);
    }
  }
  const results = await Promise.all(
    created.map((f) =>
      f.load().then(
        () => f.status === 'loaded',
        () => false,
      ),
    ),
  );
  removeOurFaces();
  created.forEach((f, i) => {
    const fam = normFamily(f.family);
    if (results[i]) {
      document.fonts.add(f);
      ourFaces.push(f);
    }
    loadedByFamily.set(fam, (loadedByFamily.get(fam) ?? true) && results[i]);
  });
  return loadedByFamily;
}

let active = false;
let handled = new Map<string, FamilyStatus>();
let report: { family: string; state: 'active' | 'failed'; missing: number }[] = [];

/** What font mode made of the page's web fonts (for the popup). */
export function fontReport() {
  return active ? report : [];
}
let generation = 0;
let lastSignature = '';
let onChange: (() => void) | null = null;
let timer: number | undefined;
let observer: MutationObserver | null = null;
let listening = false;
const statusCache = new WeakMap<Element, { gen: number; status: FamilyStatus | null }>();

export function isOurFace(face: FontFace): boolean {
  try {
    return face.featureSettings.includes(MARKER_FEATURE);
  } catch {
    return false;
  }
}

/** Status of the patched font that renders text in `el`, or null if none. */
export function fontStatusFor(el: Element | null): FamilyStatus | null {
  if (!active || !el || !handled.size) return null;
  const cached = statusCache.get(el);
  if (cached && cached.gen === generation) return cached.status;
  let status: FamilyStatus | null = null;
  try {
    const cs = getComputedStyle(el);
    const s = handled.get(firstFamily(cs.fontFamily)) ?? null;
    // A site can switch our substitutions off explicitly.
    if (s && !/["']rlig["']\s+(0|off)/.test(cs.fontFeatureSettings)) status = s;
  } catch {
    /* detached */
  }
  statusCache.set(el, { gen: generation, status });
  return status;
}

function collectFaces(): { faces: FaceSpec[]; sheets: string[] } {
  const faces: FaceSpec[] = [];
  const unreadable: string[] = [];
  const sheets = [...document.styleSheets, ...((document as any).adoptedStyleSheets ?? [])] as CSSStyleSheet[];
  for (const sheet of sheets) {
    const base = sheet.href ?? document.baseURI;
    try {
      facesFromRules(sheet.cssRules, base, faces, unreadable);
    } catch {
      if (sheet.href) unreadable.push(sheet.href);
    }
  }
  const unique = [...new Map(faces.map((f) => [faceKey(f), f])).values()];
  return { faces: unique, sheets: [...new Set(unreadable)] };
}

async function sync(force = false) {
  if (!active) return;
  const { faces, sheets } = collectFaces();
  // Fonts download only once text needs them, often after our first request (which then
  // finds nothing to patch). So ask again whenever more of the page's fonts have loaded.
  const signature = JSON.stringify([faces.map(faceKey), sheets, pageFontsLoaded()]);
  if (!force && signature === lastSignature) return;
  lastSignature = signature;
  if (!faces.length && !sheets.length) return;

  const req: FontsRequest = { type: 'fonts', faces, sheets, loaded: loadedUrls() };
  metrics.fontRequestStarted();
  let res: FontsResponse;
  try {
    res = await browser.runtime.sendMessage(req);
  } catch (e) {
    debug('fonts request failed', e);
    return;
  }
  if (!active || !res) return;

  // A family only counts as handled if every face was patched AND our copy actually
  // loaded. Otherwise the DOM replacement stays in charge of its text.
  const loaded = await addFaces(res.faces);
  if (!active) {
    removeOurFaces();
    return;
  }
  handled = new Map(Object.entries(res.families).filter(([fam, s]) => s.ok && loaded.get(fam) === true));
  report = Object.entries(res.families).map(([family, s]) => ({
    family,
    state: handled.has(family) ? 'active' : 'failed',
    missing: s.missing.length,
  }));
  generation++;
  metrics.fontsReady(res.timings ?? []);
  onChange?.();
}

/** How many of the page's own font faces have finished loading. */
function pageFontsLoaded(): number {
  let n = 0;
  document.fonts.forEach((f) => {
    if (f.status === 'loaded' && !isOurFace(f)) n++;
  });
  return n;
}

/**
 * What the page itself downloaded (fonts, stylesheets): the background only fetches these.
 * If the page clears its resource timing list, font mode just falls back to text there.
 */
function loadedUrls(): string[] {
  try {
    return performance
      .getEntriesByType('resource')
      .map((e) => e.name)
      .filter((u) => /^https?:/.test(u))
      .slice(-1000);
  } catch {
    return [];
  }
}

function schedule(force = false) {
  clearTimeout(timer);
  timer = window.setTimeout(() => sync(force), 150);
}

export function startFontMode(changed: () => void) {
  onChange = changed;
  const wasActive = active;
  active = true;
  if (!observer) {
    // New stylesheets may bring new @font-face rules.
    observer = new MutationObserver((records) => {
      if (records.some((r) => [...r.addedNodes].some((n) => n.nodeName === 'LINK' || n.nodeName === 'STYLE'))) schedule();
    });
    observer.observe(document, { childList: true, subtree: true });
  }
  if (!listening) {
    listening = true;
    document.fonts.addEventListener('loadingdone', () => active && schedule());
    window.addEventListener('load', () => active && schedule());
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => schedule(), { once: true });
  schedule(wasActive); // settings changed: re-patch with the new rules
}

export function stopFontMode() {
  if (!active) return;
  active = false;
  lastSignature = '';
  handled = new Map();
  report = [];
  generation++;
  observer?.disconnect();
  observer = null;
  removeOurFaces();
  metrics.fontModeStopped();
}
