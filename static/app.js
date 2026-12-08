'use strict';
/* Sundown dashboard. Blue = money in / exporting, orange = money out / importing. */
const $ = id => document.getElementById(id);
/* series colours: each mode has its own validated set (dataviz validator, light on #fff, dark on #171A1F) */
const COL_LIGHT = {exp: '#257de0', imp: '#f47230', pv: '#00b894', load: '#6d28d9', ink: '#111827', mute: '#9CA3AF'};
const COL_DARK = {exp: '#3d8fe8', imp: '#ea7434', pv: '#12ad86', load: '#9575ec', ink: '#E6E8EB', mute: '#6B7280'};
const COL = {...COL_LIGHT};
const TC = {};  // chart chrome (grid, ticks, tooltip) read from the CSS theme
const darkMq = matchMedia('(prefers-color-scheme: dark)');
const themePref = () => localStorage.getItem('theme') || 'auto';
function applyTheme() {
  const p = themePref(), dark = p === 'dark' || (p === 'auto' && darkMq.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  Object.assign(COL, dark ? COL_DARK : COL_LIGHT);
  const cs = getComputedStyle(document.documentElement), v = n => cs.getPropertyValue(n).trim();
  Object.assign(TC, {grid: v('--grid'), zero: v('--gridzero'), tip: v('--tip'), ink2: v('--ink2'), ink3: v('--ink3'), card: v('--card')});
  document.querySelector('meta[name=theme-color]').content = v('--bg');
  document.querySelectorAll('#y-theme button').forEach(b => b.classList.toggle('on', b.dataset.v === p));
}
applyTheme();
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const money = (v, signed = true) => (v < -0.005 ? '−' : signed && v > 0.005 ? '+' : '') + '$' + Math.abs(v).toFixed(2);
const kwh = v => (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + ' kWh';
const kwHtml = w => `${(Math.abs(w) / 1000).toFixed(1)} <small>kW</small>`;
const cents = r => +(r * 100).toFixed(4) + 'c';   // exact, e.g. 33.968c
const tm = ts => new Date(ts * 1000).toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'});
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const midnight = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const dur = s => { s = Math.max(0, Math.round(s / 60)); const h = Math.floor(s / 60), m = s % 60; return h ? `${h} h ${String(m).padStart(2, '0')} m` : `${m} min`; };
const hhmm12 = t => { const [h, m] = t.split(':').map(Number); const ap = h >= 12 ? 'pm' : 'am'; const h12 = h % 12 || 12; return m ? `${h12}:${String(m).padStart(2, '0')} ${ap}` : `${h12} ${ap}`; };
const winLabel = s => { const a = hhmm12(s.window_start), b = hhmm12(s.window_end); return a.slice(-2) === b.slice(-2) ? `${a.slice(0, -3)}–${b}` : `${a}–${b}`; };
const at = (date, hm) => { const [h, m] = hm.split(':').map(Number); const x = new Date(date); x.setHours(h, m, 0, 0); return x; };
const DAYS = {all: '', weekdays: ' · weekdays', weekends: ' · weekends'};
function rateAt(list, def, date) {
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`, dow = date.getDay();
  for (const p of list) {
    const inTime = p.start < p.end ? hm >= p.start && hm < p.end : hm >= p.start || hm < p.end;
    const inDay = p.days === 'weekdays' ? dow >= 1 && dow <= 5 : p.days === 'weekends' ? dow === 0 || dow === 6 : true;
    if (inTime && inDay) return p.rate;
  }
  return def;
}
const sellRate = (s, date) => rateAt(s.export_tariffs, s.export_default, date);
const periodTxt = p => p.start ? `${hhmm12(p.start)}–${hhmm12(p.end)}${DAYS[p.days] || ''}` : '';
const effStop = d => d && d.reserve ? d.reserve.stop : 20;
const capOf = () => (LIVE && LIVE.settings.battery_kwh) || 22.4;
const pctKwh = pct => (pct / 100 * capOf()).toFixed(1) + ' kWh';
const socTxt = pct => `${Math.round(pct)}% · ${pctKwh(pct)}`;
const socBoth = socTxt;
const set = (id, html) => { const e = $(id); if (e && e.innerHTML !== html) e.innerHTML = html; };

async function api(path, body) {
  const opt = body === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)};
  const r = await fetch(path, opt);
  if (r.status === 401) { location.href = '/login'; throw new Error('login required'); }
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

let LIVE = null, SUM = null, TAB = 'home';

/* ---------------- tabs ---------------- */
const TITLES = {home: 'Home', energy: 'Energy', earnings: 'Earnings', control: 'Control', settings: 'Settings', log: 'Log'};
const LOADERS = {};
function show(tab) {
  if (!TITLES[tab]) tab = 'home';
  TAB = tab;
  for (const t in TITLES) $('tab-' + t).hidden = t !== tab;
  document.querySelectorAll('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
  $('title').textContent = TITLES[tab];
  LOADERS[tab] && LOADERS[tab](true);
}
window.addEventListener('hashchange', () => { show(location.hash.slice(1)); window.scrollTo(0, 0); });

function clock() {
  const d = new Date();
  $('clock').textContent = d.toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'}) + ' · ' +
    d.toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'});
}

/* ---------------- charts ---------------- */
const CHARTS = {};
function zeroGrid(ctx) { return ctx.tick && ctx.tick.value === 0 ? TC.zero : TC.grid; }
function chartOpts(yfmt, o = {}) {
  return {
    responsive: true, maintainAspectRatio: false, animation: false, layout: {padding: {left: 12}},
    interaction: {mode: 'index', intersect: false},
    plugins: {
      legend: {display: o.legend !== false, position: 'top', align: 'start',
        labels: {usePointStyle: true, pointStyle: 'rectRounded', boxWidth: 9, boxHeight: 9, color: TC.ink2, font: {family: 'Inter', size: 12}}},
      tooltip: {backgroundColor: TC.tip, padding: 10, cornerRadius: 8, titleFont: {family: 'Inter'}, bodyFont: {family: 'Inter'},
        callbacks: {label: c => ` ${c.dataset.label}: ${yfmt(c.parsed.y)}`}},
    },
    scales: {
      x: {stacked: !!o.stacked, grid: {display: false}, border: {display: false},
        ticks: {color: TC.ink3, maxRotation: 0, autoSkip: true, maxTicksLimit: o.xticks || 8, font: {family: 'Inter', size: 11}}},
      y: {stacked: !!o.stacked, min: o.ymin, max: o.ymax, grid: {color: zeroGrid}, border: {display: false},
        ticks: {color: TC.ink3, maxTicksLimit: 6, font: {family: 'Inter', size: 11}, callback: v => yfmt(v, true)}},
    },
  };
}
function draw(id, type, labels, datasets, opts) {
  const c = CHARTS[id];
  if (c && c.config.type === type) {
    c.data.labels = labels; c.data.datasets = datasets; c.options = opts; c.update('none');
  } else {
    if (c) c.destroy();
    CHARTS[id] = new Chart($(id), {type, data: {labels, datasets}, options: opts});
  }
}
const line = (label, data, color, fill) => ({label, data, borderColor: color, backgroundColor: color + '22', borderWidth: 2,
  pointRadius: 0, pointHoverRadius: 4, pointHoverBorderColor: TC.card, pointHoverBorderWidth: 2, cubicInterpolationMode: 'monotone', fill: fill ? 'origin' : false});
const bar = (label, data, color) => ({label, data, backgroundColor: color, borderRadius: 4, borderSkipped: 'start',
  categoryPercentage: .72, barPercentage: .9});
const kwFmt = (v, axis) => (axis ? +Math.abs(v).toFixed(2) : Math.abs(v).toFixed(2)) + ' kW';

function powerChart(id, rows, longRange) {
  const lab = rows.map(r => {
    const d = new Date(r.t * 1000);
    return longRange ? d.toLocaleDateString('en-AU', {weekday: 'short'}) + ' ' + tm(r.t) : tm(r.t);
  });
  draw(id, 'line', lab, [
    line('Solar', rows.map(r => r.pv / 1000), COL.pv, false),
    line('Load', rows.map(r => r.load / 1000), COL.load, false),
    line('Export', rows.map(r => Math.max(r.grid, 0) / 1000), COL.exp, true),
    line('Import', rows.map(r => -Math.max(-r.grid, 0) / 1000), COL.imp, true),
  ], chartOpts(kwFmt));
}
function socChart(id, rows, stop) {
  const fmt = (v, axis) => `${Math.round(v)}% · ${(v / 100 * capOf()).toFixed(axis ? 0 : 1)} kWh`;
  draw(id, 'line', rows.map(r => tm(r.t)), [
    {...line('SoC', rows.map(r => r.soc), COL.ink, false)},
    {...line(`Stop SoC ${socTxt(stop)}`, rows.map(() => stop), COL.mute, false), borderWidth: 1.5, borderDash: [5, 4], pointHoverRadius: 0},
  ], chartOpts(fmt, {ymin: 0, ymax: 100}));
}

/* ---------------- live + status ---------------- */
function statusOf(d) {
  const r = d.reading;
  if (!r || d.age > 30 || d.read_fails >= 3) return ['err', 'No inverter'];
  const t = d.target || '';
  if (!d.control_enabled) return r.mode === 2 ? ['buy', 'Control off · inverter forced'] : ['', 'Control off · logging'];
  const who = d.override ? 'Manual' : 'Auto';
  if (t.startsWith('force discharge')) return ['sell', who + ' · Exporting'];
  if (t.startsWith('force charge')) return ['buy', who + ' · Charging'];
  if (t.startsWith('hold')) return ['', who + ' · Hold'];
  return ['self', who + ' · Self-use'];
}
function banner(msg) { $('banner').hidden = !msg; if (msg) $('banner').textContent = msg; }

async function tickLive() {
  try { LIVE = await api('/api/live'); } catch (e) {
    $('status').className = 'status err'; $('statusText').textContent = 'Offline';
    banner('No response from Sundown. Check that the app is running on the hub.');
    return;
  }
  const d = LIVE;
  const [cls, txt] = statusOf(d);
  $('status').className = 'status ' + cls; $('statusText').textContent = txt;
  banner(!d.inverter ? 'No inverter configured. Enter its IP address in Settings → Inverter.' :
    !d.reading ? 'Waiting for the first inverter reading.' :
    d.age > 30 ? `No fresh inverter data for ${dur(d.age)}${d.error ? ' · ' + d.error : ''}` : null);
  renderHomeLive();
  renderOvernightNote();
  if (TAB === 'control') { renderControl(); renderReserve(); }
}

/* ---------------- HOME ---------------- */
function renderHomeLive() {
  const d = LIVE; if (!d || !d.reading) return;
  const r = d.reading, s = d.settings, cap = s.battery_kwh, stop = effStop(d);
  set('h-pv', kwHtml(r.pv)); set('h-pvsub', r.pv > 50 ? '&nbsp;' : 'Not generating');
  set('h-load', kwHtml(r.load));
  set('h-grid', kwHtml(r.grid));
  $('h-grid').className = 'big ' + (r.grid > 50 ? 'blue' : r.grid < -50 ? 'orange' : '');
  set('h-gridsub', r.grid > 50 ? '<span class="blue">Exporting</span>' : r.grid < -50 ? '<span class="orange">Importing</span>' : 'Balanced');
  set('h-bat', kwHtml(r.bat));
  set('h-batsub', r.bat > 50 ? 'Charging' : r.bat < -50 ? 'Discharging' : 'Idle');
  const stored = r.soc / 100 * cap, usable = Math.max(0, (r.soc - s.floor_soc) / 100 * cap);
  set('h-soc', `${r.soc.toFixed(0)}% <span class="sec">${stored.toFixed(1)} kWh</span>`);
  set('h-kwh', `${usable.toFixed(1)} kWh usable above ${s.floor_soc}% min SoC · ${cap} kWh capacity`);
  $('h-fill').style.width = Math.min(100, r.soc) + '%';
  $('h-mark').style.left = stop + '%'; $('h-mark').className = 'smark' + (stop > 70 ? ' hi' : stop < 20 ? ' lo' : ''); set('h-markl', `Stop SoC ${socTxt(stop)}`);
  const avail = Math.max(0, (r.soc - stop) / 100 * cap), wr = sellRate(s, at(new Date(), s.window_start));
  set('h-avail', `${avail.toFixed(1)} kWh available to export above stop SoC · ≈ ${money(avail * wr, false)} at ${cents(wr)}`);
  renderTonight();
}

function renderTonight() {
  const d = LIVE; if (!d || !d.reading) return;
  const s = d.settings, r = d.reading, now = new Date();
  const ws = at(now, s.window_start), we = at(now, s.window_end);
  const stop = effStop(d);
  const n = SUM && SUM.nights.find(x => x.d === iso(now));
  const avail = Math.max(0, (r.soc - stop) / 100 * s.battery_kwh);
  set('t-title', `Tonight's export · ${winLabel(s)}`);
  if (!d.control_enabled) {
    set('t-main', 'Control off'); set('t-sub', 'Turn on automatic control in the Control tab to export during the window.');
  } else if (s.export_enabled === false) {
    set('t-main', 'Export paused'); set('t-sub', 'Automatic control is on, with self-consumption at all times. Turn export back on in Control.');
  } else if (now < ws) {
    set('t-main', `Starts in ${dur((ws - now) / 1000)}`);
    const wr = sellRate(s, ws);
    set('t-sub', `${avail.toFixed(1)} kWh available · ≈ ${money(avail * wr, false)} at ${cents(wr)}`);
  } else if (now < we) {
    const selling = (d.target || '').startsWith('force discharge');
    set('t-main', `<span class="blue">${money(n ? n.usd : 0)}</span> <small>so far</small>`);
    set('t-sub', `${kwh(n ? n.kwh : 0)} exported · ${dur((we - now) / 1000)} left · ` +
      (selling ? `discharging to ${socTxt(stop)}` : `stopped: ${esc(d.target)}`));
  } else {
    set('t-main', `<span class="blue">${money(n ? n.usd : 0)}</span> <small>earned</small>`);
    set('t-sub', n && n.soc_start != null ? `${kwh(n.kwh)} exported · battery ${socTxt(n.soc_start)} → ${socTxt(n.soc_end)}` : 'No data for tonight’s export window');
  }
  renderExtra();
}

async function loadSummary() {
  try { SUM = await api('/api/summary'); } catch (e) { return; }
  const t = SUM.today, net = t.net_usd;
  set('h-earned', money(net));
  set('h-net', `${money(t.exp_usd, false)} export − ${money(t.imp_usd, false)} import − ${money(t.supply_usd, false)} supply`); $('h-earned').className = 'hero ' + (net >= -0.005 ? 'blue' : 'orange');
  set('h-exp', `${kwh(t.exp)} · ${money(t.exp_usd, false)}`);
  set('h-imp', `${kwh(t.imp)} · ${money(t.imp_usd, false)}`);
  const o = SUM.overnight, last = o.nights.find(x => x.complete);
  set('o-last', last ? kwh(last.load) : '–');
  if (o.from) set('o-hours', `(${hhmm12(o.from)}–${hhmm12(o.until)})`);
  set('o-avgl', `Average · ${o.count} night${o.count === 1 ? '' : 's'}`);
  set('o-avg', o.avg != null ? kwh(o.avg) : '–');
  renderOvernightNote();
  renderTonight();
}

/* tonight-only extra reserve */
const X = {dirty: false};
function renderExtra() {
  const d = LIVE; if (!d || !d.reserve) return;
  const s = d.settings, rv = d.reserve, te = s.tonight_extra;
  const now = new Date(), afterWin = now >= at(now, s.window_end);
  const saved = te && te.date === iso(afterWin ? addDays(now, 1) : now) ? te.pct : 0;
  const room = Math.max(0, Math.min(80, 100 - Math.round(rv.base))), off = s.export_enabled === false || room === 0;
  $('x-range').max = room || 1; $('x-range').disabled = off;
  if (off) { $('x-range').value = 0; set('x-val', '–');
    set('x-note', s.export_enabled === false ? 'Not needed: export is paused, so the battery keeps its charge.' : 'Not needed: the stop SoC is already 100%.'); return; }
  if (!X.dirty) $('x-range').value = Math.min(saved, room);
  const v = +$('x-range').value, base = rv.base, stop = Math.min(100, base + v);
  const kept = (stop - base) / 100 * capOf(), rate = sellRate(s, at(now, s.window_start));
  set('x-val', v ? `+${v}% · ${kept.toFixed(1)} kWh` : 'None');
  let note = `Stop SoC tonight: <b>${socTxt(stop)}</b>` + (v ? ` · <span class="orange">−${money(kept * rate, false)}</span>` : '');
  if (X.busy) note += ' · saving';
  else if (v && v === saved) note += ' · <span class="xset">✓</span>';
  set('x-note', note);
}
$('x-range').oninput = () => { X.dirty = true; renderExtra(); };
$('x-range').onchange = async () => {   // fires when you let go: save straight away
  X.busy = true; renderExtra();
  try { await api('/api/tonight', {pct: +$('x-range').value}); await tickLive(); } catch (e) { alert(e.message); }
  X.busy = false; X.dirty = false; renderExtra();
};

function renderOvernightNote() {
  const d = LIVE; if (!d || !d.reserve) return;
  const s = d.settings, rv = d.reserve;
  let t;
  const ex = rv.extra ? ` <span class="xset">+${socTxt(rv.extra)} extra reserve tonight</span>` : '';
  if (rv.source === 'smart') t = `Smart stop SoC <b>${socBoth(rv.stop)}</b>: ${kwh(rv.avg)} average over ${rv.count} nights + ${kwh(s.reserve_buffer_kwh)} buffer, above ${s.floor_soc}% min SoC.${ex}`;
  else if (rv.source === 'learning') t = `Learning: <b>${rv.count} of ${rv.learn_nights}</b> nights logged. Fixed stop SoC ${socBoth(rv.stop)} until then.${ex}`;
  else if (rv.smart_stop != null) t = `Fixed stop SoC ${socBoth(rv.stop)}. Smart would set <b>${socTxt(rv.smart_stop)}</b> (${kwh(rv.avg)} average + ${kwh(s.reserve_buffer_kwh)} buffer).${ex}`;
  else t = `Fixed stop SoC ${socBoth(rv.stop)}. Smart needs at least one full night of data.${ex}`;
  set('o-sug', t);
}

async function loadHomeCharts() {
  const a = midnight(new Date()), b = addDays(a, 1);
  let rows;
  try { rows = await api(`/api/power?start=${a / 1000}&end=${b / 1000}&step=300`); } catch (e) { return; }
  const stop = LIVE ? effStop(LIVE) : 20;
  powerChart('c-today', rows);
  socChart('c-todaysoc', rows, stop);
}
LOADERS.home = () => { loadSummary(); loadHomeCharts(); };

/* ---------------- period helper (Energy + Earnings) ---------------- */
function range(p) {
  const today = midnight(new Date());
  let a, b, bucket, label;
  if (p.period === 'Day') {
    a = addDays(today, p.offset); b = addDays(a, 1); bucket = 'hour';
    label = p.offset === 0 ? 'Today' : p.offset === -1 ? 'Yesterday' : a.toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'});
  } else if (p.period === 'Week') {
    b = addDays(today, 1 + p.offset * 7); a = addDays(b, -7); bucket = 'day';
    label = p.offset === 0 ? 'Last 7 days' : `${a.toLocaleDateString('en-AU', {day: 'numeric', month: 'short'})} – ${addDays(b, -1).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'})}`;
  } else if (p.period === 'Month') {
    a = new Date(today.getFullYear(), today.getMonth() + p.offset, 1); b = new Date(a.getFullYear(), a.getMonth() + 1, 1); bucket = 'day';
    label = a.toLocaleDateString('en-AU', {month: 'long', year: 'numeric'});
  } else if (p.period === 'Year') {
    a = new Date(today.getFullYear() + p.offset, 0, 1); b = new Date(a.getFullYear() + 1, 0, 1); bucket = 'month';
    label = String(a.getFullYear());
  } else {
    a = p.from ? new Date(p.from + 'T00:00') : addDays(today, -13);
    b = addDays(p.to ? new Date(p.to + 'T00:00') : today, 1);
    if (b <= a) b = addDays(a, 1);
    bucket = (b - a) / 864e5 > 62 ? 'month' : 'day';
    label = `${a.toLocaleDateString('en-AU', {day: 'numeric', month: 'short'})} – ${addDays(b, -1).toLocaleDateString('en-AU', {day: 'numeric', month: 'short', year: 'numeric'})}`;
  }
  return {a: a.getTime() / 1000, b: b.getTime() / 1000, bucket, label, days: Math.round((b - a) / 864e5)};
}
function bucketLabel(k, bucket, days) {
  if (bucket === 'hour') return hhmm12(k + ':00');
  if (bucket === 'month') return new Date(k + '-01T00:00').toLocaleDateString('en-AU', {month: 'short'});
  const d = new Date(k + 'T00:00');
  return days <= 7 ? d.toLocaleDateString('en-AU', {weekday: 'short'}) + ' ' + d.getDate() : String(d.getDate());
}
function periodUI(prefix, state, periods, reload) {
  const pills = $(prefix + '-period');
  pills.innerHTML = periods.map(p => `<button data-p="${p}">${p}</button>`).join('');
  pills.onclick = e => { const p = e.target.dataset.p; if (!p) return; state.period = p; state.offset = 0; reload(); };
  $(prefix + '-prev').onclick = () => { state.offset--; reload(); };
  $(prefix + '-next').onclick = () => { state.offset++; reload(); };
  $(prefix + '-go').onclick = () => { state.from = $(prefix + '-from').value; state.to = $(prefix + '-to').value; reload(); };
  return () => {
    pills.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.p === state.period));
    const custom = state.period === 'Custom';
    $(prefix + '-custom').hidden = !custom;
    $(prefix + '-prev').disabled = custom; $(prefix + '-next').disabled = custom || state.offset >= 0;
    if (custom && !$(prefix + '-from').value) {
      $(prefix + '-from').value = iso(addDays(new Date(), -13)); $(prefix + '-to').value = iso(new Date());
    }
  };
}

