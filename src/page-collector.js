/**
 * Runs inside the inspected page (isolated world) via chrome.scripting.executeScript.
 * It is serialized with Function.prototype.toString, so it must stay self-contained:
 * no imports and no references to anything outside its own body.
 *
 * Reads are non-destructive: databases that vanished are never re-created, and
 * every section reports either data or an error, never a silent empty result.
 * Returns the result as JSON text.
 *
 * @param {{idbRecordsPerStore: number, cacheEntriesPerCache: number,
 *          maxBinaryBytes: number, timeoutMs: number}} limits
 */
export async function collectPageStorage(limits) {
  const result = {
    origin: location.origin,
    title: document.title,
    isSecureContext: self.isSecureContext,
    localStorage: null,
    sessionStorage: null,
    indexedDB: null,
    cacheStorage: null,
    serviceWorkers: null,
    storageEstimate: null,
    errors: {},
  };

  const errorText = (e) => (e && e.message ? (e.name ? `${e.name}: ${e.message}` : e.message) : String(e));

  const withTimeout = (promise, label) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${limits.timeoutMs} ms`)), limits.timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };

  const request = (req) =>
    new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  const base64 = (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  // Structured-clone values (IndexedDB) -> JSON. Non-JSON types become { $type, ... }.
  const MAX_DEPTH = 64;
  const encode = (v, stack = []) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : { $type: 'Number', value: String(v) };
    if (typeof v === 'bigint') return { $type: 'BigInt', value: v.toString() };
    if (v === undefined) return { $type: 'undefined' };
    if (typeof v !== 'object') return { $type: typeof v, value: String(v) };
    if (stack.includes(v)) return { $type: 'Circular' };
    if (stack.length >= MAX_DEPTH) return { $type: 'MaxDepth' };

    const tag = Object.prototype.toString.call(v).slice(8, -1);
    if (tag === 'Date') return { $type: 'Date', value: Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString() };
    if (tag === 'RegExp') return { $type: 'RegExp', value: String(v) };
    if (tag === 'ArrayBuffer' || ArrayBuffer.isView(v)) {
      const bytes = tag === 'ArrayBuffer' ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      const out = { $type: tag, byteLength: bytes.byteLength, base64: base64(bytes.subarray(0, limits.maxBinaryBytes)) };
      if (bytes.byteLength > limits.maxBinaryBytes) out.truncated = true;
      return out;
    }
    if (tag === 'Blob' || tag === 'File') {
      const out = { $type: tag, size: v.size, mimeType: v.type, contentExported: false };
      if (tag === 'File') out.name = v.name;
      return out;
    }

    stack.push(v);
    try {
      if (tag === 'Map') return { $type: 'Map', entries: Array.from(v, ([k, x]) => [encode(k, stack), encode(x, stack)]) };
      if (tag === 'Set') return { $type: 'Set', values: Array.from(v, (x) => encode(x, stack)) };
      if (Array.isArray(v)) return v.map((x) => encode(x, stack));
      if (tag === 'Error') return { $type: 'Error', name: v.name, message: v.message };
      const out = {};
      for (const k of Object.keys(v)) out[k] = encode(v[k], stack);
      return out;
    } finally {
      stack.pop();
    }
  };

  const readWebStorage = (storage) => {
    const out = {};
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      out[key] = storage.getItem(key);
    }
    return out;
  };

  // Opens an existing database without upgrading it; never creates a missing one.
  const openExisting = (name) =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onupgradeneeded = (e) => {
        if (e.oldVersion === 0) req.transaction.abort();
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Database no longer exists'));
    });

  const readStore = async (tx, storeName) => {
    const store = tx.objectStore(storeName);
    const limit = limits.idbRecordsPerStore;
    const indexes = Array.from(store.indexNames, (name) => {
      const ix = store.index(name);
      return { name, keyPath: ix.keyPath, unique: ix.unique, multiEntry: ix.multiEntry };
    });
    // All requests are issued synchronously so the transaction stays active.
    const [count, keys, values] = await Promise.all([
      request(store.count()),
      request(store.getAllKeys(null, limit)),
      request(store.getAll(null, limit)),
    ]);
    return {
      name: storeName,
      keyPath: store.keyPath,
      autoIncrement: store.autoIncrement,
      indexes,
      count,
      truncated: count > keys.length,
      records: keys.map((key, i) => ({ key: encode(key), value: encode(values[i]) })),
    };
  };

  const readDatabase = async ({ name }) => {
    const db = await openExisting(name);
    try {
      const names = Array.from(db.objectStoreNames);
      if (!names.length) return { name, version: db.version, stores: [] };
      const tx = db.transaction(names, 'readonly');
      return { name, version: db.version, stores: await Promise.all(names.map((n) => readStore(tx, n))) };
    } finally {
      db.close();
    }
  };

  const readIndexedDB = async () => {
    if (!self.indexedDB) throw new Error('IndexedDB is unavailable in this context');
    if (!indexedDB.databases) throw new Error('IndexedDB enumeration is unsupported');
    const infos = await withTimeout(indexedDB.databases(), 'IndexedDB enumeration');
    const out = [];
    for (const info of infos) {
      try {
        out.push(await withTimeout(readDatabase(info), `Database "${info.name}"`));
      } catch (e) {
        out.push({ name: info.name, version: info.version, stores: [], error: errorText(e) });
      }
    }
    return out;
  };

  const readCacheStorage = async () => {
    if (!self.caches) throw new Error('Cache Storage is unavailable (requires a secure context)');
    const names = await caches.keys();
    return Promise.all(
      names.map(async (name) => {
        const requests = await (await caches.open(name)).keys();
        return {
          name,
          count: requests.length,
          truncated: requests.length > limits.cacheEntriesPerCache,
          entries: requests.slice(0, limits.cacheEntriesPerCache).map((r) => ({ method: r.method, url: r.url })),
        };
      }),
    );
  };

  const readServiceWorkers = async () => {
    if (!navigator.serviceWorker) throw new Error('Service workers are unavailable (requires a secure context)');
    const worker = (w) => (w ? { scriptURL: w.scriptURL, state: w.state } : null);
    const regs = await navigator.serviceWorker.getRegistrations();
    return regs.map((r) => ({
      scope: r.scope,
      updateViaCache: r.updateViaCache,
      active: worker(r.active),
      waiting: worker(r.waiting),
      installing: worker(r.installing),
    }));
  };

  const readEstimate = async () => {
    if (!navigator.storage?.estimate) throw new Error('StorageManager is unavailable');
    const { usage, quota } = await navigator.storage.estimate();
    return { usage, quota };
  };

  const section = async (key, read, timed = true) => {
    try {
      result[key] = await (timed ? withTimeout(Promise.resolve().then(read), key) : read());
    } catch (e) {
      result[key] = null;
      result.errors[key] = errorText(e);
    }
  };

  await Promise.all([
    section('localStorage', () => readWebStorage(localStorage)),
    section('sessionStorage', () => readWebStorage(sessionStorage)),
    section('indexedDB', readIndexedDB, false),
    section('cacheStorage', readCacheStorage),
    section('serviceWorkers', readServiceWorkers),
    section('storageEstimate', readEstimate),
  ]);

  // JSON text keeps the original key order across the extension message bridge.
  return JSON.stringify(result);
}
