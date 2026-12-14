/**
 * Finds text nodes, replaces names in them, keeps up with DOM changes.
 * Never touches editable content, form-related elements or scripts.
 */
import { Matcher, containsRegex, targetTerms, type LangKey } from '../shared/matcher.ts';
import type { Settings } from '../shared/types.ts';
import { createOwnRecordsCallback, ourWrite, setOwnObserver } from './observers.ts';
import { setContainsRegex } from './patches.ts';
import { applyMatches, collectTexts, entryOf, restore } from './registry.ts';
import { fontPairs } from '../font/rules.ts';
import { fontStatusFor } from './fontmode.ts';
import * as metrics from './metrics.ts';

/** Elements whose text is not plain rendered text, or ends up in form submissions. */
const SKIP = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'textarea',
  'option',
  'optgroup',
  'select',
  'datalist',
  'output',
  'xmp',
  'plaintext',
  'iframe',
  'object',
]);

const OBSERVE: MutationObserverInit = {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true,
  attributeFilter: ['contenteditable', 'lang'],
};

let matcher: Matcher | null = null;
let terms: string[] = [];
let observer: MutationObserver | null = null;
let observedRoots = new WeakSet<Node>();
let langCache = new WeakMap<Element, LangKey>();
let natural: ((terms: string[]) => void) | null = null;
let currentSettings: Settings | null = null;
/** Spellings the patched fonts draw, per language (fonts match exact spellings only). */
let fontForms = new Map<LangKey, Set<string>>();

function fontFormsFor(lang: LangKey): Set<string> {
  let s = fontForms.get(lang);
  if (!s) {
    s = new Set(currentSettings ? fontPairs(currentSettings, lang).map((p) => p.from) : []);
    fontForms.set(lang, s);
  }
  return s;
}

/** Leave these matches to the patched font? Only if it can draw every one of them. */
function fontHandles(t: Text, original: string, matches: { start: number; end: number }[], lang: LangKey): boolean {
  const status = fontStatusFor(t.parentElement);
  if (!status) return false;
  const forms = fontFormsFor(lang);
  return matches.every((m) => {
    const s = original.slice(m.start, m.end);
    return forms.has(s) && !status.missing.includes(s);
  });
}

/** How many names are replaced in the text, and how many are drawn by patched fonts. */
export function countNames(): { dom: number; font: number } {
  let dom = 0;
  let font = 0;
  if (!matcher) return { dom, font };
  const set = new Set<Text>();
  collect(document, set);
  for (const t of set) {
    const e = entryOf(t);
    if (e) {
      dom += e.segments.length;
      continue;
    }
    const lang = langOf(t);
    const matches = matcher.find(t.data, lang);
    if (matches.length && fontHandles(t, t.data, matches, lang)) font += matches.length;
  }
  return { dom, font };
}

/** Re-checks every text node, e.g. after patched fonts became available. */
export function refreshAll() {
  if (!matcher) return;
  const set = new Set<Text>();
  collect(document, set);
  process(set, true);
}

export function setNaturalTermsCallback(cb: (terms: string[]) => void) {
  natural = cb;
}

export function isRunning() {
  return matcher !== null;
}

export function start(settings: Settings) {
  const m = new Matcher(settings);
  if (m.isEmpty) {
    stop();
    return;
  }
  const wasRunning = matcher !== null;
  if (wasRunning) restoreAll();
  matcher = m;
  currentSettings = settings;
  fontForms = new Map();
  terms = targetTerms(settings);
  setContainsRegex(containsRegex(terms));
  langCache = new WeakMap();
  if (!observer) {
    observer = new MutationObserver(createOwnRecordsCallback());
    setOwnObserver(observer, handleRecords);
  }
  observeRoot(document);
  reportNatural([location.href]);
  metrics.firstPass(() => processRoot(document));
}

export function stop() {
  if (!matcher) return;
  observer?.disconnect();
  observedRoots = new WeakSet();
  restoreAll();
  matcher = null;
}

export function onShadowRoot(root: ShadowRoot) {
  if (!matcher) return;
  observeRoot(root);
  processRoot(root);
}

export function onDesignModeChange() {
  if (!matcher) return;
  if (document.designMode === 'on') restoreAll();
  else processRoot(document);
}

function observeRoot(root: Node) {
  if (!observer || observedRoots.has(root)) return;
  observedRoots.add(root);
  observer.observe(root, OBSERVE);
}

function restoreAll() {
  const texts = collectTexts(document).filter((t) => entryOf(t));
  if (texts.length) ourWrite(() => texts.forEach(restore));
}

function isEditable(el: Element | null): boolean {
  if (document.designMode === 'on') return true;
  return !!el && (el as HTMLElement).isContentEditable === true;
}

/** Is `node` inside something we never touch? (Ancestors within its tree / shadow root.) */
function inSkipped(node: Node): boolean {
  const start = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (isEditable(start)) return true;
  for (let e = start; e; e = e.parentElement) if (SKIP.has(e.localName)) return true;
  return false;
}