/* ---------------- ENERGY ---------------- */
const E = {unit: 'kwh', period: 'Week', offset: 0};
const eSync = periodUI('e', E, ['Day', 'Week', 'Month', 'Year', 'Custom'], () => LOADERS.energy());
$('e-unit').onclick = e => { const v = e.target.dataset.v; if (!v) return; E.unit = v; LOADERS.energy(); };

LOADERS.energy = async () => {
  eSync();
  $('e-unit').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === E.unit));
  const R = range(E);
  set('e-label', R.label);
  let d;
  try { d = await api(`/api/energy?start=${R.a}&end=${R.b}&bucket=${R.bucket}`); } catch (e) { set('e-label', 'Error: ' + esc(e.message)); return; }
  const t = d.total, s = LIVE ? LIVE.settings : null, usd = E.unit === 'usd';
  const tiles = usd ? [
    ['Export earnings', money(t.exp_usd), 'blue'], ['Import cost', money(-t.imp_usd), 'orange'],
    ['Supply charge', money(-t.supply_usd), 'orange'], ['Net', money(t.net_usd), t.net_usd >= 0 ? 'blue' : 'orange'],
  ] : [
    ['Exported', kwh(t.exp), 'blue'], ['Imported', kwh(t.imp), 'orange'], ['Solar generated', kwh(t.pv), ''], ['Load', kwh(t.load), ''],
  ];
  $('e-tiles').className = 'g2 four';
  set('e-tiles', tiles.map(([l, v, c]) => `<div class="card sm"><div class="lbl">${l}</div><div class="big ${c}">${v}</div></div>`).join(''));

  const B = d.buckets, lab = B.map(x => bucketLabel(x.k, d.bucket, R.days));
  const up = B.map(x => usd ? x.exp_usd : x.exp), down = B.map(x => -(usd ? x.imp_usd : x.imp));
  const fmt = usd ? ((v, axis) => '$' + (axis ? +Math.abs(v).toFixed(2) : Math.abs(v).toFixed(2))) : ((v, axis) => (axis ? +Math.abs(v).toFixed(2) : Math.abs(v).toFixed(2)) + ' kWh');
  set('e-ctitle', ({hour: 'Hourly', day: 'Daily', month: 'Monthly'})[d.bucket] + ' · exported up, imported down');
  set('e-cunit', usd ? '$' : 'kWh');
  draw('c-energy', 'bar', lab, [bar(usd ? 'Export earnings' : 'Exported', up, COL.exp), bar(usd ? 'Import cost' : 'Imported', down, COL.imp)],
    chartOpts(fmt, {stacked: true, xticks: 12}));

  $('e-powercard').hidden = E.period !== 'Day';
  if (E.period === 'Day') {
    try { powerChart('c-epower', await api(`/api/power?start=${R.a}&end=${R.b}&step=300`)); } catch (e) { /* ignore */ }
  }
  set('e-billtitle', 'Grid bill · ' + esc(R.label));
  const billLine = (kind, p) => `<div>${kind} · ${esc(p.name)}<div class="s">${periodTxt(p) ? periodTxt(p) + ' · ' : ''}${kwh(p.kwh)} × ${cents(p.rate)}</div></div>`;
  set('e-bill',
    t.export_by.map(p => billLine('Export', p) + `<div class="v blue">${money(p.usd)}</div>`).join('') +
    t.import_by.map(p => billLine('Import', p) + `<div class="v orange">${money(-p.usd)}</div>`).join('') +
    `<div>Daily supply charge<div class="s">${t.supply_days} day${t.supply_days === 1 ? '' : 's'} × ${s ? money(s.supply_daily, false) : ''}</div></div><div class="v orange">${money(-t.supply_usd)}</div>
     <div class="tot">Net</div><div class="v tot ${t.net_usd >= 0 ? 'blue' : 'orange'}">${money(t.net_usd)}</div>`);
  set('e-more', `
    <div>Solar generated</div><div class="v">${kwh(t.pv)}</div>
    <div>Load</div><div class="v">${kwh(t.load)}</div>
    <div>Battery charged</div><div class="v">${kwh(t.chg)}</div>
    <div>Battery discharged</div><div class="v">${kwh(t.dis)}</div>
    <div>Hours of data</div><div class="v">${(t.secs / 3600).toFixed(1)} h</div>`);
};

