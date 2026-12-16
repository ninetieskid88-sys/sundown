import {initializeApp} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, onAuthStateChanged, signOut}
  from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {getFirestore, doc, onSnapshot, collection, addDoc, serverTimestamp, query, where, getDocs}
  from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import {$, app, set, esc, tm, dur, toast, canControl, siteName, invStale} from './js/util.js';
import {redrawAll, initEnlarge} from './js/charts.js';
import {initNow, renderNow, renderTonight} from './js/now.js';
import {initUsage, renderUsage, renderNights} from './js/usage.js';
import {initMoney, renderMoney} from './js/money.js';
import {initControl, renderControl} from './js/control.js';
import {initMessages, renderMessages, renderBadge, openMessages, markRead} from './js/messages.js';
import {initSettings, renderSettings, renderMates, renderMateNew, renderUpdateNote, applyTheme} from './js/settings.js';

// Firebase Hosting serves this project's web config here, so nothing project-specific lives in the code.
const fb = initializeApp(await (await fetch('/__/firebase/init.json')).json());
const auth = getAuth(fb), fs = getFirestore(fb);
applyTheme();
// which code this page was deployed from (written by deploy.ps1); compared with the hub's version
fetch('/version.json', {cache: 'no-store'}).then(r => r.ok ? r.json() : null).then(v => { app.WEB = v; }).catch(() => {});

/* ---------- freshness: "Hub updated" counts on this phone's clock from when an update arrived ---------- */
const RX = {ts: null, at: 0, liveSince: 0};
function received(snap) {
  if (!app.S || app.S.pc_ts === RX.ts) return;
  const first = RX.ts === null || snap.metadata.fromCache;
  RX.at = first ? Date.now() - Math.max(0, Date.now() / 1000 - app.S.pc_ts) * 1000 : Date.now();
  RX.ts = app.S.pc_ts;
  if (RX.wait !== undefined) { $('rf').classList.remove('spin'); RX.wait = undefined; }
}
const pcAge = () => app.S && RX.ts !== null ? (Date.now() - RX.at) / 1000 : 1e9;
// the hub sends every 5 min when nobody watches, every 5 s once this page asked for live mode
const online = () => pcAge() < (RX.liveSince && Date.now() - RX.liveSince > 30000 ? 30 : 360);
function ago(sec) {
  sec = Math.floor(sec);
  if (sec < 60) return `${sec} s`;
  const m = Math.floor(sec / 60);
  return m < 60 ? `${m} min` : dur(sec);
}
function tickSeen() {
  const el = $('seen');
  if (!app.S || !app.S.reading) { el.textContent = app.SITE ? 'Waiting for the hub' : ''; return; }
  const on = online();
  el.className = 'seen' + (on ? '' : ' off');
  el.textContent = on ? `Hub updated ${ago(pcAge())} ago` : `Hub offline · last seen ${tm(app.S.pc_ts)} (${dur(pcAge())} ago)`;
  const now = new Date();
  $('clock').textContent = now.toLocaleDateString('en-AU', {weekday: 'short', day: 'numeric', month: 'short'}) + ' · ' + now.toLocaleTimeString('en-AU', {hour: 'numeric', minute: '2-digit'});
}
setInterval(tickSeen, 1000);

/* ---------- auth ---------- */
$('go').onclick = async () => {
  const p = new GoogleAuthProvider();
  try { await signInWithPopup(auth, p); } catch (e) {
    if (/popup/.test(e.code || '')) await signInWithRedirect(auth, p); else $('sierr').textContent = e.message;
  }
};
getRedirectResult(auth).catch(e => { $('sierr').textContent = e.message; });
app.signOut = () => signOut(auth);

async function loadSites() {
  const me = app.user.email.toLowerCase();
  const q = query(collection(fs, 'sites'), where('members', 'array-contains', me));
  app.sites = (await getDocs(q)).docs.map(d => ({id: d.id, data: d.data(), mine: (d.data().emails || []).includes(me)}))
    .sort((a, b) => (b.mine - a.mine) || siteName(a).localeCompare(siteName(b)));
  const mine = app.sites.find(x => x.mine);
  app.mine = mine ? mine.id : null;
}
app.refreshSites = async () => { try { await loadSites(); renderSwitcher(); if (VIEW === 'settings') renderMates(); if (VIEW === 'now') renderMateNew(); } catch (e) { /* keep old list */ } };

