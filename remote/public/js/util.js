/* Shared state + helpers for the remote page. Blue = money in / exporting, orange = money out / importing. */
export const $ = id => document.getElementById(id);
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
export const money = (v, signed = true) => (v < -0.005 ? '−' : signed && v > 0.005 ? '+' : '') + '$' + Math.abs(v || 0).toFixed(2);
export const kwh = (v, d = 1) => (v || 0).toFixed(d) + ' kWh';
// power for display: watts under 1 kW, else kW to 1 decimal -> [value, unit]
// the hub is online but its inverter reading is old (lost contact)
export const invStale = S => !!(S && S.reading && S.pc_ts && S.pc_ts - S.reading.ts > 60);
export const pw = w => { const a = Math.abs(w || 0); return a < 1000 ? [String(Math.round(a)), 'W'] : [(a / 1000).toFixed(1), 'kW']; };
export const kwHtml = w => { const [v, u] = pw(w); return `${v} <small>${u}</small>`; };
export const cents = r => +(r * 100).toFixed(4) + 'c';
export const tm = ts => new Date(ts * 1000).toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'});
export const dur = s => { s = Math.max(0, Math.round(s / 60)); const h = Math.floor(s / 60), m = s % 60; return h ? `${h} h ${String(m).padStart(2, '0')} m` : `${m} min`; };
export const hhmm12 = t => { const [h, m] = t.split(':').map(Number); const ap = h >= 12 ? 'pm' : 'am'; return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${ap}`; };
export const at = (d, hm) => { const [h, m] = hm.split(':').map(Number); const x = new Date(d); x.setHours(h, m, 0, 0); return x; };
export const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const midnight = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
export const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
export const dayName = (k, o = {weekday: 'short', day: 'numeric', month: 'short'}) => new Date(k + 'T00:00').toLocaleDateString('en-AU', o);
export const set = (id, html) => { const e = $(id); if (e && e.innerHTML !== html) e.innerHTML = html; };
export const show = (id, on) => { const e = $(id); if (e) e.hidden = !on; };

/* app state, filled by remote.js */
export const app = {
  user: null, SITE: null, mine: null, sites: [],   // sites: [{id, data, mine}]
  S: null, LOG: null, D: {},                        // status doc, log/main, data/{recent,profile,history}
  DAYS: {},                                         // data/day_<date> docs that arrived
  send: null, request: null, ping: null, render: null, go: null,
};
export const cap = () => (app.S && app.S.settings.battery_kwh) || 22.4;
export const socTxt = p => `${Math.round(p)}% · ${(p / 100 * cap()).toFixed(1)} kWh`;
export const canControl = () => !!(app.S && app.user && (app.S.emails || []).includes(app.user.email.toLowerCase()));
export const pref = (k, def) => { const v = localStorage.getItem(k); return v === null ? def : v; };

export function rateAt(list, def, d) {
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, dow = d.getDay();
  for (const p of list || []) {
    const t = p.start < p.end ? hm >= p.start && hm < p.end : hm >= p.start || hm < p.end;
    const dd = p.days === 'weekdays' ? dow >= 1 && dow <= 5 : p.days === 'weekends' ? dow === 0 || dow === 6 : true;
    if (t && dd) return p.rate;
  }
  return def;
}
export const sellRate = (s, d) => rateAt(s.export_tariffs, s.export_default, d);
export const buyRate = (s, d) => rateAt(s.import_tariffs, s.import_default ?? 0.3, d);

/* names: "My battery" or "Dave's battery" */
export function siteName(site) {
  if (!site) return 'Battery';
  if (site.mine) return 'My battery';
  const d = site.data || {};
  const who = d.owner_name && d.owner_name !== 'Me' ? d.owner_name : (d.owner_email || '').split('@')[0];
  if (d.site_name && d.site_name !== 'Battery') return d.site_name;
  return who ? `${who.charAt(0).toUpperCase() + who.slice(1)}'s battery` : 'Battery';
}

export function toast(msg, cls = '') {
  const t = $('toast'); t.className = 'toast ' + cls; t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => { t.hidden = true; }, 4000);
}

/* period helper shared by Usage + Money: {period, offset} -> {a, b (Dates, b exclusive), label, keys} */
export function range(p) {
  const today = midnight(new Date());
  let a, b, label;
  if (p.period === 'Day') {
    a = addDays(today, p.offset); b = addDays(a, 1);
    label = p.offset === 0 ? 'Today' : p.offset === -1 ? 'Yesterday' : a.toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'});
  } else if (p.period === 'Week') {
    b = addDays(today, 1 + p.offset * 7); a = addDays(b, -7);
    label = `${a.toLocaleDateString('en-AU', {day: 'numeric', month: 'short'})} – ${addDays(b, -1).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'})}`;
  } else if (p.period === 'Month') {
    a = new Date(today.getFullYear(), today.getMonth() + p.offset, 1); b = new Date(a.getFullYear(), a.getMonth() + 1, 1);
    label = a.toLocaleDateString('en-AU', {month: 'long', year: 'numeric'});
  } else {
    a = new Date(today.getFullYear() + p.offset, 0, 1); b = new Date(a.getFullYear() + 1, 0, 1);
    label = String(a.getFullYear());
  }
  const keys = [];
  for (let d = new Date(a); d < b; d = addDays(d, 1)) keys.push(iso(d));
  return {a, b, label, keys, today: iso(today)};
}

/* history doc -> {date: {exp, imp, ...}} */
export function historyMap() {
  const h = app.D.history && app.D.history.days;
  const m = {};
  if (!h) return m;
  h.d.forEach((k, i) => {
    const r = {};
    for (const f in h) if (f !== 'd') r[f] = h[f][i];
    m[k] = r;
  });
  return m;
}

export function pills(el, labels, on, onPick) {
  el.innerHTML = labels.map(([v, l]) => `<button data-v="${esc(v)}" class="${String(v) === String(on) ? 'on' : ''}">${esc(l)}</button>`).join('');
  el.onclick = e => { const b = e.target.closest('button'); if (b) onPick(b.dataset.v); };
}
