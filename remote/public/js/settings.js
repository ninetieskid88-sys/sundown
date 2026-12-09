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
  for (const id of ['e-ws', 'e-we', 'e-mode', 'e-stop', 'e-pw', 'e-cp'])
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
  $('mo-mode').onclick = e => { const v = e.target.dataset.v; if (v && app.S && v !== (app.S.settings.morning_mode || 'learned')) app.send('export', {morning_mode: v}, app.mine); };
  $('e-ru').addEventListener('change', e => { if (e.target.value) app.send('export', {reserve_until: e.target.value}, app.mine); });
  $('ex-switch').onclick = () => app.send('export', {export_enabled: !(app.S && app.S.settings.export_enabled !== false)}, app.mine);
  $('out').onclick = e => { e.preventDefault(); app.signOut(); };
  $('mods').addEventListener('toggle', e => { const d = e.target; if (d.matches && d.matches('details.msec')) SEC[d.dataset.sec] = d.open; }, true);
  const editing = e => { if (e.target.closest('.pm-form, .flist, .locrow')) MODS.dirty = true; };
  $('mods').addEventListener('focusin', editing);
  $('mods').addEventListener('input', editing);
  $('mods').onclick = e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    if (listClick(b, (app.S && app.S.modules) || []) || locateClick(b)) { MODS.dirty = true; return; }
    const id = b.closest('[data-mod]').dataset.mod, m = ((app.S && app.S.modules) || []).find(x => x.id === id), act = b.dataset.act;
    if (!m) return;
    if (act === 'settings') { MODS.open[id] = !MODS.open[id]; MODS.dirty = false; renderModules(true); return; }
    if (act === 'toggle') {
      if (!m.enabled && (m.permissions || []).includes('inverter') && !confirm(`${m.name} can control the battery.

Manual modes and the safety rules take priority over it. Turn it on?`)) return;
      app.send('module', {id, enabled: !m.enabled}, app.mine);
    } else if (act === 'save') {
      const cfg = {};
      for (const f of m.settings || []) { if (!f.key) continue; const el = $(`pm-${id}-${f.key}`); if (el) cfg[f.key] = f.type === 'bool' ? el.checked : f.type === 'number' ? +el.value : f.type === 'list' ? listValue(f, el) : el.value; }
      app.send('module', {id, config: cfg}, app.mine); MODS.open[id] = false; MODS.dirty = false; renderModules(true);
    } else if (act.startsWith('a:')) app.send('module', {id, action: act.slice(2)}, app.mine);
  };
  $('sw-check').onclick = () => app.send('update', {action: 'check'}, app.mine);
  $('sw-now').onclick = () => { if (confirm('Install the hub update now?\n\nThe hub restarts, which takes about a minute. The inverter is set to self-consumption first.')) app.send('update', {action: 'now'}, app.mine); };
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
  $('set-countall').checked = pref('countAll', '0') === '1';
  pills($('set-theme'), [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], pref('theme', 'auto'), v => { localStorage.setItem('theme', v); applyTheme(); renderSettings(); app.render(); });
  set('set-who', esc(app.user ? app.user.email : ''));
  renderMates();
  renderSoftware();
  renderModules();
}

