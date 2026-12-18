/* Now tab: live picture, plain-English status, Tonight projection (actual up to now, projected after). */
import {$, app, set, money, kwh, hhmm12, at, pref, pills, invStale, esc, tm, canControl} from './util.js';
import {draw, opts, line, COL, kwFmt, hourTicks, markKey} from './charts.js';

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

function hmOf(d) { return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

/* ---------- Tonight: the hub works it all out (stats.tonight); this only draws it ---------- */
export function renderTonight() {
  const S = app.S; if (!S || !S.reading) return;
  const T = S.tonight_chart, s = S.settings, key = 'd' + pref('avgDays', '30'), P = T && T.proj && T.proj[key];
  if (!T) { set('tn-note', S.tonight_chart === undefined ? 'Update the hub to see the projection.' : 'Waiting for load history from the hub.'); $('tn-body').hidden = true; return; }
  if (!P) { set('tn-note', 'Waiting for load history from the hub.'); $('tn-body').hidden = true; return; }
  $('tn-body').hidden = false;
  const A = T.actual, n = T.n, slots = Array.from({length: n}, (_, k) => T.t0 + k * SLOT);
  const nowI = Math.min(n - 1, Math.max(0, Math.floor(T.now_f)));
  const ru = T.night_until, ns = T.night_from, m = P.sum;
  const c = COL(), lab = slots.map(t => hhmm12(hmOf(new Date(t * 1000))));
  const past = arr => arr.map((v, k) => k <= nowI ? v : null), ahead = (arr, f = v => v) => arr.map(v => v == null ? null : f(v));
  const sets = [
    {...line('Export to grid', past(A.exp), c.exp, {fill: true, order: 3, group: 'Export'}), backgroundColor: c.exp + 'cc', borderWidth: 0},
    {...line('_Export projected', P.exp, c.exp, {fill: true, dash: true, width: 1.5, order: 3, group: 'Export'}), backgroundColor: c.exp + '40'},
    line('House use', past(A.load), c.load, {order: 2, group: 'Load'}),
    line('_Load projected', P.load, c.load, {dash: true, order: 2, group: 'Load'}),
    line('Battery %', past(A.soc), c.ink, {y2: true, width: 2.2, order: 1, group: 'SoC', fmt: v => Math.round(v) + '%'}),
    line('_SoC projected', P.soc, c.ink, {y2: true, width: 2.2, dash: true, order: 1, group: 'SoC', fmt: v => Math.round(v) + '%'}),
    {...line(`_Min SoC ${s.floor_soc}%`, slots.map(() => s.floor_soc), c.floor, {y2: true, width: 1, order: 4, group: 'SoC'}), borderDash: [2, 3], pointHoverRadius: 0},
  ];
  if (P.imp.some(v => v > 0.02)) sets.push(line('Import', ahead(P.imp, v => v > 0.02 ? -v : null), c.imp, {fill: true, dash: true, order: 3}));
  // fixed kW axis from all the data, so hiding a series in the legend doesn't rescale (and squash) the chart
  const kws = [...A.exp, ...P.exp, ...A.load, ...P.load].filter(v => v != null), imps = P.imp.filter(v => v != null);
  const ytop = Math.max(2, Math.ceil(Math.max(0, ...kws) * 1.1)), ybot = -Math.ceil(Math.max(0, ...imps) * 1.1 * 2) / 2;
  const mk = (() => {
    const list = [], sd = app.D.recent && app.D.recent.sun && app.D.recent.sun.down;
    if (sd) list.push({at: (sd - T.t0) / SLOT, color: c.sun, key: 'Sun down ' + tm(sd)});
    if (ru) { const d = new Date(T.t0 * 1000); d.setDate(d.getDate() + 1); const [h, m] = ru.split(':'); d.setHours(+h, +m, 0, 0);
      list.push({at: (d / 1000 - T.t0) / SLOT, color: c.pv, key: 'Solar powers house ~' + hhmm12(ru)}); }
    return {list: list.filter(x => x.at > 0 && x.at < n)};
  })();
  draw('c-tonight', 'line', lab, sets, opts(kwFmt, {y2: true, ymin: ybot < -0.01 ? ybot : 0, ymax: ytop, padBottom: 18, xticks: 40,
    ticks: ((ht) => (i, l, ch) => Math.abs(i - T.now_f) < 3 ? null : ht(i, l, ch))(hourTicks(slots)),
    now: {at: T.now_f, label: new Date(T.now_ts * 1000).toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'}).replace(/\s?[ap]m/i, '')},
    marks: mk,
    band: T.window ? {from: T.window.from, to: T.window.to, label: `export ${hhmm12(s.window_start)}–${hhmm12(s.window_end)}`} : null, legend: true}));
  markKey('tn-mkey', mk.list);
  // summary (all figures from the hub)
  const avgN = pref('avgDays', '30');
  if (T.window && T.now_ts < T.window.end_ts && S.control_enabled) {
    const win = `${hhmm12(s.window_start)}–${hhmm12(s.window_end)}`;
    set('tn-sell', `<div class="tl">Export to grid, ${win}</div><div class="tv">${kwh(T.sold_kwh + m.to_sell)} · <span class="blue">${money(T.sold_usd + m.to_sell_usd, false)}</span></div><div class="ts">${kwh(T.sold_kwh)} so far · ${kwh(m.to_sell)} to go<br>House uses ≈ ${kwh((T.used_kwh || 0) + (m.win_load || 0))} in that time</div>`);
  } else {
    set('tn-sell', `<div class="tl">Exported tonight</div><div class="tv">${kwh(T.sold_kwh)} · <span class="blue">${money(T.sold_usd, false)}</span></div><div class="ts">${!S.control_enabled ? 'control off' : s.export_enabled === false ? 'export paused' : 'window finished'}</div>`);
  }
  set('tn-night', `<div class="tl">Overnight load</div><div class="tv">≈ ${kwh(m.night_kwh)}</div><div class="ts">${hhmm12(ns)}–${hhmm12(ru)} · ${avgN === '365' ? '1-year' : avgN + '-day'} average${P.days < +avgN ? ` (${Math.round(P.days)} d logged)` : ''}</div>`);
  const v = $('tn-verdict');
  if (m.grid_kwh > 0.05) {
    v.className = 'verdict warn';
    set('tn-verdict', `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"></path><path d="M12 9v4M12 17h.01"></path></svg>
      <div><b>Battery reaches ${s.floor_soc}% min SoC${m.runs_out ? ' at about ' + new Date(m.runs_out * 1000).toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'}) : ''}</b> · about ${kwh(m.grid_kwh)} grid import (${money(m.grid_usd, false)}). Add extra reserve tonight in Control.</div>`);
  } else {
    v.className = 'verdict ok';
    set('tn-verdict', `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"></path></svg>
      <div><b>SoC at ${hhmm12(ru)} ≈ ${Math.round(m.end_soc)}%</b> · ${kwh(m.spare_kwh)} above ${s.floor_soc}% min SoC. No grid import expected overnight.</div>`);
  }
  set('tn-note', '');
}
