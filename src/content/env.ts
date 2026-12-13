/**
 * Firefox content-script ↔ page boundary helpers.
 *
 * The content script sees DOM objects through "Xray" wrappers: property access always
 * reaches the native DOM implementation, never anything the page patched. `P` is the
 * page's own (waived) window, which is where our patches get installed.
 */

declare function exportFunction<T extends Function>(fn: T, target: object, options?: object): T;
declare const XPCNativeWrapper: {
  (obj: object): any;
  unwrap(obj: object): any;
};

export const P: any = (window as any).wrappedJSObject;

const isObj = (o: unknown): o is object => o !== null && (typeof o === 'object' || typeof o === 'function');

/** Page-side ("waived") view of an object: sees page expandos and page-defined properties. */
export const waive = (o: any): any => (isObj(o) ? XPCNativeWrapper.unwrap(o) : o);

/** Native ("Xray") view of a DOM object. Canonical identity for our WeakMaps. */
export const xray = <T>(o: T): T => (isObj(o) ? XPCNativeWrapper(o) : o);

/** Makes a content-script function callable by the page. */
export const exp = <T extends Function>(fn: T): T => exportFunction(fn, P);

/** Creates an array that belongs to the page. */
export function pageArray(items: ArrayLike<unknown>): any {
  const a = new P.Array();
  for (let i = 0; i < items.length; i++) a.push(items[i]);
  return a;
}

/** Copies a page array-like into a content-script array of page values. */
export function fromPageArray(arr: any): any[] {
  const w = waive(arr);
  const out: any[] = [];
  const n = w ? w.length : 0;
  for (let i = 0; i < n; i++) out.push(w[i]);
  return out;
}

export function reportToPage(e: unknown) {
  try {
    P.reportError(e);
  } catch {
    /* ignore */
  }
}

export const DEBUG = false;
export function debug(...args: unknown[]) {
  if (DEBUG) console.debug('[name-replacer]', ...args);
}