/* ---------- add-on modules (on/off, buttons, settings form), sent to the hub as `module` commands ---------- */
const MODS = {open: {}, dirty: false};   // dirty: a settings form is being edited, so live updates don't redraw it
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
function modField(m, f) {
  const v = m.config[f.key], id = `pm-${m.id}-${f.key}`, unit = f.unit ? ` <span class="fu">${esc(f.unit)}</span>` : '';
  const hint = f.hint ? `<span class="fh">${esc(f.hint)}</span>` : '';
  if (f.type === 'bool') return `<label class="check"><input type="checkbox" id="${id}" ${v ? 'checked' : ''}><span>${esc(f.label)}${hint}</span></label>`;
  if (f.type === 'list') return listField(f, v, id);
  if (f.type === 'select') return `<label><span>${esc(f.label)}</span><select id="${id}">${f.options.map(o => `<option value="${esc(o)}" ${o === v ? 'selected' : ''}>${esc(capWord(o))}</option>`).join('')}</select>${hint}</label>`;
  const t = f.type === 'number' ? 'number' : f.type === 'time' ? 'time' : 'text';
  return `<label${t === 'text' && f.hint && f.hint.length > 40 ? ' class="wide"' : ''}><span>${esc(f.label)}${unit}</span><input type="${t}" id="${id}" value="${esc(v ?? '')}"${f.min != null ? ` min="${f.min}"` : ''}${f.max != null ? ` max="${f.max}"` : ''}${t === 'number' ? ' step="any" inputmode="decimal"' : ''}>${hint}</label>`;
}
/* settings -> sections at each heading; the first tick box of a section is its on/off; "advanced" fields fold away */
const SEC = {};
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
function modForm(m) {
  const secs = [];
  for (const f of m.settings || []) {
    if (!f.key) { secs.push({label: f.label, fields: [], adv: []}); continue; }
    if (!secs.length) secs.push({label: 'Settings', fields: [], adv: []});
    secs[secs.length - 1][f.advanced ? 'adv' : 'fields'].push(f);
  }
  return secs.map((s, i) => {
    const sw = s.fields[0] && s.fields[0].type === 'bool' && i > 0 ? s.fields[0] : null;
    const tag = sw ? (m.config[sw.key] ? '<span class="mon">On</span>' : '<span class="moff">Off</span>') : '';
    const key = m.id + ':' + i;
    return `<details class="msec" data-sec="${esc(key)}"${SEC[key] ? ' open' : ''}><summary><span>${esc(s.label)}</span>${tag}</summary>
      <div class="form pm-form">${s.fields.map(f => modField(m, f) + s.fields.filter(x => x.locate === f.key).map(x => locRow(m, x, 'pm')).join('')).join('')}</div>
      ${s.adv.length ? `<details class="madv"><summary>More options</summary><div class="form pm-form">${s.adv.map(f => modField(m, f)).join('')}</div></details>` : ''}
    </details>`;
  }).join('');
}
app.openModule = id => openModule(id);
/* open one module's settings (from a tap on the Now screen's Devices card) */
export function openModule(id) {
  MODS.open[id] = true; MODS.dirty = false; renderModules(true);
  setTimeout(() => { const el = document.querySelector(`#mods [data-mod="${CSS.escape(id)}"]`); if (el) el.scrollIntoView({behavior: 'smooth', block: 'start'}); }, 60);
}
const modActs = m => Array.isArray(m.actions) ? m.actions : Object.entries(m.actions || {}).map(([id, label]) => ({id, label}));
function modStatus(st) {
  const ls = st.lines && st.lines.length ? st.lines : [st.text];
  return `<span class="pm-l pm-hl">${esc(ls[0])}</span>` + ls.slice(1).map(l => `<span class="pm-l">${esc(l)}</span>`).join('')
    + (st.temps && st.temps.length ? `<span class="pm-l pm-sub">${st.temps.map(esc).join(' · ')}</span>` : '')
    + (st.use ? `<span class="pm-l pm-sub">${esc(st.use)}</span>` : '');
}
function renderModules(force) {
  const S = app.S, ms = (S && S.modules) || [], mine = app.SITE === app.mine && canControl();
  $('set-mods').hidden = !mine || !S; if ($('set-mods').hidden) return;
  if (!force && MODS.dirty && Object.values(MODS.open).some(Boolean)) return;   // don't wipe a form being edited on a live update
  if (!S.modules) { set('mods', '<div class="empty">The hub runs an older Sundown without modules. Update it first.</div>'); return; }
  if (!ms.length) { set('mods', '<div class="empty">No modules installed on the hub.</div>'); return; }
  set('mods', ms.map(m => {
    const st = m.error ? `<span class="orange">${esc(m.error)}</span>` : m.enabled ? (m.status && m.status.text ? modStatus(m.status) : 'Starting') : 'Off';
    const open = MODS.open[m.id];
    return `<div class="pmod" data-mod="${esc(m.id)}">
      <div class="pm-head"><div class="mt"><b>${esc(m.name)}</b><span class="pm-desc">${esc(m.description || '')}</span>
        ${(m.permissions || []).includes('inverter') ? '<span class="perm">Can control your battery</span>' : ''}
        <div class="pm-st">${st}</div></div>
        <button class="switch ${m.enabled ? 'on' : ''}" data-act="toggle" aria-label="${esc(m.name)} on/off"><span></span></button></div>
      <div class="pm-grid">${modActs(m).map(a => `<button class="btn sm" data-act="a:${esc(a.id)}"${m.enabled ? '' : ' disabled'}>${esc(a.label)}</button>`).join('')}</div>
      <button class="pm-set" data-act="settings">${open ? 'Hide settings' : 'Settings'}<span class="chev${open ? ' up' : ''}"></span></button>
      ${open ? `<div class="mform">${modForm(m)}</div>
        <button class="btn ink" style="width:100%;margin-top:12px" data-act="save">Save settings</button>` : ''}
    </div>`;
  }).join(''));
}

