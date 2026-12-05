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
const TITLES = {home: 'Home', energy: 'Energy', earnings: 'Earnings', control: 'Control', log: 'Log'};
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
    line('House', rows.map(r => r.load / 1000), COL.load, false),
    line('Export', rows.map(r => Math.max(r.grid, 0) / 1000), COL.exp, true),
    line('Import', rows.map(r => -Math.max(-r.grid, 0) / 1000), COL.imp, true),
  ], chartOpts(kwFmt));
}
function socChart(id, rows, stop) {
  const fmt = (v, axis) => `${Math.round(v)}% · ${(v / 100 * capOf()).toFixed(axis ? 0 : 1)} kWh`;
  draw(id, 'line', rows.map(r => tm(r.t)), [
    {...line('Battery', rows.map(r => r.soc), COL.ink, false)},
    {...line(`Stop ${socTxt(stop)}`, rows.map(() => stop), COL.mute, false), borderWidth: 1.5, borderDash: [5, 4], pointHoverRadius: 0},
  ], chartOpts(fmt, {ymin: 0, ymax: 100}));
}

/* ---------------- live + status ---------------- */
function statusOf(d) {
  const r = d.reading;
  if (!r || d.age > 30 || d.read_fails >= 3) return ['err', 'No inverter'];
  const t = d.target || '';
  if (!d.control_enabled) return r.mode === 2 ? ['buy', 'Off · inverter forced'] : ['', 'Off · logging only'];
  const who = d.override ? 'Manual' : 'Auto';
  if (t.startsWith('force discharge')) return ['sell', who + ' · Selling'];
  if (t.startsWith('force charge')) return ['buy', who + ' · Charging'];
  if (t.startsWith('hold')) return ['', who + ' · Hold'];
  return ['self', who + ' · Self-use'];
}
function banner(msg) { $('banner').hidden = !msg; if (msg) $('banner').textContent = msg; }

async function tickLive() {
  try { LIVE = await api('/api/live'); } catch (e) {
    $('status').className = 'status err'; $('statusText').textContent = 'App offline';
    banner('Can’t reach the battery app. Is it running on the PC?');
    return;
  }
  const d = LIVE;
  const [cls, txt] = statusOf(d);
  $('status').className = 'status ' + cls; $('statusText').textContent = txt;
  banner(!d.inverter ? 'No inverter set up yet. Add its IP in Control → Inverter.' :
    !d.reading ? 'Waiting for the first inverter reading…' :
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
  set('h-gridsub', r.grid > 50 ? '<span class="blue">Selling</span>' : r.grid < -50 ? '<span class="orange">Buying</span>' : 'Balanced');
  set('h-bat', kwHtml(r.bat));
  set('h-batsub', r.bat > 50 ? 'Charging' : r.bat < -50 ? 'Discharging' : 'Idle');
  const stored = r.soc / 100 * cap, usable = Math.max(0, (r.soc - s.floor_soc) / 100 * cap);
  set('h-soc', `${r.soc.toFixed(0)}% <span class="sec">${stored.toFixed(1)} kWh</span>`);
  set('h-kwh', `${usable.toFixed(1)} kWh usable above the ${s.floor_soc}% floor · ${cap} kWh battery`);
  $('h-fill').style.width = Math.min(100, r.soc) + '%';
  $('h-mark').style.left = stop + '%'; set('h-markl', `Stop ${socTxt(stop)}`);
  const avail = Math.max(0, (r.soc - stop) / 100 * cap), wr = sellRate(s, at(new Date(), s.window_start));
  set('h-avail', `${avail.toFixed(1)} kWh above stop SoC · worth ≈ ${money(avail * wr, false)} at ${cents(wr)}`);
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
    set('t-main', 'Control is off'); set('t-sub', 'Turn on automatic control in the Control tab to sell in the window.');
  } else if (now < ws) {
    set('t-main', `Starts in ${dur((ws - now) / 1000)}`);
    const wr = sellRate(s, ws);
    set('t-sub', `${avail.toFixed(1)} kWh ready to sell · ≈ ${money(avail * wr, false)} at ${cents(wr)}`);
  } else if (now < we) {
    const selling = (d.target || '').startsWith('force discharge');
    set('t-main', `<span class="blue">${money(n ? n.usd : 0)}</span> <small>so far</small>`);
    set('t-sub', `${kwh(n ? n.kwh : 0)} exported · ${dur((we - now) / 1000)} left · ` +
      (selling ? `selling down to ${socTxt(stop)}` : `stopped: ${esc(d.target)}`));
  } else {
    set('t-main', `<span class="blue">${money(n ? n.usd : 0)}</span> <small>earned</small>`);
    set('t-sub', n && n.soc_start != null ? `${kwh(n.kwh)} exported · battery ${socTxt(n.soc_start)} → ${socTxt(n.soc_end)}` : 'No data for tonight’s window');
  }
  renderExtra();
}

