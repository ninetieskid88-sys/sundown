/* Usage tab: Day / Week / Month / Year graphs + totals, and the overnight draw log. */
import {$, app, set, esc, money, kwh, tm, hhmm12, dayName, range, historyMap, pills, socTxt, iso} from './util.js';
import {draw, opts, line, bar, COL, kwFmt, kwhFmt, hourTicks, fracIdx, markKey} from './charts.js';

const U = {period: 'Week', offset: 0};
const OL = {sel: null, all: false};

export function initUsage() {
  $('u-prev').onclick = () => { U.offset--; renderUsage(); };
  $('u-next').onclick = () => { if (U.offset < 0) { U.offset++; renderUsage(); } };
  $('ol-table').onclick = e => { const tr = e.target.closest('[data-i]'); if (tr) openNight(+tr.dataset.i); };
  $('ol-prev').onclick = () => openNight(OL.sel + 1, true);
  $('ol-next').onclick = () => openNight(OL.sel - 1, true);
  $('ol-all').onclick = () => { OL.all = !OL.all; renderNights(); };
}

/* integrate a 5-min series (W) into kWh totals */
function totalsFromSeries(sr) {
  const t = {pv: 0, load: 0, exp: 0, imp: 0};
  sr.t.forEach((_, i) => {
    const h = 300 / 3.6e6;
    if (sr.pv[i] == null) return;
    t.pv += Math.max(sr.pv[i], 0) * h; t.load += Math.max(sr.load[i], 0) * h;
    t.exp += Math.max(sr.grid[i], 0) * h; t.imp += Math.max(-sr.grid[i], 0) * h;
  });
  return t;
}

function gain(t) {
  const net = (t.exp_usd || 0) - (t.imp_usd || 0) - (t.supply_usd || 0), saved = t.saved_usd, tot = net + (saved || 0);
  const cls = v => v >= -0.005 ? 'blue' : 'orange';
  return `<div class="tile"><div class="tl">Net gain</div><div class="tv ${cls(net)}">${money(net)}</div><div class="ts">${money(t.exp_usd, false)} export − ${money(t.imp_usd, false)} import − ${money(t.supply_usd, false)} supply</div></div>
    <div class="tile"><div class="tl">Total gain</div>${saved == null ? '<div class="tv">–</div><div class="ts">needs a hub update</div>' : `<div class="tv ${cls(tot)}">${money(tot)}</div><div class="ts">net + ${money(saved, false)} import avoided by running on solar and battery</div>`}</div>`;
}

function tiles(t, usd) {
  const ss = t.load > 0 ? Math.max(0, Math.min(1, 1 - t.imp / t.load)) : null;
  const su = t.pv > 0 ? Math.max(0, Math.min(1, (t.pv - t.exp) / t.pv)) : null;
  const meter = (v, txt) => `<div class="meter"><div><span style="width:${v == null ? 0 : Math.round(v * 100)}%"></span></div><b>${v == null ? '–' : Math.round(v * 100) + '%'}</b></div><div class="ts">${txt}</div>`;
  set('u-tiles', `
    <div class="tile tgreen"><div class="tl">Solar generated</div><div class="tv">${kwh(t.pv)}</div>${t.days > 1 ? `<div class="ts">avg ${(t.pv / t.days).toFixed(1)} a day</div>` : ''}</div>
    <div class="tile"><div class="tl">Load</div><div class="tv">${kwh(t.load)}</div>${t.days > 1 ? `<div class="ts">avg ${(t.load / t.days).toFixed(1)} a day</div>` : ''}</div>
    <div class="tile tblue"><div class="tl">Exported</div><div class="tv">${kwh(t.exp)}</div>${usd ? `<div class="ts">${money(t.exp_usd, false)} earnings</div>` : ''}</div>
    <div class="tile torange"><div class="tl">Imported</div><div class="tv">${kwh(t.imp)}</div>${usd ? `<div class="ts">${money(t.imp_usd, false)} cost</div>` : ''}</div>
    ${usd && t.supply_usd != null ? gain(t) : ''}
    <div class="plain"><div class="tl">Self-sufficiency</div>${meter(ss, 'of load supplied by solar and battery')}</div>
    <div class="plain"><div class="tl">Self-consumption</div>${meter(su, 'of solar used on site, the rest exported')}</div>`);
}

