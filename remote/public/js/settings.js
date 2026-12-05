/* Settings (cog): export settings, Tonight-chart average, bell counting, mates, appearance, account. */
import {$, app, set, esc, cents, hhmm12, at, socTxt, cap, sellRate, canControl, pref, pills, siteName, toast} from './util.js';

const E = {dirty: false};
const EMAIL = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i;

export function applyTheme() {
  const p = pref('theme', 'auto'), dark = p === 'dark' || (p === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]').content = dark ? '#0E1013' : '#F5F6F8';
}

export function initSettings() {
  for (const id of ['e-ws', 'e-we', 'e-mode', 'e-stop', 'e-pw'])
    $(id).addEventListener('input', () => { E.dirty = true; renderExport(); });
  $('e-save').onclick = saveExport;
  $('set-countall').onchange = e => { localStorage.setItem('countAll', e.target.checked ? '1' : '0'); app.render(); };
  $('sh-add').onsubmit = e => {
    e.preventDefault();
    const v = $('sh-email').value.trim().toLowerCase();
    if (!EMAIL.test(v)) { toast("That isn't an email address", 'bad'); return; }
    // share and invite in one go (the share sheet must open inside this tap)
    app.send('share', {add: v}, app.mine); $('sh-email').value = ''; invite(v);
  };
  $('sh-list').onclick = e => {
    const inv = e.target.closest('[data-inv]'); if (inv) return invite(inv.dataset.inv);
    const b = e.target.closest('[data-rm]'); if (b && confirm(`Stop sharing your battery with ${b.dataset.rm}?`)) app.send('share', {remove: b.dataset.rm}, app.mine);
  };
  $('mates').onclick = e => {
    const sb = e.target.closest('[data-back]'); if (sb) return shareBack(sb.dataset.back);
    const b = e.target.closest('[data-site]'); if (b) app.openSite(b.dataset.site, 'now');
  };
  $('mate-new').onclick = e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const id = $('mate-new').dataset.site, m = app.sites.find(x => x.id === id);
    seen(id);
    if (b.dataset.act === 'view') app.openSite(id, 'now');
    else if (b.dataset.act === 'back' && m) shareBack(m.data.owner_email);
    renderMateNew();
  };
  $('out').onclick = e => { e.preventDefault(); app.signOut(); };
  $('sw-check').onclick = () => app.send('update', {action: 'check'}, app.mine);
  $('sw-now').onclick = () => { if (confirm('Update the hub now?\n\nIt restarts (about a minute) and the battery goes to self-use meanwhile.')) app.send('update', {action: 'now'}, app.mine); };
  $('sw-auto').onchange = e => app.send('update', {action: 'auto', on: e.target.checked}, app.mine);
  $('upd-note').onclick = e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    if (b.dataset.act === 'reload') location.reload();
    else if (b.dataset.act === 'update') $('sw-now').onclick();
    else { sessionStorage.setItem('updHide', JSON.stringify(swState())); renderUpdateNote(); }
  };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { applyTheme(); app.render(); });
}

export function renderSettings() {
  const S = app.S, ctl = canControl();
  // export: only for the battery you control
  $('set-export').hidden = !ctl || !S;
  if (ctl && S) renderExport();
  pills($('set-avg'), [[7, '7 d'], [30, '30 d'], [90, '90 d'], [180, '180 d'], [365, '1 y']], pref('avgDays', '30'), v => { localStorage.setItem('avgDays', v); renderSettings(); });
  set('set-night', S ? `Overnight runs ${hhmm12((app.LOG && app.LOG.summary && app.LOG.summary.from) || (S.settings.window_end >= '12:00' ? S.settings.window_end : '21:00'))}–${hhmm12(S.settings.reserve_until || '07:00')} (set on the hub).` : '');
  $('set-countall').checked = pref('countAll', '0') === '1';
  pills($('set-theme'), [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], pref('theme', 'auto'), v => { localStorage.setItem('theme', v); applyTheme(); renderSettings(); app.render(); });
  set('set-who', esc(app.user ? app.user.email : ''));
  renderMates();
  renderSoftware();
}