/* ---------------- EARNINGS ---------------- */
const N = {period: 'Month', offset: 0};
const nSync = periodUI('n', N, ['Week', 'Month', 'Year', 'Custom'], () => LOADERS.earnings());
LOADERS.earnings = async () => {
  nSync();
  const s = LIVE && LIVE.settings;
  if (s) {
    const row = (p, cls) => `<div>${esc(p.name)}<div class="s">${periodTxt(p)}</div></div><div class="v ${cls}">${cents(p.rate)}/kWh</div>`;
    set('r-rates',
      '<div class="tot blue" style="border:0;padding:0">Export (feed-in)</div><div></div>' +
      s.export_tariffs.map(p => row(p, 'blue')).join('') + row({name: 'All other times', rate: s.export_default}, '') +
      '<div class="tot orange">Import</div><div class="tot"></div>' +
      s.import_tariffs.map(p => row(p, 'orange')).join('') + row({name: s.import_tariffs.length ? 'All other times' : 'Any time', rate: s.import_default}, 'orange') +
      `<div class="tot">Supply charge</div><div class="v tot">${+(s.supply_daily * 100).toFixed(4)}c/day</div>`);
  }
  const R = range(N);
  set('n-label', R.label);
  let rows;
  try { rows = await api(`/api/nightly?start=${R.a}&end=${R.b}`); } catch (e) { set('n-label', 'Error: ' + esc(e.message)); return; }
  const withData = rows.filter(r => r.secs > 0);
  const tot = withData.reduce((a, r) => a + r.usd, 0), k = withData.reduce((a, r) => a + r.kwh, 0);
  set('n-herol', `Export window earnings · ${esc(R.label)}`);
  set('n-hero', money(tot)); $('n-hero').className = 'hero ' + (tot >= 0 ? 'blue' : 'orange');
  set('n-kwh', kwh(k));
  set('n-avg', withData.length ? `${money(tot / withData.length)} · ${kwh(k / withData.length)}` : '–');
  draw('c-nightly', 'bar', rows.map(r => bucketLabel(r.d, 'day', R.days)), [bar('Earned', rows.map(r => r.usd), COL.exp)],
    chartOpts(v => '$' + v.toFixed(2), {legend: false, xticks: 16}));
  set('n-table', '<tr><th>Night</th><th>SoC</th><th>Exported</th><th>Earned</th></tr>' + (withData.length ? withData.slice().reverse().map(r =>
    `<tr><td>${new Date(r.d + 'T00:00').toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'})}</td>
     <td>${r.soc_start.toFixed(0)}% → ${r.soc_end.toFixed(0)}%</td><td>${kwh(r.kwh)}</td><td class="blue">${money(r.usd)}</td></tr>`).join('')
    : '<tr><td colspan="4" class="empty">No export window data for this period.</td></tr>'));
};

/* ---------------- CONTROL ---------------- */
const MODES = [['auto', 'Auto'], ['self', 'Self-use'], ['sell', 'Discharge'], ['charge', 'Charge'], ['hold', 'Hold']];
const DURS = [['15m', 15], ['30m', 30], ['1h', 60], ['2h', 120], ['4h', 240], ['No limit', 0]];
const K = {mode: null, dur: 60, formFilled: false};
$('k-seg').innerHTML = MODES.map(([v, l]) => `<button data-m="${v}">${l}</button>`).join('');
$('k-dur').innerHTML = DURS.map(([l, m]) => `<button data-d="${m}">${l}</button>`).join('');
$('k-seg').onclick = e => { const m = e.target.dataset.m; if (m) { K.mode = m; renderControl(); } };
$('k-dur').onclick = e => { const d = e.target.dataset.d; if (d) { K.dur = +d; renderControl(); } };

function modeDesc(m, s) {
  const stop = effStop(LIVE), p = (s.max_power / 1000).toFixed(1) + ' kW';
  return {
    auto: s.export_enabled === false ? 'Export paused: self-consumption at all times.' : `Forced discharge at ${p} from ${winLabel(s)} down to ${stop}% SoC. Self-consumption at all other times.`,
    self: 'Self-consumption only. No forced export.',
    sell: `Forced discharge at ${p} now, down to ${stop}% SoC.` + (LIVE.reading && LIVE.reading.soc <= stop + 1 ? ' <span class="orange">The battery is already at the stop SoC, so it will not discharge. Lower the stop SoC below first.</span>' : ''),
    charge: `Forced charge at ${(s.charge_power / 1000).toFixed(1)} kW from solar and grid.`,
    hold: 'Battery held idle. Load supplied by solar and grid.',
  }[m];
}
function inverterText(r) {
  if (!r) return '–';
  if (r.mode === 0) return 'Self-consumption';
  if (r.mode === 2) return {170: `Forced charge · ${r.fpow} W`, 187: `Forced discharge · ${r.fpow} W`, 204: 'Forced hold'}[r.cmd] || `Forced (cmd ${r.cmd})`;
  return `Mode ${r.mode}`;
}

function renderControl() {
  const d = LIVE; if (!d) return;
  const s = d.settings, on = d.control_enabled, ov = d.override;
  $('k-switch').classList.toggle('on', on);
  set('k-state', on ? 'On' : 'Off');
  const now = new Date(), inWin = d.in_window;
  set('k-info', `
    <div class="k">Inverter mode</div><div class="v">${esc(inverterText(d.reading))}</div>
    <div class="k">Commanded</div><div class="v">${esc(d.target)}${d.target !== 'not controlling' ? (d.confirmed ? ' <span class="sub" style="color:var(--green)">✓ confirmed</span>' : ' <span class="sub">sending</span>') : ''}</div>
    <div class="k">Export window</div><div class="v">${winLabel(s)} · ${s.export_enabled === false ? '<span class="orange">paused</span>' : inWin ? '<span class="blue">active</span>' : now < at(now, s.window_start) ? 'starts ' + hhmm12(s.window_start) : 'finished for today'}</div>
    <div class="k">Stop SoC</div><div class="v">${socTxt(effStop(d))}${d.reserve.extra ? ` <span class="xset">(+${d.reserve.extra}% extra tonight)</span>` : ''} <span class="sub">(${{smart: 'smart', learning: 'fixed · learning', fixed: 'fixed'}[d.reserve.source]})</span></div>
    <div class="k">Min SoC</div><div class="v">${s.floor_soc}%</div>
    ${d.error ? `<div class="k">Last error</div><div class="v orange">${esc(d.error)}</div>` : ''}`);

  if (!K.mode) K.mode = ov ? ov.mode : 'auto';
  $('k-seg').querySelectorAll('button').forEach(b => { b.classList.toggle('on', b.dataset.m === K.mode); b.disabled = !on; });
  $('k-dur').querySelectorAll('button').forEach(b => b.classList.toggle('on', +b.dataset.d === K.dur));
  set('k-desc', on ? modeDesc(K.mode, s) : 'Turn on automatic control (switch above) to use the modes.');
  const lbl = MODES.find(m => m[0] === K.mode)[1], durL = DURS.find(x => x[1] === K.dur)[0];
  $('k-durwrap').hidden = !on || K.mode === 'auto';
  set('k-start', K.dur ? `Start ${lbl} · ${durL}` : `Start ${lbl} · no time limit`);
  set('k-durnote', K.dur ? 'Returns to Auto when the time ends.' : 'Runs until another mode is chosen. Returns to Auto if the app restarts.');
  $('k-ovr').hidden = !ov;
  if (ov) {
    const ml = MODES.find(m => m[0] === ov.mode)[1];
    set('k-ovr', `<span>${ml} ${ov.until ? `until ${tm(ov.until)} · ${dur(ov.until - d.now)} left` : '· no time limit'}</span><button id="k-auto">Back to Auto</button>`);
    $('k-auto').onclick = () => act(() => api('/api/override', {mode: 'auto'}), () => { K.mode = 'auto'; });
  }
  const ex = s.export_enabled !== false;
  $('ex-switch').classList.toggle('on', ex);
  set('ex-sub', ex ? `On: forced discharge ${winLabel(s)}, down to the stop SoC.` : 'Paused: Auto stays on, with self-consumption at all times. Nothing is exported from the battery.');
  if (!K.formFilled) fillForm(s);
}
async function act(fn, after) {
  try { await fn(); after && after(); } catch (e) { alert(e.message); }
  await tickLive(); if (TAB === 'log') LOADERS.log();
}
$('k-switch').onclick = () => {
  const on = LIVE && LIVE.control_enabled;
  if (!on && !confirm('Turn on automatic control?\n\nSundown will force-discharge the battery during the export window and switch the inverter between modes.')) return;
  act(() => api('/api/control', {enabled: !on}), () => { K.mode = 'auto'; });
};
$('k-start').onclick = () => act(() => api('/api/override', {mode: K.mode, minutes: K.dur}));
$('ex-switch').onclick = () => {
  const ex = LIVE && LIVE.settings.export_enabled !== false;
  act(() => api('/api/settings', {export_enabled: !ex}));
};
$('k-kill').onclick = () => act(() => api('/api/control', {enabled: false}), () => { K.mode = 'auto'; });

function fillForm(s) {
  const f = $('s-form');
  for (const el of f.elements) {
    if (!el.name || !(el.name in s)) continue;
    el.value = el.hasAttribute('data-cents') ? Math.round(s[el.name] * 10000) / 100 : s[el.name];
  }
  K.formFilled = true;
}
$('s-form').onsubmit = async e => {
  e.preventDefault();
  const body = {};
  for (const el of e.target.elements) {
    if (!el.name) continue;
    body[el.name] = el.type === 'time' ? el.value : el.hasAttribute('data-cents') ? +el.value / 100 : +el.value;
  }
  Object.assign(body, {
    reserve_mode: RV.mode, learn_nights: +$('rv-learn_nights').value, reserve_buffer_kwh: +$('rv-reserve_buffer_kwh').value,
    reserve_until: $('rv-reserve_until').value, morning_mode: MO.mode || 'learned', stop_soc: +$('rv-stop_soc').value, learn_then_auto: $('rv-learn_then_auto').checked,
  });
  const msg = $('s-msg');
  try {
    const s = await api('/api/settings', body);
    await tickLive(); fillForm(s); rvFill(s); renderControl();
    msg.className = 'sub ok'; msg.textContent = 'Saved';
  } catch (err) { msg.className = 'sub err'; msg.textContent = err.message; }
  setTimeout(() => { msg.textContent = ''; }, 5000);
};

/* overnight reserve */
const RV = {mode: null};
$('rv-mode').onclick = e => { const v = e.target.dataset.v; if (v) { RV.mode = v; renderReserve(); } };
function rvFill(s) {
  RV.mode = s.reserve_mode;
  for (const k of ['learn_nights', 'reserve_buffer_kwh', 'stop_soc']) $('rv-' + k).value = s[k];
  $('rv-reserve_until').value = s.reserve_until_fixed || s.reserve_until;
  MO.mode = s.morning_mode || 'learned';
  $('rv-learn_then_auto').checked = s.learn_then_auto;
  renderReserve();
}
function renderReserve() {
  const d = LIVE; if (!d || !d.reserve) return;
  const s = d.settings, rv = d.reserve, mode = RV.mode || s.reserve_mode;
  $('rv-mode').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === mode));
  $('rv-smart').hidden = mode !== 'smart';
  $('rv-stopt').textContent = mode === 'smart' ? 'Stop SoC while learning (%)' : 'Stop SoC (%)';
  const buf = +$('rv-reserve_buffer_kwh').value || s.reserve_buffer_kwh;
  const calc = rv.avg != null ? `${s.floor_soc}% min SoC + (${kwh(rv.avg)} average over ${rv.count} night${rv.count === 1 ? '' : 's'} + ${kwh(buf)} buffer) ÷ ${s.battery_kwh} kWh` : '';
  let t;
  if (rv.source === 'smart') t = `Tonight's stop SoC: <b>${socBoth(rv.base)}</b>, the average overnight load plus the buffer.<div class="sub">${calc}</div><div class="sub" style="margin-top:6px">Recalculated each night from the latest ${rv.learn_nights} nights, so it tracks seasonal load.</div>`;
  else if (mode === 'smart') t = `Learning: <b>${rv.count} of ${rv.learn_nights}</b> nights logged. Stop SoC is ${s.stop_soc}% until then.` + (rv.avg != null ? `<div class="sub">Smart value so far: ${rv.smart_stop}% = ${calc}</div>` : '');
  else t = `Stop SoC: <b>${rv.stop}%</b>.` + (rv.avg != null ? `<div class="sub">Smart would set ${rv.smart_stop}% = ${calc}${rv.ready ? '' : ` · ${rv.count} of ${rv.learn_nights} nights logged`}</div>` : `<div class="sub">No complete night logged yet (${hhmm12(s.window_end)}–${hhmm12(s.reserve_until)}).</div>`);
  if (!d.control_enabled && s.learn_then_auto) t += `<div class="sub blue" style="margin-top:6px">Automatic control turns on after night ${rv.learn_nights}${s.learn_started ? ' (waiting since ' + new Date(s.learn_started * 1000).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'}) + ')' : ''}.</div>`;
  set('rv-status', t);
  $('rv-autowrap').hidden = d.control_enabled;
  renderMorning();
}

