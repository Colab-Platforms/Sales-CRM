import { databaseKey } from "../lib/prisma.js";

// Small in-memory "ask the database once, reuse the answer for a while" cache. Keyed per database client
// (the app's shared client in production; every test transaction is its own client, so tests never share results).
export function ttlCache<T>(ttlMs: number, maxEntries = 50) {
  const stores = new WeakMap<object, Map<string, { at: number; value: Promise<T> }>>();
  return (db: object, key: string, load: () => Promise<T>, now: () => number = Date.now): Promise<T> => {
    const owner = databaseKey(db); // each side of the CRM keeps its own results
    const store = stores.get(owner) ?? new Map<string, { at: number; value: Promise<T> }>();
    stores.set(owner, store);
    const hit = store.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const value = load();
    store.delete(key);
    store.set(key, { at: now(), value });
    value.catch(() => store.delete(key)); // a failure is never remembered
    if (store.size > maxEntries) store.delete(store.keys().next().value!);
    return value;
  };
}
