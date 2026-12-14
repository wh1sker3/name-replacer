/**
 * Page-side patches: every DOM API through which page scripts could read text gets
 * wrapped so it returns the ORIGINAL text, and our own writes stay invisible.
 *
 * Each patch is a Proxy (created in the page's realm) around the native function, so
 * name, length and prototype are untouched. Function.prototype.toString is patched to
 * print the native source for our proxies. Handlers live in the content script, so
 * the page can neither see nor reach our state.
 */
import { P, debug, exp, fromPageArray, pageArray, waive, xray } from './env.ts';
import { currentOurFaces, isOurFace } from './fontmode.ts';
import { countRead, readWork } from './metrics.ts';
import { afterDisconnect, afterObserve, constructObserver, takeRecords } from './observers.ts';
import {
  entryOf,
  hasAny,
  oldValueOriginal,
  origToRepl,
  originalOf,
  replToOrig,
  withOriginals,
} from './registry.ts';

export interface PatchHooks {
  onShadowRoot(root: ShadowRoot): void;
  onDesignModeChange(): void;
}

let containsRe: RegExp | null = null;
/** Set by the replacer: matches any replacement name (case-insensitive). */
export function setContainsRegex(re: RegExp | null) {
  containsRe = re;
}

/** Could `s` contain replaced text? If not, the native result is already what the page should see. */
function mayContain(s: unknown): boolean {
  return hasAny() && typeof s === 'string' && containsRe !== null && containsRe.test(s);
}

const disguised = new WeakMap<object, string>();
const contentToString = Function.prototype.toString;

class NativeThrow {
  error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

type Native = (thisArg?: any, args?: any[]) => any;
type Impl = (native: Native, self: any, args: any[]) => any;
type Kind = 'method' | 'get' | 'set';

const isTextish = (n: any) => n != null && (n.nodeType === 3 || n.nodeType === 4);
const X = (n: any) => xray(n);

/**
 * Nodes of another same-origin frame are handled by that frame's content script: delegate
 * to the same API of the node's own window, which that frame's instance has patched.
 */
function foreignFunction(self: any, iface: string, name: string, kind: Kind): Function | null {
  if (self === null || typeof self !== 'object') return null;
  let doc: any;
  try {
    const s = X(self);
    if (typeof s.nodeType !== 'number') return null;
    doc = s.nodeType === 9 ? s : s.ownerDocument;
  } catch {
    return null;
  }
  if (!doc || doc === document) return null;
  const win = doc.defaultView;
  if (!win || waive(win) === P) return null;
  try {
    const proto = waive(win)[iface]?.prototype;
    const d = proto && Object.getOwnPropertyDescriptor(proto, name);
    const fn = d && (kind === 'method' ? d.value : kind === 'get' ? d.get : d.set);
    return typeof fn === 'function' ? fn : null;
  } catch {
    return null;
  }
}

function disguise(proxy: object, original: Function) {
  disguised.set(waive(proxy), contentToString.call(original));
}

function install(iface: string, name: PropertyKey, kind: Kind, impl: Impl, delegate = true): boolean {
  return installOn(P[iface]?.prototype, iface, name, kind, impl, delegate);
}

function installOn(proto: any, iface: string, name: PropertyKey, kind: Kind, impl: Impl, delegate = true): boolean {
  if (!proto) return false;
  const desc = Object.getOwnPropertyDescriptor(proto, name);
  if (!desc) return false;
  const fn = kind === 'method' ? desc.value : kind === 'get' ? desc.get : desc.set;
  if (typeof fn !== 'function') return false;

  const handler = new P.Object();
  handler.apply = exp((target: any, thisArg: any, rawArgs: any) => {
    const args = fromPageArray(rawArgs);
    const native: Native = (t = thisArg, a = args) => {
      try {
        return Reflect.apply(target, t, a);
      } catch (e) {
        throw new NativeThrow(e);
      }
    };
    // Page reads since replacing started (toString isn't a text read).
    if (iface !== 'Function' && hasAny()) countRead();
    try {
      if (delegate) {
        const other = typeof name === 'string' ? foreignFunction(thisArg, iface, name, kind) : null;
        if (other) {
          try {
            return Reflect.apply(other, thisArg, args);
          } catch (e) {
            throw new NativeThrow(e);
          }
        }
      }
      return impl(native, thisArg, args);
    } catch (x) {
      if (x instanceof NativeThrow) throw x.error;
      debug('patch failed', iface, name, x);
      return Reflect.apply(target, thisArg, args);
    }
  });
  const proxy = new P.Proxy(fn, handler);
  disguise(proxy, fn);
  const next: PropertyDescriptor = { configurable: desc.configurable, enumerable: desc.enumerable };
  if (kind === 'method') Object.assign(next, { value: proxy, writable: desc.writable });
  else if (kind === 'get') Object.assign(next, { get: proxy, set: desc.set });
  else Object.assign(next, { get: desc.get, set: proxy });
  Object.defineProperty(proto, name, next);
  return true;
}

/** Calls native; if the result could contain replaced text, calls it again with originals shown. */
function readVia(native: Native, roots: () => Node[]): any {
  const v = native();
  if (!mayContain(v)) return v;
  return withOriginals(roots(), () => native());
}

/** textContent of a container, assembled from text descendants with original text. */
function textContentOf(root: Node): string {
  const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument!;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION);
  let out = '';
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    out += originalOf(t) ?? t.data;
  }
  return out;
}

