export const DB_NAME = 'lcw-private-workspace-v1';
export function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('stories', { keyPath: 'id' });
      const messages = db.createObjectStore('messages', { keyPath: ['generation', 'stamp', 'rank'] });
      messages.createIndex('generation', 'generation');
      db.createObjectStore('sources', { keyPath: 'id' });
      db.createObjectStore('reports', { keyPath: 'id' });
      db.createObjectStore('settings', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
}
export function transaction(db, stores, mode, work) {
  return new Promise((resolve, reject) => {
    // Staging rows are unpublished and rebuildable; relax fsync only for that store.
    // The story/source publication transaction retains default durability.
    let tx;
    try { tx = stores.length === 1 && stores[0] === 'messages' && mode === 'readwrite' ? db.transaction(stores, mode, { durability: 'relaxed' }) : db.transaction(stores, mode); }
    catch (error) { if (error instanceof TypeError) tx = db.transaction(stores, mode); else { reject(error); return; } }
    let value;
    tx.oncomplete = () => resolve(value); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('TRANSACTION_ABORTED'));
    const setResult = x => { value = x; };
    try { work(tx, setResult); } catch (error) { tx.abort(); reject(error); }
  });
}
export const get = (db, store, key) => transaction(db, [store], 'readonly', (tx, set) => { const r = tx.objectStore(store).get(key); r.onsuccess = () => set(r.result); });
export const all = (db, store) => transaction(db, [store], 'readonly', (tx, set) => { const r = tx.objectStore(store).getAll(); r.onsuccess = () => set(r.result); });
export const put = (db, store, value) => transaction(db, [store], 'readwrite', tx => tx.objectStore(store).put(value));
export const writeRows = (db, rows) => transaction(db, ['messages'], 'readwrite', tx => { for (const row of rows) tx.objectStore('messages').put(row); });
export async function* readRows(db, generation, { from = '', to = '\uffff', after: initialAfter = null } = {}) {
  let after = initialAfter;
  while (true) {
    const rows = await transaction(db, ['messages'], 'readonly', (tx, set) => {
      const range = IDBKeyRange.bound(after || [generation, from, -1], [generation, to, 1e15], !!after, false);
      const rows = []; let weight = 0;
      const r = tx.objectStore('messages').openCursor(range);
      r.onsuccess = () => {
        const cursor = r.result;
        if (!cursor) { set(rows); return; }
        rows.push(cursor.value); weight += cursor.value.content.length * 2 + 512;
        if (rows.length >= 2000 || weight >= 2 * 1024 * 1024) { set(rows); return; }
        cursor.continue();
      };
    });
    if (!rows.length) return;
    for (const row of rows) yield row;
    const last = rows.at(-1); after = [generation, last.stamp, last.rank];
  }
}
export const deleteGeneration = (db, generation) => transaction(db, ['messages'], 'readwrite', tx => {
  const r = tx.objectStore('messages').index('generation').openCursor(IDBKeyRange.only(generation));
  r.onsuccess = () => { const cursor = r.result; if (cursor) { cursor.delete(); cursor.continue(); } };
});
