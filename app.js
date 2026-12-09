import * as store from './store.js';
import * as media from './media.js';
import {
  STATUSES, PRIORITIES, DEFAULT_TAGS, RECALL_DAYS, statusOf, prioOf, esc, icon, todayStr, addDays, dayDiff,
  shortDate, longToday, dueInfo, relTime, fmtDur, clock, mmss, debounce, autogrow, beep,
} from './util.js';

const VERSION = '1.0.0';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// ============================================================
// State
// ============================================================
const S = {
  tasks: [], notes: [], settings: {},
  view: 'today',
  filters: { status: 'all', tag: '', priority: '', q: '' },
  noteFilter: { tag: '', q: '' },
  showDone: false,
  offline: false,
  lastSync: 0,
  sheet: null,          // { kind: 'task'|'note', id }
  recall: null,         // { queue: [ids], idx, reveal }
  pending: new Map(),   // failed saves to retry: key -> fn
};
const tags = () => (S.settings.tags && S.settings.tags.length ? S.settings.tags : DEFAULT_TAGS);
const taskById = id => S.tasks.find(t => t.id === id);
const noteById = id => S.notes.find(n => n.id === id);

// ============================================================
// Toast
// ============================================================
let toastTimer;
function toast(msg, action, onAction, ms = 3200) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}`;
  if (action) el.querySelector('button').onclick = () => { el.classList.remove('show'); onAction(); };
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), action ? 5000 : ms);
}

// In-app confirm dialog (works everywhere, matches the design)
function ask(message, okLabel = 'Delete', danger = true) {
  return new Promise(resolve => {
    const wrap = document.createElement('div');
    wrap.className = 'ask';
    wrap.innerHTML = `<div class="ask-box card" role="alertdialog" aria-modal="true">
      <div class="ask-msg">${esc(message)}</div>
      <div class="ask-actions"><button class="btn" data-ask="no">Cancel</button><button class="btn ${danger ? 'danger-solid' : 'primary'}" data-ask="yes">${esc(okLabel)}</button></div>
    </div>`;
    const done = v => { wrap.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    const onKey = e => { if (e.key === 'Escape') { e.stopImmediatePropagation(); done(false); } if (e.key === 'Enter') { e.preventDefault(); done(true); } };
    wrap.addEventListener('click', e => {
      e.stopPropagation();
      const b = e.target.closest('[data-ask]');
      if (b) done(b.dataset.ask === 'yes'); else if (e.target === wrap) done(false);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    wrap.querySelector('[data-ask="yes"]').focus();
  });
}

// ============================================================
// Saving (with retry when offline)
// ============================================================
function setSaveState(txt) { const el = $('.sheet .save-state'); if (el) el.textContent = txt; }

async function persist(kind, id) {
  const key = kind + ':' + id;
  const run = async () => {
    if (kind === 'task') { const t = taskById(id); if (t) await store.saveTask(t); }
    else if (kind === 'note') { const n = noteById(id); if (n) await store.saveNote(n); }
    else if (kind === 'settings') await store.saveSettings(S.settings);
  };
  setSaveState('Saving…');
  try {
    await run();
    S.pending.delete(key);
    setSaveState('Saved');
  } catch (e) {
    console.warn('Save failed', e);
    S.pending.set(key, run);
    setSaveState('Not saved yet · offline');
    toast("Couldn't save. It will retry when you're back online.");
  }
}
async function flushPending() {
  for (const [key, run] of [...S.pending]) {
    try { await run(); S.pending.delete(key); } catch { return false; }
  }
  return true;
}
window.addEventListener('online', async () => { if (await flushPending()) { toast('Back online. Changes saved.'); refresh(true); } });

// ============================================================
// Tasks: logic
// ============================================================
const isDone = t => t.status === 'done';
const isRunning = t => !!t.timer_started_at;
const elapsed = t => (t.time_spent || 0) + (t.timer_started_at ? Math.max(0, (Date.now() - new Date(t.timer_started_at)) / 1000) : 0);
const todaysTime = t => ((t.time_log || {})[todayStr()] || 0) +
  (t.timer_started_at ? Math.max(0, (Date.now() - Math.max(new Date(t.timer_started_at), new Date(todayStr() + 'T00:00:00'))) / 1000) : 0);

function sortTasks(list) {
  return [...list].sort((a, b) =>
    (isRunning(b) - isRunning(a)) ||
    (prioOf(a.priority).rank - prioOf(b.priority).rank) ||
    ((a.due_date || '9999') < (b.due_date || '9999') ? -1 : (a.due_date || '9999') > (b.due_date || '9999') ? 1 : 0) ||
    (new Date(b.created_at) - new Date(a.created_at)));
}

function newTask(fields) {
  const now = new Date().toISOString();
  return {
    id: store.uuid(), title: '', description: '', status: 'todo', priority: 'normal', tag: null, due_date: null,
    subtasks: [], time_spent: 0, timer_started_at: null, time_log: {}, completed_at: null, created_at: now, updated_at: now,
    ...fields,
  };
}

function stopTimerLocal(t) {
  if (!t.timer_started_at) return;
  const start = new Date(t.timer_started_at);
  const secs = Math.max(0, Math.round((Date.now() - start) / 1000));
  t.time_spent = (t.time_spent || 0) + secs;
  // Log the time against the day(s) it was spent
  const log = { ...(t.time_log || {}) };
  let cursor = start.getTime();
  const end = Date.now();
  while (cursor < end) {
    const d = new Date(cursor);
    const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    const chunkEnd = Math.min(end, nextMidnight);
    const key = todayStr(d);
    log[key] = (log[key] || 0) + Math.round((chunkEnd - cursor) / 1000);
    cursor = chunkEnd;
  }
  t.time_log = log;
  t.timer_started_at = null;
}

async function toggleTimer(id) {
  const t = taskById(id);
  if (!t) return;
  if (isRunning(t)) {
    stopTimerLocal(t);
    if (focusState() && focusState().taskId === id) endFocus(false);
    await persist('task', id);
  } else {
    for (const o of S.tasks.filter(x => x.id !== id && isRunning(x))) { stopTimerLocal(o); persist('task', o.id); }
    t.timer_started_at = new Date().toISOString();
    if (t.status === 'todo' || t.status === 'done') { t.status = 'progress'; t.completed_at = null; }
    await persist('task', id);
  }
  rerender();
}

async function setDone(id, done) {
  const t = taskById(id);
  if (!t) return;
  const prev = { status: t.status, completed_at: t.completed_at };
  if (done) {
    stopTimerLocal(t);
    if (focusState() && focusState().taskId === id) endFocus(false);
    t.status = 'done'; t.completed_at = new Date().toISOString();
  } else {
    t.status = t.time_spent > 0 ? 'progress' : 'todo'; t.completed_at = null;
  }
  rerender();
  await persist('task', id);
  if (done) toast('Task done', 'Undo', async () => { Object.assign(t, prev); rerender(); await persist('task', id); });
}

async function addQuickTask(form) {
  const title = form.querySelector('[name=title]').value.trim();
  if (!title) { form.querySelector('[name=title]').focus(); return; }
  const t = newTask({
    title,
    priority: form.querySelector('[name=priority]').value || 'normal',
    tag: form.querySelector('[name=tag]').value || null,
    due_date: form.querySelector('[name=due]').value || null,
  });
  S.tasks.unshift(t);
  form.querySelector('[name=title]').value = '';
  rerender(true);
  await persist('task', t.id);
}

async function removeTask(id) {
  const t = taskById(id);
  if (!t || !(await ask(`Delete "${t.title}"? This can't be undone.`))) return;
  S.tasks = S.tasks.filter(x => x.id !== id);
  S.notes.forEach(n => { if (n.task_id === id) n.task_id = null; });
  closeSheet();
  rerender();
  try { await store.deleteTask(id); toast('Task deleted'); }
  catch { toast("Couldn't delete. Check your connection."); refresh(true); }
}