async function loadSummary() {
  try { SUM = await api('/api/summary'); } catch (e) { return; }
  const t = SUM.today, net = t.net_usd;
  set('h-earned', money(net));
  set('h-net', `${money(t.exp_usd, false)} earned − ${money(t.imp_usd, false)} bought − ${money(t.supply_usd, false)} supply`); $('h-earned').className = 'hero ' + (net >= -0.005 ? 'blue' : 'orange');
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
  if (!X.dirty) $('x-range').value = saved;
  const v = +$('x-range').value, base = rv.base, stop = Math.min(100, base + v);
  const kept = (stop - base) / 100 * capOf(), rate = sellRate(s, at(now, s.window_start));
  set('x-val', v ? `+${v}% · ${kept.toFixed(1)} kWh` : 'Off');
  let note = `Left in battery: <b>${socTxt(stop)}</b>` + (v ? ` · <span class="orange">−${money(kept * rate, false)}</span>` : '');
  if (X.busy) note += ' · saving…';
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
  const ex = rv.extra ? ` <span class="xset">+${socTxt(rv.extra)} extra tonight</span>` : '';
  if (rv.source === 'smart') t = `Smart reserve: stopping at <b>${socBoth(rv.stop)}</b> = avg ${kwh(rv.avg)} (last ${rv.count} nights) + ${kwh(s.reserve_buffer_kwh)} buffer above the ${s.floor_soc}% floor.${ex}`;
  else if (rv.source === 'learning') t = `Learning: <b>${rv.count} of ${rv.learn_nights}</b> nights logged. Using fixed ${socBoth(rv.stop)} until then.${ex}`;
  else if (rv.smart_stop != null) t = `Fixed stop ${socBoth(rv.stop)}. Smart would use <b>${socTxt(rv.smart_stop)}</b> (avg ${kwh(rv.avg)} + ${kwh(s.reserve_buffer_kwh)} buffer).${ex}`;
  else t = `Fixed stop ${socBoth(rv.stop)}. Smart reserve needs a full night of data first.${ex}`;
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
    ['Earned', money(t.exp_usd), 'blue'], ['Grid cost', money(-t.imp_usd), 'orange'],
    ['Supply charge', money(-t.supply_usd), 'orange'], ['Net', money(t.net_usd), t.net_usd >= 0 ? 'blue' : 'orange'],
  ] : [
    ['Exported', kwh(t.exp), 'blue'], ['Imported', kwh(t.imp), 'orange'], ['Solar made', kwh(t.pv), ''], ['House used', kwh(t.load), ''],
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
    t.export_by.map(p => billLine('Sell', p) + `<div class="v blue">${money(p.usd)}</div>`).join('') +
    t.import_by.map(p => billLine('Buy', p) + `<div class="v orange">${money(-p.usd)}</div>`).join('') +
    `<div>Daily supply charge<div class="s">${t.supply_days} day${t.supply_days === 1 ? '' : 's'} × ${s ? money(s.supply_daily, false) : ''}</div></div><div class="v orange">${money(-t.supply_usd)}</div>
     <div class="tot">Net</div><div class="v tot ${t.net_usd >= 0 ? 'blue' : 'orange'}">${money(t.net_usd)}</div>`);
  set('e-more', `
    <div>Solar made</div><div class="v">${kwh(t.pv)}</div>
    <div>House used</div><div class="v">${kwh(t.load)}</div>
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
      '<div class="tot blue" style="border:0;padding:0">Sell</div><div></div>' +
      s.export_tariffs.map(p => row(p, 'blue')).join('') + row({name: 'All other times', rate: s.export_default}, '') +
      '<div class="tot orange">Buy</div><div class="tot"></div>' +
      s.import_tariffs.map(p => row(p, 'orange')).join('') + row({name: s.import_tariffs.length ? 'All other times' : 'Any time', rate: s.import_default}, 'orange') +
      `<div class="tot">Supply charge</div><div class="v tot">${+(s.supply_daily * 100).toFixed(4)}c/day</div>`);
  }
  const R = range(N);
  set('n-label', R.label);
  let rows;
  try { rows = await api(`/api/nightly?start=${R.a}&end=${R.b}`); } catch (e) { set('n-label', 'Error: ' + esc(e.message)); return; }
  const withData = rows.filter(r => r.secs > 0);
  const tot = withData.reduce((a, r) => a + r.usd, 0), k = withData.reduce((a, r) => a + r.kwh, 0);
  set('n-herol', `Earned in export window · ${esc(R.label)}`);
  set('n-hero', money(tot)); $('n-hero').className = 'hero ' + (tot >= 0 ? 'blue' : 'orange');
  set('n-kwh', kwh(k));
  set('n-avg', withData.length ? `${money(tot / withData.length)} · ${kwh(k / withData.length)}` : '–');
  draw('c-nightly', 'bar', rows.map(r => bucketLabel(r.d, 'day', R.days)), [bar('Earned', rows.map(r => r.usd), COL.exp)],
    chartOpts(v => '$' + v.toFixed(2), {legend: false, xticks: 16}));
  set('n-table', '<tr><th>Night</th><th>Battery</th><th>Exported</th><th>Earned</th></tr>' + (withData.length ? withData.slice().reverse().map(r =>
    `<tr><td>${new Date(r.d + 'T00:00').toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'})}</td>
     <td>${r.soc_start.toFixed(0)}% → ${r.soc_end.toFixed(0)}%</td><td>${kwh(r.kwh)}</td><td class="blue">${money(r.usd)}</td></tr>`).join('')
    : '<tr><td colspan="4" class="empty">No export-window data in this period yet.</td></tr>'));
};

/* ---------------- CONTROL ---------------- */
const MODES = [['auto', 'Auto'], ['self', 'Self-use'], ['sell', 'Sell'], ['charge', 'Charge'], ['hold', 'Hold']];
const DURS = [['15m', 15], ['30m', 30], ['1h', 60], ['2h', 120], ['4h', 240], ['No limit', 0]];
const K = {mode: null, dur: 60, formFilled: false};
$('k-seg').innerHTML = MODES.map(([v, l]) => `<button data-m="${v}">${l}</button>`).join('');
$('k-dur').innerHTML = DURS.map(([l, m]) => `<button data-d="${m}">${l}</button>`).join('');
$('k-seg').onclick = e => { const m = e.target.dataset.m; if (m) { K.mode = m; renderControl(); } };
$('k-dur').onclick = e => { const d = e.target.dataset.d; if (d) { K.dur = +d; renderControl(); } };

function modeDesc(m, s) {
  const stop = effStop(LIVE), p = (s.max_power / 1000).toFixed(1) + ' kW';
  return {
    auto: `Sells at ${p} from ${winLabel(s)} down to ${stop}%, self-use the rest of the time.`,
    self: 'Battery only powers the house. No selling.',
    sell: `Sells to the grid at ${p} now, down to ${stop}%.`,
    charge: `Charges the battery at ${p} from solar and grid.`,
    hold: 'Battery stays put. House runs off solar and grid.',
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
    <div class="k">Inverter now</div><div class="v">${esc(inverterText(d.reading))}</div>
    <div class="k">App wants</div><div class="v">${esc(d.target)}${d.target !== 'not controlling' ? (d.confirmed ? ' <span class="sub" style="color:var(--green)">✓ confirmed</span>' : ' <span class="sub">sending…</span>') : ''}</div>
    <div class="k">Export window</div><div class="v">${winLabel(s)} · ${inWin ? '<span class="blue">active now</span>' : now < at(now, s.window_start) ? 'starts ' + hhmm12(s.window_start) : 'done for today'}</div>
    <div class="k">Stop / floor</div><div class="v">${socTxt(effStop(d))}${d.reserve.extra ? ` <span class="xset">(+${d.reserve.extra}% tonight)</span>` : ''} <span class="sub">(${{smart: 'smart', learning: 'fixed · learning', fixed: 'fixed'}[d.reserve.source]})</span> / ${s.floor_soc}%</div>
    ${d.error ? `<div class="k">Last error</div><div class="v orange">${esc(d.error)}</div>` : ''}`);

  if (!K.mode) K.mode = ov ? ov.mode : 'auto';
  $('k-seg').querySelectorAll('button').forEach(b => { b.classList.toggle('on', b.dataset.m === K.mode); b.disabled = !on; });
  $('k-dur').querySelectorAll('button').forEach(b => b.classList.toggle('on', +b.dataset.d === K.dur));
  set('k-desc', on ? modeDesc(K.mode, s) : 'Turn on automatic control (switch above) to use modes.');
  const lbl = MODES.find(m => m[0] === K.mode)[1], durL = DURS.find(x => x[1] === K.dur)[0];
  $('k-durwrap').hidden = !on || K.mode === 'auto';
  set('k-start', K.dur ? `Start ${lbl} · ${durL}` : `Start ${lbl} · until I change it`);
  set('k-durnote', K.dur ? "Goes back to Auto by itself when the time’s up." : 'Stays on until you pick another mode. An app restart goes back to Auto.');
  $('k-ovr').hidden = !ov;
  if (ov) {
    const ml = MODES.find(m => m[0] === ov.mode)[1];
    set('k-ovr', `<span>${ml} ${ov.until ? `until ${tm(ov.until)} · ${dur(ov.until - d.now)} left` : '· no time limit'}</span><button id="k-auto">Back to Auto</button>`);
    $('k-auto').onclick = () => act(() => api('/api/override', {mode: 'auto'}), () => { K.mode = 'auto'; });
  }
  if (!K.formFilled) fillForm(s);
}
async function act(fn, after) {
  try { await fn(); after && after(); } catch (e) { alert(e.message); }
  await tickLive(); if (TAB === 'log') LOADERS.log();
}
$('k-switch').onclick = () => {
  const on = LIVE && LIVE.control_enabled;
  if (!on && !confirm('Turn on automatic control?\n\nThe app will force-discharge the battery in the export window and switch the inverter between modes.')) return;
  act(() => api('/api/control', {enabled: !on}), () => { K.mode = 'auto'; });
};
$('k-start').onclick = () => act(() => api('/api/override', {mode: K.mode, minutes: K.dur}));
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
  const msg = $('s-msg');
  try {
    const s = await api('/api/settings', body);
    fillForm(s); msg.className = 'sub ok'; msg.textContent = 'Saved';
    await tickLive();
  } catch (err) { msg.className = 'sub err'; msg.textContent = err.message; }
  setTimeout(() => { msg.textContent = ''; }, 5000);
};