onAuthStateChanged(auth, async u => {
  app.user = u; app.S = null;
  $('signin').hidden = !!u; $('main').hidden = !u;
  closeSubs();
  if (!u) return;
  try { await loadSites(); } catch (e) { set('seen', `<span class="orange">${esc(e.message)}</span>`); return; }
  if (!app.sites.length) {
    set('seen', `<span class="orange">No battery has added ${esc(u.email)} yet. Ask the owner to add this email under Settings → Mates.</span>`);
    set('sb-name', 'No battery yet');
    return;
  }
  // invite link ?site=<id> opens that battery once, then the param is dropped
  const want = new URLSearchParams(location.search).get('site');
  if (want) history.replaceState(null, '', location.pathname + location.hash);
  const last = app.sites.some(x => x.id === want) ? want : localStorage.getItem('site');
  openSite(app.sites.some(x => x.id === last) ? last : (app.mine || app.sites[0].id));
});

/* ---------- one battery: status, log and chart data ---------- */
let subs = [];
function closeSubs() { subs.forEach(f => f()); subs = []; }
function watch(path, onData) {
  subs.push(onSnapshot(doc(fs, ...path), snap => onData(snap.data() || null, snap), err => {
    if (path.length === 2) set('seen', `<span class="orange">${esc(err.code === 'permission-denied' ? 'This Google account does not have access to this battery.' : err.message)}</span>`);
    else console.warn(path.join('/'), err.code);   // data docs: rules not deployed yet, or nothing written yet
  }));
}
function openSite(id, view) {
  closeSubs();
  app.SITE = id; app.S = null; app.LOG = null; app.D = {}; app.DAYS = {}; RX.ts = null; RX.liveSince = 0;
  localStorage.setItem('site', id);
  watch(['sites', id], (d, snap) => {
    app.S = d; received(snap);
    const s = app.sites.find(x => x.id === id); if (s && d) s.data = d;
    render();
  });
  watch(['sites', id, 'log', 'main'], d => { app.LOG = d; if (VIEW === 'usage') renderNights(); if (VIEW === 'messages') renderMessages(); renderBadge(); });
  for (const k of ['recent', 'profile', 'history'])
    watch(['sites', id, 'data', k], d => { app.D[k] = d; renderData(k); });
  closeSwitcher();
  go(view || (VIEW === 'control' && !isMine() ? 'now' : VIEW));
  ping(false);
}
app.openSite = openSite;
$('mate-back').onclick = () => app.mine && openSite(app.mine, 'now');
const isMine = () => app.SITE && app.SITE === app.mine;

/* a past day for the Usage tab: ask the hub (viewers allowed) and listen for the doc */
const asked = new Set();
app.request = date => {
  if (asked.has(app.SITE + date)) return;
  asked.add(app.SITE + date);
  const site = app.SITE;
  let first = true;      // a stored day shows straight away; only ask the hub when there is none (or it is today's)
  watch(['sites', site, 'data', 'day_' + date], d => {
    if (d && app.SITE === site) { app.DAYS[date] = d; if (VIEW === 'usage') renderUsage(); }
    if (!first) return;
    first = false;
    if (d && date !== new Date().toLocaleDateString('en-CA')) return;
    addDoc(collection(fs, 'sites', site, 'commands'), {type: 'day', params: {date}, created: serverTimestamp(), status: 'new', by: app.user.email})
      .catch(e => toast(e.message, 'bad'));
  });
};