export function renderUsage() {
  pills($('u-period'), ['Day', 'Week', 'Month', 'Year'].map(x => [x, x]), U.period, v => { U.period = v; U.offset = 0; renderUsage(); });
  const R = range(U);
  set('u-label', R.label);
  $('u-next').disabled = U.offset >= 0;
  const c = COL();
  if (U.period === 'Day') {
    $('u-daycard').hidden = false; $('u-barcards').hidden = true;
    const date = R.keys[0];
    let sr = null, sun = null;
    if (date === R.today) {
      sun = app.D.recent && app.D.recent.sun;
      const rec = app.D.recent; const a = R.a / 1000;
      if (rec) { const keep = rec.t.map((t, i) => t >= a ? i : -1).filter(i => i >= 0); sr = {}; for (const k in rec) if (Array.isArray(rec[k])) sr[k] = keep.map(i => rec[k][i]); }
    } else {
      sr = app.DAYS[date]; sun = sr && sr.sun;
      if (!sr) { app.request && app.request(date); }
    }
    if (!sr || !sr.t) { sunCard(null); markKey('u-mkey', []); set('u-daynote', 'Loading this day from the hub.'); draw('c-uday', 'line', [], [], opts(kwFmt)); draw('c-usoc', 'line', [], [], opts(v => v + '%')); tiles({pv: 0, load: 0, exp: 0, imp: 0}); return; }
    set('u-daynote', sr.t.length ? '' : 'No data logged that day.');
    const lab = sr.t.map(tm);
    sunCard(sun, date === R.today);
    const mk = sun ? {list: [
      {at: fracIdx(sun.up, sr.t), color: c.sun, key: 'Sun up ' + tm(sun.up)},
      {at: fracIdx(sun.cover, sr.t), color: c.pv, key: 'Solar powers house ' + tm(sun.cover)},
      {at: fracIdx(sun.down, sr.t), color: c.sun, key: 'Sun down ' + tm(sun.down)}]} : null;
    draw('c-uday', 'line', lab, [
      line('Solar', sr.pv.map(v => v == null ? null : v / 1000), c.pv),
      line('Load', sr.load.map(v => v == null ? null : v / 1000), c.load),
      line('Export', sr.grid.map(v => v == null ? null : Math.max(v, 0) / 1000), c.exp, {fill: true}),
      line('Import', sr.grid.map(v => v == null ? null : -Math.max(-v, 0) / 1000), c.imp, {fill: true}),
    ], opts(kwFmt, {ticks: hourTicks(sr.t), marks: mk}));
    markKey('u-mkey', mk && mk.list);
    draw('c-usoc', 'line', lab, [line('SoC', sr.soc, c.ink, {fmt: v => socTxt(v)})], opts(v => Math.round(v) + '%', {ymin: 0, ymax: 100, legend: false, ticks: hourTicks(sr.t)}));
    const h = historyMap()[date];
    const t = totalsFromSeries(sr);
    // today: the live running totals from the hub (the history doc is only refreshed every 30 min)
    const live = date === R.today && app.S && app.S.today ? app.S.today : null;
    const sup = app.D.history ? app.D.history.supply_daily : null;
    tiles(live ? {...t, ...(h || {}), ...live, days: 1} : h ? {...t, ...h, supply_usd: sup, days: 1} : {...t, days: 1}, !!(h || live));
    return;
  }
  $('u-daycard').hidden = true; $('u-barcards').hidden = false;
  const H = historyMap();
  if (!app.D.history) { set('u-barnote', 'Loading history from the hub.'); return; }
  set('u-barnote', '');
  let buckets;
  if (U.period === 'Year') {
    buckets = Array.from({length: 12}, (_, m) => {
      const pre = `${R.a.getFullYear()}-${String(m + 1).padStart(2, '0')}`;
      const ks = Object.keys(H).filter(k => k.startsWith(pre));
      const b = {label: new Date(R.a.getFullYear(), m, 1).toLocaleDateString('en-AU', {month: 'short'}), pv: 0, load: 0, exp: 0, imp: 0, exp_usd: 0, imp_usd: 0, saved_usd: 0, n: ks.length};
      ks.forEach(k => { for (const f of ['pv', 'load', 'exp', 'imp', 'exp_usd', 'imp_usd', 'saved_usd']) b[f] += H[k][f] || 0; });
      return b;
    });
  } else {
    buckets = R.keys.map(k => ({label: U.period === 'Week' ? dayName(k, {weekday: 'short'}) : String(+k.slice(8)), key: k, ...(H[k] || {}), n: H[k] ? 1 : 0}));
  }
  const tot = {pv: 0, load: 0, exp: 0, imp: 0, exp_usd: 0, imp_usd: 0, saved_usd: 0, days: 0};
  buckets.forEach(b => { for (const f in tot) if (f !== 'days') tot[f] += b[f] || 0; tot.days += b.n; });
  tot.supply_usd = tot.days * (app.D.history.supply_daily || 0);
  tiles(tot, true);
  const titles = U.period === 'Year' ? null : R.keys.map(k => dayName(k));
  const lab = buckets.map(b => b.label), v = f => buckets.map(b => b.n ? +(b[f] || 0).toFixed(2) : null);
  draw('c-ush', 'bar', lab, [bar('Solar generated', v('pv'), c.pv), bar('Load', v('load'), c.load)], opts(kwhFmt, {titles, xticks: U.period === 'Month' ? 8 : 12}));
  draw('c-ugrid', 'bar', lab, [bar('Exported ↑', v('exp'), c.exp, {stack: 'g'}), bar('Imported ↓', buckets.map(b => b.n ? -(b.imp || 0) : null), c.imp, {stack: 'g'})],
    opts(kwhFmt, {titles, stacked: true, xticks: U.period === 'Month' ? 8 : 12}));
  set('u-span', U.period === 'Year' ? 'kWh a month' : 'kWh a day');
}

