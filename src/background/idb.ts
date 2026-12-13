/** Minimal IndexedDB key-value cache with simple size-based eviction. */
type Store = 'raw' | 'patched';
const LIMIT: Record<Store, number> = { raw: 80, patched: 80 };

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('name-replacer-fonts', 1);
    req.onupgradeneeded = () => {
      for (const s of ['raw', 'patched']) req.result.createObjectStore(s).createIndex('time', 'time');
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

export async function idbGet<T>(store: Store, key: string): Promise<T | undefined> {
  const tx = (await db()).transaction(store, 'readonly');
  const v = await wrap(tx.objectStore(store).get(key));
  return v ? (v.value as T) : undefined;
}

export async function idbPut(store: Store, key: string, value: unknown): Promise<void> {
  const tx = (await db()).transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  await wrap(os.put({ value, time: Date.now() }, key));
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
