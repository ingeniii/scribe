// Armazenamento local (IndexedDB). Tudo fica só neste telemóvel.
//  - media: áudios e fotografias da visita em curso (sobrevivem se a app fechar a meio)
//  - atas:  atas geradas (dados + PDF), para numeração e pendentes da visita seguinte
//  - kv:    definições, rascunho da visita, logótipo
const DB_NAME = 'ingeniii-atas';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('media')) db.createObjectStore('media', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('atas')) db.createObjectStore('atas', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then(r => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const wrap = req => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

export const db = {
  async put(store, value, key) {
    return tx(store, 'readwrite', s => wrap(key === undefined ? s.put(value) : s.put(value, key)));
  },
  async get(store, key) {
    const d = await open();
    return wrap(d.transaction(store).objectStore(store).get(key));
  },
  async all(store) {
    const d = await open();
    return wrap(d.transaction(store).objectStore(store).getAll());
  },
  async keys(store) {
    const d = await open();
    return wrap(d.transaction(store).objectStore(store).getAllKeys());
  },
  async del(store, key) {
    return tx(store, 'readwrite', s => wrap(s.delete(key)));
  },
  async clear(store) {
    return tx(store, 'readwrite', s => wrap(s.clear()));
  }
};

/** Pede ao browser para não apagar os dados quando há pouco espaço. */
export async function requestPersistence() {
  try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch { /* opcional */ }
}

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
