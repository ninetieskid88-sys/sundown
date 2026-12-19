/* Money tab: net for the period, export-window earnings per night (+ projected rest of month), nights table. */
import {$, app, set, money, kwh, cents, dayName, range, historyMap, pills, addDays, iso, midnight, pref} from './util.js';
import {draw, opts, bar, COL} from './charts.js';

const M = {period: 'Month', offset: 0};

export function initMoney() {
  $('m-prev').onclick = () => { M.offset--; renderMoney(); };
  $('m-next').onclick = () => { if (M.offset < 0) { M.offset++; renderMoney(); } };
}

export function renderMoney() {
  pills($('m-period'), ['Day', 'Week', 'Month', 'Year'].map(x => [x, x]), M.period, v => { M.period = v; M.offset = 0; renderMoney(); });
  const R = range(M);
  set('m-label', R.label);
  $('m-next').disabled = M.offset >= 0;
  if (!app.D.history) { set('m-note', 'Loading history from the hub.'); return; }
  set('m-note', '');
  const H = historyMap(), supply = app.D.history.supply_daily ?? (app.S && app.S.settings.supply_daily) ?? 0;
  const ps = (app.S && app.S.settings && app.S.settings.plan_start) || '';     // days before the current retail plan are left out
  const pj = ((app.S && app.S.settings && app.S.settings.projection_start) || '') > ps ? app.S.settings.projection_start : ps;   // projections average only nights run the current way
  const past = R.keys.filter(k => k <= R.today && k >= ps);
  const sum = (ks, f) => ks.reduce((a, k) => a + ((H[k] || {})[f] || 0), 0);
  const exp = sum(past, 'exp_usd'), imp = sum(past, 'imp_usd'), sup = past.length * supply, net = exp - imp - sup;
  const winUsd = sum(past, 'win_usd'), winK = sum(past, 'win_kwh'), expK = sum(past, 'exp');
  const saved = sum(past, 'saved_usd'), curr = M.offset === 0, hasSaved = past.some(k => H[k] && H[k].saved_usd != null);
  set('m-gain', `<span>Total gain<br>net + ${hasSaved ? money(saved, false) : '–'} import avoided on solar and battery</span><b class="${net + saved >= -0.005 ? 'blue' : 'orange'}">${hasSaved ? money(net + saved) : '–'}</b>`);
  set('m-netl', `${curr ? 'Net so far' : 'Net'} <span class="hint">(export − import − supply charge)</span>`);
  set('m-net', money(net)); $('m-net').className = 'hero ' + (net >= -0.005 ? 'blue' : 'orange');
  set('m-netsub', `${money(exp, false)} export − ${money(imp, false)} import − ${money(sup, false)} supply (${past.length} day${past.length === 1 ? '' : 's'})`);
  const s = app.S && app.S.settings;
  const win = s ? `${s.window_start.replace(/^0/, '')}–${s.window_end.replace(/^0/, '')}` : 'window';
  set('m-win', `<div class="tl">Export window</div><div class="tv">${money(winUsd, false)}</div><div class="ts">${kwh(winK)}${winK ? ` · avg ${cents(winUsd / winK)}` : ''}</div>`);
  set('m-other', `<div class="tl">Export at other times</div><div class="tv">${money(exp - winUsd, false)}</div><div class="ts">${kwh(Math.max(0, expK - winK))}</div>`);
  // daily averages over the last 30 days with data -> projection
  const last30 = Object.keys(H).filter(k => k >= iso(addDays(midnight(new Date()), -30)) && k >= pj && k < R.today);
  const avgNet = last30.length ? last30.reduce((a, k) => a + (H[k].exp_usd || 0) - (H[k].imp_usd || 0) - supply, 0) / last30.length : null;
  const avgWin = last30.length ? last30.reduce((a, k) => a + (H[k].win_usd || 0), 0) / last30.length : null;
  const left = R.keys.filter(k => k > R.today).length;
  if (curr && M.period !== 'Week' && avgNet != null && left) {
    $('m-track').hidden = false;
    set('m-tracktxt', `Projected net for this ${M.period.toLowerCase()}: <b>≈ ${money(net + avgNet * left)}</b>, at the ${last30.length}-day average.`);
  } else $('m-track').hidden = true;
  // chart: export-window earnings
  const c = COL();
  let lab, got, proj, nowAt = null, ckeys = R.keys;
  if (M.period === 'Year') {
    lab = Array.from({length: 12}, (_, m) => new Date(R.a.getFullYear(), m, 1).toLocaleDateString('en-AU', {month: 'short'}));
    got = lab.map((_, m) => { const pre = `${R.a.getFullYear()}-${String(m + 1).padStart(2, '0')}`; const ks = past.filter(k => k.startsWith(pre)); return ks.length ? +sum(ks, 'win_usd').toFixed(2) : null; });
    proj = lab.map(() => null);
  } else {
    const ck = M.period === 'Day' ? Array.from({length: 7}, (_, i) => iso(addDays(R.a, i - 6))) : R.keys;   // a day: show it with the 6 nights before
    ckeys = ck;
    lab = ck.map(k => M.period === 'Month' ? String(+k.slice(8)) : dayName(k, {weekday: 'short'}));
    got = ck.map(k => k <= R.today && k >= ps && H[k] ? +(H[k].win_usd || 0).toFixed(2) : null);
    proj = ck.map(k => k > R.today && avgWin != null ? +avgWin.toFixed(2) : null);
    const ti = ck.indexOf(R.today);
    if (ti >= 0) nowAt = ti + 0.5;
    // today while the export window is still to come or running: earned so far + what the hub expects for the rest of tonight
    const T = app.S && app.S.tonight_chart, P = T && T.proj && T.proj['d' + pref('avgDays', '30')];
    if (ti >= 0 && T && P && T.window && T.now_ts < T.window.end_ts && P.sum && P.sum.to_sell_usd != null) {
      got[ti] = +(T.sold_usd || 0).toFixed(2); proj[ti] = +P.sum.to_sell_usd.toFixed(2);
    }
  }
  draw('c-money', 'bar', lab, [bar('Earned', got, c.exp, {stack: 'm'}), bar('Projected (average)', proj, c.expSoft, {stack: 'm'})],
    opts(v => '$' + (+v).toFixed(2).replace(/\.00$/, ''), {titles: M.period === 'Year' ? null : ckeys.map(k => dayName(k)), xticks: M.period === 'Month' ? 8 : 12, now: nowAt != null ? {at: nowAt, label: 'today'} : {}, padBottom: 18}));
  set('m-cwin', win);
  // nights table
  const rows = R.keys.filter(k => k >= ps && H[k] && H[k].win_kwh > 0.01).reverse().slice(0, 40);
  set('m-table', '<tr><th>Night</th><th>SoC</th><th>Exported</th><th>Earned</th></tr>' + (rows.length ? rows.map(k => {
    const h = H[k];
    return `<tr><td>${dayName(k, {weekday: 'short', day: 'numeric'})}${k === R.today ? ' <span class="hint">so far</span>' : ''}</td>
      <td class="mute">${h.soc0 != null ? `${Math.round(h.soc0)}→${Math.round(h.soc1)}%` : ''}</td><td>${kwh(h.win_kwh)}</td><td class="blue"><b>${money(h.win_usd, false)}</b></td></tr>`;
  }).join('') : '<tr><td colspan="4" class="empty">No export window data for this period.</td></tr>'));
}