/* ---------- software versions: hub (from its status) vs GitHub vs this page (version.json) ---------- */
const dateOf = t => t ? new Date(t * 1000).toLocaleDateString('en-AU', {day: 'numeric', month: 'short', year: 'numeric'}) : '';
export function swState(S = app.S) {
  if (!S || !S.reading && !S.pc_ts) return null;
  const a = S.app, W = app.WEB;
  if (!a) return {who: 'hub', msg: "The hub runs an older Sundown that can't check for updates. Update it by hand."};
  if (a.behind > 0) return {who: 'hub', msg: `Update available for the hub (${a.behind} change${a.behind > 1 ? 's' : ''}).`, can: a.git};
  // compare the last change to the page's own files when both sides know it (hub-only commits don't need a redeploy)
  const [h, p] = a.page_time && W && W.page_time ? [a.page_time, W.page_time] : [a.time, W && W.time];
  if (p && h && h < p - 60) return {who: 'hub', msg: 'The hub is running older software than this page.', can: a.git};
  if (p && h && h > p + 60) return {who: 'page', msg: 'This page is older than the hub software. Reload the page. If that does not fix it, the page needs to be redeployed.'};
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
    const st = t.startsWith('force discharge') ? 'exporting' : r.soc != null ? 'view only' : '';
    return `<div class="mrow"><button class="mopen" data-site="${esc(x.id)}">${avatar(siteName(x), 'blue')}<span class="mt"><b>${esc(siteName(x))}</b>
      <span>${esc(x.data.owner_email || '')}${r.soc != null ? ` · ${Math.round(r.soc)}%` : ''}${st ? ' · ' + st : ''}</span></span>
      ${needsBack(x) ? '' : '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"></path></svg>'}</button>
      ${needsBack(x) ? `<button class="sback" data-back="${esc(x.data.owner_email)}">Share back</button>` : ''}</div>`;
  });
  for (const v of viewers) if (!owners.includes(v) && v !== me)
    rows.push(`<div class="mrow off">${avatar(v, '')}<span class="mt"><b>${esc(v)}</b><span>Not shared with you yet</span></span></div>`);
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

