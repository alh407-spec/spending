'use strict';
/* The records, kept in this phone's own database (IndexedDB). Nothing here uses the network. */
const phoneStore = (() => {
  let opening = null, docs = null, tell = [];
  const merge = (a, b) => { const o = { ...a }; for (const k in b) o[k] = b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && o[k] ? merge(o[k], b[k]) : b[k]; return o; };
  const openDb = () => opening ??= new Promise((yes, no) => {
    const r = indexedDB.open('my-spending', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('ledger');
    r.onsuccess = () => { r.result.onclose = r.result.onversionchange = () => { r.result.close(); opening = null; }; yes(r.result); };
    r.onerror = () => no(r.error);
  });
  const once = async (mode, work) => {
    const d = await openDb();
    return new Promise((yes, no) => { const t = d.transaction('ledger', mode), out = work(t.objectStore('ledger')); t.oncomplete = () => yes(out?.result); t.onabort = t.onerror = () => no(t.error); });
  };
  /* iOS can drop the database connection while the app is in the background, so reopen and try once more. */
  const run = async (mode, work) => {
    try { return await once(mode, work); } catch (e) {
      if (e?.name === 'QuotaExceededError') throw { code: 'quota_exceeded' };
      opening = null; try { return await once(mode, work); } catch { throw { code: 'storage' }; }
    }
  };
  const load = async () => { let keys, vals; await run('readonly', s => { keys = s.getAllKeys(); vals = s.getAll(); }); docs = Object.fromEntries(keys.result.map((k, i) => [k, vals.result[i]])); };
  const snap = () => ({ metadata: { fromCache: false }, docs: Object.entries(docs).map(([id, v]) => ({ id, data: () => v })) });
  const put = async (id, v) => { await run('readwrite', s => s.put(v, id)); docs = { ...docs, [id]: v }; tell.forEach(f => f(snap())); };
  return {
    doc(path) {
      const id = path.split('/')[1];
      return { set: v => put(id, v), update: v => put(id, merge(docs[id] || {}, v)), async delete() { await run('readwrite', s => s.delete(id)); const { [id]: _, ...rest } = docs; docs = rest; tell.forEach(f => f(snap())); } };
    },
    collection: () => ({ onSnapshot(next, error) { load().then(() => { tell.push(next); next(snap()); }, error); } })
  };
})();
