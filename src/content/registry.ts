/**
 * Every text node we changed, with its original text and where the replacements are.
 *
 * Writes are done per match (not `data = …`), so live Ranges and the user's selection
 * keep their positions.
 */
import type { Match } from '../shared/matcher.ts';
import { ourWrite } from './observers.ts';
import { readWork } from './metrics.ts';

export interface Segment {
  oStart: number;
  oEnd: number;
  rStart: number;
  rEnd: number;
  orig: string;
  repl: string;
}

export interface Entry {
  original: string;
  replaced: string;
  segments: Segment[];
  /** Temporarily showing the original (inside withOriginals or a copy). */
  reverted: boolean;
}

const entries = new WeakMap<Text, Entry>();
/** replaced string → original, per node, to translate MutationRecord.oldValue. */
const history = new WeakMap<Text, Map<string, string>>();
let everReplaced = false;

/**
 * The replaced nodes themselves (weakly), so "which replaced nodes are under X" needn't walk
 * the whole DOM: on a big page that walk cost ~10 ms per innerHTML/cloneNode/normalize/….
 */
const live = new Set<WeakRef<Text>>();
const refOf = new WeakMap<Text, WeakRef<Text>>();
let sweepAt = 1024;
/** Shadow roots that hold (or held) replaced nodes: a light-DOM text walk doesn't enter them. */
const shadowRoots = new Set<WeakRef<ShadowRoot>>();
const knownShadow = new WeakSet<ShadowRoot>();

function setEntry(node: Text, e: Entry) {
  entries.set(node, e);
  if (refOf.has(node)) return;
  const ref = new WeakRef(node);
  refOf.set(node, ref);
  live.add(ref);
  // Forget collected nodes now and then, so the set can't grow on long-lived pages.
  if (live.size > sweepAt) {
    for (const r of live) if (!r.deref()) live.delete(r);
    sweepAt = Math.max(1024, live.size * 2);
  }
  const root = node.getRootNode();
  if (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && (root as ShadowRoot).host && !knownShadow.has(root as ShadowRoot)) {
    knownShadow.add(root as ShadowRoot);
    shadowRoots.add(new WeakRef(root as ShadowRoot));
  }
}

function dropEntry(node: Text) {
  entries.delete(node);
  const ref = refOf.get(node);
  if (ref) {
    live.delete(ref);
    refOf.delete(node);
  }
}

/** True once any node was replaced in this document; until then every patch is a no-op. */
export function hasAny() {
  return everReplaced;
}

/** The entry if it still describes the node's current data; drops stale ones (the page rewrote the node). */
export function entryOf(node: Text): Entry | undefined {
  const e = entries.get(node);
  if (!e) return undefined;
  const expected = e.reverted ? e.original : e.replaced;
  if (node.data !== expected) {
    dropEntry(node);
    return undefined;
  }
  return e;
}

export function originalOf(node: Text): string | undefined {
  return entryOf(node)?.original;
}

export function oldValueOriginal(node: Text, value: string): string | undefined {
  return history.get(node)?.get(value);
}

function buildSegments(original: string, matches: Match[]): { replaced: string; segments: Segment[] } {
  const segments: Segment[] = [];
  let replaced = '';
  let pos = 0;
  for (const m of matches) {
    replaced += original.slice(pos, m.start);
    const rStart = replaced.length;
    replaced += m.replacement;
    segments.push({
      oStart: m.start,
      oEnd: m.end,
      rStart,
      rEnd: replaced.length,
      orig: original.slice(m.start, m.end),
      repl: m.replacement,
    });
    pos = m.end;
  }
  replaced += original.slice(pos);
  return { replaced, segments };
}

/**
 * Replaces [start, start+oldLength) with `text` by inserting first, then deleting.
 * A plain replaceData() would collapse a live Range boundary that sits right at the end
 * of the name (DOM spec); this order keeps boundaries at both edges where they were.
 */
function swap(node: Text, start: number, oldLength: number, text: string) {
  node.insertData(start, text);
  node.deleteData(start + text.length, oldLength);
}

function writeReplaced(node: Text, e: Entry) {
  for (let i = e.segments.length - 1; i >= 0; i--) {
    const s = e.segments[i];
    swap(node, s.oStart, s.oEnd - s.oStart, s.repl);
  }
}

function writeOriginal(node: Text, e: Entry) {
  for (let i = e.segments.length - 1; i >= 0; i--) {
    const s = e.segments[i];
    swap(node, s.rStart, s.rEnd - s.rStart, s.orig);
  }
}

/** Replaces text in a node that currently shows `original`. Call inside ourWrite. */
export function applyMatches(node: Text, original: string, matches: Match[]) {
  const { replaced, segments } = buildSegments(original, matches);
  const e: Entry = { original, replaced, segments, reverted: false };
  writeReplaced(node, e);
  setEntry(node, e);
  let h = history.get(node);
  if (!h) history.set(node, (h = new Map()));
  h.set(replaced, original);
  if (h.size > 8) h.delete(h.keys().next().value!);
  everReplaced = true;
}

/** Permanently restores a node's original text. Call inside ourWrite. */
export function restore(node: Text) {
  const e = entryOf(node);
  if (!e) return;
  if (!e.reverted) writeOriginal(node, e);
  dropEntry(node);
}

/** Temporarily shows the original; returns false if there was nothing to do. Call inside ourWrite. */
export function revertTemporarily(node: Text): boolean {
  const e = entryOf(node);
  if (!e || e.reverted) return false;
  writeOriginal(node, e);
  e.reverted = true;
  return true;
}