function nodeMayContain(n: any): boolean {
  if (!hasAny() || !n) return false;
  try {
    return mayContain(X(n).textContent);
  } catch {
    return true;
  }
}

/** Page passes original-coordinate offsets; the DOM holds replaced text. */
function offsetIn(node: any, offset: any) {
  const n = X(node);
  if (!isTextish(n) || !entryOf(n)) return offset;
  return origToRepl(n, Number(offset) >>> 0);
}

function offsetOut(node: any, offset: any) {
  const n = X(node);
  if (typeof offset !== 'number' || !isTextish(n)) return offset;
  return replToOrig(n, offset);
}

const withArgs = (args: any[], changes: Record<number, any>) => {
  const a = args.slice();
  for (const [i, v] of Object.entries(changes)) if (Number(i) < a.length) a[Number(i)] = v;
  return a;
};

export function installPatches(hooks: PatchHooks) {
  // ---- direct text reads ----
  install('CharacterData', 'data', 'get', (native, self) => originalOf(X(self)) ?? native());
  install('CharacterData', 'length', 'get', (native, self) => {
    const o = originalOf(X(self));
    return o !== undefined ? o.length : native();
  });
  install('Node', 'nodeValue', 'get', (native, self) => {
    const s = X(self);
    const o = isTextish(s) ? originalOf(s) : undefined;
    return o ?? native();
  });
  install('Node', 'textContent', 'get', (native, self) => {
    const s = X(self);
    if (isTextish(s)) return originalOf(s) ?? native();
    const v = native();
    if (!mayContain(v)) return v;
    return readWork(() => textContentOf(s));
  });
  install('Text', 'wholeText', 'get', (native, self) =>
    readVia(native, () => {
      const s = X(self);
      return [s.parentNode ?? s];
    }),
  );

  // ---- text edits with page offsets: do them on the original text ----
  for (const m of ['substringData', 'appendData', 'insertData', 'deleteData', 'replaceData']) {
    install('CharacterData', m, 'method', (native, self) => withOriginals([X(self)], () => native()));
  }
  install('Text', 'splitText', 'method', (native, self) => withOriginals([X(self)], () => native()));

  // ---- serialization and rendering-based reads ----
  for (const [iface, name, kind] of [
    ['Element', 'innerHTML', 'get'],
    ['Element', 'outerHTML', 'get'],
    ['Element', 'getHTML', 'method'],
    ['ShadowRoot', 'innerHTML', 'get'],
    ['ShadowRoot', 'getHTML', 'method'],
    ['HTMLElement', 'innerText', 'get'],
    ['HTMLElement', 'outerText', 'get'],
    ['HTMLAnchorElement', 'text', 'get'],
    ['HTMLTitleElement', 'text', 'get'],
    ['Document', 'title', 'get'],
  ] as const) {
    install(iface, name, kind, (native, self) =>
      readVia(native, () => {
        const s = X(self);
        // document.title only reads <title> elements (HTML or SVG): show originals just there,
        // not in the whole document (that walk made every title read cost a full DOM pass).
        if (s.nodeType === 9) {
          const titles = (s as Document).getElementsByTagName('title');
          return titles.length ? [...titles] : [s];
        }
        // outerHTML/outerText include the element itself.
        return [s];
      }),
    );
  }
  install('XMLSerializer', 'serializeToString', 'method', (native, _self, args) =>
    args[0] ? readVia(native, () => [X(args[0])]) : native(),
  );

  // ---- cloning and comparing ----
  install('Node', 'cloneNode', 'method', (native, self) =>
    nodeMayContain(self) ? withOriginals([X(self)], () => native()) : native(),
  );
  install('Document', 'importNode', 'method', (native, _self, args) =>
    nodeMayContain(args[0]) ? withOriginals([X(args[0])], () => native()) : native(),
  );
  install('Node', 'isEqualNode', 'method', (native, self, args) =>
    hasAny() ? withOriginals([X(self), args[0] ? X(args[0]) : null].filter(Boolean) as Node[], () => native()) : native(),
  );
  install('Node', 'normalize', 'method', (native, self) => withOriginals([X(self)], () => native()));

  // ---- ranges, selection, caret: offsets in original coordinates ----
  for (const m of ['setStart', 'setEnd', 'isPointInRange', 'comparePoint']) {
    install('Range', m, 'method', (native, self, args) => native(self, withArgs(args, { 1: offsetIn(args[0], args[1]) })));
  }
  const isLiveRange = (r: any) => typeof X(r).cloneContents === 'function';
  for (const [prop, container] of [
    ['startOffset', 'startContainer'],
    ['endOffset', 'endContainer'],
  ] as const) {
    const impl: Impl = (native, self) => (isLiveRange(self) ? offsetOut(X(self)[container], native()) : native());
    if (!install('Range', prop, 'get', impl)) install('AbstractRange', prop, 'get', impl);
  }
  install('Range', 'toString', 'method', (native, self) => readVia(native, () => [X(self).commonAncestorContainer]));
  for (const m of ['cloneContents', 'extractContents', 'deleteContents', 'surroundContents', 'insertNode']) {
    install('Range', m, 'method', (native, self) =>
      hasAny() ? withOriginals([X(self).commonAncestorContainer], () => native()) : native(),
    );
  }

  install('Selection', 'toString', 'method', (native, self) =>
    readVia(native, () => {
      const s = X(self) as Selection;
      const roots: Node[] = [];
      for (let i = 0; i < s.rangeCount; i++) roots.push(s.getRangeAt(i).commonAncestorContainer);
      return roots;
    }),
  );
  install('Selection', 'anchorOffset', 'get', (native, self) => offsetOut(X(self).anchorNode, native()));
  install('Selection', 'focusOffset', 'get', (native, self) => offsetOut(X(self).focusNode, native()));
  for (const m of ['collapse', 'setPosition', 'extend']) {
    install('Selection', m, 'method', (native, self, args) => native(self, withArgs(args, { 1: offsetIn(args[0], args[1]) })));
  }
  install('Selection', 'setBaseAndExtent', 'method', (native, self, args) =>
    native(self, withArgs(args, { 1: offsetIn(args[0], args[1]), 3: offsetIn(args[2], args[3]) })),
  );
  install('CaretPosition', 'offset', 'get', (native, self) => offsetOut(X(self).offsetNode, native()));

  // ---- XPath (text() / contains() would otherwise see replaced text) ----
  installXPath();

  // ---- window.find("Alice") ----
  install('Window', 'find', 'method', (native) => (hasAny() ? withOriginals([document], () => native()) : native()), false);

  // ---- MutationObserver: our writes are invisible, oldValue shows originals ----
  installMutationObserver();
  install('MutationRecord', 'oldValue', 'get', (native, self) => {
    const v = native();
    if (typeof v !== 'string' || !hasAny()) return v;
    const r = X(self) as MutationRecord;
    if (r.type !== 'characterData' || !isTextish(r.target)) return v;
    return oldValueOriginal(X(r.target) as Text, v) ?? v;
  });

  // ---- notifications for the replacer ----
  install('Element', 'attachShadow', 'method', (native) => {
    const root = native();
    try {
      hooks.onShadowRoot(X(root));
    } catch (e) {
      debug(e);
    }
    return root;
  });
  install('Document', 'designMode', 'set', (native) => {
    const r = native();
    hooks.onDesignModeChange();
    return r;
  });

  installFontFaceHiding();

  // ---- last: make every proxy (and toString itself) look native ----
  install(
    'Function',
    'toString',
    'method',
    (native, self) => {
      const d = disguised.get(waive(self));
      return d !== undefined ? d : native();
    },
    false,
  );
}