/* overnight period: ends when solar covers the load (learned on the hub, stats.morning) or a fixed time */
const MO = {mode: null};
$('mo-mode').onclick = e => { const v = e.target.dataset.v; if (v) { MO.mode = v; renderMorning(); } };
const minHm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
function renderMorning() {
  const d = LIVE; if (!d || !d.morning) return;
  const s = d.settings, m = d.morning, mode = MO.mode || s.morning_mode || 'learned';
  $('mo-mode').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === mode));
  set('mo-fixl', mode === 'fixed' ? 'Overnight period ends' : 'Fallback until learned');
  const fixed = s.reserve_until_fixed || s.reserve_until;
  set('mo-status', mode === 'fixed' ? `Overnight runs ${hhmm12(s.window_end)}–<b>${hhmm12(fixed)}</b> every day.`
    : m.learned ? `Overnight ends at <b>${hhmm12(m.learned)}</b>: when solar has covered the load, averaged over the last ${m.n} mornings.<div class="sub">Used for the smart stop SoC, the Tonight projection and add-ons. Follows the season by itself.</div>`
    : `Learning: <b>${m.n} of ${m.need}</b> mornings logged. Using ${hhmm12(fixed)} until then.`);
  const days = (m.groups && m.groups.days) || [];
  $('mo-wrap').hidden = !days.length;
  if (days.length) sunBars($('mo-wrap'), m, v => hhmm12(minHm(v)));
}
/* Morning chart: one column per day / week / month. The dark part is how long the morning stayed dark; the sun sits at
   the time solar covered the house. Tap a column for its time. Every number comes from the hub (stats.morning). */
