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
    entries.delete(node);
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
  entries.set(node, e);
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
  entries.delete(node);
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
    entries.delete(node); // page changed it; the observer will process it again
    return;
  }
  writeReplaced(node, e);
  e.reverted = false;
}

export function isRegistered(node: Text) {
  return entries.has(node);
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

/** All text nodes under (and including) `root`, also inside open and closed shadow roots. */
export function collectTexts(root: Node, out: Text[] = [], includeShadow = true): Text[] {
  if (root.nodeType === Node.TEXT_NODE || root.nodeType === Node.CDATA_SECTION_NODE) {
    out.push(root as Text);
    return out;
  }
  const doc = root.nodeType === Node.DOCUMENT_NODE ? (root as Document) : root.ownerDocument;
  if (!doc) return out;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n: Node | null = walker.currentNode; n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) out.push(n as Text);
    else if (includeShadow && n.nodeType === Node.ELEMENT_NODE) {
      const sr = (n as any).openOrClosedShadowRoot as ShadowRoot | null;
      if (sr) collectTexts(sr, out, true);
    }
  }
  return out;
}

export function registeredUnder(roots: Node[]): Text[] {
  const out: Text[] = [];
  const seen = new Set<Text>();
  for (const r of roots) {
    if (!r) continue;
    for (const t of collectTexts(r)) {
      if (!seen.has(t) && entryOf(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  }
  return out;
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