function installMutationObserver() {
  const MO = P.MutationObserver;
  if (typeof MO !== 'function') return;
  const handler = new P.Object();
  handler.construct = exp((target: any, args: any, newTarget: any) => constructObserver(target, fromPageArray(args), newTarget));
  const proxy = new P.Proxy(MO, handler);
  disguise(proxy, MO);
  const ctorDesc = Object.getOwnPropertyDescriptor(MO.prototype, 'constructor');
  if (ctorDesc) Object.defineProperty(MO.prototype, 'constructor', { ...ctorDesc, value: proxy });
  const winDesc = Object.getOwnPropertyDescriptor(P, 'MutationObserver');
  if (winDesc) Object.defineProperty(P, 'MutationObserver', { ...winDesc, value: proxy });

  install('MutationObserver', 'observe', 'method', (native, self) => {
    const r = native();
    afterObserve(self);
    return r;
  });
  install('MutationObserver', 'disconnect', 'method', (native, self) => {
    const r = native();
    afterDisconnect(self);
    return r;
  });
  install('MutationObserver', 'takeRecords', 'method', (native, self) => takeRecords(self, () => native()));
}

function installXPath() {
  const ITERATOR_TYPES = new Set([4, 5]); // UNORDERED/ORDERED_NODE_ITERATOR_TYPE
  const SNAPSHOT = 7; // ORDERED_NODE_SNAPSHOT_TYPE
  const snapshots = new WeakMap<object, { nodes: Node[]; i: number }>();

  // Our temporary revert/reapply would invalidate an iterator result, so for iterators we
  // evaluate a snapshot with originals shown and serve iterateNext() from it.
  const evaluate =
    (typeIdx: number): Impl =>
    (native, _self, args) => {
      if (!hasAny()) return native();
      const result = withOriginals([document], () => native());
      const type = X(result)?.resultType;
      if (!ITERATOR_TYPES.has(type)) return result;
      const snapArgs = withArgs(args, { [typeIdx]: SNAPSHOT, [typeIdx + 1]: null });
      while (snapArgs.length <= typeIdx) snapArgs.push(undefined);
      snapArgs[typeIdx] = SNAPSHOT;
      const snap = X(withOriginals([document], () => native(undefined, snapArgs))) as XPathResult;
      const nodes: Node[] = [];
      for (let i = 0; i < snap.snapshotLength; i++) nodes.push(snap.snapshotItem(i)!);
      snapshots.set(waive(result), { nodes, i: 0 });
      return result;
    };
  install('Document', 'evaluate', 'method', evaluate(3), false);
  install('XPathEvaluator', 'evaluate', 'method', evaluate(3), false);
  install('XPathExpression', 'evaluate', 'method', evaluate(1), false);
  install(
    'XPathResult',
    'iterateNext',
    'method',
    (native, self) => {
      const s = snapshots.get(waive(self));
      if (!s) return native();
      return s.i < s.nodes.length ? s.nodes[s.i++] : null;
    },
    false,
  );
  install('XPathResult', 'invalidIteratorState', 'get', (native, self) => (snapshots.has(waive(self)) ? false : native()), false);
}