const SB = {period: 'days', sel: null, sig: ''};
function sunBars(host, m, fmt) {
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day = s => new Date(s + 'T00:00');
  const G0 = m.groups || {}, have = {days: G0.days && G0.days.length, weeks: !!G0.weeks, months: !!G0.months};
  if (!have[SB.period]) SB.period = 'days';
  const G = G0[SB.period] || [], n = G.length;
  if (!n) { host.innerHTML = ''; return; }
  const sig = SB.period + ':' + G.map(g => g.m).join(',');
  const grow = sig !== SB.sig && SB.sig.split(':')[0] !== SB.period ? true : SB.sig === '';
  SB.sig = sig;
  const sel = SB.sel == null || SB.sel >= n ? n - 1 : SB.sel;
  const lab = g => {
    if (SB.period === 'days') { const d = day(g.d); return [String(d.getDate()), d.toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'})]; }
    if (SB.period === 'weeks') { const a = day(g.d), b = day(g.d2); return [`${b.getDate()}/${b.getMonth() + 1}`, `${a.getDate()} ${MON[a.getMonth()]} – ${b.getDate()} ${MON[b.getMonth()]}`]; }
    const d = day(g.d + '-01'); return [MON[d.getMonth()].charAt(0), `${MON[d.getMonth()]} ${d.getFullYear()}`];
  };
  const W = 358, L = 40, R = 308, top = 30, bot = 218, lo = 300, hi = 600;
  const ys = G.map(g => g.m).concat(m.avg != null ? [m.avg] : []);
  const lo2 = Math.min(lo, Math.floor((Math.min(...ys) - 30) / 60) * 60), hi2 = Math.max(hi, Math.ceil((Math.max(...ys) + 30) / 60) * 60);
  const y = v => bot - (v - lo2) / (hi2 - lo2) * (bot - top);
  const slot = (R - L) / n, w = Math.min(16, slot * 0.58);
  let s = `<svg viewBox="0 0 ${W} 250" class="sbsvg" role="img" aria-label="When solar covered the house, ${SB.period}">
    <defs><linearGradient id="sb-night" x1="0" x2="0" y1="1" y2="0"><stop offset="0" stop-color="#0B1026"/><stop offset=".55" stop-color="#27306B"/><stop offset=".86" stop-color="#7C4D9E"/><stop offset="1" stop-color="#F59E0B"/></linearGradient>
    <linearGradient id="sb-sky" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="sbs1"/><stop offset="1" class="sbs2"/></linearGradient>
    <radialGradient id="sb-glow"><stop offset="0" stop-color="#FDE68A" stop-opacity=".9"/><stop offset="1" stop-color="#FDE68A" stop-opacity="0"/></radialGradient></defs>
    <rect x="${L}" y="${top - 4}" width="${R - L}" height="${bot - top + 8}" rx="12" fill="url(#sb-sky)"/>`;
  for (let t = Math.ceil(lo2 / 60) * 60; t <= hi2; t += 60) s += `<line x1="${L}" x2="${R}" y1="${y(t)}" y2="${y(t)}" class="sbgrid"/><text x="${L - 6}" y="${y(t) + 3.5}" text-anchor="end" class="sbax">${fmt(t).replace(':00', '')}</text>`;
  G.forEach((g, i) => {
    const cx = L + slot * (i + .5), on = i === sel, sy = y(g.m), [sh] = lab(g);
    const st0 = grow ? `y:${bot}px;height:0px` : `y:${sy}px;height:${bot - sy}px`, c0 = grow ? `cy:${bot}px` : `cy:${sy}px`;
    s += `<g class="sbcol${on ? ' on' : ''}" data-i="${i}"><rect x="${L + slot * i}" y="${top - 4}" width="${slot}" height="${bot - top + 8}" fill="transparent"/>
      <rect x="${cx - w / 2}" y="${top}" width="${w}" height="${bot - top}" rx="${w / 2}" class="sbtrack"/>
      <rect x="${cx - w / 2}" width="${w}" rx="${w / 2}" fill="url(#sb-night)" class="sbbar" data-y="${sy}" data-h="${bot - sy}" style="${st0}"/>
      <circle cx="${cx}" r="${on ? 22 : 11}" fill="url(#sb-glow)" class="sbsun" data-y="${sy}" style="${c0}"/>
      <circle cx="${cx}" r="${on ? 8.5 : 5.5}" fill="#FBBF24" stroke="#fff" stroke-width="${on ? 2.5 : 1.5}" class="sbsun" data-y="${sy}" style="${c0}"/></g>
      <text x="${cx}" y="240" text-anchor="middle" class="sbx${on ? ' on' : ''}">${n > 12 && i % 2 && SB.period === 'days' ? '' : sh}</text>`;
  });
  if (m.avg != null) { const ay = y(m.avg); s += `<line x1="${L}" x2="${R}" y1="${ay}" y2="${ay}" class="sbavg"/><rect x="${R + 4}" y="${ay - 9}" width="46" height="18" rx="9" fill="#B45309"/><text x="${R + 27}" y="${ay + 3.5}" text-anchor="middle" class="sbavgt">${fmt(m.avg).replace(' am', '')}</text>`; }
  const g = G[sel], sx = L + slot * (sel + .5), sy = y(g.m), tx = Math.max(L, Math.min(R - 64, sx - 32));
  if (!grow) {
    for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; s += `<line x1="${sx + Math.cos(a) * 12}" y1="${sy + Math.sin(a) * 12}" x2="${sx + Math.cos(a) * 16}" y2="${sy + Math.sin(a) * 16}" class="sbray"/>`; }
    s += `<rect x="${tx}" y="${Math.max(0, sy - 44)}" width="64" height="22" rx="11" class="sbtip"/><text x="${tx + 32}" y="${Math.max(0, sy - 44) + 15}" text-anchor="middle" class="sbtipt">${fmt(g.m)}</text>`;
  }
  s += '</svg>';
  const pills = [['days', 'Days', ''], ['weeks', 'Weeks', 'after 2 weeks of mornings'], ['months', 'Months', 'after 2 months of mornings']]
    .map(([k, l, why]) => `<button type="button" data-p="${k}" class="${SB.period === k ? 'on' : ''}"${have[k] ? '' : ` disabled title="Available ${why}"`}>${l}</button>`).join('');
  const [, lg] = lab(g), d = g.diff;
  const sub = SB.period === 'days' ? (d == null ? '' : d === 0 ? 'Same as your average' : `${Math.abs(d)} min ${d > 0 ? 'later' : 'earlier'} than your average`) : `Average of ${g.n} morning${g.n === 1 ? '' : 's'}`;
  const nextUp = !have.weeks ? `Weeks show after 14 mornings (${m.total} so far).` : !have.months ? `Months show after 60 mornings (${m.total} so far).` : '';
  host.innerHTML = `<div class="seg sbseg">${pills}</div>${s}
    <div class="sbread"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24"><circle cx="12" cy="12" r="5" fill="#FBBF24"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2" stroke="#F59E0B" stroke-width="1.8" stroke-linecap="round"/></svg>
      <div><b>${lg} · ${fmt(g.m)}</b><div class="sub">${sub}</div></div></div>
    <div class="sbnote">Tap a column for its time. Columns show how long the morning stayed dark; the sun is when solar covered the house.${nextUp ? ' ' + nextUp : ''}</div>`;
  host.onclick = e => {
    const p = e.target.closest('[data-p]'); if (p && !p.disabled) { SB.period = p.dataset.p; SB.sel = null; sunBars(host, m, fmt); return; }
    const c = e.target.closest('[data-i]'); if (c) { SB.sel = +c.dataset.i; sunBars(host, m, fmt); }
  };
  if (grow) requestAnimationFrame(() => requestAnimationFrame(() => {
    host.querySelectorAll('.sbbar').forEach(r => { r.style.y = r.dataset.y + 'px'; r.style.height = r.dataset.h + 'px'; });
    host.querySelectorAll('.sbsun').forEach(c => { c.style.cy = c.dataset.y + 'px'; });
    setTimeout(() => { SB.sig = sig; if (host.isConnected) sunBars(host, m, fmt); }, 520);   // then the tip and rays
  }));
}


/* fact sheet import */
let IMP = null;
$('im-file').onchange = () => { $('im-clear').hidden = !$('im-file').files.length; };
$('im-clear').onclick = () => { $('im-file').value = ''; $('im-clear').hidden = true; };
$('im-read').onclick = async () => {
  const fd = new FormData(), f = $('im-file').files[0], txt = $('im-text').value.trim();
  if (txt) fd.append('text', txt); else if (f) fd.append('file', f);   // pasted text wins over a chosen file
  else { $('im-preview').hidden = false; $('im-preview').innerHTML = '<div class="pv"><div class="warn">Choose a fact sheet or paste the rates first.</div></div>'; return; }
  const box = $('im-preview'); box.hidden = false; box.innerHTML = '<span class="sub">Reading</span>';
  try {
    const r = await fetch('/api/tariffs/parse', {method: 'POST', body: fd});
    if (r.status === 401) { location.href = '/login'; return; }
    const j = await r.json(); if (!r.ok) throw new Error(j.error);
    IMP = j; renderImport();
  } catch (e) { box.innerHTML = `<div class="pv"><div class="warn">${esc(e.message)}</div></div>`; }
};
/* shared by the importer and first-run setup */
function tariffRows(p) {
  const rows = (list, def, cls) => list.map(x => `<div>${esc(x.name)}<div class="s">${periodTxt(x)}</div></div><div class="v ${cls}">${cents(x.rate)}</div>`).join('') +
    (def != null ? `<div>${list.length ? 'All other times' : 'Any time'}</div><div class="v ${cls}">${cents(def)}</div>` : '<div class="s">not found</div><div></div>');
  return `<h4 class="orange">Import</h4><div class="bill">${rows(p.import_tariffs, p.import_default, 'orange')}</div>
    <h4 class="blue">Export (feed-in)</h4><div class="bill">${rows(p.export_tariffs, p.export_default, 'blue')}</div>
    <h4>Supply</h4><div class="bill"><div>Daily supply charge</div><div class="v">${p.supply_daily != null ? +(p.supply_daily * 100).toFixed(4) + 'c/day' : 'not found'}</div></div>`;
}
function bestSell(p) {  // highest-paying export period, if it fits inside one day
  const b = [...p.export_tariffs].sort((x, y) => y.rate - x.rate)[0];
  return b && b.start < b.end ? b : null;
}
function importBody(p, setWindow) {
  const body = {export_tariffs: p.export_tariffs, import_tariffs: p.import_tariffs,
    plan_name: [p.plan, p.offer_id].filter(Boolean).join(' · ')};
  for (const k of ['export_default', 'import_default', 'supply_daily']) if (p[k] != null) body[k] = p[k];
  const best = bestSell(p);
  if (setWindow && best) { body.window_start = best.start; body.window_end = best.end; }
  return body;
}
function renderImport() {
  const p = IMP, box = $('im-preview'), best = bestSell(p);
  box.innerHTML = `<div class="pv">
    <h4>${esc(p.plan || 'Plan')}${p.offer_id ? ` <span class="sub">· ${esc(p.offer_id)}</span>` : ''}</h4>
    <div class="sub">${[p.retailer, p.distributor, p.release_date && 'from ' + p.release_date].filter(Boolean).map(esc).join(' · ')}</div>
    ${tariffRows(p)}
    ${p.warnings.map(w => `<div class="warn">${esc(w)}</div>`).join('')}
    ${best ? `<label class="check"><input type="checkbox" id="im-win" checked><span>Also set the export window to ${periodTxt(best)} (highest feed-in rate)</span></label>` : ''}
    <div class="acts"><button class="btn sm" id="im-cancel">Cancel</button><button class="btn sm blue" id="im-apply"${p.overlap ? ' disabled' : ''}>Use these tariffs</button></div></div>`;
  $('im-cancel').onclick = () => { box.hidden = true; IMP = null; };
  $('im-apply').onclick = async () => {
    try {
      const s = await api('/api/settings', importBody(p, $('im-win') && $('im-win').checked));
      await tickLive(); tfFill(s); K.formFilled = false; renderControl();
      box.innerHTML = '<div class="pv"><span class="xset">✓ Tariffs updated</span></div>';
      $('im-file').value = ''; $('im-clear').hidden = true; $('im-text').value = '';
      setTimeout(() => { box.hidden = true; }, 4000);
    } catch (e) { alert(e.message); }
  };
}

/* tariff editor */
const TF = {export_tariffs: [], import_tariffs: []};
const TFBOX = {export_tariffs: 'tf-export', import_tariffs: 'tf-import'};
function tfRow(p, i) {
  const r = p.rate === '' || p.rate == null ? '' : +(p.rate * 100).toFixed(4);
  return `<div class="trow" data-i="${i}">
    <label class="tc tcn"><span>Name</span><input class="tn" placeholder="e.g. Peak" value="${esc(p.name)}"></label>
    <label class="tc tcs"><span>From</span><input class="ts" type="time" value="${esc(p.start)}"></label>
    <label class="tc tce"><span>To</span><input class="te" type="time" value="${esc(p.end)}"></label>
    <label class="tc tcd"><span>Days</span><select class="td">${[['all', 'Every day'], ['weekdays', 'Weekdays'], ['weekends', 'Weekends']].map(([v, l]) => `<option value="${v}"${p.days === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    <label class="tc tcr"><span>Rate (c/kWh)</span><input class="tr" type="number" step="any" inputmode="decimal" value="${r}"></label>
    <button class="tx" data-del="${i}" aria-label="Remove period">Remove</button></div>`;
}
function tfRead() {
  for (const k in TFBOX) {
    TF[k] = [...$(TFBOX[k]).querySelectorAll('.trow')].map(el => ({
      name: el.querySelector('.tn').value.trim(), start: el.querySelector('.ts').value, end: el.querySelector('.te').value,
      days: el.querySelector('.td').value, rate: el.querySelector('.tr').value === '' ? '' : +el.querySelector('.tr').value / 100,
    }));
  }
}
/* periods may not overlap: returns [i, j] of the first clashing pair, or null */
function tfSpans(p) {
  const m = t => +t.slice(0, 2) * 60 + +t.slice(3, 5), a = m(p.start), b = m(p.end);
  return a < b ? [[a, b]] : [[a, 1440], [0, b]];
}
function tfOverlap(list) {
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const p = list[i], q = list[j];
    if (!p.start || !p.end || !q.start || !q.end || p.start === p.end || q.start === q.end) continue;
    if (p.days !== 'all' && q.days !== 'all' && p.days !== q.days) continue;
    if (tfSpans(p).some(([a, b]) => tfSpans(q).some(([c, d]) => a < d && c < b))) return [i, j];
  }
  return null;
}
function tfCheck() {
  tfRead();
  let bad = null;
  for (const k in TFBOX) {
    const rows = $(TFBOX[k]).querySelectorAll('.trow'), c = tfOverlap(TF[k]);
    rows.forEach((el, i) => el.classList.toggle('clash', !!c && c.includes(i)));
    if (c && !bad) {
      const n = i => TF[k][i].name || 'Period ' + (i + 1);
      bad = `${k === 'export_tariffs' ? 'Export' : 'Import'}: ${n(c[0])} and ${n(c[1])} overlap. Change the times.`;
    }
  }
  const msg = $('tf-msg');
  msg.className = bad ? 'sub err' : 'sub'; msg.textContent = bad || '';
  $('tf-save').disabled = !!bad;
  return !bad;
}
function tfRender() {
  for (const k in TFBOX) {
    $(TFBOX[k]).innerHTML = TF[k].length ? TF[k].map(tfRow).join('') : `<div class="empty">No periods. One rate applies at all times.</div>`;
    $(TFBOX[k]).onclick = e => { const i = e.target.dataset.del; if (i !== undefined) { tfRead(); TF[k].splice(+i, 1); tfRender(); } };
    $(TFBOX[k]).oninput = $(TFBOX[k]).onchange = tfCheck;
  }
  tfCheck();
}
function tfFill(s) {
  TF.export_tariffs = s.export_tariffs.map(p => ({...p})); TF.import_tariffs = s.import_tariffs.map(p => ({...p}));
  tfRender();
  for (const k of ['export_default', 'import_default']) $('tf-' + k).value = +(s[k] * 100).toFixed(4);
  $('tf-supply_daily').value = s.supply_daily;
  set('tf-plan', esc(s.plan_name || ''));
}
document.querySelectorAll('[data-add]').forEach(b => b.onclick = () => {
  tfRead();
  const k = b.dataset.add;
  TF[k].push(k === 'export_tariffs' ? {name: '', start: '17:00', end: '21:00', days: 'all', rate: ''} : {name: '', start: '15:00', end: '21:00', days: 'all', rate: ''});
  tfRender();
  $(TFBOX[k]).querySelector('.trow:last-child .tn').focus();
});
$('tf-save').onclick = async () => {
  if (!tfCheck()) return;
  const msg = $('tf-msg');
  for (const k in TF) for (const p of TF[k]) if (p.rate === '' || !p.start || !p.end) {
    msg.className = 'sub err'; msg.textContent = 'Every period needs a start time, end time and rate.'; return;
  }
  try {
    const s = await api('/api/settings', {
      export_tariffs: TF.export_tariffs, import_tariffs: TF.import_tariffs,
      export_default: +$('tf-export_default').value / 100, import_default: +$('tf-import_default').value / 100,
      supply_daily: +$('tf-supply_daily').value,
    });
    tfFill(s); msg.className = 'sub ok'; msg.textContent = 'Saved';
    await tickLive();
  } catch (err) { msg.className = 'sub err'; msg.textContent = err.message; }
  setTimeout(() => { msg.textContent = ''; }, 6000);
};

function renderUpdate(u) {
  if (!u) return;
  const day = t => t ? new Date(t * 1000).toLocaleDateString('en-AU', {day: 'numeric', month: 'short', year: 'numeric'}) : '';
  const ver = u.git ? `Version ${esc(u.commit)} (${day(u.time)})` : 'Not a git install. Update manually.';
  const st = u.behind > 0 ? ` · <span class="orange"><b>${u.behind} update${u.behind > 1 ? 's' : ''} available</b></span>`
    : u.error ? ` · ${esc(u.error)}` : u.checked ? ' · up to date' : '';
  set('u-msg', ver + st + (u.updating ? ' · updating' : ''));
  $('u-now').hidden = !(u.git && u.behind > 0);
  $('u-check').disabled = $('u-auto').disabled = !u.git;
  $('u-auto').checked = !!u.auto;
}
$('u-check').onclick = async () => { set('u-msg', 'Checking'); try { renderUpdate(await api('/api/update', {action: 'check'})); } catch (e) { set('u-msg', esc(e.message)); } };
$('u-now').onclick = async () => {
  if (!confirm('Install the update now?\n\nThe app restarts, which takes about a minute. The inverter is set to self-consumption first.')) return;
  try { const r = await api('/api/update', {action: 'now'}); set('u-msg', esc(r.msg)); setTimeout(() => location.reload(), 45000); }
  catch (e) { set('u-msg', `<span class="orange">${esc(e.message)}</span>`); }
};
$('u-auto').onchange = async e => { try { await api('/api/settings', {auto_update: e.target.checked}); } catch (err) { e.target.checked = !e.target.checked; } };

async function loadSystem() {
  let y; try { y = await api('/api/system'); } catch (e) { return; }
  renderUpdate(y.update);
  const remote = !['localhost', '127.0.0.1'].includes(location.hostname);
  set('y-info', `
    <div class="k">Inverter</div><div class="v">${esc(y.inverter)} · port 502</div>
    <div class="k">Running since</div><div class="v">${new Date(y.started * 1000).toLocaleString('en-AU', {weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit'})}</div>
    <div class="k">Readings logged</div><div class="v">${y.readings.toLocaleString()}${y.first ? ' since ' + new Date(y.first * 1000).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'}) : ''}</div>
    <div class="k">Database</div><div class="v">${y.db_mb} MB</div>
    <div class="k">Remote login</div><div class="v">${y.password_set ? 'Password set' + (remote ? ' · <a class="link" href="/logout">Log out</a>' : '') : '<span class="orange">Not set</span> · run <b>python app.py --set-password</b>'}</div>
    <div class="k">Remote (Firebase)</div><div class="v">${esc(y.remote)}${y.remote_push ? ' · pushed ' + tm(y.remote_push) : ''}${y.remote_error ? ' · <span class="orange">' + esc(y.remote_error) + '</span>' : ''}</div>
    ${y.error ? `<div class="k">Last inverter error</div><div class="v orange">${esc(y.error)}</div>` : ''}`);
}
/* remote access */
const RA = {enabled: false};
async function loadRemote(fill) {
  let r; try { r = await api('/api/remote'); } catch (e) { return; }
  RA.enabled = r.enabled;
  $('ra-switch').classList.toggle('on', r.enabled);
  if (fill) { $('ra-site_name').value = r.site_name; $('ra-owner_name').value = r.owner_name; }
  raPeople(r);
  set('ra-proj', r.project ? `· ${esc(r.project)}${r.config_source === 'file' ? ' (built in)' : ''}` : '· not set');
  set('ra-cfgnote', r.config_source === 'file' ? 'Included with this copy of the app. No setup needed.'
    : r.project ? 'Using the config pasted here.' : 'No Firebase project configured. See “Remote access” in the README to create one (free tier).');
  let st;
  if (!r.enabled) st = r.project ? (r.emails.length ? 'Off.' : 'Off. Add a Google email under Full control, then switch it on.') : 'Off. A Firebase project is required (see below).';
  else if (r.state === 'connected') st = `<span class="xset">✓ Connected</span> · updated ${r.last_push ? tm(r.last_push) : '–'}<div class="sub" style="margin-top:4px">On the phone, open <a class="link" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a> and sign in with Google.</div>`;
  else st = `<span class="orange">${esc(r.state)}</span>${r.error ? `<div class="sub">${esc(r.error)}</div>` : ''}`;
  set('ra-status', st);
}
async function saveRemote(extra = {}) {
  const msg = $('ra-msg');
  try {
    await api('/api/remote', {site_name: $('ra-site_name').value, owner_name: $('ra-owner_name').value,
      config: $('ra-config').value, ...extra});
    $('ra-config').value = ''; msg.className = 'sub ok'; msg.textContent = 'Saved';
    setTimeout(() => loadRemote(false), 4000);
  } catch (e) { msg.className = 'sub err'; msg.textContent = e.message; }
  loadRemote(false); setTimeout(() => { msg.textContent = ''; }, 6000);
}
/* people lists: each add/remove saves straight away */
function raPeople(r) {
  RA.emails = r.emails; RA.viewers = r.viewers;
  for (const k of ['emails', 'viewers']) {
    $('ra-list-' + k).innerHTML = r[k].length
      ? r[k].map(e => `<div class="prow"><span>${esc(e)}</span><button class="tx" data-k="${k}" data-e="${esc(e)}" aria-label="Remove ${esc(e)}">✕</button></div>`).join('')
      : `<div class="empty">${k === 'emails' ? 'None. Add your own Google email.' : 'None.'}</div>`;
  }
}
async function raSet(k, list) {
  const pm = $('ra-pmsg'); pm.textContent = '';
  try { raPeople(await api('/api/remote', {[k]: list})); return true; }
  catch (e) { pm.textContent = e.message; return false; }
}
document.querySelectorAll('.padd').forEach(f => f.onsubmit = async e => {
  e.preventDefault();
  const k = f.dataset.list, inp = f.querySelector('input'), v = inp.value.trim().toLowerCase();
  if (!v) return;
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(v)) { $('ra-pmsg').textContent = 'Enter a valid email address.'; return; }
  if (RA[k].includes(v)) { inp.value = ''; return; }
  if (await raSet(k, [...RA[k], v])) inp.value = '';
});
$('remotecard').addEventListener('click', e => {
  const b = e.target.closest('.prow .tx'); if (!b) return;
  raSet(b.dataset.k, RA[b.dataset.k].filter(x => x !== b.dataset.e));
});
$('ra-save').onclick = () => saveRemote();
$('ra-switch').onclick = () => saveRemote({enabled: !RA.enabled});

/* ---------- add-on modules ---------- */
const MOD = {open: {}, list: [], sec: {}};
async function loadModules() {
  try { MOD.list = await api('/api/modules'); } catch (e) { return; }
  renderModules();
}
/* list fields (e.g. solar arrays): one block per row, the text field as its title, the rest in aligned columns */
const capWord = o => String(o).charAt(0).toUpperCase() + String(o).slice(1);
function listInput(x, val) {
  if (x.type === 'select') return `<select data-k="${esc(x.key)}">${x.options.map(o => `<option value="${esc(o)}" ${o === val ? 'selected' : ''}>${esc(capWord(o))}</option>`).join('')}</select>`;
  const t = x.type === 'number' ? 'number' : 'text';
  return `<input type="${t}" data-k="${esc(x.key)}" value="${esc(val ?? '')}"${x.min != null ? ` min="${x.min}"` : ''}${x.max != null ? ` max="${x.max}"` : ''}${t === 'number' ? ' step="any" inputmode="decimal"' : ''}>`;
}
function listRow(f, r, n) {
  const title = f.item.find(x => x.type === 'text'), cols = f.item.filter(x => x !== title);
  return `<div class="fl-row">
    ${title ? `<div class="fl-top"><span class="fl-n">${n}</span><input type="text" data-k="${esc(title.key)}" value="${esc(r[title.key] ?? '')}" placeholder="${esc(title.label)}" aria-label="${esc(title.label)}"><button type="button" class="fl-del" data-act="ldel" aria-label="Remove">Remove</button></div>` : ''}
    <div class="fl-cols" style="grid-template-columns:repeat(${cols.length},minmax(0,1fr))">${cols.map(x => `<label><span>${esc(x.label)}${x.unit ? ` <span class="fu">(${esc(x.unit)})</span>` : ''}</span>${listInput(x, r[x.key] ?? x.default)}</label>`).join('')}</div>
  </div>`;
}
function listField(f, v, id) {
  const rows = Array.isArray(v) && v.length ? v : f.default || [];
  return `<div class="flist" id="${id}" data-min="${f.min || 0}" data-max="${f.max || 20}">
    <div class="fl-head">${esc(f.label)}</div>${f.hint ? `<span class="fh">${esc(f.hint)}</span>` : ''}
    <div class="fl-rows">${rows.map((r, i) => listRow(f, r, i + 1)).join('').replaceAll('class="fl-del"', rows.length <= (f.min || 0) ? 'class="fl-del" hidden' : 'class="fl-del"')}</div>
    <button type="button" class="btn sm fl-add" data-act="ladd"${rows.length >= (f.max || 20) ? ' hidden' : ''}>+ ${esc(f.add || 'Add')}</button>
  </div>`;
}
function listRenumber(box) {
  box.querySelectorAll('.fl-row').forEach((r, i) => { const n = r.querySelector('.fl-n'); if (n) n.textContent = i + 1; });
  const k = box.querySelectorAll('.fl-row').length;
  box.querySelector('.fl-add').hidden = k >= +box.dataset.max;
  box.querySelectorAll('.fl-del').forEach(b => { b.hidden = k <= +box.dataset.min; });
}
/* add / remove a row in place (no re-render, so other edits stay); returns true if it handled the click */
function listClick(b, mods) {
  const act = b.dataset.act; if (act !== 'ladd' && act !== 'ldel') return false;
  const box = b.closest('.flist');
  if (act === 'ldel') b.closest('.fl-row').remove();
  else {
    const mid = b.closest('[data-mod]').dataset.mod, key = box.id.split('-').slice(2).join('-');
    const f = mods.find(m => m.id === mid).settings.find(x => x.key === key);
    const row = Object.fromEntries(f.item.map(x => [x.key, x.type === 'text' ? '' : x.default]));
    box.querySelector('.fl-rows').insertAdjacentHTML('beforeend', listRow(f, row, 0));
    const inp = box.querySelector('.fl-row:last-child input'); if (inp) inp.focus();
  }
  listRenumber(box);
  return true;
}
function listValue(f, box) {
  return [...box.querySelectorAll('.fl-row')].map(r => Object.fromEntries(f.item.map(x => {
    const el = r.querySelector(`[data-k="${x.key}"]`); return [x.key, x.type === 'number' ? +el.value : el.value];
  })));
}
/* "Use my location": fills a lat/lon pair from the browser (needs https or localhost) */
function locRow(m, f, pre) {
  return `<div class="locrow"><button type="button" class="btn sm" data-act="locate" data-lat="${pre}-${esc(m.id)}-${esc(f.key)}" data-lon="${pre}-${esc(m.id)}-${esc(f.locate)}">Use my location</button><span class="sub"></span></div>`;
}
function locateClick(b) {
  if (b.dataset.act !== 'locate') return false;
  const msg = b.nextElementSibling;
  if (!navigator.geolocation || !window.isSecureContext) { msg.textContent = 'Location is only available on the hub computer (localhost) or the https phone page.'; return true; }
  b.disabled = true; msg.textContent = 'Finding location';
  navigator.geolocation.getCurrentPosition(p => {
    document.getElementById(b.dataset.lat).value = p.coords.latitude.toFixed(4);
    document.getElementById(b.dataset.lon).value = p.coords.longitude.toFixed(4);
    msg.textContent = `Accurate to about ${p.coords.accuracy < 1000 ? Math.round(p.coords.accuracy) + ' m' : (p.coords.accuracy / 1000).toFixed(1) + ' km'}. Save settings to keep it.`;
    b.disabled = false;
  }, e => {
    msg.textContent = e.code === 1 ? 'Location permission denied. Allow it in the browser settings, or enter the values by hand.' : 'Location not available. Enter the values by hand.';
    b.disabled = false;
  }, {enableHighAccuracy: true, timeout: 20000, maximumAge: 0});
  return true;
}
function modField(m, f) {
  const v = m.config[f.key], id = `mf-${m.id}-${f.key}`, unit = f.unit ? ` <span class="fu">${esc(f.unit)}</span>` : '';
  const hint = f.hint ? `<span class="fh">${esc(f.hint)}</span>` : '';
  if (f.type === 'bool') return `<label class="cb"><input type="checkbox" id="${id}" ${v ? 'checked' : ''}><span>${esc(f.label)}${hint}</span></label>`;
  if (f.type === 'list') return listField(f, v, id);
  if (f.type === 'select') return `<label><span>${esc(f.label)}</span><select id="${id}">${f.options.map(o => `<option value="${esc(o)}" ${o === v ? 'selected' : ''}>${esc(capWord(o))}</option>`).join('')}</select>${hint}</label>`;
  const t = f.type === 'number' ? 'number' : f.type === 'time' ? 'time' : 'text';
  return `<label${t === 'text' && f.hint && f.hint.length > 40 ? ' class="wide"' : ''}><span>${esc(f.label)}${unit}</span><input type="${t}" id="${id}" value="${esc(v ?? '')}"${f.min != null ? ` min="${f.min}"` : ''}${f.max != null ? ` max="${f.max}"` : ''}${t === 'number' ? ' step="any"' : ''}>${hint}</label>`;
}
/* settings -> sections at each heading; the first tick box of a section is its on/off; "advanced" fields fold away */
function modSections(m) {
  const out = [];
  for (const f of m.settings) {
    if (!f.key) { out.push({label: f.label, fields: [], adv: []}); continue; }
    if (!out.length) out.push({label: 'Settings', fields: [], adv: []});
    out[out.length - 1][f.advanced ? 'adv' : 'fields'].push(f);
  }
  return out;
}
function modForm(m) {
  return modSections(m).map((s, i) => {
    const sw = s.fields[0] && s.fields[0].type === 'bool' && i > 0 ? s.fields[0] : null;
    const tag = sw ? (m.config[sw.key] ? '<span class="mon">On</span>' : '<span class="moff">Off</span>') : '';
    const key = m.id + ':' + i;
    return `<details class="msec" data-sec="${esc(key)}"${MOD.sec[key] ? ' open' : ''}><summary><span>${esc(s.label)}</span>${tag}</summary>
      <div class="form">${s.fields.map(f => modField(m, f) + s.fields.filter(x => x.locate === f.key).map(x => locRow(m, x, 'mf')).join('')).join('')}</div>
      ${s.adv.length ? `<details class="madv"><summary>More options</summary><div class="form">${s.adv.map(f => modField(m, f)).join('')}</div></details>` : ''}
    </details>`;
  }).join('');
}
/* module card: headline, then one fact per line, then rooms and average use */
const modActs = m => Array.isArray(m.actions) ? m.actions : Object.entries(m.actions || {}).map(([id, label]) => ({id, label}));
function modStatus(st) {
  const ls = st.lines && st.lines.length ? st.lines : [st.text];
  return `<div class="mline mhl">${esc(ls[0])}</div>` + ls.slice(1).map(l => `<div class="mline">${esc(l)}</div>`).join('')
    + (st.temps && st.temps.length ? `<div class="mline sub">${st.temps.map(esc).join(' · ')}</div>` : '')
    + (st.use ? `<div class="mline sub">${esc(st.use)}</div>` : '');
}
function renderModules() {
  if (!MOD.list.length) { set('mod-list', '<div class="sub" style="margin-top:10px">No add-ons installed. Add-on files go in <b>modules_local/</b>.</div>'); return; }
  set('mod-list', MOD.list.map(m => {
    const st = m.error ? `<span class="orange">${esc(m.error)}</span>` : m.status && m.status.text ? modStatus(m.status) : (m.enabled ? 'Starting' : 'Off');
    const open = MOD.open[m.id];
    return `<div class="mod" data-mod="${esc(m.id)}">
      <div class="mhead"><div><div class="mname">${esc(m.name)}</div><div class="sub">${esc(m.description)}</div>
        ${m.permissions.includes('inverter') ? '<span class="perm">Can control the battery</span>' : ''}
        <div class="mst">${st}</div></div>
        <button class="switch ${m.enabled ? 'on' : ''}" data-act="toggle" aria-label="${esc(m.name)} on/off"><span></span></button></div>
      <div class="mgrid">${modActs(m).map(a => `<button class="btn sm" data-act="a:${esc(a.id)}"${m.enabled ? '' : ' disabled'}>${esc(a.label)}</button>`).join('')}</div>
      <button class="mset" data-act="settings">${open ? 'Hide settings' : 'Settings'}<span class="chev${open ? ' up' : ''}"></span></button>
      ${open ? `<div class="mform">${modForm(m)}</div>
        <div class="mbtns"><button class="btn sm blue" data-act="save">Save settings</button><span class="sub" id="mm-${esc(m.id)}"></span></div>` : ''}
    </div>`;
  }).join(''));
}
$('mod-list').addEventListener('toggle', e => { const d = e.target.closest && e.target.closest('details.msec'); if (d && e.target === d) MOD.sec[d.dataset.sec] = d.open; }, true);
$('mod-list').onclick = async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  if (listClick(b, MOD.list) || locateClick(b)) return;
  const box = b.closest('[data-mod]'), id = box.dataset.mod, m = MOD.list.find(x => x.id === id), act = b.dataset.act;
  try {
    if (act === 'settings') { MOD.open[id] = !MOD.open[id]; renderModules(); return; }
    if (act === 'toggle') {
      if (!m.enabled && m.permissions.includes('inverter') && !confirm(`${m.name} can control the battery.

Manual modes and the safety rules take priority over it. Turn it on?`)) return;
      MOD.list = await api('/api/modules/' + id, {enabled: !m.enabled});
    } else if (act === 'save') {
      const cfg = {};
      for (const f of m.settings) { if (!f.key) continue; const el = $(`mf-${id}-${f.key}`); if (!el) continue; cfg[f.key] = f.type === 'bool' ? el.checked : f.type === 'list' ? listValue(f, el) : el.value; }
      MOD.list = await api('/api/modules/' + id, {config: cfg});
      MOD.open[id] = false;
    } else if (act.startsWith('a:')) {
      b.disabled = true; MOD.list = await api('/api/modules/' + id, {action: act.slice(2)});
      setTimeout(loadModules, 4000); setTimeout(loadModules, 15000);
    }
    renderModules();
  } catch (err) { const s = $('mm-' + id); if (s) s.textContent = err.message; else alert(err.message); }
};

LOADERS.control = () => { K.formFilled = false; renderControl(); if (LIVE) rvFill(LIVE.settings); };
LOADERS.settings = () => { loadModules(); $('iv-box').load(); loadRemote(true); loadSystem(); if (LIVE) tfFill(LIVE.settings); };

/* ---------------- LOG ---------------- */
const L = {filter: 'All', limit: 200};
const FILTERS = {
  All: () => true,
  Commands: a => !['confirmed', 'login'].includes(a.action),
  Auto: a => a.who === 'Auto',
  Manual: a => a.who !== 'Auto',
  Errors: a => !a.ok || /watchdog|correcting|failed/i.test(a.action + a.why),
};
$('l-filter').innerHTML = Object.keys(FILTERS).map(f => `<button data-f="${f}">${f}</button>`).join('');
$('l-filter').onclick = e => { const f = e.target.dataset.f; if (f) { L.filter = f; LOADERS.log(); } };
$('l-more').onclick = () => { L.limit += 300; LOADERS.log(); };

function sessions(acts) {
  const out = []; let open = null;
  for (const a of acts) {  // oldest first
    const isTarget = /^(self-consumption|hold|force )/.test(a.action);
    if (a.action.startsWith('force discharge')) {
      if (!open) open = {start: a.ts, who: a.who, why: a.why};
    } else if (open && (isTarget || a.action === 'app start')) {
      out.push({...open, end: a.ts, stop: a.action === 'app start' ? 'app restarted' : a.why});
      open = null;
    }
  }
  if (open) out.push({...open, end: null, stop: 'still running'});
  return out.reverse();
}

/* overnight draw log: 30 nights, running average, tap a night to open it */
const OL = {data: null, sel: null};
const nightName = (k, long) => new Date(k + 'T00:00').toLocaleDateString('en-AU', long ? {weekday: 'long', day: 'numeric', month: 'long'} : {weekday: 'short', day: 'numeric', month: 'short'});
async function loadNightLog() {
  try { OL.data = await api('/api/overnight/log?days=30'); } catch (e) { set('ol-range', esc(e.message)); return; }
  const {nights, summary: m} = OL.data, n = m.running_n;
  set('ol-hours', `(${hhmm12(m.from)}–${hhmm12(m.until)})`);
  set('ol-last', m.last ? kwh(m.last.load) : '–');
  set('ol-runl', `${n}-night average`);
  set('ol-run', m.running != null ? kwh(m.running) : '–');
  set('ol-avgl', `${m.count}-night average`);
  set('ol-avg', m.avg != null ? kwh(m.avg) : '–');
  set('ol-range', m.count ? `Low ${kwh(m.min.load)} (${nightName(m.min.night)}) · High ${kwh(m.max.load)} (${nightName(m.max.night)}) · ${kwh(m.imp)} imported overnight`
    : 'No full nights logged yet.');
  const old = nights.slice().reverse();   // oldest first for the chart
  draw('c-overnight', 'bar', old.map(r => nightName(r.night).replace(/^\w+ /, '')), [
    {...line(`${n}-night average`, old.map(r => r.avg), COL.ink, false), type: 'line', borderWidth: 1.5, spanGaps: true, order: 0},
    {...bar('Load', old.map(r => r.complete || r.running ? r.load : null), COL.load), order: 1},
  ], {...chartOpts((v, axis) => v == null ? '–' : (axis ? +v.toFixed(1) : v.toFixed(1)) + ' kWh', {xticks: 8}),
    onClick: (e, els) => { if (els.length) openNight(nights.length - 1 - els[0].index); }});
  set('ol-table', '<tr><th>Night</th><th>Load</th><th>Import</th><th>SoC</th><th>Avg</th></tr>' + nights.map((r, i) => {
    if (!(r.secs > 0) && !r.running) return '';   // no data that night
    const has = r.secs > 0, part = has && !r.complete ? ' <span class="hint">part</span>' : '';
    return `<tr data-i="${i}" class="${i === OL.sel ? 'on' : ''}"><td>${nightName(r.night)}${r.running ? ' <span class="hint">tonight</span>' : part}</td>
      <td>${has ? kwh(r.load) : '<span class="mute">–</span>'}</td><td class="${r.imp > 0.05 ? 'orange' : ''}">${has ? kwh(r.imp) : ''}</td>
      <td>${has && r.soc_start != null ? `${Math.round(r.soc_start)}→${Math.round(r.soc_end)}%` : ''}</td>
      <td class="mute">${r.avg != null ? r.avg.toFixed(1) : ''}</td></tr>`;
  }).join(''));
  if (OL.sel != null) openNight(OL.sel, true);
}
async function openNight(i, quiet) {
  const nights = OL.data && OL.data.nights; if (!nights || !nights[i]) return;
  OL.sel = i;
  const r = nights[i];
  $('ol-day').hidden = false;
  $('ol-prev').disabled = i >= nights.length - 1; $('ol-next').disabled = i <= 0;
  document.querySelectorAll('#ol-table tr[data-i]').forEach(tr => tr.classList.toggle('on', +tr.dataset.i === i));
  set('ol-dlabel', `${nightName(r.night)} → ${hhmm12(OL.data.summary.until)}`);
  const vsAvg = r.avg != null && r.complete ? r.load - r.avg : null;
  set('ol-dkv', r.secs > 0 ? `
    <div class="k">Load</div><div class="v">${kwh(r.load)}${vsAvg != null && r.avg_n > 1 ? ` <span class="hint">(${vsAvg >= 0 ? '+' : '−'}${Math.abs(vsAvg).toFixed(1)} vs average)</span>` : ''}</div>
    <div class="k">From battery</div><div class="v">${kwh(r.dis)}</div>
    <div class="k">From grid (import)</div><div class="v ${r.imp > 0.05 ? 'orange' : ''}">${kwh(r.imp)}</div>
    <div class="k">SoC</div><div class="v">${r.soc_start != null ? `${socTxt(r.soc_start)} → ${socTxt(r.soc_end)}` : '–'}</div>
    <div class="k">Peak load</div><div class="v">${r.peak_w != null ? (r.peak_w / 1000).toFixed(2) + ' kW' : '–'}</div>
    <div class="k">Running average</div><div class="v">${r.avg != null ? `${kwh(r.avg)} <span class="hint">(${r.avg_n} nights)</span>` : '–'}</div>
    <div class="k">Data</div><div class="v">${(r.secs / 3600).toFixed(1)} h of ${((r.end - r.start) / 3600).toFixed(0)} h${r.complete ? '' : r.running ? ' · in progress' : ' · incomplete, excluded from averages'}</div>`
    : '<div class="k">No data logged for this night.</div><div></div>');
  if (!quiet) $('ol-day').scrollIntoView({behavior: 'smooth', block: 'nearest'});
  let rows = [];
  if (r.secs > 0) { try { rows = await api(`/api/power?start=${r.start}&end=${r.end}&step=600`); } catch (e) { /* empty chart */ } }
  if (OL.sel !== i) return;
  powerChart('c-night', rows);
}
$('ol-table').onclick = e => { const tr = e.target.closest('tr[data-i]'); if (tr) openNight(+tr.dataset.i); };
$('ol-prev').onclick = () => openNight(OL.sel + 1, true);
$('ol-next').onclick = () => openNight(OL.sel - 1, true);

LOADERS.log = async () => {
  loadNightLog();
  $('l-filter').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.f === L.filter));
  let acts;
  try { acts = await api(`/api/actions?limit=${L.limit}`); } catch (e) { set('l-list', `<div class="empty">${esc(e.message)}</div>`); return; }
  let hist = acts;
  try { hist = await api(`/api/actions?limit=3000&since=${Date.now() / 1000 - 45 * 86400}`); } catch (e) { /* use acts */ }
  const ss = sessions(hist.slice().reverse()).slice(0, 12);
  set('l-sessions', ss.length ? ss.map(x => {
    const d = new Date(x.start * 1000).toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'});
    const len = (x.end || Date.now() / 1000) - x.start;
    return `<div class="sess"><div><b>${d}</b> · ${tm(x.start)} → ${x.end ? tm(x.end) : 'now'}<div class="w">${esc(x.who)}: ${esc(x.why)} · stopped: ${esc(x.stop)}</div></div><div class="v">${dur(len)}</div></div>`;
  }).join('') : '<div class="empty">No forced discharge sessions yet.</div>');

  const list = acts.filter(FILTERS[L.filter]);
  let html = '', day = null, open = false;
  for (const a of list) {
    const d = new Date(a.ts * 1000).toLocaleDateString('en-AU', {weekday: 'long', day: 'numeric', month: 'long'});
    if (d !== day) { if (open) html += '</div>'; html += `<div class="day">${d}</div><div class="logcard">`; day = d; open = true; }
    html += `<div class="ent ${a.ok ? '' : 'f'}"><div class="t">${tm(a.ts)}</div><div>
      <div class="a"><span class="who ${a.who === 'Auto' ? '' : 'tim'}">${esc(a.who)}</span>${esc(a.action)}${a.ok ? '' : ' ✗'}</div>
      <div class="w">${esc(a.why)}${a.detail ? ' · ' + esc(a.detail) : ''}</div></div></div>`;
  }
  if (open) html += '</div>';
  set('l-list', html || '<div class="empty">No entries.</div>');
  $('l-more').hidden = acts.length < L.limit;
};

/* ---------------- inverter connection (Control card + setup) ---------------- */
function invWidget(el, onSaved) {
  const p = el.id;
  el.innerHTML = `
    <div class="ivrow"><input id="${p}-host" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="e.g. 192.168.1.50" aria-label="Inverter IP address">
      <button class="btn sm" id="${p}-find">Find</button><button class="btn sm" id="${p}-test">Test</button></div>
    <div class="ivfound" id="${p}-found" hidden></div>
    <div class="ivres" id="${p}-res" hidden></div>
    <div class="formfoot" style="margin-top:12px"><span class="sub" id="${p}-msg"></span><button class="btn blue" id="${p}-save">Save</button></div>`;
  const host = $(p + '-host'), res = $(p + '-res'), msg = $(p + '-msg'), found = $(p + '-found');
  const kw = w => (w / 1000).toFixed(1) + ' kW';
  const ok = r => {
    res.hidden = false; res.className = 'ivres';
    res.innerHTML = `<div class="ivok">✓ Connected</div><div class="pair">
      <div class="tile"><div class="tl">SoC</div><div class="tv">${Math.round(r.soc)}%</div></div>
      <div class="tile"><div class="tl">Solar</div><div class="tv">${kw(r.pv)}</div></div>
      <div class="tile"><div class="tl">Load</div><div class="tv">${kw(r.load)}</div></div>
      <div class="tile"><div class="tl">Grid</div><div class="tv">${kw(Math.abs(r.grid))} ${r.grid > 50 ? 'export' : r.grid < -50 ? 'import' : ''}</div></div></div>`;
  };
  const fail = e => { res.hidden = false; res.className = 'ivres bad'; res.textContent = e; };
  el.load = () => api('/api/inverter').then(d => {
    el.dataset.saved = d.host || '';
    if (document.activeElement !== host) host.value = d.host || '';
    if (d.reading) ok(d.reading);
  }).catch(() => {});
  el.load();
  $(p + '-find').onclick = async e => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Scanning';
    found.hidden = false; found.innerHTML = '<span class="sub">Scanning the local network for port 502</span>';
    try {
      const d = await api('/api/inverter/scan', {});
      found.innerHTML = d.found.length
        ? `<span class="sub">Found on ${esc(d.subnet)}:</span>` + d.found.map(h => `<button class="chip" data-h="${esc(h)}">${esc(h)}</button>`).join('')
        : `<span class="sub">No device on ${esc(d.subnet)} answered on port 502. Check that the WiNet-S is on the network, or find it in the router's DHCP list (it often shows as "espressif").</span>`;
      if (d.found.length === 1 && !host.value) { host.value = d.found[0]; $(p + '-test').click(); }
    } catch (err) { found.innerHTML = `<span class="sub err">${esc(err.message)}</span>`; }
    b.disabled = false; b.textContent = 'Find';
  };
  found.onclick = e => { const h = e.target.dataset.h; if (h) { host.value = h; $(p + '-test').click(); } };
  $(p + '-test').onclick = async e => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Testing';
    res.hidden = false; res.className = 'ivres'; res.innerHTML = '<span class="sub">Reading the inverter. An incorrect IP address times out after about 15 s.</span>';
    try { const d = await api('/api/inverter/test', {host: host.value.trim()}); d.ok ? ok(d.reading) : fail(d.error); }
    catch (err) { fail(err.message); }
    b.disabled = false; b.textContent = 'Test';
  };
  el.save = async () => {
    const d = await api('/api/inverter', {host: host.value.trim()});
    el.dataset.saved = d.host || '';
    await tickLive();
    return d;
  };
  el.hostValue = () => host.value.trim();
  $(p + '-save').onclick = async () => {
    try { await el.save(); msg.className = 'sub ok'; msg.textContent = 'Saved'; onSaved && onSaved(); }
    catch (err) { msg.className = 'sub err'; msg.textContent = err.message; }
    setTimeout(() => { msg.textContent = ''; }, 6000);
  };
}
invWidget($('iv-box'));

/* ---------------- app card: theme, setup, tour ---------------- */
function redrawCharts() {
  for (const k in CHARTS) { CHARTS[k].destroy(); delete CHARTS[k]; }
  if (['home', 'energy', 'earnings'].includes(TAB)) LOADERS[TAB]();
}
$('y-theme').onclick = e => {
  const v = e.target.dataset.v; if (!v) return;
  localStorage.setItem('theme', v); applyTheme(); redrawCharts();
};
darkMq.addEventListener('change', () => { if (themePref() === 'auto') { applyTheme(); redrawCharts(); } });
$('y-setup').onclick = () => obOpen();
$('y-tour').onclick = () => tourStart();

/* ---------------- first-run setup ---------------- */
const OB = {i: 0, parsed: null, applied: false};
const num = id => +$(id).value;
const OB_STEPS = [
  {btn: 'Start', html: () => `<img class="oblogo" src="/static/icon.svg" alt="">
    <h2 id="ob-h">Welcome to Sundown</h2>
    <p>Sundown force-discharges the battery during the evening export window, down to a stop SoC that covers the overnight load. Every reading and command is logged, so the results can be checked against the bill.</p>
    <p>Setup takes about two minutes. The inverter is not changed until automatic control is turned on.</p>`},

  {html: () => `<h2 id="ob-h">Connect your inverter</h2>
    <p>Sundown reads and controls the inverter through the Sungrow WiNet-S dongle (Modbus TCP, port 502). Press <b>Find</b> to scan the local network, or enter the IP address.</p>
    <div id="ob-iv"></div>
    <div class="note">If Amber SmartShift or another service controls the battery, turn its battery control off first. Two controllers will override each other.</div>`,
   init: () => { invWidget($('ob-iv')); $('ob-iv-save').hidden = true; },
   save: async () => {
     const el = $('ob-iv'), h = el.hostValue();
     if (!h) return 'Enter the inverter IP address or press Find. Setup can also be skipped and finished later.';
     if (h !== el.dataset.saved) await el.save();
   }},

  {html: s => `<h2 id="ob-h">Your battery</h2>
    <p>These can be changed later in Control.</p>
    <div class="form">
      <label>Battery capacity (kWh)<input type="number" step="0.1" id="ob-kwh" value="${s.battery_kwh}"></label>
      <label>Discharge power (W)<input type="number" step="100" id="ob-pw" value="${s.max_power}"></label>
      <label>Min SoC (%)<input type="number" id="ob-floor" value="${s.floor_soc}"></label>
    </div>
    <div class="note">Set the same min SoC (discharge limit) in iSolarCloud. The inverter enforces it even if this app stops.</div>`,
   save: async s => {
     const floor = num('ob-floor');
     await api('/api/settings', {battery_kwh: num('ob-kwh'), max_power: num('ob-pw'), floor_soc: floor, stop_soc: Math.max(s.stop_soc, floor)});
   }},

  {html: s => `<h2 id="ob-h">Your electricity plan</h2>
    <p>Upload the retailer's Energy Fact Sheet, or paste the rates from their website. The values are shown for checking before they are saved.</p>
    <input type="file" id="ob-file" accept=".pdf,.txt,application/pdf,text/plain" aria-label="Fact sheet">
    <textarea id="ob-text" rows="4" placeholder="Or paste the rates here"></textarea>
    <div style="display:flex;justify-content:flex-end;margin-top:8px"><button class="btn sm blue" id="ob-read">Read</button></div>
    <div class="pv" id="ob-tf"><h4>Current tariffs${s.plan_name ? ' · ' + esc(s.plan_name) : ''}</h4>${tariffRows(s)}</div>`,
   init: () => {
     $('ob-read').onclick = async () => {
       const fd = new FormData(), f = $('ob-file').files[0], t = $('ob-text').value.trim();
       if (t) fd.append('text', t); else if (f) fd.append('file', f); else { $('ob-err').textContent = 'Choose a fact sheet or paste the rates first.'; return; }
       $('ob-err').textContent = ''; $('ob-tf').innerHTML = '<span class="sub">Reading</span>';
       try {
         const r = await fetch('/api/tariffs/parse', {method: 'POST', body: fd}), j = await r.json();
         if (!r.ok) throw new Error(j.error);
         OB.parsed = j; OB.applied = false;
         $('ob-tf').innerHTML = `<h4>Found${j.plan ? ' · ' + esc(j.plan) : ''}</h4>${tariffRows(j)}${j.warnings.map(w => `<div class="warn">${esc(w)}</div>`).join('')}
           <div class="sub" style="margin-top:10px">${j.overlap ? 'Fix the overlapping periods before using these rates.' : 'Press Next to save these rates.'}</div>`;
       } catch (e) { $('ob-tf').innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
     };
   },
   save: async () => {
     if (OB.parsed && !OB.applied) {
       if (OB.parsed.overlap) return 'These periods overlap. Correct the text, or skip this step and set the tariffs in Settings.';
       await api('/api/settings', importBody(OB.parsed, true));
       OB.applied = true;
     }
   }},

  {html: s => `<h2 id="ob-h">Export window and reserve</h2>
    <p>The battery is force-discharged during the export window, down to the stop SoC. The remaining charge supplies the overnight load.</p>
    <div class="form">
      <label>From<input type="time" id="ob-ws" value="${s.window_start}"></label>
      <label>To<input type="time" id="ob-we" value="${s.window_end}"></label>
    </div>
    <div class="lbl" style="margin-top:18px">Stop SoC</div>
    <label class="choice"><input type="radio" name="ob-rv" value="smart"${s.reserve_mode === 'smart' ? ' checked' : ''}><span><b>Smart (recommended)</b>
      <span>Logs the overnight load and sets the stop SoC to the average plus a buffer. Uses the fixed value below until ${s.learn_nights} nights are logged.</span></span></label>
    <label class="choice"><input type="radio" name="ob-rv" value="fixed"${s.reserve_mode !== 'smart' ? ' checked' : ''}><span><b>Fixed</b>
      <span>The same stop SoC every night.</span></span></label>
    <div class="form">
      <label>Stop SoC (%)<input type="number" id="ob-stop" value="${s.stop_soc}"></label>
      <label>Buffer (kWh)<input type="number" step="0.1" id="ob-buf" value="${s.reserve_buffer_kwh}"></label>
    </div>
    <label class="check"><input type="checkbox" id="ob-lta"${s.learn_then_auto ? ' checked' : ''}><span>Turn on automatic control once enough nights are logged</span></label>`,
   init: () => {
     const sync = () => { const smart = document.querySelector('input[name=ob-rv]:checked').value === 'smart';
       $('ob-buf').closest('label').hidden = !smart; $('ob-lta').closest('label').hidden = !smart; };
     document.querySelectorAll('input[name=ob-rv]').forEach(r => r.onchange = sync); sync();
   },
   save: async () => {
     const smart = document.querySelector('input[name=ob-rv]:checked').value === 'smart';
     const body = {window_start: $('ob-ws').value, window_end: $('ob-we').value, reserve_mode: smart ? 'smart' : 'fixed', stop_soc: num('ob-stop')};
     if (smart) Object.assign(body, {reserve_buffer_kwh: num('ob-buf'), learn_then_auto: $('ob-lta').checked});
     else body.learn_then_auto = false;
     await api('/api/settings', body);
   }},

  {html: s => `<h2 id="ob-h">Remote access <span class="hint">(optional)</span></h2>
    <p>Monitor and control the system from a phone. Sign-in uses a Google account.</p>
    <div id="ob-ra"><span class="sub">Checking</span></div>`,
   init: async () => {
     let r; try { r = await api('/api/remote'); } catch (e) { return; }
     OB.ra = r;
     $('ob-ra').innerHTML = !r.project
       ? `<div class="note">Remote access needs a Firebase project, and none is configured. See "Remote access" in the README to set one up later. Press Next to continue.</div>`
       : `<div class="form">
          <label>Your name<input id="ob-ra-name" maxlength="24" value="${esc(r.owner_name === 'Me' ? '' : r.owner_name)}" placeholder="e.g. Tim"></label>
          <label>Battery name<input id="ob-ra-site" maxlength="40" value="${esc(r.site_name)}"></label>
        </div>
        <div class="form" style="grid-template-columns:1fr"><label>Your Google email (full control)<input type="email" id="ob-ra-email" value="${esc(r.emails[0] || '')}" placeholder="you@gmail.com" autocomplete="email"></label></div>
        <label class="check"><input type="checkbox" id="ob-ra-on"${r.enabled || !r.emails.length ? ' checked' : ''}><span>Turn on remote access</span></label>
        <div class="note info">On the phone, open <b>${esc(r.url)}</b> and sign in with that Google account. Other people (full control or view only) can be added later in Settings → Remote access.</div>`;
   },
   save: async () => {
     const r = OB.ra; if (!r || !r.project) return;
     const email = $('ob-ra-email').value.trim().toLowerCase(), on = $('ob-ra-on').checked;
     if (!email) { if (on) return 'Enter a Google email, or untick "Turn on remote access" to skip.'; return; }
     if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) return 'Enter a valid email address.';
     const emails = [email, ...r.emails.filter(e => e !== email)];
     const body = {emails, enabled: on, site_name: $('ob-ra-site').value};
     if ($('ob-ra-name').value.trim()) body.owner_name = $('ob-ra-name').value.trim();
     OB.ra = await api('/api/remote', body);
   }},

  {btn: 'Finish', html: s => {
     const best = bestSell(s);
     return `<img class="oblogo" src="/static/icon.svg" alt="">
    <h2 id="ob-h">Setup complete</h2>
    <div class="obsum">
      <div class="k">Inverter</div><div class="v">${LIVE && LIVE.inverter ? esc(LIVE.inverter) : '<span class="orange">not set</span>'}</div>
      <div class="k">Battery</div><div class="v">${s.battery_kwh} kWh · min SoC ${s.floor_soc}%</div>
      <div class="k">Export window</div><div class="v">${winLabel(s)} · ${+(s.max_power / 1000).toFixed(1)} kW</div>
      <div class="k">Best feed-in rate</div><div class="v">${best ? cents(best.rate) + ' · ' + periodTxt(best) : cents(s.export_default)}</div>
      <div class="k">Stop SoC</div><div class="v">${s.reserve_mode === 'smart' ? `smart, + ${s.reserve_buffer_kwh} kWh buffer` : `fixed, ${s.stop_soc}%`}</div>
      <div class="k">Remote access</div><div class="v">${OB.ra && OB.ra.enabled ? 'on · ' + esc(OB.ra.emails[0] || '') : 'off'}</div>
    </div>
    <div class="note info">Automatic control is <b>${s.control_enabled ? 'on' : 'off'}</b>.${s.control_enabled ? '' : s.learn_then_auto
      ? ` Sundown is logging. Control turns on after ${s.learn_nights} nights are logged.`
      : ' Sundown is logging only. Turn on control in the Control tab when ready.'}</div>
    <label class="check"><input type="checkbox" id="ob-tour" checked><span>Show the quick tour</span></label>`;
   },
   save: async () => { await obFinish($('ob-tour').checked); return 'closed'; }},
];
function obOpen() {
  OB.i = 0; OB.parsed = null; OB.applied = false; OB.ra = null;
  $('ob').hidden = false; document.body.classList.add('noscroll');
  obRender();
}
function obClose() { $('ob').hidden = true; document.body.classList.remove('noscroll'); }
function obRender() {
  const st = OB_STEPS[OB.i], s = LIVE ? LIVE.settings : {};
  $('ob-dots').innerHTML = OB_STEPS.map((_, i) => `<i class="${i <= OB.i ? 'on' : ''}"></i>`).join('');
  $('ob-body').innerHTML = st.html(s) + '<div class="sub err" id="ob-err"></div>';
  $('ob-back').style.visibility = OB.i ? '' : 'hidden';
  $('ob-next').textContent = st.btn || 'Next';
  $('ob-skip').style.visibility = OB.i === OB_STEPS.length - 1 ? 'hidden' : '';
  st.init && st.init(s);
  $('ob-body').scrollTop = 0;
}
$('ob-next').onclick = async () => {
  const st = OB_STEPS[OB.i], b = $('ob-next');
  b.disabled = true;
  try {
    const err = st.save ? await st.save(LIVE.settings) : null;
    if (err === 'closed') return;
    if (err) { $('ob-err').textContent = err; return; }
    await tickLive();
    OB.i++; obRender();
  } catch (e) { $('ob-err').textContent = e.message; }
  finally { b.disabled = false; }
};
$('ob-back').onclick = () => { if (OB.i) { OB.i--; obRender(); } };
$('ob-skip').onclick = () => obFinish(false);
async function obFinish(tour) {
  try { await api('/api/settings', {setup_done: true}); } catch (e) { /* still close */ }
  obClose();
  await tickLive();
  if (TAB === 'control' || TAB === 'settings') LOADERS[TAB]();
  if (tour) tourStart();
}

/* ---------------- quick tour ---------------- */
const TOUR = [
  ['home', 'Home', 'Live solar, load, grid and battery. Net for today (export earnings minus import and the supply charge), tonight’s export window, and a slider to hold extra reserve for tonight only.'],
  ['energy', 'Energy', 'Energy in kWh or dollars by day, week, month or year, with the grid bill calculated from the tariffs.'],
  ['earnings', 'Earnings', 'Export window earnings, night by night.'],
  ['control', 'Control', 'Automatic control on or off, timed manual modes, and the export window and stop SoC settings. The red button turns control off and returns the inverter to self-consumption.'],
  ['settings', 'Settings', 'Inverter connection, tariffs, remote access, add-ons, updates and appearance.'],
  ['log', 'Log', 'Every command with who issued it, when and why, plus each forced discharge session.'],
];
let TI = 0;
function tourStart() { TI = 0; $('tour').hidden = false; tourRender(); }
function tourEnd() { $('tour').hidden = true; location.hash = 'home'; }
function tourRender() {
  const [tab, h, p] = TOUR[TI];
  if (location.hash.slice(1) !== tab) location.hash = tab;
  const a = document.querySelector(`#tabs a[data-tab="${tab}"]`).getBoundingClientRect();
  Object.assign($('tour-ring').style, {left: a.left - 4 + 'px', top: a.top - 4 + 'px', width: a.width + 8 + 'px', height: a.height + 8 + 'px'});
  $('tour-n').textContent = `${TI + 1} of ${TOUR.length}`;
  $('tour-h').textContent = h; $('tour-p').textContent = p;
  $('tour-back').style.visibility = TI ? '' : 'hidden';
  $('tour-next').textContent = TI === TOUR.length - 1 ? 'Done' : 'Next';
}
$('tour-next').onclick = () => { if (TI === TOUR.length - 1) tourEnd(); else { TI++; tourRender(); } };
$('tour-back').onclick = () => { if (TI) { TI--; tourRender(); } };
$('tour-x').onclick = tourEnd;
window.addEventListener('resize', () => { if (!$('tour').hidden) tourRender(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('tour').hidden) tourEnd(); });

/* ---------------- start ---------------- */
document.querySelectorAll('[data-go]').forEach(a => a.addEventListener('click', e => {
  e.preventDefault(); location.hash = a.dataset.go;
  if (a.dataset.scroll) setTimeout(() => $(a.dataset.scroll).scrollIntoView({behavior: 'smooth'}), 50);
}));
clock(); setInterval(clock, 15000);
tickLive().then(() => {
  show(location.hash.slice(1) || 'home');
  if (LIVE && !LIVE.settings.setup_done) obOpen();  // first run
});
setInterval(tickLive, 3000);
setInterval(() => { if (TAB === 'home') loadSummary(); }, 30000);
setInterval(() => { if (TAB === 'home') loadHomeCharts(); }, 60000);
setInterval(() => {
  if (TAB === 'energy' && E.offset === 0 && E.period !== 'Custom') LOADERS.energy();
  if (TAB === 'earnings' && N.offset === 0 && N.period !== 'Custom') LOADERS.earnings();
  if (TAB === 'log') LOADERS.log();
  if (TAB === 'settings') { loadSystem(); loadRemote(false); }
}, 60000);
// charts measure their labels on first draw; redraw once the Inter font has loaded so nothing gets clipped
document.fonts && document.fonts.ready.then(() => Object.values(CHARTS).forEach(c => c.resize()));