/** Undoes revertTemporarily, unless the page changed the node meanwhile. Call inside ourWrite. */
export function reapply(node: Text) {
  const e = entries.get(node);
  if (!e || !e.reverted) return;
  if (node.data !== e.original) {
    dropEntry(node); // page changed it; the observer will process it again
    return;
  }
  writeReplaced(node, e);
  e.reverted = false;
}

// ---- offsets: the page thinks in original coordinates, the DOM holds replaced text ----

export function origToRepl(node: Text, offset: number): number {
  const e = entryOf(node);
  if (!e || e.reverted) return offset;
  let delta = 0;
  for (const s of e.segments) {
    if (offset <= s.oStart) break;
    if (offset < s.oEnd) return s.rStart + Math.min(offset - s.oStart, s.rEnd - s.rStart);
    delta = s.rEnd - s.oEnd;
  }
  return offset + delta;
}

export function replToOrig(node: Text, offset: number): number {
  const e = entryOf(node);
  if (!e || e.reverted) return offset;
  let delta = 0;
  for (const s of e.segments) {
    if (offset <= s.rStart) break;
    if (offset < s.rEnd) return s.oStart + Math.min(offset - s.rStart, s.oEnd - s.oStart);
    delta = s.oEnd - s.rEnd;
  }
  return offset + delta;
}

// ---- walking ----

/** Is `n` inside `root`, also across shadow boundaries? */
function composedContains(root: Node, n: Node): boolean {
  for (let x: Node | null = n; x; ) {
    if (root.contains(x)) return true;
    const r = x.getRootNode();
    x = r.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? ((r as ShadowRoot).host ?? null) : null;
  }
  return false;
}

/**
 * Replaced nodes under (and including) `roots`, shadow roots included. Walks text nodes only
 * (shadow roots come from our list), and once that walk gets longer than the list of replaced
 * nodes, checks that list instead: cost ≤ min(subtree, replaced nodes).
 */
export function registeredUnder(roots: Node[]): Text[] {
  const out = new Set<Text>();
  if (!live.size) return [];
  let budget = live.size * 2;
  const walk = (root: Node): boolean => {
    if (root.nodeType === Node.TEXT_NODE) {
      if (entryOf(root as Text)) out.add(root as Text);
      return true;
    }
    const doc = root.nodeType === Node.DOCUMENT_NODE ? (root as Document) : root.ownerDocument;
    if (!doc) return true;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (--budget < 0) return false;
      if (entries.has(n as Text) && entryOf(n as Text)) out.add(n as Text);
    }
    return true;
  };
  const shadows: ShadowRoot[] = [];
  for (const ref of shadowRoots) {
    const sr = ref.deref();
    if (sr) shadows.push(sr);
    else shadowRoots.delete(ref);
  }
  const walked = roots.every(
    (r) => !r || (walk(r) && shadows.every((sr) => !composedContains(r, sr.host) || walk(sr))),
  );
  if (walked) return [...out];

  out.clear();
  for (const ref of live) {
    const n = ref.deref();
    if (!n) {
      live.delete(ref);
      continue;
    }
    if (entryOf(n) && roots.some((r) => r && composedContains(r, n))) out.add(n);
  }
  return [...out];
}

// ---- showing originals for the duration of a native call ----

/**
 * Runs `fn` while every replaced node under `roots` temporarily shows its original text.
 * Used for native operations we can't emulate (innerHTML, innerText, cloneNode, …).
 * Nothing is painted in between because it all happens synchronously.
 */
export function withOriginals<T>(roots: Node[], fn: () => T): T {
  if (!everReplaced) return fn();
  const nodes = readWork(() => registeredUnder(roots));
  if (!nodes.length) return fn();

  const sel = saveSelection(nodes);
  const reverted: Text[] = [];
  readWork(() =>
    ourWrite(() => {
      for (const n of nodes) if (revertTemporarily(n)) reverted.push(n);
    }),
  );
  try {
    return fn();
  } finally {
    readWork(() => {
      ourWrite(() => {
        for (const n of reverted) reapply(n);
      });
      restoreSelection(sel);
    });
  }
}

interface SavedSelection {
  sel: Selection;
  anchorNode: Node;
  anchorOffset: number;
  focusNode: Node;
  focusOffset: number;
}

/** Remembers the user's selection if our temporary writes could move it. */
export function saveSelection(nodes: Text[]): SavedSelection | null {
  const sel = document.getSelection();
  if (!sel || !sel.rangeCount || !sel.anchorNode || !sel.focusNode) return null;
  const set = new Set<Node>(nodes);
  if (!set.has(sel.anchorNode) && !set.has(sel.focusNode)) return null;
  return {
    sel,
    anchorNode: sel.anchorNode,
    anchorOffset: sel.anchorOffset,
    focusNode: sel.focusNode,
    focusOffset: sel.focusOffset,
  };
}

export function restoreSelection(s: SavedSelection | null) {
  if (!s) return;
  const { sel } = s;
  if (
    sel.anchorNode === s.anchorNode &&
    sel.anchorOffset === s.anchorOffset &&
    sel.focusNode === s.focusNode &&
    sel.focusOffset === s.focusOffset
  )
    return;
  try {
    sel.setBaseAndExtent(s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset);
  } catch {
    /* node changed meanwhile */
  }
}