/**
 * Font mode injects @font-face rules; their FontFace objects would show up in
 * document.fonts. Hide them (events are filtered in index.ts).
 */
function installFontFaceHiding() {
  const ours = (f: any) => {
    try {
      return f != null && isOurFace(X(f));
    } catch {
      return false;
    }
  };
  const visible = (self: any): any[] => {
    const out: any[] = [];
    (X(self) as FontFaceSet).forEach((f) => {
      if (!ours(f)) out.push(f);
    });
    return out;
  };
  const anyOurs = (self: any) => {
    let found = false;
    (X(self) as FontFaceSet).forEach((f) => {
      if (ours(f)) found = true;
    });
    return found;
  };

  install('FontFaceSet', 'size', 'get', (native, self) => (anyOurs(self) ? visible(self).length : native()), false);
  install('FontFaceSet', 'has', 'method', (native, _self, args) => (ours(args[0]) ? false : native()), false);
  install('FontFaceSet', 'delete', 'method', (native, _self, args) => (ours(args[0]) ? false : native()), false);
  // clear() drops every FontFace added via add(), ours included: put ours back.
  install(
    'FontFaceSet',
    'clear',
    'method',
    (native, self) => {
      const r = native();
      const set = X(self) as FontFaceSet;
      if (set === document.fonts) for (const f of currentOurFaces()) set.add(f);
      return r;
    },
    false,
  );
  install(
    'FontFaceSet',
    'forEach',
    'method',
    (native, self, args) => {
      const cb = args[0];
      if (typeof cb !== 'function' || !anyOurs(self)) return native();
      for (const f of visible(self)) {
        try {
          Reflect.apply(cb, args[1], [f, f, self]);
        } catch (e) {
          throw new NativeThrow(e);
        }
      }
      return undefined;
    },
    false,
  );

  // values()/keys()/entries()/[Symbol.iterator] return native iterators (which in Firefox
  // have next() but are not themselves iterable). Keep them native: just let their
  // next() skip our faces.
  try {
    const iterProto = Object.getPrototypeOf(waive(P.document.fonts.values()));
    installOn(
      iterProto,
      'FontFaceSetIterator',
      'next',
      'method',
      (native) => {
        for (;;) {
          const r = native();
          const x = X(r);
          if (!x || x.done) return r;
          const v = x.value;
          const face = v && typeof v === 'object' && typeof v.length === 'number' ? v[0] : v; // entries() gives [face, face]
          if (!ours(face)) return r;
        }
      },
      false,
    );
  } catch (e) {
    debug('FontFaceSet iterator patch', e);
  }

  // event.fontfaces: a frozen array that is the same object on every read
  const filtered = new WeakMap<object, any>();
  install(
    'FontFaceSetLoadEvent',
    'fontfaces',
    'get',
    (native, self) => {
      const all = native();
      const list = fromPageArray(all);
      if (!list.some(ours)) return all;
      let cached = filtered.get(waive(self));
      if (!cached) {
        cached = P.Object.freeze(pageArray(list.filter((f) => !ours(f))));
        filtered.set(waive(self), cached);
      }
      return cached;
    },
    false,
  );
}
