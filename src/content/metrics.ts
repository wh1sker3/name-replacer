/**
 * Where the time goes on this page, for the popup. Lives in the content script only;
 * the page can't see any of it.
 *
 * Timer resolution is coarse in Firefox (to blunt timing attacks), but summing many
 * end-minus-start differences still averages out to the true total.
 */
import type { FontTiming, PageTimings } from '../shared/storage.ts';

const now = () => performance.now();

const m: PageTimings = {
  firstPassMs: null,
  updates: 0,
  updatesMs: 0,
  reads: 0,
  readsMs: 0,
  fontReadyMs: null,
  fonts: [],
};

export function timings(): PageTimings {
  return { ...m, fonts: [...m.fonts] };
}

/** Runs `fn` and returns its result together with how long it took. */
function measure<T>(fn: () => T): [T, number] {
  const t = now();
  const r = fn();
  return [r, now() - t];
}

export function firstPass<T>(fn: () => T): T {
  const [r, ms] = measure(fn);
  m.firstPassMs = ms;
  return r;
}

export function update<T>(fn: () => T): T {
  const [r, ms] = measure(fn);
  m.updates++;
  m.updatesMs += ms;
  return r;
}

/** A page read went through our patches (counted once replacing has started). */
export function countRead() {
  m.reads++;
}

/** Extra work a page read caused (showing originals, rebuilding text). */
export function readWork<T>(fn: () => T): T {
  const [r, ms] = measure(fn);
  m.readsMs += ms;
  return r;
}

let fontStart: number | null = null;

export function fontRequestStarted() {
  fontStart ??= now();
}

export function fontsReady(fonts: FontTiming[]) {
  if (fontStart !== null && m.fontReadyMs === null) m.fontReadyMs = now() - fontStart;
  m.fonts = fonts;
}

export function fontModeStopped() {
  fontStart = null;
  m.fontReadyMs = null;
  m.fonts = [];
}