/* overnight reserve */
const RV = {mode: null};
$('rv-mode').onclick = e => { const v = e.target.dataset.v; if (v) { RV.mode = v; renderReserve(); } };
function rvFill(s) {
  RV.mode = s.reserve_mode;
  for (const k of ['learn_nights', 'reserve_buffer_kwh', 'reserve_until', 'stop_soc']) $('rv-' + k).value = s[k];
  $('rv-learn_then_auto').checked = s.learn_then_auto;
  renderReserve();
}
function renderReserve() {
  const d = LIVE; if (!d || !d.reserve) return;
  const s = d.settings, rv = d.reserve, mode = RV.mode || s.reserve_mode;
  $('rv-mode').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === mode));
  const buf = +$('rv-reserve_buffer_kwh').value || s.reserve_buffer_kwh;
  const calc = rv.avg != null ? `${s.floor_soc}% floor + (avg ${kwh(rv.avg)} over ${rv.count} night${rv.count === 1 ? '' : 's'} + ${kwh(buf)} buffer) ÷ ${s.battery_kwh} kWh` : '';
  let t;
  if (rv.source === 'smart') t = `Tonight the battery stops selling at <b>${socBoth(rv.base)}</b><div class="sub">${calc}</div><div class="sub" style="margin-top:6px">Keeps learning: uses your latest ${rv.learn_nights} full nights, updated every morning, so it follows the seasons.</div>`;
  else if (mode === 'smart') t = `Learning: <b>${rv.count} of ${rv.learn_nights}</b> full nights logged. Until then it uses the fixed ${s.stop_soc}%.` + (rv.avg != null ? `<div class="sub">So far it would be ${rv.smart_stop}% = ${calc}</div>` : '');
  else t = `Using the fixed stop SoC <b>${rv.stop}%</b>.` + (rv.avg != null ? `<div class="sub">Smart would be ${rv.smart_stop}% = ${calc}${rv.ready ? '' : ` · ${rv.count} of ${rv.learn_nights} nights logged`}</div>` : `<div class="sub">No full night logged yet (${hhmm12(s.window_end)}–${hhmm12(s.reserve_until)}).</div>`);
  if (!d.control_enabled && s.learn_then_auto) t += `<div class="sub blue" style="margin-top:6px">Automatic control turns on by itself after night ${rv.learn_nights}${s.learn_started ? ' (waiting since ' + new Date(s.learn_started * 1000).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'}) + ')' : ''}.</div>`;
  set('rv-status', t);
  $('rv-autowrap').hidden = d.control_enabled;
}
$('rv-save').onclick = async () => {
  const msg = $('rv-msg');
  try {
    const s = await api('/api/settings', {
      reserve_mode: RV.mode, learn_nights: +$('rv-learn_nights').value, reserve_buffer_kwh: +$('rv-reserve_buffer_kwh').value,
      reserve_until: $('rv-reserve_until').value, stop_soc: +$('rv-stop_soc').value, learn_then_auto: $('rv-learn_then_auto').checked,
    });
    await tickLive(); rvFill(s); K.formFilled = false; renderControl();
    msg.className = 'sub ok'; msg.textContent = 'Saved';
  } catch (err) { msg.className = 'sub err'; msg.textContent = err.message; }
  setTimeout(() => { msg.textContent = ''; }, 6000);
};