function langOf(t: Text): LangKey {
  const el = t.parentElement ?? ((t.parentNode as ShadowRoot | null)?.host ?? null);
  if (!el) return 'any';
  let l = langCache.get(el);
  if (l === undefined) {
    const raw = (el.closest('[lang]')?.getAttribute('lang') ?? document.documentElement?.lang ?? '').toLowerCase();
    l = raw.startsWith('de') ? 'de' : raw.startsWith('en') ? 'en' : 'any';
    langCache.set(el, l);
  }
  return l;
}

/** Text nodes to process under `root`, discovering shadow roots and prefilled inputs on the way. */
function collect(root: Node, out: Set<Text>) {
  if (root.nodeType === Node.TEXT_NODE) {
    if (!inSkipped(root)) out.add(root as Text);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
  if (root.nodeType === Node.ELEMENT_NODE && inSkipped(root)) {
    noteInputs(root as Element);
    return;
  }
  const doc = root.nodeType === Node.DOCUMENT_NODE ? (root as Document) : root.ownerDocument!;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const el = n as Element;
      const sr = (el as any).openOrClosedShadowRoot as ShadowRoot | null;
      if (sr) {
        observeRoot(sr);
        collect(sr, out);
      }
      if (SKIP.has(el.localName) || (el as HTMLElement).isContentEditable) {
        noteInputs(el);
        return NodeFilter.FILTER_REJECT;
      }
      if (el.localName === 'input') noteInputs(el);
      return NodeFilter.FILTER_SKIP;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.add(n as Text);
}

/** Values already in form fields come from the site, so the guard must let them through. */
function noteInputs(el: Element) {
  if (!terms.length) return;
  const values: string[] = [];
  if (el.localName === 'input' || el.localName === 'textarea') values.push((el as HTMLInputElement).value);
  else if (el.localName === 'select' || el.localName === 'option' || (el as HTMLElement).isContentEditable) values.push(el.textContent ?? '');
  for (const f of el.querySelectorAll?.('input, textarea') ?? []) values.push((f as HTMLInputElement).value);
  reportNatural(values);
}

const reported = new Set<string>();
function reportNatural(texts: string[]) {
  if (!natural || !terms.length) return;
  const found: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    const lower = text.toLowerCase();
    for (const t of terms) if (!reported.has(t) && lower.includes(t)) {
      reported.add(t);
      found.push(t);
    }
  }
  if (found.length) natural(found);
}

function processRoot(root: Node) {
  if (document.designMode === 'on') return;
  const set = new Set<Text>();
  collect(root, set);
  process(set, false);
}

function process(texts: Iterable<Text>, force: boolean) {
  if (!matcher) return;
  const m = matcher;
  const work: { t: Text; original: string; had: boolean; matches: ReturnType<Matcher['find']> }[] = [];
  const toRestore: Text[] = [];
  const originals: string[] = [];
  for (const t of texts) {
    const e = entryOf(t);
    if (!t.isConnected || inSkipped(t)) {
      if (e) toRestore.push(t);
      continue;
    }
    if (e && !force) continue;
    const original = e ? e.original : t.data;
    originals.push(original);
    const lang = langOf(t);
    let matches = m.find(original, lang);
    if (matches.length && fontHandles(t, original, matches, lang)) matches = [];
    if (matches.length || e) work.push({ t, original, had: !!e, matches });
  }
  reportNatural(originals);
  if (!work.length && !toRestore.length) return;
  ourWrite(() => {
    for (const t of toRestore) restore(t);
    for (const w of work) {
      if (w.had) restore(w.t);
      if (w.matches.length) applyMatches(w.t, w.original, w.matches);
    }
  });
}

function handleRecords(records: MutationRecord[]) {
  if (!matcher) return;
  metrics.update(() => processRecords(records));
}

function processRecords(records: MutationRecord[]) {
  const texts = new Set<Text>();
  const forced = new Set<Text>();
  const toRestore: Element[] = [];
  for (const r of records) {
    if (r.type === 'childList') {
      for (const n of r.addedNodes) collect(n, texts);
    } else if (r.type === 'characterData') {
      if (r.target.nodeType === Node.TEXT_NODE) texts.add(r.target as Text);
    } else if (r.type === 'attributes') {
      const el = r.target as Element;
      if (r.attributeName === 'contenteditable' && isEditable(el)) toRestore.push(el);
      else {
        if (r.attributeName === 'lang') langCache = new WeakMap();
        const s = new Set<Text>();
        collect(el, s);
        s.forEach((t) => forced.add(t));
      }
    }
  }
  if (toRestore.length) {
    const nodes = toRestore.flatMap((el) => collectTexts(el)).filter((t) => entryOf(t));
    if (nodes.length) ourWrite(() => nodes.forEach(restore));
  }
  process(texts, false);
  process(forced, true);
}
