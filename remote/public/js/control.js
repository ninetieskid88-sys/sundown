/* Control tab: auto switch, manual modes with a timer, extra reserve tonight, tonight's plan, stop button. */
import {$, app, set, esc, money, tm, hhmm12, at, iso, addDays, socTxt, cap, sellRate, kwh} from './util.js';

const MODES = [['auto', 'Auto'], ['self', 'Self-use'], ['sell', 'Discharge'], ['charge', 'Charge'], ['hold', 'Hold']];
const DURS = [['15m', 15], ['30m', 30], ['1h', 60], ['2h', 120], ['4h', 240], ['No limit', 0]];
const K = {mode: null, dur: 60}, X = {dirty: false};

export function initControl() {
  $('k-seg').innerHTML = MODES.map(([v, l]) => `<button data-m="${v}">${l}</button>`).join('');
  $('k-dur').innerHTML = DURS.map(([l, m]) => `<button data-d="${m}">${l}</button>`).join('');
  $('k-seg').onclick = e => { const m = e.target.closest('button')?.dataset.m; if (m) { K.mode = m; renderControl(); } };
  $('k-dur').onclick = e => { const d = e.target.closest('button')?.dataset.d; if (d != null) { K.dur = +d; renderControl(); } };
  $('k-switch').onclick = () => {
    const on = app.S && app.S.control_enabled;
    if (!on && !confirm('Turn on automatic control?\n\nThe hub will force-discharge the battery during the export window.')) return;
    app.send('control', {enabled: !on});
  };
  $('ex-switch').onclick = () => {
    const ex = !(app.S && app.S.settings.export_enabled === false);
    app.send('export', {export_enabled: !ex});
  };
  $('k-kill').onclick = () => app.send('control', {enabled: false});
  $('k-start').onclick = () => app.send('override', {mode: K.mode, minutes: K.dur});
  $('x-range').oninput = () => { X.dirty = true; renderControl(); };
  $('x-range').onchange = () => { app.send('tonight', {pct: +$('x-range').value}); setTimeout(() => { X.dirty = false; }, 4000); };
}

const DESC = {
  auto: s => s.export_enabled === false ? 'Export paused: self-consumption at all times.' : `Forced discharge ${hhmm12(s.window_start)}–${hhmm12(s.window_end)} down to the stop SoC. Self-consumption at all other times.`,
  self: () => 'Self-consumption only. Surplus solar charges the battery, then exports. No forced export.',
  sell: s => `Forced discharge at ${(s.max_power / 1000).toFixed(1)} kW now, down to the stop SoC.` + (app.S.reading && app.S.reserve && app.S.reading.soc <= app.S.reserve.stop + 1 ? ' <span class="orange">The battery is already at the stop SoC, so it will not discharge. Lower the stop SoC in Settings first.</span>' : ''),
  charge: s => `Forced charge at ${((s.charge_power || s.max_power) / 1000).toFixed(1)} kW from solar and grid.`,
  hold: () => 'Battery held idle. Load supplied by solar and grid.',
};

export function renderControl() {
  const S = app.S; if (!S || !S.reading) return;
  const s = S.settings, rv = S.reserve || {}, on = S.control_enabled, ov = S.override, now = new Date();
  $('k-switch').classList.toggle('on', on); $('k-switch').setAttribute('aria-pressed', on);
  set('k-state', on ? 'On' : 'Off');
  const ex = s.export_enabled !== false;
  $('ex-switch').classList.toggle('on', ex); $('ex-switch').setAttribute('aria-pressed', ex);
  set('ex-sub', ex ? `On: forced discharge ${hhmm12(s.window_start)}–${hhmm12(s.window_end)}, down to the stop SoC.` : 'Paused: Auto stays on, with self-consumption at all times.');
  set('k-info', `${on ? `Export window ${hhmm12(s.window_start)}–${hhmm12(s.window_end)}, self-consumption at other times` : 'Logging only. The inverter runs on its own settings.'}${S.confirmed === false ? ' · sending' : ''}`);
  if (!K.mode) K.mode = ov ? ov.mode : 'auto';
  $('k-seg').querySelectorAll('button').forEach(b => { b.classList.toggle('on', b.dataset.m === K.mode); b.disabled = !on; });
  $('k-dur').querySelectorAll('button').forEach(b => b.classList.toggle('on', +b.dataset.d === K.dur));
  set('k-desc', on ? DESC[K.mode](s) : 'Turn on automatic control to use the modes.');
  $('k-durwrap').hidden = !on || K.mode === 'auto';
  set('k-start', `Start ${MODES.find(m => m[0] === K.mode)[1]} · ${K.dur ? DURS.find(d => d[1] === K.dur)[0].replace('m', ' min').replace('h', ' hour' + (K.dur > 60 ? 's' : '')) : 'no time limit'}`);
  $('k-ovr').hidden = !ov;
  if (ov) {
    set('k-ovr', `<span>${MODES.find(m => m[0] === ov.mode)[1]} ${ov.until ? 'until ' + tm(ov.until) : '· no time limit'}</span><button id="k-auto">Back to Auto</button>`);
    $('k-auto').onclick = () => { K.mode = 'auto'; app.send('override', {mode: 'auto'}); };
  }
  // keep extra tonight
  const we = at(now, s.window_end), afterWin = now >= we, te = s.tonight_extra;
  const saved = te && te.date === iso(afterWin ? addDays(now, 1) : now) ? te.pct : 0;
  const base0 = rv.base ?? rv.stop ?? s.stop_soc, room = Math.max(0, Math.min(80, 100 - Math.round(base0)));
  const xoff = s.export_enabled === false || room === 0;
  $('x-range').max = room || 1; $('x-range').disabled = xoff;
  if (!X.dirty) $('x-range').value = xoff ? 0 : Math.min(saved, room);
  const v = +$('x-range').value, base = base0, stop = Math.min(100, base + v), kept = (stop - base) / 100 * cap();
  set('x-title', afterWin ? 'Extra reserve tomorrow night' : 'Extra reserve tonight');
  set('x-val', v ? `+${v}% · ${kept.toFixed(1)} kWh` : 'None');
  if (xoff) { set('x-val', '–'); set('x-note', s.export_enabled === false ? 'Not needed: export is paused, so the battery keeps its charge.' : 'Not needed: the stop SoC is already 100%.'); }
  else set('x-note', `Stop SoC: <b>${socTxt(stop)}</b>` + (v ? ` · <span class="orange">−${money(kept * sellRate(s, at(now, s.window_start)), false)}</span>` : '') + (v && v === saved ? ' · <span class="xset">✓ saved</span>' : ''));
  // tonight's plan
  const src = rv.source === 'smart' ? `smart: ${kwh(rv.avg)} average + ${kwh(s.reserve_buffer_kwh || 1)} buffer above ${s.floor_soc}% min SoC`
    : rv.source === 'learning' ? `fixed while learning, ${rv.count || 0} of ${s.learn_nights} nights logged` : 'fixed';
  set('k-plan', on && !ex ? 'Export paused. Self-consumption overnight.' : on ? `Forced discharge ${hhmm12(s.window_start)}–${hhmm12(s.window_end)} at ${(s.max_power / 1000).toFixed(1)} kW, stop SoC <b>${Math.round(rv.stop ?? s.stop_soc)}%</b> (${esc(src)})`
    : 'Nothing scheduled. Automatic control is off.');
}