/* ---------- software versions: hub (from its status) vs GitHub vs this page (version.json) ---------- */
const dateOf = t => t ? new Date(t * 1000).toLocaleDateString('en-AU', {day: 'numeric', month: 'short', year: 'numeric'}) : '';
export function swState(S = app.S) {
  if (!S || !S.reading && !S.pc_ts) return null;
  const a = S.app, W = app.WEB;
  if (!a) return {who: 'hub', msg: "The hub runs an older Sundown that can't check for updates. Update it by hand."};
  if (a.behind > 0) return {who: 'hub', msg: `Update available for the hub (${a.behind} change${a.behind > 1 ? 's' : ''}).`, can: a.git};
  if (W && W.time && a.time && a.time < W.time - 60) return {who: 'hub', msg: 'The hub runs older software than this page.', can: a.git};
  if (W && W.time && a.time && a.time > W.time + 60) return {who: 'page', msg: 'This page is older than the hub software. Reload it; if that does not help, the page needs redeploying.'};
  return null;
}
export function renderUpdateNote() {
  const el = $('upd-note'), st = app.SITE === app.mine ? swState() : null;
  const hidden = sessionStorage.getItem('updHide') === JSON.stringify(st);
  el.hidden = !st || hidden; if (el.hidden) return;
  const btn = st.who === 'page' ? '<button class="btn sm ink" data-act="reload">Reload</button>'
    : st.can && canControl() ? '<button class="btn sm ink" data-act="update">Update now</button>' : '';
  el.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"></path></svg><div class="un-t">${esc(st.msg)}</div>
    <div class="un-b">${btn}<button class="btn sm ghost" data-act="close" aria-label="Hide">✕</button></div>`;
}
function renderSoftware() {
  const S = app.S, mine = app.SITE === app.mine && canControl();
  $('set-sw').hidden = !mine || !S; if ($('set-sw').hidden) return;
  const a = S.app, W = app.WEB, st = swState();
  set('sw-kv', `<div class="k">Hub</div><div class="v">${a ? (a.git ? `${esc(a.commit)} · ${dateOf(a.time)}` : 'not a git install') : 'older version'}</div>
    <div class="k">This page</div><div class="v">${W && W.commit ? `${esc(W.commit)} · ${dateOf(W.time)}` : 'unknown'}</div>
    ${a && a.checked ? `<div class="k">Last checked</div><div class="v">${new Date(a.checked * 1000).toLocaleString('en-AU', {weekday: 'short', hour: 'numeric', minute: '2-digit'})}</div>` : ''}`);
  set('sw-msg', st ? `<span class="orange">${esc(st.msg)}</span>` : a && a.error ? esc(a.error) : a && a.checked ? 'Up to date.' : '');
  $('sw-now').hidden = !(a && a.git && a.behind > 0);
  $('sw-check').disabled = $('sw-auto').disabled = !(a && a.git);
  $('sw-auto').checked = !!(a && a.auto);
}

/* mates who shared with me but can't see mine yet */
function myViewers() {
  const mine = app.sites.find(x => x.mine);
  const d = mine && (app.SITE === mine.id && app.S ? app.S : mine.data);
  return (d && d.viewers) || [];
}
const needsBack = m => !!(app.mine && m.data.owner_email && !myViewers().includes(m.data.owner_email.toLowerCase()));
function shareBack(email) { if (email) app.send('share', {add: email.toLowerCase()}, app.mine); }
const SEEN_KEY = () => 'matesSeen:' + (app.user ? app.user.uid : '');
const seenList = () => { try { return JSON.parse(localStorage.getItem(SEEN_KEY()) || '[]'); } catch (e) { return []; } };
function seen(id) { const l = seenList(); if (!l.includes(id)) { l.push(id); localStorage.setItem(SEEN_KEY(), JSON.stringify(l)); } }

/* Now tab: "Dave shared their battery with you" (once per mate; first visit marks existing mates as seen) */
export function renderMateNew() {
  const el = $('mate-new'), mates = app.sites.filter(x => !x.mine);
  if (localStorage.getItem(SEEN_KEY()) == null) mates.forEach(m => seen(m.id));
  const m = (app.SITE === app.mine || !app.mine) && mates.find(x => !seenList().includes(x.id));
  el.hidden = !m; if (!m) return;
  el.dataset.site = m.id;
  const who = esc(siteName(m).replace(/'s battery$/, '')), back = needsBack(m);
  el.innerHTML = `<div class="mn-t"><b>${who} shared their battery with you</b><span>${esc(m.data.owner_email || '')} · view only</span></div>
    <div class="mn-b"><button class="btn sm ink" data-act="view">View</button>${back ? '<button class="btn sm" data-act="back">Share mine back</button>' : ''}
    <button class="btn sm ghost" data-act="close" aria-label="Dismiss">✕</button></div>`;
}

export function renderMates() {
  const me = app.user ? app.user.email.toLowerCase() : '';
  const mine = app.sites.find(x => x.mine);
  const mineDoc = mine && (app.SITE === mine.id && app.S ? app.S : mine.data);
  const mates = app.sites.filter(x => !x.mine);
  const viewers = (mineDoc && mineDoc.viewers) || [];
  const owners = mates.map(x => (x.data.owner_email || '').toLowerCase());
  const avatar = (n, cls) => `<span class="av ${cls}">${esc((n || '?').charAt(0).toUpperCase())}</span>`;
  const rows = mates.map(x => {
    const r = x.data.reading || {}, t = x.data.target || '';
    const st = t.startsWith('force discharge') ? 'selling' : r.soc != null ? 'view only' : '';
    return `<div class="mrow"><button class="mopen" data-site="${esc(x.id)}">${avatar(siteName(x), 'blue')}<span class="mt"><b>${esc(siteName(x))}</b>
      <span>${esc(x.data.owner_email || '')}${r.soc != null ? ` · ${Math.round(r.soc)}%` : ''}${st ? ' · ' + st : ''}</span></span>
      ${needsBack(x) ? '' : '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"></path></svg>'}</button>
      ${needsBack(x) ? `<button class="sback" data-back="${esc(x.data.owner_email)}">Share back</button>` : ''}</div>`;
  });
  for (const v of viewers) if (!owners.includes(v) && v !== me)
    rows.push(`<div class="mrow off">${avatar(v, '')}<span class="mt"><b>${esc(v)}</b><span>Hasn't shared with you yet</span></span></div>`);
  set('mates', rows.join('') || '<div class="empty">No mates yet. Share yours below, and ask them to add your email to theirs.</div>');
  // share list (your own battery only)
  $('set-share').hidden = !mine;
  if (mine) {
    set('sh-list', viewers.length ? viewers.map(v => `<div class="shrow"><span>${esc(v)}</span><button class="inv" data-inv="${esc(v)}" aria-label="Send ${esc(v)} an invite">Invite</button><button data-rm="${esc(v)}" aria-label="Stop sharing with ${esc(v)}">✕</button></div>`).join('')
      : '<div class="empty">Not shared with anyone.</div>');
  }
}

