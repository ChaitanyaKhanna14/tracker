// Data layer: Supabase (cloud sync) or local demo mode (this device only).
const cfg = window.TRACKER_CONFIG || {};
export const isCloud = !!(cfg.SUPABASE_URL && cfg.SUPABASE_KEY && window.supabase);

const TASK_COLS = ['id','title','description','status','priority','tag','due_date','subtasks','time_spent','timer_started_at','time_log','completed_at','created_at','updated_at'];
const NOTE_COLS = ['id','title','body','tags','task_id','attachments','recall_level','recall_due','created_at','updated_at'];

let sb = null;
let user = null;

export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() :
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  }));

const pick = (obj, cols) => { const o = {}; for (const c of cols) if (obj[c] !== undefined) o[c] = obj[c]; return o; };

// ---------- small localStorage helpers ----------
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
};
export { ls };

// ---------- IndexedDB for media blobs (demo mode) ----------
let dbp = null;
function idb() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open('tracker-media', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('blobs');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function idbDo(mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction('blobs', mode);
    const req = fn(tx.objectStore('blobs'));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = () => rej(tx.error);
  });
}

// ---------- Auth ----------
export async function init() {
  if (!isCloud) {
    user = { id: 'local', email: 'Demo mode' };
    return user;
  }
  sb = window.supabase.createClient(cfg.SUPABASE_URL.trim(), cfg.SUPABASE_KEY.trim(), {
    auth: { persistSession: true, autoRefreshToken: true },
  });
  const { data } = await sb.auth.getSession();
  user = data.session ? data.session.user : null;
  return user;
}
export const currentUser = () => user;

export async function signIn(email, password) {
  const { data, error } = await sb.auth.signInWithPassword({ email: email.trim(), password });
  if (error) throw error;
  user = data.user;
  return user;
}
export async function signOut() {
  if (sb) await sb.auth.signOut();
  user = null;
}

// ---------- Load ----------
const cacheKey = () => 'cache:' + (user ? user.id : 'none');

export async function loadAll() {
  if (!isCloud) {
    return {
      tasks: ls.get('local:tasks', []),
      notes: ls.get('local:notes', []),
      settings: ls.get('local:settings', {}),
      offline: false,
    };
  }
  try {
    const [t, n, s] = await Promise.all([
      sb.from('tasks').select('*').order('created_at', { ascending: false }),
      sb.from('notes').select('*').order('updated_at', { ascending: false }),
      sb.from('settings').select('*').maybeSingle(),
    ]);
    const err = t.error || n.error || s.error;
    if (err) throw err;
    const out = { tasks: t.data || [], notes: n.data || [], settings: (s.data && s.data.data) || {} };
    ls.set(cacheKey(), out);
    return { ...out, offline: false };
  } catch (e) {
    const cached = ls.get(cacheKey(), null);
    if (cached) return { ...cached, offline: true };
    throw e;
  }
}

// ---------- Writes (serialised per row so autosaves never overlap) ----------
const chains = new Map();
function serial(key, fn) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  chains.set(key, next);
  next.finally(() => { if (chains.get(key) === next) chains.delete(key); });
  return next;
}

function localUpsert(table, row) {
  const k = 'local:' + table;
  const rows = ls.get(k, []);
  const i = rows.findIndex(r => r.id === row.id);
  if (i >= 0) rows[i] = { ...rows[i], ...row }; else rows.unshift(row);
  ls.set(k, rows);
}
function localDelete(table, id) {
  const k = 'local:' + table;
  ls.set(k, ls.get(k, []).filter(r => r.id !== id));
}

function updateCache(table, row, del) {
  if (!isCloud) return;
  const c = ls.get(cacheKey(), null);
  if (!c) return;
  const list = c[table] || [];
  const i = list.findIndex(r => r.id === (del ? row : row.id));
  if (del) { if (i >= 0) list.splice(i, 1); }
  else if (i >= 0) list[i] = row; else list.unshift(row);
  c[table] = list;
  ls.set(cacheKey(), c);
}

async function upsert(table, cols, row) {
  const data = pick(row, cols);
  data.updated_at = new Date().toISOString();
  return serial(table + row.id, async () => {
    if (!isCloud) { localUpsert(table, data); return; }
    const { error } = await sb.from(table).upsert(data);
    if (error) throw error;
    updateCache(table, row);
  });
}
async function remove(table, id) {
  return serial(table + id, async () => {
    if (!isCloud) { localDelete(table, id); return; }
    const { error } = await sb.from(table).delete().eq('id', id);
    if (error) throw error;
    updateCache(table, id, true);
  });
}

export const saveTask = t => upsert('tasks', TASK_COLS, t);
export const deleteTask = id => remove('tasks', id);
export const saveNote = n => upsert('notes', NOTE_COLS, n);
export const deleteNote = id => remove('notes', id);

export async function saveSettings(data) {
  return serial('settings', async () => {
    if (!isCloud) { ls.set('local:settings', data); return; }
    const { error } = await sb.from('settings').upsert({ user_id: user.id, data, updated_at: new Date().toISOString() });
    if (error) throw error;
  });
}

// ---------- Media ----------
const urlCache = new Map(); // path -> {url, exp}

export async function uploadMedia(blob, ext) {
  const path = `${user.id}/${uuid()}.${ext}`;
  if (!isCloud) {
    await idbDo('readwrite', s => s.put(blob, path));
    return path;
  }
  const { error } = await sb.storage.from('media').upload(path, blob, {
    contentType: blob.type || 'application/octet-stream', upsert: false,
  });
  if (error) throw error;
  return path;
}

export async function mediaUrl(path) {
  const hit = urlCache.get(path);
  if (hit && hit.exp > Date.now()) return hit.url;
  let url;
  if (!isCloud) {
    const blob = await idbDo('readonly', s => s.get(path));
    if (!blob) return '';
    url = URL.createObjectURL(blob);
    urlCache.set(path, { url, exp: Infinity });
    return url;
  }
  const { data, error } = await sb.storage.from('media').createSignedUrl(path, 60 * 60 * 6);
  if (error) throw error;
  url = data.signedUrl;
  urlCache.set(path, { url, exp: Date.now() + 1000 * 60 * 60 * 5 });
  return url;
}

export async function getMediaBlob(path) {
  if (!isCloud) return idbDo('readonly', s => s.get(path));
  const { data, error } = await sb.storage.from('media').download(path);
  if (error) throw error;
  return data;
}

export async function deleteMedia(paths) {
  if (!paths || !paths.length) return;
  paths.forEach(p => urlCache.delete(p));
  if (!isCloud) {
    await idbDo('readwrite', s => { paths.forEach(p => s.delete(p)); });
    return;
  }
  await sb.storage.from('media').remove(paths);
}

// Re-home a media path to the current user (used when restoring a backup).
export const ownPath = name => `${user.id}/${name.split('/').pop()}`;
export async function putMediaAt(path, blob) {
  if (!isCloud) { await idbDo('readwrite', s => s.put(blob, path)); return; }
  const { error } = await sb.storage.from('media').upload(path, blob, {
    contentType: blob.type || 'application/octet-stream', upsert: true,
  });
  if (error) throw error;
}