/* ---------- commands ---------- */
async function send(type, params, site = app.SITE) {
  const target = app.sites.find(x => x.id === site);
  const ok = site === app.SITE ? canControl() : !!(target && target.mine);
  if (!ok) { toast('View only. This account cannot make changes.', 'bad'); return; }
  if (site === app.SITE && !online()) { toast('Hub offline. Command not sent.', 'bad'); return; }
  if (site === app.SITE && type === 'override' && params.mode !== 'auto' && invStale(app.S)) { toast("The hub can't reach the inverter: command not sent", 'bad'); return; }
  toast('Sending');
  try {
    const ref = await addDoc(collection(fs, 'sites', site, 'commands'), {type, params, created: serverTimestamp(), status: 'new', by: app.user.email});
    const timer = setTimeout(() => { toast('No response from the hub. Check that it is online.', 'bad'); off(); }, 45000);
    const off = onSnapshot(ref, s => {
      const d = s.data(); if (!d || d.status === 'new') return;
      clearTimeout(timer); off();
      toast(d.msg || d.status, d.status === 'done' ? 'ok' : 'bad');
      if (type === 'share') setTimeout(app.refreshSites, 1500);
    });
  } catch (e) { toast(e.message, 'bad'); }
}
app.send = send;

/* live mode: while this page is open the hub pushes every 5 s (and the chart data every few minutes) */
async function ping(manual) {
  if (!app.SITE || !app.user || document.hidden) return;
  if (!RX.liveSince) RX.liveSince = Date.now();
  if (manual) { $('rf').classList.add('spin'); RX.wait = RX.ts; setTimeout(() => $('rf').classList.remove('spin'), 20000); }
  try {
    await addDoc(collection(fs, 'sites', app.SITE, 'commands'), {type: 'refresh', params: {}, created: serverTimestamp(), status: 'new', by: app.user.email});
  } catch (e) { if (manual) { $('rf').classList.remove('spin'); toast(e.message, 'bad'); } }
}
app.ping = ping;
$('rf').onclick = () => ping(true);
setInterval(() => ping(false), 60000);
document.addEventListener('visibilitychange', () => { RX.liveSince = 0; if (!document.hidden) { ping(false); app.refreshSites(); } });

