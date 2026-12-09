// Small shared helpers.
export const STATUSES = [
  { id: 'todo', label: 'To start', short: 'To start' },
  { id: 'progress', label: 'In progress', short: 'In progress' },
  { id: 'waiting', label: 'Waiting on someone', short: 'Waiting' },
  { id: 'research', label: 'Need to research', short: 'Research' },
  { id: 'done', label: 'Done', short: 'Done' },
];
export const PRIORITIES = [
  { id: 'urgent', label: 'Urgent', rank: 0 },
  { id: 'high', label: 'High', rank: 1 },
  { id: 'normal', label: 'Normal', rank: 2 },
  { id: 'low', label: 'Low', rank: 3 },
];
export const DEFAULT_TAGS = ['Fundraising', 'Ops', 'Strategy', 'Hiring', 'Clients', 'Learning'];
export const RECALL_DAYS = [1, 3, 7, 14, 30, 60, 120];

export const statusOf = id => STATUSES.find(s => s.id === id) || STATUSES[0];
export const prioOf = id => PRIORITIES.find(p => p.id === id) || PRIORITIES[2];

export function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
export const icon = (name, cls = '') => `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export const todayStr = (d = new Date()) => {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};
export const parseDay = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
export const addDays = (s, n) => { const d = parseDay(s); d.setDate(d.getDate() + n); return todayStr(d); };
export const dayDiff = (a, b) => Math.round((parseDay(a) - parseDay(b)) / 86400000);

const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const WD = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
export const shortDate = s => { const d = parseDay(s); return `${d.getDate()} ${MON[d.getMonth()]}`; };
export const longToday = () => { const d = new Date(); return `${WD[d.getDay()]}, ${d.getDate()} ${MON[d.getMonth()]}`; };

export function dueInfo(due, done) {
  if (!due) return null;
  const diff = dayDiff(due, todayStr());
  if (done) return { label: shortDate(due), cls: '' };
  if (diff < 0) return { label: `Overdue · ${shortDate(due)}`, cls: 'over' };
  if (diff === 0) return { label: 'Due today', cls: 'today' };
  if (diff === 1) return { label: 'Tomorrow', cls: '' };
  if (diff < 7) return { label: WD[parseDay(due).getDay()], cls: '' };
  return { label: shortDate(due), cls: '' };
}

export function relTime(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  const days = dayDiff(todayStr(), todayStr(new Date(iso)));
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days}d ago`;
  return shortDate(todayStr(new Date(iso)));
}

export function fmtDur(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  if (sec === 0) return '0m';
  if (sec < 60) return '<1m';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}
export function clock(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return [h, m, s].map(n => String(n).padStart(2, '0')).join(':');
}
export const mmss = sec => { sec = Math.max(0, Math.ceil(sec)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; };

export function debounce(fn, ms) {
  let t, last = null;
  const d = (...a) => { last = a; clearTimeout(t); t = setTimeout(() => { last = null; fn(...a); }, ms); };
  d.flush = (...a) => { clearTimeout(t); const args = a.length ? a : last; last = null; if (args) fn(...args); };
  d.cancel = () => { clearTimeout(t); last = null; };
  return d;
}

export function autogrow(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

export function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.25, 0.5].forEach(t => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.2);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.22);
    });
  } catch { /* audio not available */ }
}
