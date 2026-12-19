// Controller storage: a small async key-value store. The PWA uses IndexedDB, which
// keeps non-extractable CryptoKeys as they are; tests use the in-memory store.
export class MemoryStore {
  constructor() { this.values = new Map(); }
  async get(key) { return structuredClone(this.values.get(key)); }
  async set(key, value) { this.values.set(key, value); }
  async delete(key) { this.values.delete(key); }
}

export class IndexedDbStore {
  constructor(name = 'dab-controller', indexedDB = globalThis.indexedDB) { this.name = name; this.indexedDB = indexedDB; }
  open() {
    this.db ??= new Promise((resolve, reject) => {
      const request = this.indexedDB.open(this.name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('kv');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return this.db;
  }
  async run(mode, action) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('kv', mode), request = action(transaction.objectStore('kv'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  }
  get(key) { return this.run('readonly', store => store.get(key)); }
  set(key, value) { return this.run('readwrite', store => store.put(value, key)); }
  delete(key) { return this.run('readwrite', store => store.delete(key)); }
}