/* invite a mate: phone share sheet (text, WhatsApp, email…), else email; the link opens my battery after sign-in */
async function invite(email) {
  const url = `${location.origin}/?site=${encodeURIComponent(app.mine)}`, me = app.user.email;
  const text = `I've shared my home battery with you on Sundown (view only). Open ${url} and sign in with Google as ${email}.` +
    ` If you run Sundown too, add ${me} under Settings → Mates and I'll see yours.`;
  if (navigator.share) { try { await navigator.share({title: 'Sundown battery invite', text}); return; } catch (e) { if (e.name === 'AbortError') return; } }
  location.href = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent('Sundown battery invite')}&body=${encodeURIComponent(text)}`;
}

/* ---------- export settings (window, sell down to, power). Tariffs are not touched. ---------- */
function renderExport() {
  const S = app.S; if (!S || !S.reserve) return;
  const s = S.settings, rv = S.reserve;
  const src = {smart: 'smart', learning: 'fixed while learning', fixed: 'fixed'}[rv.source] || rv.source;
  set('e-now', `Now: ${hhmm12(s.window_start)}–${hhmm12(s.window_end)} · down to ${socTxt(rv.stop)} (${src}) · ${(s.max_power / 1000).toFixed(1)} kW`);
  if (!E.dirty) {
    $('e-ws').value = s.window_start; $('e-we').value = s.window_end;
    $('e-mode').value = s.reserve_mode === 'smart' ? 'smart' : 'fixed';
    $('e-stop').value = s.stop_soc; $('e-pw').value = (s.max_power / 1000).toFixed(1);
  }
  const smart = $('e-mode').value === 'smart';
  $('e-stopwrap').hidden = smart;
  const ws = $('e-ws').value, we = $('e-we').value, stop = +$('e-stop').value, pw = +$('e-pw').value;
  let err = '';
  if (!ws || !we || ws >= we) err = 'Start must be before end (same day).';
  else if (!smart && !(stop >= 5 && stop <= 100)) err = 'Stop must be 5–100%.';
  else if (!(pw >= 0.1 && pw <= 10)) err = 'Power 0.1–10 kW.';
  let note = err ? `<span class="orange">${err}</span>` : '';
  if (!err) {
    const kw = smart ? null : Math.max(0, (S.reading.soc - stop) / 100 * cap());
    note = `Sell price at ${hhmm12(ws)}: <b>${cents(sellRate(s, at(new Date(), ws)))}</b>` +
      (smart && rv.smart_stop != null ? ` · smart tonight: <b>${rv.smart_stop}%</b>` : '') +
      (kw != null ? ` · about <b>${kw.toFixed(1)} kWh</b> to sell from ${Math.round(S.reading.soc)}% now` : '');
    if (!smart && stop < s.floor_soc) note = `<span class="orange">Below the ${s.floor_soc}% floor: saving will ask to lower the floor.</span> ` + note;
  }
  set('e-note', note);
  $('e-save').disabled = !E.dirty || !!err;
}
function saveExport() {
  const S = app.S, smart = $('e-mode').value === 'smart', fl = S.settings.floor_soc, st = +$('e-stop').value;
  const lower = !smart && st < fl;
  if (lower && !confirm(`Sell down to ${st}%? That's below the ${fl}% floor.\n\nThis lowers the app's floor to ${st}%. The minimum set in the inverter (iSolarCloud) still applies.`)) return;
  app.send('export', {lower_floor: lower, window_start: $('e-ws').value, window_end: $('e-we').value,
    max_power: Math.round(+$('e-pw').value * 1000), stop: smart ? 'smart' : st});
  setTimeout(() => { E.dirty = false; renderExport(); }, 4000);
}