/* ---------- views ---------- */
const TABS = ['now', 'usage', 'money', 'control'], SHEETS = ['messages', 'settings'];
const TITLES = {usage: 'Usage', money: 'Money', control: 'Control', messages: 'Messages', settings: 'Settings'};
let VIEW = 'now';
function go(v) {
  if (![...TABS, ...SHEETS].includes(v)) v = 'now';
  if (v === 'control' && app.SITE && !isMine() && !canControl()) v = 'now';
  if (VIEW === 'messages' && v !== 'messages') markRead();
  if (v === 'messages' && VIEW !== 'messages') openMessages();
  VIEW = v;
  if (location.hash.slice(1) !== v) history.replaceState(null, '', '#' + v);
  for (const x of [...TABS, ...SHEETS]) $('v-' + x).hidden = x !== v;
  const sheet = SHEETS.includes(v);
  $('topbar').hidden = sheet; $('sheetbar').hidden = !sheet; $('tabs').hidden = sheet;
  set('sheet-title', TITLES[v] || '');
  document.querySelectorAll('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.v === v));
  window.scrollTo(0, 0);
  render();
  if (v === 'settings') app.refreshSites();
}
app.go = go;
window.addEventListener('hashchange', () => go(location.hash.slice(1)));
$('back').onclick = () => go(sessionStorage.getItem('lastTab') || 'now');
document.querySelectorAll('[data-go]').forEach(a => a.addEventListener('click', e => {
  e.preventDefault();
  if (TABS.includes(VIEW)) sessionStorage.setItem('lastTab', VIEW);
  go(a.dataset.go);
}));

/* ---------- battery switcher ---------- */
function renderSwitcher() {
  const cur = app.sites.find(x => x.id === app.SITE);
  set('sb-name', esc(siteName(cur)));
  set('sb-list', app.sites.map(x => {
    const r = (x.data && x.data.reading) || {};
    const sub = `${r.soc != null ? Math.round(r.soc) + '%' : '–'}${x.mine ? (String(x.data.target || '').startsWith('force discharge') ? ' · exporting' : '') : ' · view only'}`;
    return `<button class="sbrow ${x.id === app.SITE ? 'on' : ''}" data-site="${esc(x.id)}"><span class="av ${x.mine ? 'ink' : 'blue'}">${esc(siteName(x).charAt(0) === 'M' && x.mine ? 'Me' : siteName(x).charAt(0))}</span>
      <span class="mt"><b>${esc(siteName(x))}</b><span>${sub}</span></span>${x.id === app.SITE ? '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"></path></svg>' : ''}</button>`;
  }).join('') + (app.mine ? '<button class="sbshare" data-goto="settings">Share with mates…</button>' : ''));
  $('sb-btn').hidden = !app.sites.length;
}
function closeSwitcher() { $('sb-drop').hidden = true; $('sb-btn').setAttribute('aria-expanded', 'false'); }
$('sb-btn').onclick = e => {
  e.stopPropagation();
  const open = $('sb-drop').hidden;
  $('sb-drop').hidden = !open; $('sb-btn').setAttribute('aria-expanded', String(open));
  if (open) app.refreshSites();
};
$('sb-drop').onclick = e => {
  const b = e.target.closest('[data-site]');
  if (b) { if (b.dataset.site !== app.SITE) openSite(b.dataset.site); else closeSwitcher(); return; }
  if (e.target.closest('[data-goto]')) { closeSwitcher(); sessionStorage.setItem('lastTab', VIEW); go('settings'); setTimeout(() => $('set-mates').scrollIntoView({behavior: 'smooth'}), 60); }
};
document.addEventListener('click', e => { if (!e.target.closest('#switcher')) closeSwitcher(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSwitcher(); });

/* ---------- render ---------- */
function renderChrome() {
  renderSwitcher();
  const mine = isMine(), ctl = canControl();
  $('mate').hidden = !app.SITE || mine || ctl;
  if (!$('mate').hidden) set('mate-name', esc(siteName(app.sites.find(x => x.id === app.SITE))));
  $('mate-back').hidden = !app.mine;
  $('tab-control').hidden = !ctl;
  $('tabs').classList.toggle('three', !ctl);
  $('cog').hidden = false;
  set('page-title', VIEW === 'now' ? '' : TITLES[VIEW] || '');
  $('switcher').hidden = VIEW !== 'now';
  $('page-title').hidden = VIEW === 'now';
  ['v-control', 'k-kill'].forEach(id => $(id).classList.toggle('disabled', !online()));
  renderBadge();
  tickSeen();
}
function render() {
  if (!app.user) return;
  renderChrome();
  if (app.S && !app.S.reading && VIEW === 'now') {   // hub up, but no reading since it started
    $('n-status').className = 'status err'; set('n-statusText', online() ? 'No inverter data' : 'Hub offline'); set('n-until', '');
    set('n-say', `<span class="orange"><b>The hub can't reach the inverter.</b></span>${app.S.error ? ' ' + esc(app.S.error) + '.' : ''} Check the hub's network connection.`);
  }
  if (!app.S || !app.S.reading) return;
  if (VIEW === 'now') { renderNow(); renderMateNew(); renderUpdateNote(); if (!online()) { $('n-status').className = 'status err'; set('n-statusText', 'Hub offline'); } }
  else if (VIEW === 'usage') { renderUsage(); renderNights(); }
  else if (VIEW === 'money') renderMoney();
  else if (VIEW === 'control') renderControl();
  else if (VIEW === 'messages') renderMessages();
  else if (VIEW === 'settings') renderSettings();
}
app.render = render;
function renderData(k) {
  if (!app.S) return;
  if (VIEW === 'now' && (k === 'recent' || k === 'profile')) renderTonight();
  if (VIEW === 'usage' && (k === 'recent' || k === 'history')) renderUsage();
  if (VIEW === 'money' && k === 'history') renderMoney();
}
setInterval(() => { if (VIEW === 'now' && app.S) renderTonight(); }, 60000);   // move the NOW line

initNow(); initUsage(); initMoney(); initControl(); initMessages(); initSettings(); initEnlarge();
go(location.hash.slice(1) || 'now');
document.fonts && document.fonts.ready.then(redrawAll);