// ============================================================
// Rendering: shared pieces
// ============================================================
function taskRow(t) {
  const due = dueInfo(t.due_date, isDone(t));
  const subs = t.subtasks || [];
  const subDone = subs.filter(s => s.done).length;
  const noteCount = S.notes.filter(n => n.task_id === t.id).length;
  const running = isRunning(t);
  const st = statusOf(t.status);
  return `<div class="task ${isDone(t) ? 'done' : ''} ${running ? 'running' : ''}" data-open-task="${t.id}">
    <button class="check" data-action="toggle-done" data-id="${t.id}" aria-label="${isDone(t) ? 'Mark not done' : 'Mark done'}">${icon('check', 'i-sm')}</button>
    <div class="body">
      <div class="t"><span class="pdot p-${esc(t.priority)}" title="${esc(prioOf(t.priority).label)} priority"></span><span>${esc(t.title)}</span></div>
      <div class="meta">
        <span class="pill st-${esc(t.status)}">${esc(st.short)}</span>
        ${t.tag ? `<span>#${esc(t.tag)}</span>` : ''}
        ${due ? `<span class="due ${due.cls}">${esc(due.label)}</span>` : ''}
        ${subs.length ? `<span>${icon('check', 'i-sm')} ${subDone}/${subs.length}</span>` : ''}
        ${noteCount ? `<span>${icon('notes', 'i-sm')} ${noteCount}</span>` : ''}
        ${running || t.time_spent ? `<span class="time time-m" data-clock="${t.id}" data-fmt="${running ? 'clock' : 'dur'}">${icon('clock', 'i-sm')} ${running ? clock(elapsed(t)) : fmtDur(t.time_spent)}</span>` : ''}
      </div>
    </div>
    <span class="time" data-clock="${t.id}" data-fmt="${running ? 'clock' : 'dur'}">${running ? clock(elapsed(t)) : (t.time_spent ? fmtDur(t.time_spent) : '')}</span>
    ${isDone(t) ? '' : `<button class="play" data-action="timer" data-id="${t.id}" aria-label="${running ? 'Pause timer' : 'Start timer'}">${icon(running ? 'pause' : 'play', 'i-sm')}</button>`}
  </div>`;
}

function quickAdd(defaultDue = '') {
  return `<form class="card quickadd" data-form="quick-add" autocomplete="off">
    <div class="top">
      <input class="title" name="title" placeholder="Add a task and press Enter" aria-label="Task title" enterkeyhint="done">
      <button class="btn primary sm" type="submit">${icon('plus', 'i-sm')}Add</button>
    </div>
    <div class="opts">
      <select name="priority" aria-label="Priority">${PRIORITIES.map(p => `<option value="${p.id}" ${p.id === 'normal' ? 'selected' : ''}>${p.label} priority</option>`).join('')}</select>
      <select name="tag" aria-label="Tag"><option value="">No tag</option>${tags().map(g => `<option value="${esc(g)}">#${esc(g)}</option>`).join('')}</select>
      <input type="date" name="due" value="${esc(defaultDue)}" aria-label="Due date">
    </div>
  </form>`;
}

function section(title, list, opts = {}) {
  if (!list.length && !opts.always) return '';
  return `<div class="section" ${opts.id ? `id="${opts.id}"` : ''}>
    <div class="section-head">${opts.toggle ? `<button data-action="${opts.toggle}">${icon(opts.open ? 'down' : 'right', 'i-sm')}${esc(title)} · ${list.length}</button>` : `${esc(title)} · ${list.length}`}</div>
    ${opts.toggle && !opts.open ? '' : `<div class="list">${list.map(taskRow).join('')}</div>`}
  </div>`;
}

function offlineBadge() {
  return S.offline ? `<span class="offline-dot">${icon('alert', 'i-sm')} Offline · showing saved copy</span>` : '';
}

// ============================================================
// Views
// ============================================================
function viewToday() {
  const today = todayStr();
  const open = S.tasks.filter(t => !isDone(t));
  const running = S.tasks.find(isRunning);
  const overdue = sortTasks(open.filter(t => t.due_date && t.due_date < today));
  const dueToday = sortTasks(open.filter(t => t.due_date === today));
  const shown = new Set([...overdue, ...dueToday].map(t => t.id));
  const inProgress = sortTasks(open.filter(t => !shown.has(t.id) && (t.status === 'progress' || isRunning(t))));
  inProgress.forEach(t => shown.add(t.id));
  const urgent = sortTasks(open.filter(t => !shown.has(t.id) && (t.priority === 'urgent' || t.priority === 'high')));
  const doneToday = S.tasks.filter(t => isDone(t) && t.completed_at && todayStr(new Date(t.completed_at)) === today);
  const focused = S.tasks.reduce((s, t) => s + todaysTime(t), 0);
  const left = overdue.length + dueToday.length + inProgress.length;
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  const hero = running ? `
    <div class="hero">
      <div class="label">Running now</div>
      <div class="title">${esc(running.title)}</div>
      <div class="row">
        <div class="clock" data-clock="${running.id}" data-fmt="clock">${clock(elapsed(running))}</div>
        <div class="row" style="gap:8px">
          <button class="btn sm" data-action="timer" data-id="${running.id}">${icon('pause', 'i-sm')}Pause</button>
          <button class="btn sm" data-action="focus" data-id="${running.id}">${icon('target', 'i-sm')}Focus ${S.settings.focusMinutes || 25}m</button>
          <button class="btn sm" data-open-task="${running.id}">Open</button>
        </div>
      </div>
      <div class="stats"><span><b>${left}</b>left today</span><span><b>${doneToday.length}</b>done today</span><span><b data-focused>${fmtDur(focused)}</b>focused today</span></div>
    </div>` : `
    <div class="hero">
      <div class="label">${esc(longToday())}</div>
      <div class="title">${greet}. ${left ? `You have ${left} task${left === 1 ? '' : 's'} on deck.` : 'Nothing urgent on deck.'}</div>
      <div class="stats" style="margin-top:4px"><span><b>${left}</b>left today</span><span><b>${doneToday.length}</b>done today</span><span><b data-focused>${fmtDur(focused)}</b>focused today</span></div>
    </div>`;

  const nothing = !overdue.length && !dueToday.length && !inProgress.length && !urgent.length;
  return `
    <div class="view-head"><h1>Today</h1><span class="sub">${esc(longToday())}</span><div class="right">${offlineBadge()}</div></div>
    ${overdue.length ? `<div class="banner">${icon('alert')}<span>${overdue.length} task${overdue.length === 1 ? ' is' : 's are'} overdue</span><button class="btn sm" data-action="scroll-overdue">View</button></div>` : ''}
    ${hero}
    ${quickAdd(today)}
    ${section('Overdue', overdue, { id: 'sec-overdue' })}
    ${section('Due today', dueToday)}
    ${section('In progress', inProgress)}
    ${section('Urgent and high priority', urgent)}
    ${nothing ? `<div class="empty"><h3>Your day is clear</h3><div>Add a task above, or pick something from your full list.</div><button class="btn" data-nav="tasks">Open all tasks</button></div>` : ''}
    ${doneToday.length ? section('Done today', doneToday, { toggle: 'toggle-done-section', open: S.showDone }) : ''}`;
}

function viewTasks() {
  const f = S.filters;
  const q = f.q.trim().toLowerCase();
  let list = S.tasks.filter(t =>
    (!f.tag || t.tag === f.tag) && (!f.priority || t.priority === f.priority) &&
    (!q || (t.title + ' ' + (t.description || '') + ' ' + (t.tag || '')).toLowerCase().includes(q)));
  const counts = Object.fromEntries(STATUSES.map(s => [s.id, list.filter(t => t.status === s.id).length]));
  const openCount = list.filter(t => !isDone(t)).length;

  let body;
  if (f.status === 'all') {
    body = STATUSES.filter(s => s.id !== 'done').map(s => section(s.label, sortTasks(list.filter(t => t.status === s.id)))).join('') +
      section('Done', [...list.filter(isDone)].sort((a, b) => new Date(b.completed_at || 0) - new Date(a.completed_at || 0)), { toggle: 'toggle-done-section', open: S.showDone });
  } else {
    const l = f.status === 'done'
      ? [...list.filter(isDone)].sort((a, b) => new Date(b.completed_at || 0) - new Date(a.completed_at || 0))
      : sortTasks(list.filter(t => t.status === f.status));
    body = l.length ? `<div class="list">${l.map(taskRow).join('')}</div>` : '';
  }
  const empty = !S.tasks.length
    ? `<div class="empty"><h3>Start your list</h3><div>Type your first task in the box above and press Enter.</div></div>`
    : (!body.trim() ? `<div class="empty"><h3>No matching tasks</h3><div>Try another filter.</div><button class="btn" data-action="clear-filters">Clear filters</button></div>` : '');

  return `
    <div class="view-head"><h1>Tasks</h1><span class="sub">${openCount} open</span><div class="right">${offlineBadge()}</div></div>
    ${quickAdd()}
    <div class="filters">
      <div class="chips scroll">
        <button class="chip ${f.status === 'all' ? 'on' : ''}" data-action="filter-status" data-v="all">All</button>
        ${STATUSES.map(s => `<button class="chip ${f.status === s.id ? 'on' : ''}" data-action="filter-status" data-v="${s.id}">${esc(s.short)} <span class="x">${counts[s.id]}</span></button>`).join('')}
      </div>
      <div class="row2">
        <div class="search">${icon('search', 'i-sm')}<input class="input" data-filter="q" placeholder="Search tasks" value="${esc(f.q)}" aria-label="Search tasks"></div>
        <select class="input" data-filter="tag" aria-label="Filter by tag"><option value="">All tags</option>${tags().map(g => `<option value="${esc(g)}" ${f.tag === g ? 'selected' : ''}>#${esc(g)}</option>`).join('')}</select>
        <select class="input" data-filter="priority" aria-label="Filter by priority"><option value="">Any priority</option>${PRIORITIES.map(p => `<option value="${p.id}" ${f.priority === p.id ? 'selected' : ''}>${p.label}</option>`).join('')}</select>
      </div>
    </div>
    ${body}${empty}`;
}

function noteTags() {
  const set = new Set(tags());
  S.notes.forEach(n => (n.tags || []).forEach(g => set.add(g)));
  return [...set];
}

function viewNotes() {
  const f = S.noteFilter;
  const q = f.q.trim().toLowerCase();
  const list = S.notes
    .filter(n => (!f.tag || (n.tags || []).includes(f.tag)) &&
      (!q || ((n.title || '') + ' ' + (n.body || '') + ' ' + (n.tags || []).join(' ')).toLowerCase().includes(q)))
    .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
  const used = noteTags().filter(g => S.notes.some(n => (n.tags || []).includes(g)));

  const cards = list.map(n => {
    const imgs = (n.attachments || []).filter(a => a.type === 'image');
    const auds = (n.attachments || []).filter(a => a.type === 'audio');
    const task = n.task_id ? taskById(n.task_id) : null;
    return `<div class="card note-card" data-open-note="${n.id}">
      ${imgs[0] ? `<img class="thumb" data-media="${esc(imgs[0].path)}" alt="">` : ''}
      <h3>${esc(n.title || 'Untitled note')}</h3>
      ${n.body ? `<div class="ex">${esc(n.body.slice(0, 400))}</div>` : ''}
      <div class="foot">
        ${imgs.length ? `<span>${icon('image', 'i-sm')} ${imgs.length}</span>` : ''}
        ${auds.length ? `<span>${icon('mic', 'i-sm')} ${auds.length}</span>` : ''}
        ${task ? `<span>${icon('link', 'i-sm')} ${esc(task.title.length > 22 ? task.title.slice(0, 22) + '…' : task.title)}</span>` : ''}
        ${(n.tags || []).slice(0, 2).map(g => `<span class="tagtxt">#${esc(g)}</span>`).join('')}
        <span class="when">${esc(relTime(n.updated_at))}</span>
      </div>
    </div>`;
  }).join('');

  return `
    <div class="view-head"><h1>Notes</h1><span class="sub">${S.notes.length} saved</span>
      <div class="right">${offlineBadge()}<button class="btn primary sm" data-action="new-note">${icon('plus', 'i-sm')}New note</button></div></div>
    <div class="filters">
      <div class="row2"><div class="search">${icon('search', 'i-sm')}<input class="input" data-nfilter="q" placeholder="Search notes" value="${esc(f.q)}" aria-label="Search notes"></div></div>
      ${used.length ? `<div class="chips scroll"><button class="chip ${!f.tag ? 'on' : ''}" data-action="note-tag" data-v="">All</button>${used.map(g => `<button class="chip ${f.tag === g ? 'on' : ''}" data-action="note-tag" data-v="${esc(g)}">#${esc(g)}</button>`).join('')}</div>` : ''}
    </div>
    ${list.length ? `<div class="notes-grid">${cards}</div>` :
      S.notes.length ? `<div class="empty"><h3>No matching notes</h3><button class="btn" data-action="clear-note-filters">Clear search</button></div>` :
      `<div class="empty"><h3>Capture what you learn</h3><div>Write it down, snap a photo of the whiteboard, or record a quick voice note.</div><button class="btn primary" data-action="new-note">${icon('plus', 'i-sm')}New note</button></div>`}`;
}

// ---------- Recall ----------
const recallDue = () => {
  const today = todayStr();
  return S.notes.filter(n => (n.title || n.body) &&
    (n.recall_due ? n.recall_due <= today : todayStr(new Date(n.created_at)) < today));
};

function startRecall(random) {
  let ids;
  if (random) ids = [...S.notes].filter(n => n.title || n.body).sort(() => Math.random() - 0.5).slice(0, 10).map(n => n.id);
  else ids = recallDue().sort((a, b) => (a.recall_due || '') < (b.recall_due || '') ? -1 : 1).slice(0, 20).map(n => n.id);
  S.recall = { queue: ids, idx: 0, reveal: false };
}

function viewRecall() {
  if (!S.recall) startRecall(false);
  const r = S.recall;
  const head = `<div class="view-head"><h1>Recall</h1><span class="sub">Revisit what you've learned</span><div class="right">${offlineBadge()}</div></div>`;
  if (!S.notes.length) return head + `<div class="empty"><h3>Nothing to recall yet</h3><div>Notes you write show up here a day later, then again at growing intervals so they stick.</div><button class="btn" data-nav="notes">Write a note</button></div>`;
  if (r.idx >= r.queue.length) {
    return head + `<div class="empty"><h3>${r.queue.length ? 'Session complete' : "You're all caught up"}</h3>
      <div>${r.queue.length ? `You reviewed ${r.queue.length} note${r.queue.length === 1 ? '' : 's'}.` : 'No notes are due today.'} Next ones come back automatically.</div>
      <button class="btn" data-action="recall-random">${icon('refresh', 'i-sm')}Review random notes anyway</button></div>`;
  }
  const n = noteById(r.queue[r.idx]);
  if (!n) { r.idx++; return viewRecall(); }
  const firstLine = (n.body || '').split('\n').find(l => l.trim()) || '';
  const question = n.title || firstLine.slice(0, 120);
  const imgs = (n.attachments || []).filter(a => a.type === 'image');
  return head + `
    <div class="progress"><div style="width:${Math.round(r.idx / r.queue.length * 100)}%"></div></div>
    <div class="small muted" style="margin-bottom:10px">${r.idx + 1} of ${r.queue.length}${n.recall_level ? ` · reviewed ${n.recall_level} time${n.recall_level === 1 ? '' : 's'}` : ' · first review'}</div>
    <div class="card recall-card">
      <div class="chips">${(n.tags || []).map(g => `<span class="pill st-progress">#${esc(g)}</span>`).join('')}</div>
      <div class="q">${esc(question)}</div>
      <div class="muted small">Try to recall the key points before you reveal the note.</div>
      ${r.reveal ? `<div class="a">${esc(n.body || '(No text)')}</div>
        ${imgs.length ? `<div class="images">${imgs.map(a => `<div class="img-wrap"><img data-media="${esc(a.path)}" data-action="lightbox" alt=""></div>`).join('')}</div>` : ''}` : ''}
    </div>
    ${r.reveal ? `<div class="recall-actions">
        <button class="btn" data-action="recall-again">${icon('refresh', 'i-sm')}Review again</button>
        <button class="btn primary" data-action="recall-got">${icon('check', 'i-sm')}Got it</button>
      </div>
      <div style="text-align:center;margin-top:12px"><button class="btn ghost sm" data-open-note="${n.id}">Open note</button></div>`
      : `<div class="recall-actions"><button class="btn primary" data-action="recall-reveal">Show note</button></div>`}`;
}

async function recallAnswer(got) {
  const r = S.recall;
  const n = noteById(r.queue[r.idx]);
  if (n) {
    if (got) { n.recall_level = (n.recall_level || 0) + 1; n.recall_due = addDays(todayStr(), RECALL_DAYS[Math.min(n.recall_level - 1, RECALL_DAYS.length - 1)]); }
    else { n.recall_level = 0; n.recall_due = addDays(todayStr(), 1); }
    persist('note', n.id);
  }
  r.idx++; r.reveal = false;
  rerender();
}

// ---------- Settings ----------
function viewSettings() {
  const theme = (() => { try { return localStorage.getItem('theme') || 'dark'; } catch { return 'dark'; } })();
  const u = store.currentUser();
  const fm = S.settings.focusMinutes || 25;
  return `
    <div class="view-head"><h1>Settings</h1></div>
    ${store.isCloud ? '' : `<div class="banner">${icon('alert')}<span>Demo mode: data is saved on this device only. Follow the setup guide to sync across your laptop and phone.</span></div>`}
    <div class="card set-group">
      <div class="set-row"><div class="lbl"><div>Theme</div><div>Black is the default</div></div>
        <div class="seg">${[['dark', 'Black'], ['light', 'Light'], ['system', 'Match device']].map(([v, l]) => `<button class="${theme === v ? 'on' : ''}" data-action="theme" data-v="${v}">${l}</button>`).join('')}</div></div>
      <div class="set-row"><div class="lbl"><div>Focus session length</div><div>Used by the Focus button on a running task</div></div>
        <div class="seg">${[15, 25, 45, 60].map(m => `<button class="${fm === m ? 'on' : ''}" data-action="focus-len" data-v="${m}">${m}m</button>`).join('')}</div></div>
    </div>
    <div class="card set-group">
      <div class="set-row" style="display:block"><div class="lbl" style="margin-bottom:10px"><div>Tags</div><div>Used for tasks and notes. Removing a tag doesn't change existing tasks.</div></div>
        <div class="chips" style="margin-bottom:10px">${tags().map(g => `<span class="chip">#${esc(g)}<button class="btn ghost icon" style="padding:0" data-action="tag-remove" data-v="${esc(g)}" aria-label="Remove ${esc(g)}">${icon('x', 'i-sm')}</button></span>`).join('')}</div>
        <form class="row" data-form="tag-add"><input class="input" name="tag" placeholder="New tag, e.g. Board meeting" maxlength="30"><button class="btn sm" type="submit">Add</button></form>
      </div>
    </div>
    <div class="card set-group">
      <div class="set-row"><div class="lbl"><div>Back up everything</div><div>Downloads one .zip with all tasks, notes, images and voice notes. Do this monthly.</div></div>
        <button class="btn" data-action="export">${icon('download', 'i-sm')}Export</button></div>
      <div class="set-row"><div class="lbl"><div>Restore from backup</div><div>Adds the tasks and notes from a backup .zip. Existing items with the same ID are replaced.</div></div>
        <label class="btn">${icon('upload', 'i-sm')}Import<input type="file" accept=".zip,application/zip" data-action="import" class="sr"></label></div>
      ${store.isCloud ? `<div class="set-row"><div class="lbl"><div>Sync</div><div>${S.lastSync ? 'Last synced ' + esc(relTime(new Date(S.lastSync).toISOString())).toLowerCase() : 'Not synced yet'}</div></div>
        <button class="btn" data-action="sync">${icon('refresh', 'i-sm')}Sync now</button></div>` : ''}
    </div>
    <div class="card set-group">
      <div class="set-row"><div class="lbl"><div>Account</div><div>${esc(u ? u.email : '')}</div></div>
        ${store.isCloud ? `<button class="btn danger" data-action="sign-out">${icon('logout', 'i-sm')}Sign out</button>` : ''}</div>
      <div class="set-row"><div class="lbl"><div>Version</div><div>Tracker ${VERSION}</div></div></div>
    </div>`;
}

// ============================================================
// Render
// ============================================================
function updateCounts() {
  const today = todayStr();
  const set = (k, v) => $$(`[data-count="${k}"]`).forEach(el => { el.textContent = v || ''; });
  set('today', S.tasks.filter(t => !isDone(t) && t.due_date && t.due_date <= today).length);
  set('tasks', S.tasks.filter(t => !isDone(t)).length);
  set('notes', S.notes.length);
  set('recall', recallDue().length);
}

function render() {
  const views = { today: viewToday, tasks: viewTasks, notes: viewNotes, recall: viewRecall, settings: viewSettings };
  $('#view').innerHTML = (views[S.view] || viewToday)();
  $('#app').dataset.view = S.view;
  $$('[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === S.view && (b.classList.contains('nav-btn') || b.classList.contains('tab'))));
  updateCounts();
  hydrateMedia($('#view'));
}

// Re-render while keeping focus/scroll in inputs (used after edits)
function rerender(focusQuick) {
  const active = document.activeElement;
  const inView = active && $('#view').contains(active);
  const key = inView ? (active.dataset.filter ? `[data-filter="${active.dataset.filter}"]` : active.dataset.nfilter ? `[data-nfilter="${active.dataset.nfilter}"]` : active.name === 'title' ? '[data-form="quick-add"] [name=title]' : null) : null;
  const pos = key && active.selectionStart;
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
  if (focusQuick) { const el = $('[data-form="quick-add"] [name=title]'); if (el) el.focus(); }
  else if (key) { const el = $(key); if (el) { el.focus(); try { el.setSelectionRange(pos, pos); } catch {} } }
  if (S.sheet && S.sheet.kind === 'task') refreshTaskSheetLinks();
}

function go(view) {
  if (view === 'recall') S.recall = null;
  S.view = view;
  if (location.hash !== '#' + view) history.replaceState(history.state, '', '#' + view);
  render();
  window.scrollTo(0, 0);
}

async function hydrateMedia(root) {
  for (const el of $$('[data-media]', root)) {
    if (el.dataset.loaded) continue;
    el.dataset.loaded = '1';
    try { const url = await store.mediaUrl(el.dataset.media); if (url) el.src = url; }
    catch (e) { console.warn('media', e); }
  }
}

// ============================================================
// Ticker: live timers
// ============================================================
setInterval(() => {
  for (const el of $$('[data-clock]')) {
    const t = taskById(el.dataset.clock);
    if (!t) continue;
    if (el.dataset.fmt !== 'clock') continue;
    if (el.classList.contains('time-m')) { const last = el.lastChild; if (last && last.nodeType === 3) last.textContent = ' ' + clock(elapsed(t)); }
    else el.textContent = clock(elapsed(t));
  }
  const f = $('[data-focused]');
  if (f && S.tasks.some(isRunning)) $$('[data-focused]').forEach(x => { x.textContent = fmtDur(S.tasks.reduce((s, t) => s + todaysTime(t), 0)); });
  tickFocus();
}, 1000);

// ============================================================
// Sheets (task detail, note editor)
// ============================================================
let sheetHistory = false;
function openSheet(html, kind, id) {
  closeSheet(true);
  S.sheet = { kind, id };
  const root = $('#sheet-root');
  root.innerHTML = `<div class="overlay" data-action="close-sheet"></div><div class="sheet" role="dialog" aria-modal="true">${html}</div>`;
  requestAnimationFrame(() => { $('.overlay', root).classList.add('show'); $('.sheet', root).classList.add('show'); });
  if (!sheetHistory) { history.pushState({ sheet: 1 }, ''); sheetHistory = true; }
  $$('textarea', root).forEach(autogrow);
  document.body.style.overflow = 'hidden';
}

function closeSheet(replacing) {
  const root = $('#sheet-root');
  if (!S.sheet) return;
  const { kind, id } = S.sheet;
  if (kind === 'note') finishNote(id);
  if (kind === 'task') taskSave.flush();
  stopActiveCapture();
  S.sheet = null;
  if (!replacing) {
    const sh = $('.sheet', root), ov = $('.overlay', root);
    if (sh) sh.classList.remove('show');
    if (ov) ov.classList.remove('show');
    setTimeout(() => { if (!S.sheet) root.innerHTML = ''; }, 220);
    document.body.style.overflow = '';
    if (sheetHistory) { sheetHistory = false; history.back(); }
    rerender();
  }
}
window.addEventListener('popstate', () => {
  if (S.sheet && sheetHistory) { sheetHistory = false; closeSheet(); }
});

// ---------- Task sheet ----------
const taskSave = debounce(id => { persist('task', id); rerender(); }, 600);

function taskSheetHTML(t) {
  const running = isRunning(t);
  const linked = S.notes.filter(n => n.task_id === t.id);
  return `
    <div class="sheet-head">
      <button class="btn ghost icon" data-action="close-sheet" aria-label="Close">${icon('back')}</button>
      <span class="save-state"></span>
      <button class="btn ghost icon" data-action="delete-task" data-id="${t.id}" aria-label="Delete task">${icon('trash')}</button>
    </div>
    <div class="sheet-body">
      <textarea class="title-input" rows="1" data-tf="title" placeholder="Task title" aria-label="Task title">${esc(t.title)}</textarea>
      <label class="field">Status</label>
      <div class="seg" data-seg="status">${STATUSES.map(s => `<button class="${t.status === s.id ? 'on' : ''}" data-action="task-status" data-v="${s.id}"><span class="pill st-${s.id}" style="padding:0;background:none"><span class="dot"></span></span>${esc(s.label)}</button>`).join('')}</div>
      <label class="field">Priority</label>
      <div class="seg" data-seg="priority">${PRIORITIES.map(p => `<button class="${t.priority === p.id ? 'on' : ''}" data-action="task-priority" data-v="${p.id}"><span class="pdot p-${p.id}"></span>${p.label}</button>`).join('')}</div>
      <div class="grid2">
        <div><label class="field">Tag</label>
          <select class="input" data-tf="tag"><option value="">No tag</option>${[...new Set([...tags(), ...(t.tag ? [t.tag] : [])])].map(g => `<option value="${esc(g)}" ${t.tag === g ? 'selected' : ''}>#${esc(g)}</option>`).join('')}</select></div>
        <div><label class="field">Due date</label><input class="input" type="date" data-tf="due_date" value="${esc(t.due_date || '')}"></div>
      </div>
      <div class="timer-box ${running ? 'running' : ''}" id="timer-box">
        <div><div class="small" style="opacity:.75">${running ? 'Timer running' : 'Time logged'}</div>
          <div class="clock" data-clock="${t.id}" data-fmt="clock">${clock(elapsed(t))}</div></div>
        <div class="actions">
          <button class="btn sm ${running ? '' : 'primary'}" data-action="timer" data-id="${t.id}">${icon(running ? 'pause' : 'play', 'i-sm')}${running ? 'Pause' : 'Start'}</button>
          ${!isDone(t) ? `<button class="btn sm" data-action="focus" data-id="${t.id}">${icon('target', 'i-sm')}Focus</button>` : ''}
          <button class="btn sm" data-action="time-adjust" data-v="900" data-id="${t.id}">+15m</button>
          <button class="btn sm" data-action="time-adjust" data-v="-900" data-id="${t.id}">−15m</button>
        </div>
      </div>
      <label class="field">Description</label>
      <textarea class="input" data-tf="description" rows="3" placeholder="Context, links, who's involved…">${esc(t.description || '')}</textarea>
      <label class="field">Checklist</label>
      <div id="subtasks">${subtasksHTML(t)}</div>
      <form class="row" data-form="subtask-add" style="margin-top:6px"><input class="input" name="txt" placeholder="Add a step and press Enter" enterkeyhint="done"><button class="btn sm" type="submit">Add</button></form>
      <label class="field">Notes for this task</label>
      <div class="linked" id="linked-notes">${linkedNotesHTML(linked)}</div>
      <button class="btn sm" style="margin-top:8px" data-action="new-linked-note" data-id="${t.id}">${icon('plus', 'i-sm')}New note for this task</button>
      <div class="small muted" style="margin-top:22px">Created ${esc(shortDate(todayStr(new Date(t.created_at))))}${t.completed_at ? ` · Completed ${esc(shortDate(todayStr(new Date(t.completed_at))))}` : ''}</div>
    </div>`;
}
const subtasksHTML = t => (t.subtasks || []).map((s, i) => `
  <div class="subtask ${s.done ? 'done' : ''}">
    <input type="checkbox" ${s.done ? 'checked' : ''} data-action="subtask-toggle" data-i="${i}" aria-label="Done">
    <input class="txt" value="${esc(s.text)}" data-sub="${i}" aria-label="Checklist item">
    <button class="del" data-action="subtask-del" data-i="${i}" aria-label="Remove">${icon('x', 'i-sm')}</button>
  </div>`).join('');
const linkedNotesHTML = linked => linked.length
  ? linked.map(n => `<button data-open-note="${n.id}">${icon('notes', 'i-sm')}<span>${esc(n.title || 'Untitled note')}</span></button>`).join('')
  : '<div class="small muted">No notes linked yet.</div>';

function openTask(id) {
  const t = taskById(id);
  if (!t) return;
  openSheet(taskSheetHTML(t), 'task', id);
}
function refreshTaskSheet() {
  if (!S.sheet || S.sheet.kind !== 'task') return;
  const t = taskById(S.sheet.id);
  if (!t) return;
  const box = $('#timer-box');
  if (box) {
    const tmp = document.createElement('div');
    tmp.innerHTML = taskSheetHTML(t);
    box.replaceWith($('#timer-box', tmp));
  }
  $$('[data-seg="status"] button').forEach(b => b.classList.toggle('on', b.dataset.v === t.status));
  $$('[data-seg="priority"] button').forEach(b => b.classList.toggle('on', b.dataset.v === t.priority));
}
function refreshTaskSheetLinks() {
  if (!S.sheet || S.sheet.kind !== 'task') return;
  refreshTaskSheet();
  const el = $('#linked-notes');
  if (el) el.innerHTML = linkedNotesHTML(S.notes.filter(n => n.task_id === S.sheet.id));
}

// ---------- Note sheet ----------
const noteSave = debounce(id => { persist('note', id); }, 700);
let capture = null; // active recording or dictation

function noteSheetHTML(n) {
  const openTasks = S.tasks.filter(t => !isDone(t) || t.id === n.task_id);
  return `
    <div class="sheet-head">
      <button class="btn ghost icon" data-action="close-sheet" aria-label="Close">${icon('back')}</button>
      <span class="save-state">${n._new ? 'New note' : 'Edited ' + esc(relTime(n.updated_at)).toLowerCase()}</span>
      <button class="btn ghost icon" data-action="delete-note" data-id="${n.id}" aria-label="Delete note">${icon('trash')}</button>
    </div>
    <div class="sheet-body" id="note-body">
      <textarea class="title-input" rows="1" data-nf="title" placeholder="Title">${esc(n.title || '')}</textarea>
      <div class="tag-input" style="margin-top:10px" id="note-tags">${noteTagsHTML(n)}</div>
      <div class="row" style="margin-top:10px">
        ${icon('link', 'i-sm')}
        <select class="input" data-nf="task_id" style="padding:6px 30px 6px 10px;font-size:13px" aria-label="Linked task">
          <option value="">Not linked to a task</option>
          ${openTasks.map(t => `<option value="${t.id}" ${n.task_id === t.id ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}
        </select>
      </div>
      <div class="toolbar">
        <label class="btn sm">${icon('image', 'i-sm')}Image<input type="file" accept="image/*" multiple class="sr" data-action="add-image"></label>
        ${media.canRecord() ? `<button class="btn sm" data-action="record" id="rec-btn">${icon('mic', 'i-sm')}<span>Record</span></button>` : ''}
        ${media.canDictate() ? `<button class="btn sm" data-action="dictate" id="dict-btn">${icon('type', 'i-sm')}<span>Dictate</span></button>` : ''}
      </div>
      <div class="interim" id="interim"></div>
      <div id="uploading"></div>
      <textarea class="body-input" data-nf="body" placeholder="Write what you learned. Paste screenshots straight in.">${esc(n.body || '')}</textarea>
      <div id="attachments">${attachmentsHTML(n)}</div>
    </div>`;
}
const noteTagsHTML = n => `${(n.tags || []).map(g => `<span class="chip">#${esc(g)}<button class="btn ghost icon" style="padding:0" data-action="note-tag-remove" data-v="${esc(g)}" aria-label="Remove tag">${icon('x', 'i-sm')}</button></span>`).join('')}
  <input list="tag-options" placeholder="${(n.tags || []).length ? 'Add tag' : 'Add tags, e.g. Sales'}" data-action="note-tag-input" aria-label="Add tag" enterkeyhint="done">
  <datalist id="tag-options">${noteTags().filter(g => !(n.tags || []).includes(g)).map(g => `<option value="${esc(g)}">`).join('')}</datalist>`;

function attachmentsHTML(n) {
  const imgs = (n.attachments || []).filter(a => a.type === 'image');
  const auds = (n.attachments || []).filter(a => a.type === 'audio');
  return `${imgs.length ? `<div class="images">${imgs.map(a => `<div class="img-wrap"><img data-media="${esc(a.path)}" data-action="lightbox" alt="Note image"><button class="rm" data-action="remove-att" data-id="${esc(a.id)}" aria-label="Remove image">${icon('x', 'i-sm')}</button></div>`).join('')}</div>` : ''}
    ${auds.map(a => `<div class="audio">${icon('mic', 'i-sm')}<audio controls preload="metadata" data-media="${esc(a.path)}"></audio><span class="small muted">${mmss(a.duration || 0)}</span><button class="rm" data-action="remove-att" data-id="${esc(a.id)}" aria-label="Remove voice note">${icon('x', 'i-sm')}</button></div>`).join('')}`;
}

function newNote(fields = {}) {
  const now = new Date().toISOString();
  return { id: store.uuid(), title: '', body: '', tags: [], task_id: null, attachments: [], recall_level: 0, recall_due: null, created_at: now, updated_at: now, _new: true, ...fields };
}
function openNote(id) {
  const n = noteById(id);
  if (!n) return;
  openSheet(noteSheetHTML(n), 'note', id);
  hydrateMedia($('#sheet-root'));
  if (n._new) setTimeout(() => { const el = $('[data-nf="title"]'); if (el) el.focus(); }, 250);
}
function startNewNote(fields) {
  const n = newNote(fields);
  S.notes.unshift(n);
  openNote(n.id);
}
const noteEmpty = n => !n.title.trim() && !n.body.trim() && !(n.attachments || []).length && !(n.tags || []).length;
function touchNote(n) {
  if (n._new) delete n._new;
  n.updated_at = new Date().toISOString();
  noteSave(n.id);
}
function finishNote(id) {
  const n = noteById(id);
  if (!n) return;
  if (n._new && noteEmpty(n)) { S.notes = S.notes.filter(x => x.id !== id); noteSave.cancel(); return; }
  noteSave.flush(id);
}
function refreshAttachments(n) {
  const el = $('#attachments');
  if (el) { el.innerHTML = attachmentsHTML(n); hydrateMedia(el); }
}

async function addImages(files) {
  const n = S.sheet && S.sheet.kind === 'note' ? noteById(S.sheet.id) : null;
  if (!n || !files.length) return;
  const up = $('#uploading');
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    if (up) up.innerHTML = `<div class="uploading"><span class="spinner"></span>Uploading image…</div>`;
    try {
      const { blob, ext } = await media.compressImage(file);
      const path = await store.uploadMedia(blob, ext);
      n.attachments = [...(n.attachments || []), { id: store.uuid(), type: 'image', path, mime: blob.type, size: blob.size, created_at: new Date().toISOString() }];
      touchNote(n);
      refreshAttachments(n);
    } catch (e) {
      console.warn(e);
      toast("Couldn't upload that image. Check your connection.");
    }
  }
  if (up) up.innerHTML = '';
}

async function toggleRecord() {
  const btn = $('#rec-btn');
  if (capture && capture.kind === 'record') {
    const rec = capture; capture = null;
    clearInterval(rec.timer);
    btn.classList.remove('recording'); btn.querySelector('span').textContent = 'Record';
    const n = noteById(S.sheet && S.sheet.id);
    const up = $('#uploading');
    if (up) up.innerHTML = `<div class="uploading"><span class="spinner"></span>Saving voice note…</div>`;
    try {
      const { blob, ext, duration } = await rec.handle.stop();
      if (!n || blob.size < 500) { if (up) up.innerHTML = ''; return; }
      const path = await store.uploadMedia(blob, ext);
      n.attachments = [...(n.attachments || []), { id: store.uuid(), type: 'audio', path, mime: blob.type, size: blob.size, duration, created_at: new Date().toISOString() }];
      touchNote(n);
      refreshAttachments(n);
    } catch (e) { console.warn(e); toast("Couldn't save the voice note. Check your connection."); }
    if (up) up.innerHTML = '';
    return;
  }
  if (capture) stopActiveCapture();
  try {
    const handle = await media.startRecording();
    capture = { kind: 'record', handle };
    btn.classList.add('recording');
    const label = btn.querySelector('span');
    capture.timer = setInterval(() => {
      const s = (Date.now() - handle.started) / 1000;
      label.textContent = `Stop · ${mmss(s)}`;
      if (s >= 600) toggleRecord(); // 10-minute cap keeps files small
    }, 250);
    label.textContent = 'Stop · 0:00';
  } catch (e) {
    console.warn(e);
    toast('Microphone blocked. Allow mic access for this site in your browser settings.');
  }
}

function toggleDictate() {
  const btn = $('#dict-btn');
  if (capture && capture.kind === 'dictate') { stopActiveCapture(); return; }
  if (capture) stopActiveCapture();
  const n = noteById(S.sheet && S.sheet.id);
  const ta = $('[data-nf="body"]');
  if (!n || !ta) return;
  const interim = $('#interim');
  try {
    const handle = media.startDictation((finalText, interimText) => {
      if (finalText) {
        const sep = ta.value && !/\s$/.test(ta.value) ? ' ' : '';
        ta.value += sep + finalText.trim();
        n.body = ta.value; autogrow(ta); touchNote(n);
      }
      if (interim) interim.textContent = interimText;
    }, err => {
      if (err && err !== 'aborted') toast(err === 'not-allowed' ? 'Microphone blocked. Allow mic access for this site.' : 'Dictation stopped.');
      if (capture && capture.kind === 'dictate') capture = null;
      const b = $('#dict-btn'); if (b) { b.classList.remove('recording'); b.querySelector('span').textContent = 'Dictate'; }
      const i = $('#interim'); if (i) i.textContent = '';
    });
    capture = { kind: 'dictate', handle };
    btn.classList.add('recording'); btn.querySelector('span').textContent = 'Stop dictating';
    if (interim) interim.textContent = 'Listening…';
  } catch (e) { console.warn(e); toast("Dictation isn't available in this browser."); }
}

function stopActiveCapture() {
  if (!capture) return;
  const c = capture;
  if (c.kind === 'record') { toggleRecord(); return; }
  capture = null;
  c.handle.stop();
  const b = $('#dict-btn'); if (b) { b.classList.remove('recording'); b.querySelector('span').textContent = 'Dictate'; }
}

async function removeNote(id) {
  const n = noteById(id);
  if (!n) return;
  if (!n._new && !(await ask('Delete this note and its images and voice notes? This can\'t be undone.'))) return;
  const paths = (n.attachments || []).map(a => a.path);
  const wasNew = n._new;
  S.notes = S.notes.filter(x => x.id !== id);
  noteSave.cancel();
  S.sheet = null; // skip finishNote
  closeSheetQuiet();
  rerender();
  if (wasNew && !paths.length) return;
  try { if (!wasNew) await store.deleteNote(id); await store.deleteMedia(paths); toast('Note deleted'); }
  catch { toast("Couldn't delete. Check your connection."); refresh(true); }
}
function closeSheetQuiet() {
  const root = $('#sheet-root');
  stopActiveCapture();
  const sh = $('.sheet', root), ov = $('.overlay', root);
  if (sh) sh.classList.remove('show'); if (ov) ov.classList.remove('show');
  setTimeout(() => { if (!S.sheet) root.innerHTML = ''; }, 220);
  document.body.style.overflow = '';
  if (sheetHistory) { sheetHistory = false; history.back(); }
}

// ============================================================
// Focus mode
// ============================================================
const focusState = () => store.ls.get('focus', null);
function startFocus(id) {
  const t = taskById(id);
  if (!t) return;
  const cur = focusState();
  if (cur && !cur.done && cur.taskId === id && cur.endsAt > Date.now()) { closeSheet(); showFocus(); return; }
  if (!isRunning(t)) toggleTimer(id);
  const mins = S.settings.focusMinutes || 25;
  store.ls.set('focus', { taskId: id, endsAt: Date.now() + mins * 60000, done: false });
  if ('Notification' in window && Notification.permission === 'default') { try { Notification.requestPermission(); } catch {} }
  closeSheet();
  showFocus();
}
function showFocus() {
  const f = focusState();
  if (!f) return;
  let el = $('#focus');
  if (!el) { el = document.createElement('div'); el.id = 'focus'; el.className = 'focus'; document.body.appendChild(el); }
  const t = taskById(f.taskId);
  el.innerHTML = `
    <div class="label" id="focus-label">${f.done ? 'Focus session complete' : 'Focus session'}</div>
    <div class="clock" id="focus-clock">${f.done ? 'Done' : mmss((f.endsAt - Date.now()) / 1000)}</div>
    <div class="title">${esc(t ? t.title : '')}</div>
    <div class="row" style="gap:10px;margin-top:10px">
      ${f.done ? `<button class="btn" data-action="focus-close">Close</button><button class="btn" data-action="focus-again">Another round</button>`
        : `<button class="btn" data-action="focus-min">Minimise</button><button class="btn" data-action="focus-end">End session</button>`}
    </div>`;
  el.classList.remove('hidden');
}
function tickFocus() {
  const f = focusState();
  if (!f || f.done) return;
  const left = (f.endsAt - Date.now()) / 1000;
  const c = $('#focus-clock');
  if (c) c.textContent = mmss(left);
  if (left <= 0) {
    store.ls.set('focus', { ...f, done: true });
    const t = taskById(f.taskId);
    if (t && isRunning(t)) { stopTimerLocal(t); persist('task', t.id); }
    beep();
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    try { if ('Notification' in window && Notification.permission === 'granted') new Notification('Focus session complete', { body: t ? t.title : '', icon: 'icons/icon-192.png' }); } catch {}
    showFocus();
    rerender();
  }
}
function endFocus(stopTimer) {
  const f = focusState();
  store.ls.set('focus', null);
  const el = $('#focus'); if (el) el.remove();
  if (stopTimer && f) { const t = taskById(f.taskId); if (t && isRunning(t)) { stopTimerLocal(t); persist('task', t.id); } }
  rerender();
}

// ============================================================
// Backup: export / import
// ============================================================
function loadJSZip() {
  if (window.JSZip) return Promise.resolve(window.JSZip);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'js/vendor/jszip.min.js';
    s.onload = () => res(window.JSZip);
    s.onerror = () => rej(new Error('Could not load the zip library'));
    document.head.appendChild(s);
  });
}

async function exportAll(btn) {
  btn.disabled = true;
  const label = btn.innerHTML;
  btn.innerHTML = '<span class="spinner"></span>Preparing…';
  try {
    const JSZip = await loadJSZip();
    const zip = new JSZip();
    const clean = arr => arr.filter(x => !x._new).map(({ _new, ...x }) => x);
    zip.file('data.json', JSON.stringify({ app: 'tracker', version: VERSION, exported_at: new Date().toISOString(), tasks: S.tasks, notes: clean(S.notes), settings: S.settings }, null, 2));
    let missing = 0;
    for (const n of S.notes) for (const a of n.attachments || []) {
      try { const b = await store.getMediaBlob(a.path); if (b) zip.file('media/' + a.path, b); else missing++; } catch { missing++; }
    }
    const blob = await zip.generateAsync({ type: 'blob' });
    const name = `tracker-backup-${todayStr()}.zip`;
    const file = new File([blob], name, { type: 'application/zip' });
    if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); } catch { /* user closed share sheet */ }
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
    toast(missing ? `Backup ready. ${missing} file${missing === 1 ? '' : 's'} couldn't be included.` : 'Backup ready');
  } catch (e) { console.warn(e); toast("Couldn't create the backup. Try again."); }
  btn.disabled = false; btn.innerHTML = label;
}

async function importBackup(file) {
  if (!file) return;
  if (!(await ask('Restore this backup? Its tasks and notes will be added to your tracker.', 'Restore', false))) return;
  toast('Restoring backup…', null, null, 60000);
  try {
    const JSZip = await loadJSZip();
    const zip = await JSZip.loadAsync(file);
    const dataFile = zip.file('data.json');
    if (!dataFile) throw new Error('Not a tracker backup');
    const data = JSON.parse(await dataFile.async('string'));
    if (data.app !== 'tracker') throw new Error('Not a tracker backup');
    for (const n of data.notes || []) {
      for (const a of n.attachments || []) {
        const f = zip.file('media/' + a.path);
        const newPath = store.ownPath(a.path);
        if (f) { const blob = await f.async('blob'); await store.putMediaAt(newPath, new Blob([blob], { type: a.mime || '' })); }
        a.path = newPath;
      }
    }
    const taskIds = new Set();
    for (const t of data.tasks || []) {
      t.timer_started_at = null;
      await store.saveTask(t); taskIds.add(t.id);
      const i = S.tasks.findIndex(x => x.id === t.id); if (i >= 0) S.tasks[i] = t; else S.tasks.push(t);
    }
    for (const n of data.notes || []) {
      if (n.task_id && !taskIds.has(n.task_id) && !taskById(n.task_id)) n.task_id = null;
      await store.saveNote(n);
      const i = S.notes.findIndex(x => x.id === n.id); if (i >= 0) S.notes[i] = n; else S.notes.push(n);
    }
    if (data.settings && data.settings.tags) {
      S.settings.tags = [...new Set([...tags(), ...data.settings.tags])];
      await store.saveSettings(S.settings);
    }
    toast(`Restored ${(data.tasks || []).length} tasks and ${(data.notes || []).length} notes`);
    rerender();
  } catch (e) { console.warn(e); toast(e.message === 'Not a tracker backup' ? "That file isn't a Tracker backup." : "Couldn't restore. Check your connection and try again."); }
}

// ============================================================
// Theme
// ============================================================
function applyTheme(v) {
  try { localStorage.setItem('theme', v); } catch {}
  const t = v === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : v;
  document.documentElement.setAttribute('data-theme', t);
  const meta = $('meta[name=theme-color]'); if (meta) meta.content = t === 'light' ? '#f5f4ef' : '#0a0a0a';
}

// ============================================================
// Events
// ============================================================
document.addEventListener('click', async e => {
  const nav = e.target.closest('[data-nav]');
  if (nav && !e.target.closest('[data-action]')) {
    const v = nav.dataset.nav;
    if (S.sheet) { closeSheet(); setTimeout(() => go(v), 80); } else go(v);
    return;
  }

  const a = e.target.closest('[data-action]');
  if (a && a.tagName !== 'INPUT' && a.tagName !== 'LABEL') {
    const act = a.dataset.action, id = a.dataset.id, v = a.dataset.v;
    e.preventDefault();
    switch (act) {
      case 'toggle-done': { const t = taskById(id); if (t) setDone(id, !isDone(t)); return; }
      case 'timer': await toggleTimer(id); refreshTaskSheet(); return;
      case 'focus': startFocus(id); return;
      case 'focus-min': { const el = $('#focus'); if (el) el.remove(); return; }
      case 'focus-end': endFocus(true); return;
      case 'focus-close': endFocus(false); return;
      case 'focus-again': { const f = focusState(); endFocus(false); if (f) startFocus(f.taskId); return; }
      case 'scroll-overdue': { const s = $('#sec-overdue'); if (s) s.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
      case 'toggle-done-section': S.showDone = !S.showDone; rerender(); return;
      case 'filter-status': S.filters.status = v; rerender(); return;
      case 'clear-filters': S.filters = { status: 'all', tag: '', priority: '', q: '' }; rerender(); return;
      case 'note-tag': S.noteFilter.tag = v; rerender(); return;
      case 'clear-note-filters': S.noteFilter = { tag: '', q: '' }; rerender(); return;
      case 'new-task': case 'fab': {
        if (act === 'fab' && (S.view === 'notes' || S.view === 'recall')) { startNewNote(); return; }
        if (S.view !== 'today' && S.view !== 'tasks') go('tasks');
        window.scrollTo({ top: 0, behavior: 'smooth' });
        const el = $('[data-form="quick-add"] [name=title]'); if (el) el.focus();
        return;
      }
      case 'new-note': startNewNote(); return;
      case 'new-linked-note': startNewNote({ task_id: id }); return;
      case 'close-sheet': closeSheet(); return;
      case 'delete-task': removeTask(id); return;
      case 'delete-note': removeNote(id); return;
      case 'task-status': case 'task-priority': {
        const t = taskById(S.sheet && S.sheet.id); if (!t) return;
        if (act === 'task-status') {
          if (v === 'done' && !isDone(t)) { stopTimerLocal(t); t.completed_at = new Date().toISOString(); }
          if (v !== 'done') t.completed_at = null;
          t.status = v;
        } else t.priority = v;
        refreshTaskSheet(); taskSave.flush(t.id); return;
      }
      case 'time-adjust': {
        const t = taskById(id); if (!t) return;
        const delta = Number(v);
        const before = t.time_spent || 0;
        t.time_spent = Math.max(0, before + delta);
        const log = { ...(t.time_log || {}) }; const k = todayStr();
        log[k] = Math.max(0, (log[k] || 0) + (t.time_spent - before)); t.time_log = log;
        refreshTaskSheet(); taskSave.flush(t.id); return;
      }
      case 'subtask-del': {
        const t = taskById(S.sheet.id); t.subtasks = (t.subtasks || []).filter((_, i) => i !== Number(a.dataset.i));
        $('#subtasks').innerHTML = subtasksHTML(t); taskSave(t.id); return;
      }
      case 'remove-att': {
        const n = noteById(S.sheet.id); const att = (n.attachments || []).find(x => x.id === id);
        if (!att || !(await ask(att.type === 'image' ? 'Remove this image?' : 'Remove this voice note?', 'Remove'))) return;
        n.attachments = n.attachments.filter(x => x.id !== id);
        touchNote(n); refreshAttachments(n);
        store.deleteMedia([att.path]).catch(() => {});
        return;
      }
      case 'note-tag-remove': {
        const n = noteById(S.sheet.id); n.tags = (n.tags || []).filter(g => g !== v);
        $('#note-tags').innerHTML = noteTagsHTML(n); touchNote(n); return;
      }
      case 'record': toggleRecord(); return;
      case 'dictate': toggleDictate(); return;
      case 'lightbox': {
        if (!a.src) return;
        const lb = document.createElement('div'); lb.className = 'lightbox';
        lb.innerHTML = `<img alt=""><button class="btn" aria-label="Close">${icon('x')}</button>`;
        lb.querySelector('img').src = a.src;
        lb.onclick = () => lb.remove();
        document.body.appendChild(lb); return;
      }
      case 'recall-reveal': S.recall.reveal = true; rerender(); return;
      case 'recall-got': recallAnswer(true); return;
      case 'recall-again': recallAnswer(false); return;
      case 'recall-random': startRecall(true); rerender(); return;
      case 'theme': applyTheme(v); rerender(); return;
      case 'focus-len': S.settings.focusMinutes = Number(v); persist('settings'); rerender(); return;
      case 'tag-remove': S.settings.tags = tags().filter(g => g !== v); persist('settings'); rerender(); return;
      case 'export': exportAll(a); return;
      case 'sync': await refresh(true); toast(S.offline ? "You're offline" : 'Synced'); return;
      case 'sign-out': if (await ask('Sign out on this device?', 'Sign out', false)) { await store.signOut(); location.reload(); } return;
    }
  }

  const ot = e.target.closest('[data-open-task]');
  if (ot) { openTask(ot.dataset.openTask); return; }
  const on = e.target.closest('[data-open-note]');
  if (on) { openNote(on.dataset.openNote); }
});

document.addEventListener('submit', async e => {
  const f = e.target.closest('[data-form]');
  if (!f) return;
  e.preventDefault();
  const kind = f.dataset.form;
  if (kind === 'quick-add') addQuickTask(f);
  if (kind === 'subtask-add') {
    const inp = f.querySelector('[name=txt]'); const txt = inp.value.trim(); if (!txt) return;
    const t = taskById(S.sheet.id); t.subtasks = [...(t.subtasks || []), { text: txt, done: false }];
    inp.value = ''; $('#subtasks').innerHTML = subtasksHTML(t); taskSave(t.id);
  }
  if (kind === 'tag-add') {
    const inp = f.querySelector('[name=tag]'); const g = inp.value.trim().replace(/^#/, '');
    if (!g) return;
    if (!tags().some(x => x.toLowerCase() === g.toLowerCase())) { S.settings.tags = [...tags(), g]; persist('settings'); }
    rerender();
  }
});

const filterInput = debounce(() => rerender(), 150);
document.addEventListener('input', e => {
  const el = e.target;
  if (el.dataset.filter === 'q') { S.filters.q = el.value; filterInput(); return; }
  if (el.dataset.nfilter === 'q') { S.noteFilter.q = el.value; filterInput(); return; }
  if (el.dataset.tf && S.sheet) {
    const t = taskById(S.sheet.id); if (!t) return;
    if (el.dataset.tf === 'title' || el.dataset.tf === 'description') {
      t[el.dataset.tf] = el.dataset.tf === 'title' ? el.value.replace(/\n/g, ' ') : el.value;
      autogrow(el); setSaveState('Editing…'); taskSave(t.id);
    }
    return;
  }
  if (el.dataset.sub !== undefined && S.sheet) {
    const t = taskById(S.sheet.id); t.subtasks[Number(el.dataset.sub)].text = el.value; taskSave(t.id); return;
  }
  if (el.dataset.nf && S.sheet) {
    const n = noteById(S.sheet.id); if (!n) return;
    if (el.dataset.nf === 'title' || el.dataset.nf === 'body') {
      n[el.dataset.nf] = el.dataset.nf === 'title' ? el.value.replace(/\n/g, ' ') : el.value;
      autogrow(el); setSaveState('Editing…'); touchNote(n);
    }
  }
});

document.addEventListener('change', e => {
  const el = e.target;
  if (el.dataset.filter === 'tag' || el.dataset.filter === 'priority') { S.filters[el.dataset.filter] = el.value; rerender(); return; }
  if (el.dataset.tf === 'tag' || el.dataset.tf === 'due_date') {
    const t = taskById(S.sheet.id); t[el.dataset.tf] = el.value || null; taskSave.flush(t.id); return;
  }
  if (el.dataset.action === 'subtask-toggle') {
    const t = taskById(S.sheet.id); const i = Number(el.dataset.i);
    t.subtasks[i].done = el.checked; el.closest('.subtask').classList.toggle('done', el.checked); taskSave(t.id); return;
  }
  if (el.dataset.nf === 'task_id') {
    const n = noteById(S.sheet.id); n.task_id = el.value || null; touchNote(n); return;
  }
  if (el.dataset.action === 'add-image') { addImages([...el.files]); el.value = ''; return; }
  if (el.dataset.action === 'import') { importBackup(el.files[0]); el.value = ''; return; }
  if (el.dataset.action === 'note-tag-input') addNoteTag(el);
});

function addNoteTag(el) {
  const n = noteById(S.sheet && S.sheet.id);
  const g = el.value.trim().replace(/^#/, '').replace(/,$/, '');
  if (!n || !g) return;
  if (!(n.tags || []).includes(g)) n.tags = [...(n.tags || []), g];
  $('#note-tags').innerHTML = noteTagsHTML(n);
  touchNote(n);
  const inp = $('[data-action="note-tag-input"]'); if (inp) inp.focus();
}
document.addEventListener('keydown', e => {
  const el = e.target;
  if (el.dataset && el.dataset.action === 'note-tag-input' && (e.key === 'Enter' || e.key === ',')) { e.preventDefault(); addNoteTag(el); return; }
  if (el.dataset && el.dataset.tf === 'title' && e.key === 'Enter') { e.preventDefault(); el.blur(); return; }
  if (el.dataset && el.dataset.nf === 'title' && e.key === 'Enter') { e.preventDefault(); const b = $('[data-nf="body"]'); if (b) b.focus(); return; }
  if (e.key === 'Escape') {
    const lb = $('.lightbox'); if (lb) { lb.remove(); return; }
    if (S.sheet) { closeSheet(); return; }
    const f = $('#focus'); if (f) f.remove();
  }
});

// Paste images straight into a note
document.addEventListener('paste', e => {
  if (!S.sheet || S.sheet.kind !== 'note') return;
  const files = [...(e.clipboardData ? e.clipboardData.items : [])].filter(i => i.kind === 'file' && i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean);
  if (files.length) { e.preventDefault(); addImages(files); }
});

// ============================================================
// Sync with the server
// ============================================================
let refreshing = false;
async function refresh(force) {
  if (!store.isCloud || refreshing) return;
  if (!force && (S.sheet || Date.now() - S.lastSync < 15000)) return;
  refreshing = true;
  try {
    await flushPending();
    const data = await store.loadAll();
    // Keep local copies of anything still waiting to be saved
    const keepT = new Map(S.tasks.filter(t => S.pending.has('task:' + t.id)).map(t => [t.id, t]));
    const keepN = new Map(S.notes.filter(n => S.pending.has('note:' + n.id) || n._new || (S.sheet && S.sheet.id === n.id)).map(n => [n.id, n]));
    const openTaskId = S.sheet && S.sheet.kind === 'task' ? S.sheet.id : null;
    if (openTaskId) { const t = taskById(openTaskId); if (t) keepT.set(t.id, t); }
    S.tasks = data.tasks.map(t => keepT.get(t.id) || t);
    keepT.forEach((t, id) => { if (!S.tasks.some(x => x.id === id)) S.tasks.push(t); });
    S.notes = data.notes.map(n => keepN.get(n.id) || n);
    keepN.forEach((n, id) => { if (!S.notes.some(x => x.id === id)) S.notes.unshift(n); });
    S.settings = data.settings || {};
    S.offline = data.offline;
    if (!data.offline) S.lastSync = Date.now();
    if (!S.sheet) rerender(); else updateCounts();
  } catch (e) { console.warn('refresh failed', e); S.offline = true; }
  refreshing = false;
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
window.addEventListener('focus', () => refresh());
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 60000);

// ============================================================
// Boot
// ============================================================
async function boot() {
  const data = await store.loadAll();
  S.tasks = data.tasks; S.notes = data.notes; S.settings = data.settings || {}; S.offline = data.offline;
  if (!data.offline) S.lastSync = Date.now();
  if (!S.settings.tags) S.settings.tags = [...DEFAULT_TAGS];
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  const u = store.currentUser();
  $('#user-email').textContent = u ? u.email : '';
  const v = location.hash.slice(1);
  S.view = ['today', 'tasks', 'notes', 'recall', 'settings'].includes(v) ? v : 'today';
  render();
  if (focusState()) showFocus();
}

function showLogin() {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  const form = $('#login-form');
  form.onsubmit = async e => {
    e.preventDefault();
    const btn = $('#login-btn'), err = $('#login-err');
    btn.disabled = true; btn.textContent = 'Signing in…'; err.textContent = '';
    try {
      await store.signIn($('#login-email').value, $('#login-pass').value);
      await boot();
    } catch (ex) {
      const m = ex.message || '';
      err.textContent = /invalid/i.test(m) ? 'Wrong email or password.'
        : !navigator.onLine ? "You're offline. Connect to sign in."
        : /fetch|network/i.test(m) ? "Can't reach your database. Check the two values in js/config.js."
        : (m || 'Sign-in failed.');
    }
    btn.disabled = false; btn.textContent = 'Sign in';
  };
}

(async function start() {
  try {
    const user = await store.init();
    if (!user) showLogin(); else await boot();
  } catch (e) {
    console.error(e);
    document.body.innerHTML = `<div class="login"><div class="box"><h2>Couldn't start</h2><p class="muted">${esc(e.message || e)}</p><p class="muted">Check the values in js/config.js, then reload.</p><button class="btn" onclick="location.reload()">Reload</button></div></div>`;
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