/* ---------- overnight draw (from log/main) ---------- */
export function renderNights() {
  const d = app.LOG;
  if (!d) { set('ol-range', 'Loading the overnight log from the hub.'); return; }
  const nights = d.nights || [], m = d.summary || {}, n = m.running_n, c = COL();
  set('ol-hours', m.from ? `${hhmm12(m.from)}–${hhmm12(m.until)}` : '');
  set('ol-last', m.last ? kwh(m.last.load) : '–');
  set('ol-runl', `${n}-night average`); set('ol-run', m.running != null ? kwh(m.running) : '–');
  set('ol-avgl', `${m.count}-night average`); set('ol-avg', m.avg != null ? kwh(m.avg) : '–');
  set('ol-range', m.count ? `Low ${kwh(m.min.load)} (${dayName(m.min.night)}) · High ${kwh(m.max.load)} (${dayName(m.max.night)}) · ${kwh(m.imp)} imported overnight` : 'No complete nights logged yet.');
  const old = nights.slice().reverse();
  draw('c-overnight', 'bar', old.map(r => dayName(r.night, {day: 'numeric', month: 'short'})), [
    {...line(`${n}-night running average`, old.map(r => r.avg), c.ink, {span: true, order: 0}), type: 'line'},
    bar('Load per night', old.map((r, i) => r.complete || r.running ? r.load : null), c.loadSoft, {order: 1}),
  ], opts(kwhFmt, {xticks: 4, onClick: (e, els) => { if (els.length) openNight(nights.length - 1 - els[0].index); }}));
  renderNightRows();
  if (OL.sel != null) openNight(OL.sel, true);
}
function renderNightRows() {
  const nights = (app.LOG && app.LOG.nights) || [];
  const rows = nights.map((r, i) => ({r, i})).filter(x => x.r.secs > 0 || x.r.running);
  const shown = OL.all ? rows : rows.slice(0, 5);
  set('ol-table', shown.map(({r, i}) => `<button class="nrow ${i === OL.sel ? 'on' : ''}" data-i="${i}">
      <span class="nd">${dayName(r.night)}${r.running ? ' <span class="hint">tonight</span>' : !r.complete ? ' <span class="hint">part</span>' : ''}</span>
      <b>${kwh(r.load)}</b><span class="ns">${r.soc_start != null ? `${Math.round(r.soc_start)}→${Math.round(r.soc_end)}%` : ''}</span>
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"></path></svg></button>`).join('') || '<div class="empty">No nights logged yet.</div>');
  $('ol-all').hidden = rows.length <= 5;
  set('ol-all', OL.all ? 'Show fewer' : `All ${rows.length} nights`);
}
function openNight(i, quiet) {
  const nights = app.LOG && app.LOG.nights; if (!nights || !nights[i]) return;
  OL.sel = i;
  const r = nights[i], c = COL();
  $('ol-day').hidden = false;
  $('ol-prev').disabled = i >= nights.length - 1; $('ol-next').disabled = i <= 0;
  document.querySelectorAll('#ol-table [data-i]').forEach(b => b.classList.toggle('on', +b.dataset.i === i));
  set('ol-dlabel', `${dayName(r.night)} → ${hhmm12(app.LOG.summary.until)}`);
  const vs = r.avg != null && r.complete && r.avg_n > 1 ? r.load - r.avg : null;
  set('ol-dkv', r.secs > 0 ? `
    <div class="k">Load</div><div class="v">${kwh(r.load)}${vs != null ? ` <span class="hint">(${vs >= 0 ? '+' : '−'}${Math.abs(vs).toFixed(1)} vs average)</span>` : ''}</div>
    <div class="k">From battery</div><div class="v">${kwh(r.dis)}</div>
    <div class="k">From grid (import)</div><div class="v ${r.imp > 0.05 ? 'orange' : ''}">${kwh(r.imp)}</div>
    <div class="k">SoC</div><div class="v">${r.soc_start != null ? `${Math.round(r.soc_start)}% → ${Math.round(r.soc_end)}%` : '–'}</div>
    <div class="k">Peak load</div><div class="v">${r.peak_w != null ? (r.peak_w / 1000).toFixed(2) + ' kW' : '–'}</div>
    <div class="k">Data</div><div class="v">${(r.secs / 3600).toFixed(1)} h of ${((r.end - r.start) / 3600).toFixed(0)} h${r.complete ? '' : r.running ? ' · in progress' : ' · excluded from averages'}</div>`
    : '<div class="k">No data logged for this night.</div><div></div>');
  const sr = r.series || {t: [], load: [], grid: [], pv: []};
  draw('c-night', 'line', sr.t.map(tm), [
    line('Load', sr.load.map(v => v == null ? null : v / 1000), c.load),
    line('Export', sr.grid.map(v => v == null ? null : Math.max(v, 0) / 1000), c.exp, {fill: true}),
    line('Import', sr.grid.map(v => v == null ? null : -Math.max(-v, 0) / 1000), c.imp, {fill: true}),
  ], opts(kwFmt, {ticks: hourTicks(sr.t)}));
  if (!quiet) $('ol-day').scrollIntoView({behavior: 'smooth', block: 'nearest'});
}