/* fact sheet import */
let IMP = null;
$('im-file').onchange = () => { $('im-clear').hidden = !$('im-file').files.length; };
$('im-clear').onclick = () => { $('im-file').value = ''; $('im-clear').hidden = true; };
$('im-read').onclick = async () => {
  const fd = new FormData(), f = $('im-file').files[0], txt = $('im-text').value.trim();
  if (txt) fd.append('text', txt); else if (f) fd.append('file', f);   // pasted text wins over a chosen file
  else { $('im-preview').hidden = false; $('im-preview').innerHTML = '<div class="pv"><div class="warn">Choose a fact sheet or paste the plan text first.</div></div>'; return; }
  const box = $('im-preview'); box.hidden = false; box.innerHTML = '<span class="sub">Reading…</span>';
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
  return `<h4 class="orange">Buy</h4><div class="bill">${rows(p.import_tariffs, p.import_default, 'orange')}</div>
    <h4 class="blue">Sell</h4><div class="bill">${rows(p.export_tariffs, p.export_default, 'blue')}</div>
    <h4>Supply</h4><div class="bill"><div>Daily supply charge</div><div class="v">${p.supply_daily != null ? +(p.supply_daily * 100).toFixed(4) + 'c/day' : 'not found'}</div></div>`;
}
function bestSell(p) {  // highest-paying sell period, if it fits inside one day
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
    ${best ? `<label class="check"><input type="checkbox" id="im-win" checked><span>Also set the export window to ${periodTxt(best)} (best sell rate)</span></label>` : ''}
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
    <input class="tn" placeholder="Name, e.g. Peak" value="${esc(p.name)}" aria-label="Name">
    <input class="ts" type="time" value="${esc(p.start)}" aria-label="From">
    <input class="te" type="time" value="${esc(p.end)}" aria-label="To">
    <select class="td" aria-label="Days">${[['all', 'Every day'], ['weekdays', 'Weekdays'], ['weekends', 'Weekends']].map(([v, l]) => `<option value="${v}"${p.days === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
    <input class="tr" type="number" step="any" placeholder="c/kWh" value="${r}" aria-label="Price c/kWh">
    <button class="tx" data-del="${i}" aria-label="Remove">✕</button></div>`;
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
      bad = `${k === 'export_tariffs' ? 'Sell' : 'Buy'}: ${n(c[0])} and ${n(c[1])} overlap. Change the times.`;
    }
  }
  const msg = $('tf-msg');
  msg.className = bad ? 'sub err' : 'sub'; msg.textContent = bad || '';
  $('tf-save').disabled = !!bad;
  return !bad;
}
function tfRender() {
  for (const k in TFBOX) {
    $(TFBOX[k]).innerHTML = TF[k].length ? TF[k].map(tfRow).join('') : `<div class="empty">No periods: one price all day.</div>`;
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
    msg.className = 'sub err'; msg.textContent = 'Every period needs a from, to and price'; return;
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
  const ver = u.git ? `Version ${esc(u.commit)} (${day(u.time)})` : 'Not installed with git clone: update by hand';
  const st = u.behind > 0 ? ` · <span class="orange"><b>${u.behind} update${u.behind > 1 ? 's' : ''} available</b></span>`
    : u.error ? ` · ${esc(u.error)}` : u.checked ? ' · up to date' : '';
  set('u-msg', ver + st + (u.updating ? ' · updating…' : ''));
  $('u-now').hidden = !(u.git && u.behind > 0);
  $('u-check').disabled = $('u-auto').disabled = !u.git;
  $('u-auto').checked = !!u.auto;
}
$('u-check').onclick = async () => { set('u-msg', 'Checking…'); try { renderUpdate(await api('/api/update', {action: 'check'})); } catch (e) { set('u-msg', esc(e.message)); } };
$('u-now').onclick = async () => {
  if (!confirm('Update now?\n\nThe app restarts (about a minute); the battery goes to self-use meanwhile.')) return;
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
    <div class="k">App running since</div><div class="v">${new Date(y.started * 1000).toLocaleString('en-AU', {weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit'})}</div>
    <div class="k">Readings logged</div><div class="v">${y.readings.toLocaleString()}${y.first ? ' since ' + new Date(y.first * 1000).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'}) : ''}</div>
    <div class="k">Database</div><div class="v">${y.db_mb} MB</div>
    <div class="k">Phone / remote login</div><div class="v">${y.password_set ? 'Password set' + (remote ? ' · <a class="link" href="/logout">Log out</a>' : '') : '<span class="orange">Not set</span> · run <b>python app.py --set-password</b>'}</div>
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
  set('ra-cfgnote', r.config_source === 'file' ? 'Comes with this copy of the app. Nothing to set up.'
    : r.project ? 'Using the config pasted here.' : 'No Firebase set up. See “Remote access” in the README to make your own (free), or get a copy of the app that has it built in.');
  let st;
  if (!r.enabled) st = r.project ? (r.emails.length ? 'Off.' : 'Off. Add your Google email under Full control, then switch it on.') : 'Off. Needs a Firebase project first (see below).';
  else if (r.state === 'connected') st = `<span class="xset">✓ Connected</span> · updated ${r.last_push ? tm(r.last_push) : '–'}<div class="sub" style="margin-top:4px">On your phone open <a class="link" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a> and sign in with Google.</div>`;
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
      : `<div class="empty">${k === 'emails' ? 'No one yet. Add your own Google email.' : 'No one.'}</div>`;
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
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(v)) { $('ra-pmsg').textContent = "That isn't an email address"; return; }
  if (RA[k].includes(v)) { inp.value = ''; return; }
  if (await raSet(k, [...RA[k], v])) inp.value = '';
});
$('remotecard').addEventListener('click', e => {
  const b = e.target.closest('.prow .tx'); if (!b) return;
  raSet(b.dataset.k, RA[b.dataset.k].filter(x => x !== b.dataset.e));
});
$('ra-save').onclick = () => saveRemote();
$('ra-switch').onclick = () => saveRemote({enabled: !RA.enabled});

LOADERS.control = () => { $('iv-box').load(); loadRemote(true); K.formFilled = false; renderControl(); loadSystem(); if (LIVE) { tfFill(LIVE.settings); rvFill(LIVE.settings); } };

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
  set('ol-runl', `${n}-night avg`);
  set('ol-run', m.running != null ? kwh(m.running) : '–');
  set('ol-avgl', `${m.count}-night avg`);
  set('ol-avg', m.avg != null ? kwh(m.avg) : '–');
  set('ol-range', m.count ? `Low ${kwh(m.min.load)} (${nightName(m.min.night)}) · High ${kwh(m.max.load)} (${nightName(m.max.night)}) · ${kwh(m.imp)} bought from grid overnight`
    : 'No full nights logged yet.');
  const old = nights.slice().reverse();   // oldest first for the chart
  draw('c-overnight', 'bar', old.map(r => nightName(r.night).replace(/^\w+ /, '')), [
    {...line(`${n}-night avg`, old.map(r => r.avg), COL.ink, false), type: 'line', borderWidth: 1.5, spanGaps: true, order: 0},
    {...bar('House', old.map(r => r.complete || r.running ? r.load : null), COL.load), order: 1},
  ], {...chartOpts((v, axis) => v == null ? '–' : (axis ? +v.toFixed(1) : v.toFixed(1)) + ' kWh', {xticks: 8}),
    onClick: (e, els) => { if (els.length) openNight(nights.length - 1 - els[0].index); }});
  set('ol-table', '<tr><th>Night</th><th>House</th><th>Grid</th><th>Battery</th><th>Avg</th></tr>' + nights.map((r, i) => {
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
    <div class="k">House used</div><div class="v">${kwh(r.load)}${vsAvg != null && r.avg_n > 1 ? ` <span class="hint">(${vsAvg >= 0 ? '+' : '−'}${Math.abs(vsAvg).toFixed(1)} vs avg)</span>` : ''}</div>
    <div class="k">From battery</div><div class="v">${kwh(r.dis)}</div>
    <div class="k">From grid</div><div class="v ${r.imp > 0.05 ? 'orange' : ''}">${kwh(r.imp)}</div>
    <div class="k">Battery</div><div class="v">${r.soc_start != null ? `${socTxt(r.soc_start)} → ${socTxt(r.soc_end)}` : '–'}</div>
    <div class="k">Peak house load</div><div class="v">${r.peak_w != null ? (r.peak_w / 1000).toFixed(2) + ' kW' : '–'}</div>
    <div class="k">Running avg</div><div class="v">${r.avg != null ? `${kwh(r.avg)} <span class="hint">(${r.avg_n} nights)</span>` : '–'}</div>
    <div class="k">Data</div><div class="v">${(r.secs / 3600).toFixed(1)} h of ${((r.end - r.start) / 3600).toFixed(0)} h${r.complete ? '' : r.running ? ' · in progress' : ' · incomplete, not in averages'}</div>`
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
  }).join('') : '<div class="empty">No forced-discharge sessions yet.</div>');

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
  set('l-list', html || '<div class="empty">Nothing here.</div>');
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
      <div class="tile"><div class="tl">Battery</div><div class="tv">${Math.round(r.soc)}%</div></div>
      <div class="tile"><div class="tl">Solar</div><div class="tv">${kw(r.pv)}</div></div>
      <div class="tile"><div class="tl">House</div><div class="tv">${kw(r.load)}</div></div>
      <div class="tile"><div class="tl">Grid</div><div class="tv">${kw(Math.abs(r.grid))} ${r.grid > 50 ? 'out' : r.grid < -50 ? 'in' : ''}</div></div></div>`;
  };
  const fail = e => { res.hidden = false; res.className = 'ivres bad'; res.textContent = e; };
  el.load = () => api('/api/inverter').then(d => {
    el.dataset.saved = d.host || '';
    if (document.activeElement !== host) host.value = d.host || '';
    if (d.reading) ok(d.reading);
  }).catch(() => {});
  el.load();
  $(p + '-find').onclick = async e => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Finding…';
    found.hidden = false; found.innerHTML = '<span class="sub">Looking on your network…</span>';
    try {
      const d = await api('/api/inverter/scan', {});
      found.innerHTML = d.found.length
        ? `<span class="sub">Found on ${esc(d.subnet)}:</span>` + d.found.map(h => `<button class="chip" data-h="${esc(h)}">${esc(h)}</button>`).join('')
        : `<span class="sub">Nothing on ${esc(d.subnet)} answered on port 502. Check the WiNet-S is on your Wi-Fi, or look for it in your router's device list (it often shows as "espressif").</span>`;
      if (d.found.length === 1 && !host.value) { host.value = d.found[0]; $(p + '-test').click(); }
    } catch (err) { found.innerHTML = `<span class="sub err">${esc(err.message)}</span>`; }
    b.disabled = false; b.textContent = 'Find';
  };
  found.onclick = e => { const h = e.target.dataset.h; if (h) { host.value = h; $(p + '-test').click(); } };
  $(p + '-test').onclick = async e => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Testing…';
    res.hidden = false; res.className = 'ivres'; res.innerHTML = '<span class="sub">Talking to the inverter… (a wrong IP takes about 15 s)</span>';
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
    <p>Sundown sells your battery into the evening peak, then keeps enough back to run the house overnight. It logs everything, so you can check it against your bill.</p>
    <p>Setup takes about two minutes. Nothing changes on your inverter until you switch automatic control on yourself.</p>`},

  {html: () => `<h2 id="ob-h">Connect your inverter</h2>
    <p>Sundown talks to the Sungrow WiNet-S dongle over your Wi-Fi. Press <b>Find</b> to search your network, or type its IP address.</p>
    <div id="ob-iv"></div>
    <div class="note">Using Amber SmartShift or another battery service? Turn its battery control off first, or the two will fight.</div>`,
   init: () => { invWidget($('ob-iv')); $('ob-iv-save').hidden = true; },
   save: async () => {
     const el = $('ob-iv'), h = el.hostValue();
     if (!h) return 'Enter the inverter IP (or press Find). You can also skip setup and do it later.';
     if (h !== el.dataset.saved) await el.save();
   }},

  {html: s => `<h2 id="ob-h">Your battery</h2>
    <p>These keep the battery safe. You can change them later in Control.</p>
    <div class="form">
      <label>Battery size (kWh)<input type="number" step="0.1" id="ob-kwh" value="${s.battery_kwh}"></label>
      <label>Max export power (W)<input type="number" step="100" id="ob-pw" value="${s.max_power}"></label>
      <label>Lowest charge, floor (%)<input type="number" id="ob-floor" value="${s.floor_soc}"></label>
    </div>
    <div class="note">Set the same minimum charge (battery discharge limit) in iSolarCloud. That's the hard safety floor that holds even if this app stops.</div>`,
   save: async s => {
     const floor = num('ob-floor');
     await api('/api/settings', {battery_kwh: num('ob-kwh'), max_power: num('ob-pw'), floor_soc: floor, stop_soc: Math.max(s.stop_soc, floor)});
   }},

  {html: s => `<h2 id="ob-h">Your electricity plan</h2>
    <p>Upload your retailer's Energy Fact Sheet, or paste the rates from their website. You check them before they're used.</p>
    <input type="file" id="ob-file" accept=".pdf,.txt,application/pdf,text/plain" aria-label="Fact sheet">
    <textarea id="ob-text" rows="4" placeholder="or paste the plan's rates here"></textarea>
    <div style="display:flex;justify-content:flex-end;margin-top:8px"><button class="btn sm blue" id="ob-read">Read</button></div>
    <div class="pv" id="ob-tf"><h4>Current tariffs${s.plan_name ? ' · ' + esc(s.plan_name) : ''}</h4>${tariffRows(s)}</div>`,
   init: () => {
     $('ob-read').onclick = async () => {
       const fd = new FormData(), f = $('ob-file').files[0], t = $('ob-text').value.trim();
       if (t) fd.append('text', t); else if (f) fd.append('file', f); else { $('ob-err').textContent = 'Choose a fact sheet or paste the rates first.'; return; }
       $('ob-err').textContent = ''; $('ob-tf').innerHTML = '<span class="sub">Reading…</span>';
       try {
         const r = await fetch('/api/tariffs/parse', {method: 'POST', body: fd}), j = await r.json();
         if (!r.ok) throw new Error(j.error);
         OB.parsed = j; OB.applied = false;
         $('ob-tf').innerHTML = `<h4>Found${j.plan ? ' · ' + esc(j.plan) : ''}</h4>${tariffRows(j)}${j.warnings.map(w => `<div class="warn">${esc(w)}</div>`).join('')}
           <div class="sub" style="margin-top:10px">${j.overlap ? 'Fix the overlap before using these.' : 'Press Next to use these.'}</div>`;
       } catch (e) { $('ob-tf').innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
     };
   },
   save: async () => {
     if (OB.parsed && !OB.applied) {
       if (OB.parsed.overlap) return 'These periods overlap. Fix the text, or skip this step and set tariffs in Control.';
       await api('/api/settings', importBody(OB.parsed, true));
       OB.applied = true;
     }
   }},

  {html: s => `<h2 id="ob-h">When to sell</h2>
    <p>Sundown sells from the battery during your export window, down to a stop level. The house runs on what's left overnight.</p>
    <div class="form">
      <label>Sell from<input type="time" id="ob-ws" value="${s.window_start}"></label>
      <label>Until<input type="time" id="ob-we" value="${s.window_end}"></label>
    </div>
    <div class="lbl" style="margin-top:18px">How much to keep for overnight</div>
    <label class="choice"><input type="radio" name="ob-rv" value="smart"${s.reserve_mode === 'smart' ? ' checked' : ''}><span><b>Learn it (recommended)</b>
      <span>Logs your overnight use, then keeps your average plus a buffer. Until it has ${s.learn_nights} nights, it uses the stop level below.</span></span></label>
    <label class="choice"><input type="radio" name="ob-rv" value="fixed"${s.reserve_mode !== 'smart' ? ' checked' : ''}><span><b>Fixed level</b>
      <span>Always stop selling at the same battery level.</span></span></label>
    <div class="form">
      <label>Stop selling at (%)<input type="number" id="ob-stop" value="${s.stop_soc}"></label>
      <label>Buffer on top (kWh)<input type="number" step="0.1" id="ob-buf" value="${s.reserve_buffer_kwh}"></label>
    </div>
    <label class="check"><input type="checkbox" id="ob-lta"${s.learn_then_auto ? ' checked' : ''}><span>Switch automatic control on by itself once learning is done</span></label>`,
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

  {html: s => `<h2 id="ob-h">Remote control <span class="hint">(optional)</span></h2>
    <p>Check and control your battery from your phone when you're away. You sign in on the phone with your Google account.</p>
    <div id="ob-ra"><span class="sub">Checking…</span></div>`,
   init: async () => {
     let r; try { r = await api('/api/remote'); } catch (e) { return; }
     OB.ra = r;
     $('ob-ra').innerHTML = !r.project
       ? `<div class="note">Remote needs a Firebase project, and this copy hasn't got one. You can set it up later: see "Remote access" in the README. Press Next to carry on.</div>`
       : `<div class="form">
          <label>Your name<input id="ob-ra-name" maxlength="24" value="${esc(r.owner_name === 'Me' ? '' : r.owner_name)}" placeholder="e.g. Tim"></label>
          <label>Battery name<input id="ob-ra-site" maxlength="40" value="${esc(r.site_name)}"></label>
        </div>
        <div class="form" style="grid-template-columns:1fr"><label>Your Google email (full control)<input type="email" id="ob-ra-email" value="${esc(r.emails[0] || '')}" placeholder="you@gmail.com" autocomplete="email"></label></div>
        <label class="check"><input type="checkbox" id="ob-ra-on"${r.enabled || !r.emails.length ? ' checked' : ''}><span>Turn remote control on</span></label>
        <div class="note info">On your phone open <b>${esc(r.url)}</b> and sign in with that Google account. Add other people (full control or view only) later in Control → Remote access.</div>`;
   },
   save: async () => {
     const r = OB.ra; if (!r || !r.project) return;
     const email = $('ob-ra-email').value.trim().toLowerCase(), on = $('ob-ra-on').checked;
     if (!email) { if (on) return 'Enter your Google email, or untick "Turn remote control on" to skip.'; return; }
     if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) return "That isn't an email address.";
     const emails = [email, ...r.emails.filter(e => e !== email)];
     const body = {emails, enabled: on, site_name: $('ob-ra-site').value};
     if ($('ob-ra-name').value.trim()) body.owner_name = $('ob-ra-name').value.trim();
     OB.ra = await api('/api/remote', body);
   }},

  {btn: 'Finish', html: s => {
     const best = bestSell(s);
     return `<img class="oblogo" src="/static/icon.svg" alt="">
    <h2 id="ob-h">You're set up</h2>
    <div class="obsum">
      <div class="k">Inverter</div><div class="v">${LIVE && LIVE.inverter ? esc(LIVE.inverter) : '<span class="orange">not set</span>'}</div>
      <div class="k">Battery</div><div class="v">${s.battery_kwh} kWh · floor ${s.floor_soc}%</div>
      <div class="k">Selling</div><div class="v">${winLabel(s)} · up to ${+(s.max_power / 1000).toFixed(1)} kW</div>
      <div class="k">Best sell rate</div><div class="v">${best ? cents(best.rate) + ' · ' + periodTxt(best) : cents(s.export_default)}</div>
      <div class="k">Overnight</div><div class="v">${s.reserve_mode === 'smart' ? `learn, + ${s.reserve_buffer_kwh} kWh buffer` : `stop at ${s.stop_soc}%`}</div>
      <div class="k">Remote</div><div class="v">${OB.ra && OB.ra.enabled ? 'on · ' + esc(OB.ra.emails[0] || '') : 'off'}</div>
    </div>
    <div class="note info">Automatic control is <b>${s.control_enabled ? 'on' : 'off'}</b>.${s.control_enabled ? '' : s.learn_then_auto
      ? ` Sundown is logging and learning. It will switch on by itself after ${s.learn_nights} nights.`
      : ' Sundown is only logging. Switch it on in Control when you\u2019re ready.'}</div>
    <label class="check"><input type="checkbox" id="ob-tour" checked><span>Show me around (quick tour)</span></label>`;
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
  if (TAB === 'control') LOADERS.control();
  if (tour) tourStart();
}

/* ---------------- quick tour ---------------- */
const TOUR = [
  ['home', 'Home', 'Live solar, house, grid and battery. Your net for today (export earnings minus grid buys and the daily supply charge), and tonight\u2019s export, with a slider to keep extra in the battery for a hungry night.'],
  ['energy', 'Energy', 'Energy in kWh or dollars by day, week, month or year, with your grid bill worked out from your tariffs.'],
  ['earnings', 'Earnings', 'What each evening\u2019s export window earned, night by night.'],
  ['control', 'Control', 'Switch automatic control on or off, run a manual mode for a set time, and change settings, tariffs and remote access. The red button always puts the battery back to normal self-use.'],
  ['log', 'Log', 'Every command: who did it, when and why. Plus each export session from start to finish.'],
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
  if (TAB === 'control') { loadSystem(); loadRemote(false); }
}, 60000);
// charts measure their labels on first draw; redraw once the Inter font has loaded so nothing gets clipped
document.fonts && document.fonts.ready.then(() => Object.values(CHARTS).forEach(c => c.resize()));
