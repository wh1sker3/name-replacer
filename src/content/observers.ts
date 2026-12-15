/**
 * Hides our own DOM writes from every MutationObserver on the page.
 *
 * All our writes happen synchronously inside `ourWrite()`. Before the write we move every
 * observer's pending records (the page's own changes) into a per-observer buffer; after the
 * write we throw away whatever got queued (only our changes). Buffers are delivered to the
 * page's callback together with the next native batch, or in a microtask of their own.
 * No heuristics: records caused by the page are kept in order, ours never reach it.
 */
import { P, exp, fromPageArray, pageArray, reportToPage, waive, xray } from './env.ts';

interface PageObserver {
  /** Native (Xray) view, so takeRecords() bypasses our page-side patch. */
  native: MutationObserver;
  page: any;
  callback: any;
  buffer: unknown[];
  scheduled: boolean;
}

const byPage = new WeakMap<object, PageObserver>();
const active = new Set<PageObserver>();

let own: MutationObserver | null = null;
let ownBuffer: MutationRecord[] = [];
let ownHandler: ((records: MutationRecord[]) => void) | null = null;
let ownScheduled = false;
let depth = 0;

export function setOwnObserver(obs: MutationObserver, handler: (records: MutationRecord[]) => void) {
  own = obs;
  ownHandler = handler;
}

export function createOwnRecordsCallback() {
  return (records: MutationRecord[]) => {
    const all = ownBuffer.concat(records);
    ownBuffer = [];
    if (all.length && ownHandler) ownHandler(all);
  };
}

function flushOwnSoon() {
  if (ownScheduled) return;
  ownScheduled = true;
  queueMicrotask(() => {
    ownScheduled = false;
    if (!ownBuffer.length || !ownHandler) return;
    const all = ownBuffer;
    ownBuffer = [];
    ownHandler(all);
  });
}

/** Runs `fn` (which mutates the DOM) so that no MutationObserver sees those mutations. */
export function ourWrite(fn: () => void) {
  if (depth > 0) {
    fn();
    return;
  }
  for (const o of active) {
    try {
      const r = o.native.takeRecords();
      for (let i = 0; i < r.length; i++) o.buffer.push(r[i]);
    } catch {
      /* observer gone */
    }
  }
  if (own) {
    const r = own.takeRecords();
    for (let i = 0; i < r.length; i++) ownBuffer.push(r[i]);
  }
  depth++;
  try {
    fn();
  } finally {
    depth--;
    for (const o of active) {
      try {
        o.native.takeRecords();
      } catch {
        /* ignore */
      }
      if (o.buffer.length) schedule(o);
    }
    if (own) own.takeRecords();
    if (ownBuffer.length) flushOwnSoon();
  }
}

function dispatch(o: PageObserver, nativeRecords?: any) {
  const all = o.buffer;
  o.buffer = [];
  if (nativeRecords) for (const r of fromPageArray(nativeRecords)) all.push(r);
  if (!all.length) return;
  try {
    Reflect.apply(o.callback, o.page, [pageArray(all), o.page]);
  } catch (e) {
    reportToPage(e);
  }
}

function schedule(o: PageObserver) {
  if (o.scheduled) return;
  o.scheduled = true;
  P.queueMicrotask(
    exp(() => {
      o.scheduled = false;
      dispatch(o);
    }),
  );
}

// ---- page-side patch implementations (wired up in patches.ts) ----

export function constructObserver(target: any, args: any[], newTarget: any) {
  const callback = args[0];
  // Let the page's own Reflect make the call, so the TypeError is created for the page
  // (ours would reach it as an opaque "An exception was thrown": detectable).
  if (typeof callback !== 'function') return P.Reflect.construct(target, pageArray(args), newTarget);
  let state: PageObserver | null = null;
  const wrapped = exp(function (records: any) {
    if (state) dispatch(state, records);
  });
  const obs = Reflect.construct(target, pageArray([wrapped]), newTarget) as object;
  const s: PageObserver = { native: xray(obs) as MutationObserver, page: waive(obs), callback, buffer: [], scheduled: false };
  state = s;
  byPage.set(waive(obs), s);
  return obs;
}

export function afterObserve(obs: any) {
  const s = byPage.get(waive(obs));
  if (s) active.add(s);
}

export function afterDisconnect(obs: any) {
  const s = byPage.get(waive(obs));
  if (s) {
    s.buffer = [];
    active.delete(s);
  }
}

/** takeRecords() as the page sees it: buffered page records first, then native ones. */
export function takeRecords(obs: any, native: () => any) {
  const s = byPage.get(waive(obs));
  const fresh = fromPageArray(native());
  if (!s) return pageArray(fresh);
  const all = s.buffer.concat(fresh);
  s.buffer = [];
  return pageArray(all);
}
