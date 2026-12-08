/* Messages (bell): action log in plain words, alerts on top, unread count for the badge. */
import {$, app, set, esc, tm, dur, pref} from './util.js';

const L = {filter: 'All', prevSeen: null};
const ALERT = /correct|watchdog|lost|fail|reject|error|outside the app|exception|no contact/i;
export const isAlert = a => !a.ok || a.who === 'Failsafe' || ALERT.test(a.action + ' ' + a.why);
const isChange = a => a.who !== 'Auto' && a.who !== 'Failsafe';
const noise = a => ['confirmed', 'login'].includes(a.action);

function pretty(a) {
  const m = /^force discharge (\d+) W/.exec(a.action);
  if (m) return `Forced discharge at ${(m[1] / 1000).toFixed(1)} kW`;
  const c = /^force charge (\d+) W/.exec(a.action);
  if (c) return `Forced charge at ${(c[1] / 1000).toFixed(1)} kW`;
  const map = {'self-consumption': 'Self-consumption', 'app start': 'Sundown started', 'control ON': 'Automatic control on',
    'control OFF (kill switch)': 'Automatic control off', 'override cleared': 'Back to Auto', 'export settings changed': 'Export settings changed'};
  const t = map[a.action] || a.action;
  return t.charAt(0).toUpperCase() + t.slice(1);
}
const who = a => a.who === 'Auto' || a.who === 'Failsafe' ? a.who : a.who.replace(/\s*\(remote.*\)$/, '');

export function allActions() {
  const seen = new Set(), out = [];
  for (const a of [...((app.LOG && app.LOG.actions) || []), ...((app.S && app.S.actions) || [])]) {
    const k = a.ts + a.action; if (seen.has(k)) continue; seen.add(k); out.push(a);
  }
  return out.sort((x, y) => y.ts - x.ts);
}
const seenKey = () => 'seen:' + app.SITE, ackKey = () => 'ack:' + app.SITE;
const counts = a => !noise(a) && (pref('countAll', '0') === '1' || isAlert(a) || isChange(a));

export function unread() {
  const since = +(localStorage.getItem(seenKey()) || 0);
  if (!since) { localStorage.setItem(seenKey(), Date.now() / 1000); return 0; }   // first visit: start clean
  return allActions().filter(a => a.ts > since && counts(a)).length;
}
export function renderBadge() {
  const n = app.SITE ? unread() : 0, b = $('bell-n');
  b.hidden = !n; b.textContent = n > 9 ? '9+' : n;
  $('bell').setAttribute('aria-label', n ? `Messages, ${n} unread` : 'Messages');
}

export function initMessages() {
  $('l-filter').onclick = e => { const f = e.target.closest('button')?.dataset.f; if (f) { L.filter = f; renderMessages(); } };
  $('l-read').onclick = () => { markRead(); renderMessages(); };
  $('l-ack').onclick = () => { localStorage.setItem(ackKey(), Date.now() / 1000); renderMessages(); };
}
export function openMessages() { L.prevSeen = +(localStorage.getItem(seenKey()) || 0); }
export function markRead() { localStorage.setItem(seenKey(), Date.now() / 1000); L.prevSeen = Date.now() / 1000; renderBadge(); }

function sessions(acts) {   // newest-first in, newest-first out
  const out = []; let open = null;
  for (const a of acts.slice().reverse()) {
    if (a.action.startsWith('force discharge')) { if (!open) open = {start: a.ts, who: who(a), why: a.why}; }
    else if (open && (/^(self-consumption|hold|force )/.test(a.action) || a.action === 'app start')) { out.push({...open, end: a.ts, stop: a.action === 'app start' ? 'app restarted' : a.why}); open = null; }
  }
  if (open) out.push({...open, end: null, stop: 'still running'});
  return out.reverse();
}

export function renderMessages() {
  $('l-filter').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.f === L.filter));
  const acts = allActions().filter(a => !noise(a));
  // needs a look: newest alert in the last 2 days you haven't dismissed
  const ack = +(localStorage.getItem(ackKey()) || 0);
  const alert = acts.find(a => isAlert(a) && a.ts > ack && a.ts > Date.now() / 1000 - 2 * 86400);
  $('l-alert').hidden = !alert;
  if (alert) set('l-alerttxt', `${esc(pretty(alert))} at ${tm(alert.ts)} ${new Date(alert.ts * 1000).toLocaleDateString('en-AU', {weekday: 'short'})}: ${esc(alert.why)}` +
    (/outside the app/i.test(alert.why) ? '. If that was Amber SmartShift, disconnect it.' : ''));
  if (!app.LOG) { set('l-list', '<div class="empty">Loading the log from the hub.</div>'); return; }
  if (L.filter === 'Sessions') {
    const ss = sessions(acts).slice(0, 20);
    set('l-list', ss.length ? '<div class="logcard">' + ss.map(x => `<div class="sess"><div><b>${new Date(x.start * 1000).toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'})}</b> · ${tm(x.start)} → ${x.end ? tm(x.end) : 'now'}
      <div class="w">${esc(x.who)}: ${esc(x.why)} · stopped: ${esc(x.stop)}</div></div><div class="v">${dur((x.end || Date.now() / 1000) - x.start)}</div></div>`).join('') + '</div>'
      : '<div class="empty">No forced discharge sessions in the recent log.</div>');
    return;
  }
  const list = acts.filter(L.filter === 'Alerts' ? isAlert : L.filter === 'Changes' ? isChange : () => true);
  const since = L.prevSeen ?? Infinity;
  let html = '', day = null;
  for (const a of list) {
    const d = new Date(a.ts * 1000), today = new Date().toDateString() === d.toDateString();
    const dl = today ? 'Today' : d.toLocaleDateString('en-AU', {weekday: 'long', day: 'numeric', month: 'long'});
    if (dl !== day) { if (day) html += '</div>'; html += `<div class="day">${dl}</div><div class="logcard">`; day = dl; }
    const w = who(a);
    html += `<div class="ent ${isAlert(a) ? 'f' : ''} ${a.ts > since && counts(a) ? 'new' : ''}"><div class="t">${tm(a.ts)}</div><div>
      <div class="a"><span class="who ${w === 'Auto' ? '' : 'tim'}">${esc(w)}</span>${esc(pretty(a))}</div><div class="w">${esc(a.why)}</div></div></div>`;
  }
  set('l-list', html ? html + '</div>' : '<div class="empty">Nothing here.</div>');
}
