/* Now tab: live picture, plain-English status, Tonight projection (actual up to now, projected after). */
import {$, app, set, money, kwh, kwHtml, hhmm12, at, addDays, dur, cap, sellRate, buyRate, pref, pills, invStale, esc, tm, canControl} from './util.js';
import {draw, opts, line, COL, kwFmt, hourTicks} from './charts.js';
import {mountScene, updateScene} from './scene.js';

const AVGS = [[7, '7 d'], [30, '30 d'], [90, '90 d'], [180, '180 d'], [365, '1 y']];
const SLOT = 1800;  // 30 min

export function initNow() {
  mountScene($('sc'));
  renderAvgPills();
}
function renderAvgPills() {
  pills($('p-avg'), AVGS, pref('avgDays', '30'), v => { localStorage.setItem('avgDays', v); renderAvgPills(); renderTonight(); });
}

export function statusOf(S) {
  const t = S.target || '', who = S.override ? 'Manual' : 'Auto';
  if (invStale(S)) return ['err', 'No inverter data'];
  if (!S.control_enabled) return ['', 'Control off · logging'];
  if (t.startsWith('force discharge')) return ['sell', who + ' · Exporting'];
  if (t.startsWith('force charge')) return ['buy', who + ' · Charging'];
  if (t.startsWith('hold')) return ['', who + ' · Hold'];
  return ['self', who + ' · Self-use'];
}

/* add-on modules (aircon etc.): one status line each; tap opens its settings */
$('n-mods').addEventListener('click', e => {
  const b = e.target.closest('button.modrow'); if (!b) return;
  sessionStorage.setItem('lastTab', 'now'); app.go('settings'); app.openModule(b.dataset.mod);
});
function renderMods(S) {
  const ms = (S.modules || []).filter(m => m.enabled !== false);
  $('n-mods').hidden = !ms.length; if (!ms.length) return;
  const tap = app.SITE === app.mine && canControl();
  set('n-mods', '<span class="h2">Devices</span>' + ms.map(m => `<${tap ? 'button type="button"' : 'div'} class="modrow${tap ? ' tap' : ''}" data-mod="${esc(m.id)}"><b>${esc(m.name)}</b>
    <span class="${m.error ? 'orange' : ''}">${esc(m.error || (m.status && m.status.text) || m.text || 'Starting')}</span></${tap ? 'button' : 'div'}>`).join(''));
}

