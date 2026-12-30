/// <reference lib="dom" />
import { Storage } from "nsh";

type Change = (raw: string | null) => string | null | undefined;
export type Backend = Pick<typeof Storage, "keys" | "getItem" | "removeItem" | "setItem">;

// NSH caches browser storage and receives other tabs' changes asynchronously.
// Read the backing value inside the lock, before a pending storage event can arrive.
const prefix = "nsh:dev.switchhosts.nsh:";
function browserUpdate(key: string, change: Change) {
  const raw = localStorage.getItem(prefix + key);
  const value = change(raw);
  if (value === undefined || value === raw) return;
  if (value === null) localStorage.removeItem(prefix + key);
  else localStorage.setItem(prefix + key, value);
}

// Web Locks are unavailable on plain HTTP LAN origins. Read-write transactions
// on one object store also serialize across tabs, including on those origins.
let database: Promise<IDBDatabase> | undefined;
async function locked(change: () => void) {
  if (navigator.locks) return navigator.locks.request(prefix + "drafts", change);
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(prefix + "drafts", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("locks");
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        database = undefined;
      };
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  }).catch((error) => {
    database = undefined;
    throw error;
  });
  const db = await database;
  await new Promise<void>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction("locks", "readwrite");
    } catch (error) {
      database = undefined;
      throw error;
    }
    tx.onabort = () => reject(tx.error);
    tx.oncomplete = () => resolve();
    tx.objectStore("locks").get("drafts").onsuccess = () => {
      try {
        change();
      } catch (e) {
        reject(e);
      }
    };
  });
}

const queues = new WeakMap<Backend, Promise<void>>();
export function createSharedStorage(storage: Backend = Storage) {
  const web = storage === Storage && "localStorage" in globalThis;
  const queued = () => queues.get(storage) ?? Promise.resolve();
  function exclusive(browser: () => void, native: () => Promise<void>) {
    const result = queued().then(() => (web ? locked(browser) : native()));
    queues.set(
      storage,
      result.catch(() => {}),
    );
    return result;
  }
  function update(key: string, change: Change) {
    return exclusive(
      () => browserUpdate(key, change),
      async () => {
        const raw = await storage.getItem(key);
        const value = change(raw);
        if (value === undefined || raw === value) return;
        if (value === null) await storage.removeItem(key);
        else await storage.setItem(key, value);
      },
    );
  }
  // The key list is only a hint. A competing tab may have migrated and edited it already.
  function moveIfMissing(from: string, to: string) {
    return exclusive(
      () => {
        const raw = localStorage.getItem(prefix + from);
        if (raw === null || localStorage.getItem(prefix + to) !== null) return;
        localStorage.setItem(prefix + to, raw);
        if (localStorage.getItem(prefix + from) === raw) localStorage.removeItem(prefix + from);
      },
      async () => {
        const raw = await storage.getItem(from);
        if (raw == null || (await storage.getItem(to)) != null) return;
        if ((await storage.getItem(from)) !== raw) return;
        await storage.setItem(to, raw);
        if ((await storage.getItem(from)) === raw) await storage.removeItem(from);
      },
    );
  }
  async function get(key: string) {
    await queued();
    return web ? localStorage.getItem(prefix + key) : storage.getItem(key);
  }
  async function keys() {
    await queued();
    return web
      ? Object.keys(localStorage)
          .filter((k) => k.startsWith(prefix))
          .map((k) => k.slice(prefix.length))
      : storage.keys();
  }
  return { update, get, keys, moveIfMissing, queued };
}