/* ---------- export settings (window, stop SoC, power). Tariffs are not touched. ---------- */
function renderExport() {
  const S = app.S; if (!S || !S.reserve) return;
  const s = S.settings, rv = S.reserve, ex = s.export_enabled !== false;
  $('ex-switch').classList.toggle('on', ex); $('ex-switch').setAttribute('aria-pressed', ex);
  set('ex-sub', ex ? `On: forced discharge ${hhmm12(s.window_start)}–${hhmm12(s.window_end)}, down to the stop SoC.` : 'Paused: Auto stays on, with self-consumption at all times. Nothing is exported from the battery.');
  const src = {smart: 'smart', learning: 'fixed while learning', fixed: 'fixed'}[rv.source] || rv.source;
  set('e-now', `Current: ${hhmm12(s.window_start)}–${hhmm12(s.window_end)} · stop SoC ${socTxt(rv.stop)} (${src}) · ${(s.max_power / 1000).toFixed(1)} kW`);
  if (!E.dirty) {
    $('e-ws').value = s.window_start; $('e-we').value = s.window_end;
    $('e-mode').value = s.reserve_mode === 'smart' ? 'smart' : 'fixed';
    $('e-stop').value = s.stop_soc; $('e-pw').value = (s.max_power / 1000).toFixed(1);
    $('e-cp').value = ((s.charge_power || s.max_power) / 1000).toFixed(1);
    $('e-ru').value = s.reserve_until_fixed || s.reserve_until;
  }
  renderMorning();
  const smart = $('e-mode').value === 'smart';
  $('e-stopwrap').hidden = smart;
  const ws = $('e-ws').value, we = $('e-we').value, stop = +$('e-stop').value, pw = +$('e-pw').value;
  let err = '';
  if (!ws || !we || ws >= we) err = 'The start time must be before the end time (same day).';
  else if (!smart && !(stop >= 5 && stop <= 100)) err = 'Stop SoC must be 5–100%.';
  else if (!(pw >= 0.1 && pw <= 10)) err = 'Discharge power must be 0.1–10 kW.';
  else if (!(+$('e-cp').value >= 0.1 && +$('e-cp').value <= 10)) err = 'Charge power must be 0.1–10 kW.';
  let note = err ? `<span class="orange">${err}</span>` : '';
  if (!err) {
    const kw = smart ? null : Math.max(0, (S.reading.soc - stop) / 100 * cap());
    note = `Feed-in rate at ${hhmm12(ws)}: <b>${cents(sellRate(s, at(new Date(), ws)))}</b>` +
      (smart && rv.smart_stop != null ? ` · smart tonight: <b>${rv.smart_stop}%</b>` : '') +
      (kw != null ? ` · about <b>${kw.toFixed(1)} kWh</b> available to export from ${Math.round(S.reading.soc)}% now` : '');
    if (!smart && stop < s.floor_soc) note = `<span class="orange">Below the ${s.floor_soc}% min SoC. Saving will ask to lower the min SoC.</span> ` + note;
  }
  set('e-note', note);
  $('e-save').disabled = !E.dirty || !!err;
}
function saveExport() {
  const S = app.S, smart = $('e-mode').value === 'smart', fl = S.settings.floor_soc, st = +$('e-stop').value;
  const lower = !smart && st < fl;
  if (lower && !confirm(`Set stop SoC to ${st}%? That is below the ${fl}% min SoC.\n\nThis lowers the app's min SoC to ${st}%. The min SoC set in the inverter (iSolarCloud) still applies.`)) return;
  app.send('export', {lower_floor: lower, window_start: $('e-ws').value, window_end: $('e-we').value,
    max_power: Math.round(+$('e-pw').value * 1000), charge_power: Math.round(+$('e-cp').value * 1000), stop: smart ? 'smart' : st});
  setTimeout(() => { E.dirty = false; renderExport(); }, 4000);
}

/* overnight period: when solar covers the load, learned on the hub (stats.morning); this only draws it */
const minHm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
function renderMorning() {
  const S = app.S, m = S && S.morning; if (!m) { $('mo-wrap').hidden = true; return; }
  const s = S.settings, mode = s.morning_mode || 'learned', fixed = s.reserve_until_fixed || s.reserve_until;
  $('mo-mode').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === mode));
  set('mo-fixl', mode === 'fixed' ? 'Overnight period ends' : 'Fallback until learned');
  set('mo-status', mode === 'fixed' ? `Overnight runs ${hhmm12(s.window_end)}–<b>${hhmm12(fixed)}</b> every day.`
    : m.learned ? `Overnight ends at <b>${hhmm12(m.learned)}</b>: when solar has covered the load, averaged over the last ${m.n} mornings. Used for the smart stop SoC, the Tonight projection and add-ons.`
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