export function renderNow() {
  const S = app.S; if (!S || !S.reading) return;
  const r = S.reading, s = S.settings, rv = S.reserve || {}, now = new Date();
  const [cls, txt] = statusOf(S);
  $('n-status').className = 'status ' + cls; set('n-statusText', txt);
  const ws = at(now, s.window_start), we = at(now, s.window_end);
  set('n-until', !S.control_enabled ? '' : S.override ? (S.override.until ? 'until ' + new Date(S.override.until * 1000).toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'}) : 'no time limit')
    : s.export_enabled === false ? 'export paused' : now < ws ? `export from ${hhmm12(s.window_start)}` : now < we ? `until ${hhmm12(s.window_end)}` : '');
  updateScene();
  renderMods(S);
  const stale = invStale(S);
  $('sc').classList.toggle('stale', stale);
  if (stale) {
    set('n-until', 'since ' + tm(r.ts));
    set('n-say', `<span class="orange"><b>The hub can't reach the inverter.</b></span> Values shown are from ${tm(r.ts)}${S.error ? ` · ${esc(S.error)}` : ''}. Check the hub's network connection.`);
    renderTonight(); return;
  }
  // sentence
  const n = S.tonight || {}, stop = rv.stop ?? s.stop_soc;
  let line1;
  if (!S.control_enabled) line1 = 'Automatic control is off. The inverter runs in self-consumption with no forced export.';
  else if (s.export_enabled === false) line1 = 'Export paused. Automatic control is on, with self-consumption at all times.';
  else if (now < ws) line1 = `Forced discharge from <b>${hhmm12(s.window_start)}</b> down to <b>${Math.round(stop)}%</b>, then self-consumption overnight.`;
  else if (now < we) line1 = `Discharging to <b>${Math.round(stop)}%</b> until ${hhmm12(s.window_end)}, then self-consumption overnight. Earned so far tonight: <b class="blue">${money(n.usd || 0)}</b>.`;
  else line1 = `Export window finished: <b class="blue">${money(n.usd || 0)}</b> for ${kwh(n.kwh)}. Self-consumption until morning.`;
  set('n-say', line1);
  // today strip
  const t = S.today || {}, net = (t.exp_usd || 0) - (t.imp_usd || 0) - (t.supply_usd || 0);
  set('n-net', money(net)); $('n-net').className = 'hero sm ' + (net >= -0.005 ? 'blue' : 'orange');
  set('n-netsub', `<span class="blue"><b>↑ ${kwh(t.exp)}</b> export</span><br><span class="orange"><b>↓ ${kwh(t.imp)}</b> import</span>`);
  renderTonight();
}

/* ---------- Tonight: actual (data/recent) + simulated forward from the live SoC (data/profile) ---------- */
function slotIdx(d) { return d.getHours() * 2 + (d.getMinutes() >= 30 ? 1 : 0); }
function hmOf(d) { return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

export function renderTonight() {
  const S = app.S, P = app.D.profile; if (!S || !S.reading) return;
  const s = S.settings, rv = S.reserve || {}, now = new Date(), nowS = now / 1000;
  const prof = P && P['d' + pref('avgDays', '30')];
  if (!prof || prof.load.every(v => v == null)) { set('tn-note', 'Waiting for load history from the hub.'); $('tn-body').hidden = true; return; }
  $('tn-body').hidden = false;
  const ru = s.reserve_until || '07:00';
  const ns = (app.LOG && app.LOG.summary && app.LOG.summary.from) || (s.window_end >= '12:00' ? s.window_end : '21:00');
  // the night we're in: before 7 am it's last night's
  const base = now < at(now, ru) ? addDays(now, -1) : now;
  let start = at(base, '12:00'), end = at(addDays(base, 1), ru);
  if (now < start) start = new Date(Math.floor(nowS / SLOT) * SLOT * 1000);
  const slots = [];
  for (let t = start / 1000; t <= end / 1000 + 1; t += SLOT) slots.push(t);
  const n = slots.length, nowF = (nowS - slots[0]) / SLOT, nowI = Math.min(n - 1, Math.max(0, Math.floor(nowF)));
  // actual: average the 5-min rows into 30-min slots
  const rec = app.D.recent || {t: []}, acc = slots.map(() => ({n: 0, load: 0, exp: 0, imp: 0, soc: null}));
  rec.t.forEach((t, i) => {
    const k = Math.floor((t - slots[0]) / SLOT); if (k < 0 || k >= n || t > nowS || rec.load[i] == null) return;
    const a = acc[k]; a.n++; a.load += rec.load[i]; a.exp += Math.max(rec.grid[i], 0); a.imp += Math.max(-rec.grid[i], 0); a.soc = rec.soc[i];
  });
  const A = acc.map(a => a.n ? {load: a.load / a.n / 1000, exp: a.exp / a.n / 1000, imp: a.imp / a.n / 1000, soc: a.soc} : null);
  // projection
  const C = cap(), maxP = (s.max_power || 5000) / 1000, floorK = (s.floor_soc || 20) / 100 * C, stopK = (rv.stop ?? s.stop_soc) / 100 * C;
  const avgLoad = prof.load.filter(v => v != null).reduce((x, y, _, arr) => x + y / arr.length, 0);
  const ov = S.override, ctl = S.control_enabled;
  let soc = S.reading.soc / 100 * C;
  const Pj = slots.map(() => null);
  Pj[nowI] = {load: S.reading.load / 1000, exp: Math.max(S.reading.grid, 0) / 1000, imp: Math.max(-S.reading.grid, 0) / 1000, soc: S.reading.soc};
  let toSell = 0, toSellUsd = 0, gridKwh = 0, gridUsd = 0, runsOut = null, nightLoadP = 0;
  for (let k = nowI; k < n - 1; k++) {
    const t0 = Math.max(nowS, slots[k]), t1 = slots[k + 1], dt = (t1 - t0) / 3600;
    if (dt <= 0) continue;
    const d = new Date(t0 * 1000), idx = slotIdx(d), hm = hmOf(d);
    const load = (prof.load[idx] ?? avgLoad) / 1000, pv = (prof.pv[idx] ?? 0) / 1000;
    let mode = 'self';
    if (ctl) {
      if (ov && (!ov.until || ov.until > t0)) mode = ov.mode === 'sell' ? 'sell' : ov.mode === 'hold' ? 'hold' : ov.mode === 'charge' ? 'charge' : 'self';
      else if (s.export_enabled !== false && hm >= s.window_start && hm < s.window_end) mode = 'sell';
    }
    let exp = 0, imp = 0;
    if (mode === 'sell' && soc > stopK + 0.01) {
      const out = Math.min(maxP, (soc - stopK) / dt);
      soc -= out * dt; const net = out + pv - load;
      if (net >= 0) exp = net; else imp = -net;
    } else if (mode === 'charge') {
      const inn = Math.min(maxP, (C - soc) / dt); soc += inn * dt; imp = inn + load - pv;
      if (imp < 0) { exp = -imp; imp = 0; }
    } else if (mode === 'hold') {
      const net = pv - load; if (net >= 0) exp = net; else imp = -net;
    } else {
      const net = pv - load;
      if (net >= 0) { const c = Math.min(net, maxP, (C - soc) / dt); soc += c * dt; exp = net - c; }
      else { const need = -net, dis = Math.min(need, maxP, Math.max(0, soc - floorK) / dt); soc -= dis * dt; imp = need - dis; }
    }
    const inWin = hm >= s.window_start && hm < s.window_end;
    if (inWin) { toSell += exp * dt; toSellUsd += exp * dt * sellRate(s, d); }
    if (hm >= ns || hm < ru) nightLoadP += load * dt;
    if (imp > 0.02) { gridKwh += imp * dt; gridUsd += imp * dt * buyRate(s, d); if (!runsOut && !inWin && mode === 'self') runsOut = d; }
    Pj[k + 1] = {load, exp, imp, soc: soc / C * 100};
  }
  // actual in the window / overnight so far
  let soldK = 0, soldUsd = 0, nightLoadA = 0;
  rec.t.forEach((t, i) => {
    if (t < slots[0] || t > nowS || rec.load[i] == null) return;
    const d = new Date(t * 1000), hm = hmOf(d), e = Math.max(rec.grid[i], 0) * 300 / 3.6e6;
    if (hm >= s.window_start && hm < s.window_end && d.toDateString() === wsD.toDateString()) { soldK += e; soldUsd += e * sellRate(s, d); }
    if ((hm >= ns && d.toDateString() === base.toDateString()) || (hm < ru && d > base)) nightLoadA += rec.load[i] * 300 / 3.6e6;
  });
  // chart
  const c = COL(), lab = slots.map(t => hhmm12(hmOf(new Date(t * 1000))));
  const tick = hourTicks(slots);
  const wsD = at(base, s.window_start) / 1000 < slots[0] - 1 ? addDays(base, 1) : base;
  const fi = hm => (at(wsD, hm) / 1000 - slots[0]) / SLOT;
  const pick = (arr, f) => arr.map(x => x == null ? null : f(x));
  const A2 = A.map((x, k) => k <= nowI ? x : null);
  if (!A2[nowI]) A2[nowI] = Pj[nowI];
  const sets = [
    {...line('Export', pick(A2, x => x.exp), c.exp, {fill: true, order: 3, group: 'Export'}), backgroundColor: c.exp + 'cc', borderWidth: 0},
    {...line('_Export projected', pick(Pj, x => x.exp), c.exp, {fill: true, dash: true, width: 1.5, order: 3, group: 'Export'}), backgroundColor: c.exp + '40'},
    line('Load', pick(A2, x => x.load), c.load, {order: 2, group: 'Load'}),
    line('_Load projected', pick(Pj, x => x.load), c.load, {dash: true, order: 2, group: 'Load'}),
    line('SoC', pick(A2, x => x.soc), c.ink, {y2: true, width: 2.2, order: 1, group: 'SoC', fmt: v => Math.round(v) + '%'}),
    line('_SoC projected', pick(Pj, x => x.soc), c.ink, {y2: true, width: 2.2, dash: true, order: 1, group: 'SoC', fmt: v => Math.round(v) + '%'}),
    {...line(`_Min SoC ${s.floor_soc}%`, slots.map(() => s.floor_soc), c.floor, {y2: true, width: 1, order: 4, group: 'SoC'}), borderDash: [2, 3], pointHoverRadius: 0},
  ];
  if (Pj.some(x => x && x.imp > 0.02)) sets.push(line('Import', Pj.map(x => x && x.imp > 0.02 ? -x.imp : null), c.imp, {fill: true, dash: true, order: 3}));
  draw('c-tonight', 'line', lab, sets, opts(kwFmt, {y2: true, padBottom: 18, ticks: tick, xticks: 40,
    now: {at: nowF, label: new Date().toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'}).replace(/\s?[ap]m/i, '')},
    band: {from: fi(s.window_start), to: fi(s.window_end), label: `export ${hhmm12(s.window_start)}–${hhmm12(s.window_end)}`}, legend: true}));
  // summary
  const days = prof.days, avgN = pref('avgDays', '30');
  const weS = at(wsD, s.window_end) / 1000;
  if (nowS < weS && ctl && s.export_enabled !== false) {
    set('tn-sell', `<div class="tl">Remaining export</div><div class="tv">${kwh(toSell)} · <span class="blue">${money(toSellUsd, false)}</span></div><div class="ts">tonight ≈ ${kwh(soldK + toSell)} · ${money(soldUsd + toSellUsd, false)}</div>`);
  } else {
    set('tn-sell', `<div class="tl">Exported tonight</div><div class="tv">${kwh(soldK)} · <span class="blue">${money(soldUsd, false)}</span></div><div class="ts">${!ctl ? 'control off' : s.export_enabled === false ? 'export paused' : 'window finished'}</div>`);
  }
  set('tn-night', `<div class="tl">Overnight load</div><div class="tv">≈ ${kwh(nightLoadA + nightLoadP)}</div><div class="ts">${hhmm12(ns)}–${hhmm12(ru)} · ${avgN === '365' ? '1-year' : avgN + '-day'} average${days < +avgN ? ` (${Math.round(days)} d logged)` : ''}</div>`);
  const endSoc = soc / C * 100, spare = (soc - floorK);
  const v = $('tn-verdict');
  if (gridKwh > 0.05) {
    v.className = 'verdict warn';
    set('tn-verdict', `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"></path><path d="M12 9v4M12 17h.01"></path></svg>
      <div><b>Battery reaches ${s.floor_soc}% min SoC${runsOut ? ' at about ' + runsOut.toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'}) : ''}</b> · about ${kwh(gridKwh)} grid import (${money(gridUsd, false)}). Add extra reserve tonight in Control.</div>`);
  } else {
    v.className = 'verdict ok';
    set('tn-verdict', `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"></path></svg>
      <div><b>SoC at ${hhmm12(ru)} ≈ ${Math.round(endSoc)}%</b> · ${kwh(spare)} above ${s.floor_soc}% min SoC. No grid import expected overnight.</div>`);
  }
  set('tn-note', '');
}