/* ---------- sun card: arc from sun up to sun down, with the time solar started covering the house ---------- */
export function sunCard(sun, isToday) {
  const el = $('u-sun'); if (!el) return;
  if (!sun || !sun.up) { el.hidden = true; return; }
  el.hidden = false;
  const c = COL(), W = 320, X0 = 24, X1 = 296, YB = 66, H = 54;
  const end = sun.down || (isToday ? Math.max(Date.now() / 1000, sun.up + 3600) : sun.up + 3600);
  const fr = t => Math.max(0, Math.min(1, (t - sun.up) / (sun.down ? sun.down - sun.up : 14 * 3600)));
  const pt = f => [X0 + (X1 - X0) * f, YB - H * Math.sin(Math.PI * f)];
  const path = Array.from({length: 41}, (_, i) => pt(i / 40).map(v => v.toFixed(1)).join(',')).join(' ');
  const dot = (f, col) => { const [x, y] = pt(f); return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" fill="${col}" stroke="#fff" stroke-width="2"/>`; };
  const now = isToday && !sun.down ? Date.now() / 1000 : null;
  const span = sun.down ? sun.down - sun.up : now ? now - sun.up : 0;
  const dur = span ? `${Math.floor(span / 3600)} h ${Math.round(span % 3600 / 60)} min of solar${sun.down ? '' : ' so far'}` : '';
  el.innerHTML = `<div class="row"><span class="h2">Sun</span><span class="sub">${dur}</span></div>
    <svg viewBox="0 0 ${W} 84" width="100%" role="img" aria-label="Sun up ${tm(sun.up)}, sun down ${sun.down ? tm(sun.down) : 'not yet'}">
      <line x1="10" y1="${YB}" x2="${W - 10}" y2="${YB}" stroke="${c.mute}" stroke-width="1"/>
      <polyline points="${path}" fill="none" stroke="${c.sun}" stroke-width="2.5" stroke-linecap="round" opacity=".55"/>
      ${dot(0, c.sun)}${sun.cover ? dot(fr(sun.cover), c.pv) : ''}${sun.down ? dot(1, c.sun) : ''}${now ? dot(fr(now), c.ink) : ''}
    </svg>
    <div class="sungrid"><div><span>Sun up</span><b>${tm(sun.up)}</b></div>
      <div><span>Solar powers the house</span><b>${sun.cover ? tm(sun.cover) : '–'}</b></div>
      <div><span>Sun down</span><b>${sun.down ? tm(sun.down) : '–'}</b></div></div>`;
}
