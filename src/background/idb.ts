/**
 * Minimal IndexedDB key-value cache with simple size-based eviction. Every entry remembers
 * which sites used it, so the cache can be cleared per site.
 */
type Store = 'raw' | 'patched';
const LIMIT: Record<Store, number> = { raw: 80, patched: 80 };
/** Most sites remembered per entry (a font shared by many sites keeps the latest ones). */
const MAX_HOSTS = 50;

interface Record_ {
  value: unknown;
  time: number;
  hosts: string[];
}

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('name-replacer-fonts', 2);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const s of ['raw', 'patched']) {
        // Version 1 entries don't know their sites; it's only a cache, so start over.
        if (d.objectStoreNames.contains(s)) d.deleteObjectStore(s);
        const os = d.createObjectStore(s);
        os.createIndex('time', 'time');
        os.createIndex('hosts', 'hosts', { multiEntry: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const withHost = (hosts: string[] | undefined, host: string | undefined) =>
  host ? [...(hosts ?? []).filter((h) => h !== host), host].slice(-MAX_HOSTS) : (hosts ?? []);

export async function idbGet<T>(store: Store, key: string): Promise<T | undefined> {
  const tx = (await db()).transaction(store, 'readonly');
  const v = (await wrap(tx.objectStore(store).get(key))) as Record_ | undefined;
  return v ? (v.value as T) : undefined;
}

export async function idbPut(store: Store, key: string, value: unknown, host?: string): Promise<void> {
  const tx = (await db()).transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  const old = (await wrap(os.get(key))) as Record_ | undefined;
  await wrap(os.put({ value, time: Date.now(), hosts: withHost(old?.hosts, host) } satisfies Record_, key));
  const count = await wrap(os.count());
  let excess = count - LIMIT[store];
  if (excess <= 0) return;
  // Evict the oldest entries (walks keys only, never loads the fonts).
  await new Promise<void>((resolve, reject) => {
    const req = os.index('time').openKeyCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c || excess-- <= 0) return resolve();
      os.delete(c.primaryKey);
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

/** Notes that `host` used an existing entry (no-op if it isn't stored). */
export async function idbAddHost(store: Store, key: string, host: string): Promise<void> {
  const tx = (await db()).transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  const rec = (await wrap(os.get(key))) as Record_ | undefined;
  if (!rec || rec.hosts.includes(host)) return;
  await wrap(os.put({ ...rec, hosts: withHost(rec.hosts, host) }, key));
}

/** Is `host` the site `site` or one of its subdomains? */
export const onSite = (host: string, site: string) => host === site || host.endsWith('.' + site);

/** Keys of the entries that `site` (or its subdomains) used. Walks the hosts index only. */
export async function idbKeysForSite(store: Store, site: string): Promise<string[]> {
  const tx = (await db()).transaction(store, 'readonly');
  const keys = new Set<string>();
  await new Promise<void>((resolve, reject) => {
    const req = tx.objectStore(store).index('hosts').openKeyCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return resolve();
      if (onSite(String(c.key), site)) keys.add(String(c.primaryKey));
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return [...keys];
}

export async function idbDelete(store: Store, keys: string[]): Promise<void> {
  if (!keys.length) return;
  const tx = (await db()).transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  await Promise.all(keys.map((k) => wrap(os.delete(k))));
}

/** Test builds only: closes the database so the next access opens (and upgrades) it again. */
export async function closeForTest(): Promise<void> {
  if (dbp) (await dbp.catch(() => null))?.close();
  dbp = null;
}
