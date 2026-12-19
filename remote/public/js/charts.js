/* Chart.js helpers (same look as the PC dashboard) + a NOW-line plugin. Chart.js is loaded globally. */
const COLS = {
  light: {load: '#6d28d9', loadSoft: '#B9A4EC', ink: '#111827', pv: '#00b894', exp: '#257de0', expSoft: '#DBEAFE', imp: '#f47230', mute: '#9CA3AF', floor: '#C2410C', band: '#EFF6FF', sun: '#E69A00'},
  dark: {load: '#9575ec', loadSoft: '#4B3A7A', ink: '#E6E8EB', pv: '#12ad86', exp: '#3d8fe8', expSoft: '#173055', imp: '#ea7434', mute: '#6B7280', floor: '#F59052', band: '#122036', sun: '#F2B233'},
};
export const COL = () => COLS[document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'];
const FONT = 'Inter, system-ui, sans-serif';
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const CHARTS = {}, LAST = {};
/* hidden series per chart, kept across live redraws (and in localStorage). Datasets toggle as a group, so the
   actual and the projected part of a line go off together. */
const HIDDEN = {};
const hid = key => HIDDEN[key] || (HIDDEN[key] = new Set(JSON.parse(localStorage.getItem('hide:' + key) || '[]')));
const grp = ds => ds.group || String(ds.label || '').replace(/^_/, '');
function legendClick(e, item, legend) {
  const ch = legend.chart, key = ch.canvas.dataset.key || ch.canvas.id, h = hid(key);
  const g = grp(ch.data.datasets[item.datasetIndex]);
  h.has(g) ? h.delete(g) : h.add(g);
  localStorage.setItem('hide:' + key, JSON.stringify([...h]));
  redrawKey(key);
}
function redrawKey(key) {
  if (LAST[key]) draw(key, ...LAST[key]);
}

/* x labels on whole hours for a time series (unix seconds); fewer when the chart is narrow */
export const hourTicks = ts => (i, label, chart) => {
  if (ts[i] == null) return null;
  const d = new Date(ts[i] * 1000), h = d.getHours();
  if (d.getMinutes() >= 5 && i > 0) return null;
  if (i > 0 && new Date(ts[i - 1] * 1000).getHours() === h && ts[i] - ts[i - 1] < 3600) return null;
  if (d.getMinutes() >= 5) return null;
  const w = chart ? chart.width : 360, every = w > 900 ? 1 : w > 560 ? 2 : 3;
  return h % every ? null : (h % 12 || 12) + (h < 12 ? 'am' : 'pm');
};

/* vertical "now" line at a fractional x index, with a label pill under the axis */
const nowLine = {
  id: 'nowLine',
  afterDatasetsDraw(chart, args, o) {
    if (!o || o.at == null) return;
    const x0 = chart.scales.x, area = chart.chartArea, i = Math.floor(o.at), f = o.at - i;
    const p0 = x0.getPixelForValue(i), p1 = i + 1 < chart.data.labels.length ? x0.getPixelForValue(i + 1) : p0;
    const x = p0 + (p1 - p0) * f;
    if (x < area.left - 1 || x > area.right + 1) return;
    const c = chart.ctx, ink = COL().ink;
    c.save();
    c.strokeStyle = ink; c.lineWidth = 1.5;
    c.beginPath(); c.moveTo(x, area.top); c.lineTo(x, area.bottom); c.stroke();
    if (o.label) {
      c.font = '700 10px Inter, sans-serif';
      const w = c.measureText(o.label).width + 14, y = o.top ? area.top - 2 : area.bottom + 2;
      c.fillStyle = ink;
      c.beginPath(); c.roundRect(x - w / 2, o.top ? y - 16 : y, w, 16, 8); c.fill();
      c.fillStyle = css('--card') || '#fff'; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(o.label, x, o.top ? y - 8 : y + 8);
    }
    c.restore();
  },
};
/* shaded band between two fractional x indexes (export window) */
const band = {
  id: 'band',
  beforeDatasetsDraw(chart, args, o) {
    if (!o || o.from == null) return;
    const xs = chart.scales.x, area = chart.chartArea;
    const px = v => { const i = Math.max(0, Math.min(chart.data.labels.length - 1, Math.floor(v))), f = v - i;
      const p0 = xs.getPixelForValue(i), p1 = i + 1 < chart.data.labels.length ? xs.getPixelForValue(i + 1) : p0; return p0 + (p1 - p0) * f; };
    const a = Math.max(area.left, px(o.from)), b = Math.min(area.right, px(o.to));
    if (b <= a) return;
    const c = chart.ctx;
    c.save(); c.fillStyle = COL().band; c.fillRect(a, area.top, b - a, area.bottom - area.top);
    if (o.label) { c.fillStyle = COL().exp; c.font = '600 10px Inter, sans-serif'; c.textAlign = 'center'; c.fillText(o.label, (a + b) / 2, area.top + 11); }
    c.restore();
  },
};
/* vertical markers (sun up / solar covers the house / sun down): o.list = [{at: fractional x index, label, color, row}] */
const marks = {
  id: 'marks',
  afterDatasetsDraw(chart, args, o) {
    if (!o || !o.list || !o.list.length) return;
    const xs = chart.scales.x, area = chart.chartArea, n = chart.data.labels.length, c = chart.ctx;
    c.save(); c.font = '600 10px Inter, sans-serif'; c.textBaseline = 'top';
    for (const m of o.list) {
      if (m.at == null) continue;
      const i = Math.max(0, Math.min(n - 1, Math.floor(m.at))), f = m.at - i;
      const p0 = xs.getPixelForValue(i), p1 = i + 1 < n ? xs.getPixelForValue(i + 1) : p0, x = p0 + (p1 - p0) * f;
      if (x < area.left - 1 || x > area.right + 1) continue;
      c.strokeStyle = m.color; c.globalAlpha = .85; c.lineWidth = 1.2; c.setLineDash([3, 3]);
      c.beginPath(); c.moveTo(x, area.top); c.lineTo(x, area.bottom); c.stroke();
      c.setLineDash([]); c.globalAlpha = 1;
    }
    c.restore();
  },
};
/* the key under a graph for its marker lines: a short dash in the line's colour and what it is */
export function markKey(id, list) {
  const el = document.getElementById(id); if (!el) return;
  const items = (list || []).filter(m => m.key);
  el.hidden = !items.length;
  el.innerHTML = items.map(m => `<span><i style="color:${m.color}"></i>${m.key}</span>`).join('');
}
/* index (fractional) of an epoch time in a sorted list of epoch times, null if outside it */
export function fracIdx(ts, t) {
  if (ts == null || !t || t.length < 2 || ts < t[0] || ts > t[t.length - 1] + (t[1] - t[0])) return null;
  let i = 0; while (i + 1 < t.length && t[i + 1] <= ts) i++;
  return i + (i + 1 < t.length ? (ts - t[i]) / (t[i + 1] - t[i]) : 0);
}
/* ---------- scrub: slide a finger along a graph; the figures for that time show above it ---------- */
const SEL = {};     // canvas id -> selected x index
const partnerOf = cv => cv.dataset.with || null;
const masterOf = cv => cv.id && document.querySelector(`canvas[data-with="${cv.id}"]`);
function readout(chart) {
  const cv = chart.canvas;
  if (masterOf(cv)) { const m = CHARTS[masterOf(cv).id]; if (m) readout(m); return; }
  const box = cv.parentElement;
  let el = box.previousElementSibling;
  if (!el || !el.classList.contains('readout')) {
    el = document.createElement('div'); el.className = 'readout';
    box.parentElement.insertBefore(el, box);
  }
  const i = SEL[cv.id];
  if (i == null || i >= chart.data.labels.length) {
    delete SEL[cv.id];
    el.innerHTML = '<div class="ro-hint">Slide along the graph to see the figures</div>';
    return;
  }
  const charts = [chart, partnerOf(cv) && CHARTS[partnerOf(cv)]].filter(Boolean);
  const rows = new Map(); let forecast = false;
  charts.forEach(ch => ch.data.datasets.forEach(d => {
    const g = grp(d), v = d.data[i];
    if (d.hidden || /^_Min/.test(d.label) || v == null || rows.has(g)) return;
    const named = ch.data.datasets.find(x => grp(x) === g && !/^_/.test(x.label)) || d;
    if (/^_/.test(d.label)) forecast = true;
    const fmt = d.fmt || ch.canvas.$scrub.fmt;
    rows.set(g, `<div class="ro-i"><i style="background:${d.borderColor || d.backgroundColor}"></i><span>${named.label}</span><b>${fmt(v)}</b></div>`);
  }));
  el.innerHTML = `<div class="ro-head"><b>${(cv.$scrub.titles || chart.data.labels)[i]}</b>${forecast ? '<span>forecast</span>' : ''}<button type="button" aria-label="Clear">✕</button></div>
    <div class="ro-grid">${[...rows.values()].join('') || '<div class="ro-hint">No readings at this time</div>'}</div>`;
  el.querySelector('button').onclick = () => select(chart, null);
}
function select(chart, i) {
  const cv = chart.canvas, other = masterOf(cv) ? CHARTS[masterOf(cv).id] : CHARTS[partnerOf(cv)];
  [chart, other].forEach(ch => {
    if (!ch) return;
    if (i == null) delete SEL[ch.canvas.id]; else SEL[ch.canvas.id] = i;
    if (ch !== chart) ch.draw();
  });
  if (i == null) chart.draw();
  readout(chart);
}
const scrub = {
  id: 'scrub',
  afterUpdate: chart => readout(chart),
  afterEvent(chart, args) {
    const e = args.event;
    if (e.type === 'mouseout' || e.x == null || !args.inChartArea) return;
    const n = chart.data.labels.length; if (!n) return;
    const i = Math.max(0, Math.min(n - 1, Math.round(chart.scales.x.getValueForPixel(e.x))));
    if (SEL[chart.canvas.id] !== i) { select(chart, i); args.changed = true; }
  },
  afterDatasetsDraw(chart) {
    const i = SEL[chart.canvas.id]; if (i == null) return;
    const x = chart.scales.x.getPixelForValue(i), a = chart.chartArea, c = chart.ctx;
    c.save(); c.strokeStyle = COL().mute; c.lineWidth = 1.5;
    c.beginPath(); c.moveTo(x, a.top); c.lineTo(x, a.bottom); c.stroke(); c.restore();
  },
};
if (window.Chart) { Chart.register(nowLine, band, marks, scrub); Chart.defaults.font.family = 'Inter, system-ui, sans-serif'; }

export function opts(yfmt, o = {}) {
  const ink2 = css('--ink2'), ink3 = css('--ink3'), grid = css('--grid') || '#EEF0F3';
  const r = {
    responsive: true, maintainAspectRatio: false, animation: false, layout: {padding: {left: 4, right: 4, top: o.padTop || 0, bottom: o.padBottom || 0}},
    interaction: {mode: 'index', intersect: false}, onClick: o.onClick,
    plugins: {
      legend: {display: o.legend !== false, position: 'top', align: 'start',
        labels: {usePointStyle: true, pointStyle: 'rectRounded', boxWidth: 9, boxHeight: 9, color: ink2, font: {family: FONT, size: 11.5},
          filter: it => !/^_/.test(it.text)}, onClick: legendClick},
      tooltip: {enabled: false},      // figures show above the graph instead (scrub)
      nowLine: o.now || {}, band: o.band || {}, marks: o.marks || {},
    },
    scales: {
      x: {stacked: !!o.stacked, grid: {display: false}, border: {display: false},
        ticks: {color: ink3, maxRotation: 0, autoSkip: !o.ticks, maxTicksLimit: o.xticks || 7, font: {family: FONT, size: 10.5},
          ...(o.ticks ? {callback: function (v, i) { return o.ticks(i, this.getLabelForValue(v), this.chart); }} : {})}},
      y: {stacked: !!o.stacked, min: o.ymin, max: o.ymax, grid: {color: c => c.tick && c.tick.value === 0 ? css('--gridzero') : grid}, border: {display: false},
        ticks: {color: ink3, maxTicksLimit: 5, font: {family: FONT, size: 10.5}, callback: v => yfmt(v, true)}},
    },
  };
  r.$scrub = {fmt: yfmt, titles: o.titles};
  if (o.y2) r.scales.y2 = {position: 'right', min: 0, max: 100, grid: {display: false}, border: {display: false},
    ticks: {color: ink3, maxTicksLimit: 5, font: {family: FONT, size: 10.5}, callback: v => v + '%'}};
  return r;
}

export function draw(id, type, labels, datasets, options) {
  const el = document.getElementById(id);
  if (!window.Chart || !el) return;
  const key = el.dataset.key || id, h = hid(key);
  if (!el.dataset.key) LAST[id] = [type, labels, datasets, options];
  datasets.forEach(d => { d.hidden = h.has(grp(d)); });
  el.$scrub = options.$scrub;
  const c = CHARTS[id];
  if (c && c.config.type === type && c.canvas === el) {
    c.data.labels = labels; c.data.datasets = datasets; c.options = options;
    datasets.forEach((d, i) => { c.getDatasetMeta(i).hidden = null; });   // dataset.hidden decides
    c.update('none');
  } else {
    if (c) c.destroy();
    CHARTS[id] = new Chart(el, {type, data: {labels, datasets}, options});
  }
  if (!el.dataset.key && FS.ids.includes(id)) drawFs(id);
}

/* ---------- full screen (landscape where the phone allows it) ---------- */
const FS = {ids: []};
function drawFs(id) {
  const L = LAST[id]; if (!L) return;
  draw('fs-' + id, L[0], L[1], L[2].map(d => ({...d})), {...L[3], maintainAspectRatio: false});
}
export async function enlarge(ids, title) {
  const ov = document.getElementById('fs');
  document.getElementById('fs-title').textContent = title || '';
  document.getElementById('fs-body').innerHTML = ids.map((id, i) =>
    `<div class="fsc${i ? ' sub' : ''}"><canvas id="fs-${id}" data-key="${id}"></canvas></div>`).join('');
  ov.hidden = false; FS.ids = ids; document.body.classList.add('fs-open');
  history.pushState({fs: 1}, '', location.href);
  ids.forEach(drawFs);
  fitFs(); setTimeout(fitFs, 400); setTimeout(fitFs, 1200);
  try {
    if (document.documentElement.requestFullscreen && !document.fullscreenElement) await document.documentElement.requestFullscreen({navigationUI: 'hide'});
    if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape');
  } catch (e) { /* iPhone etc.: no lock, just turn the phone */ }
}
/* keep the overlay exactly on what is visible (the browser bars sliding away can leave it offset) */
function fitFs() {
  const ov = document.getElementById('fs'), v = window.visualViewport;
  if (!ov || ov.hidden) return;
  ov.style.top = (v ? v.offsetTop : 0) + 'px'; ov.style.left = (v ? v.offsetLeft : 0) + 'px';
  ov.style.width = (v ? v.width : innerWidth) + 'px'; ov.style.height = (v ? v.height : innerHeight) + 'px';
  ov.style.right = ov.style.bottom = 'auto';
  FS.ids.forEach(id => { const c = CHARTS['fs-' + id]; if (c) c.resize(); });
}
['resize', 'orientationchange', 'fullscreenchange'].forEach(ev => window.addEventListener(ev, () => { fitFs(); setTimeout(fitFs, 300); }));
if (window.visualViewport) { visualViewport.addEventListener('resize', fitFs); visualViewport.addEventListener('scroll', fitFs); }
function closeFs(fromPop) {
  const ov = document.getElementById('fs'); if (ov.hidden) return;
  FS.ids.forEach(id => { const c = CHARTS['fs-' + id]; if (c) { c.destroy(); delete CHARTS['fs-' + id]; } });
  FS.ids = []; ov.hidden = true; ov.removeAttribute('style'); document.body.classList.remove('fs-open');
  try { screen.orientation && screen.orientation.unlock && screen.orientation.unlock(); } catch (e) { /* */ }
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (!fromPop) history.back();
}
window.addEventListener('popstate', () => closeFs(true));
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeFs(); });
export function initEnlarge() {
  document.getElementById('fs-close').onclick = () => closeFs();
  // one button per chart card header; it opens every visible chart in the card (+ data-with partners)
  document.querySelectorAll('section canvas').forEach(cv => {
    const card = cv.closest('.card'), row = card && card.querySelector('.row');
    if (!row || row.querySelector('.enl')) return;
    const b = document.createElement('button');
    b.className = 'enl'; b.setAttribute('aria-label', 'Full screen');
    b.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"></path></svg>';
    b.onclick = () => {
      const ids = [];
      card.querySelectorAll('canvas').forEach(c => { if (c.offsetParent && CHARTS[c.id]) { ids.push(c.id); if (c.dataset.with) ids.push(c.dataset.with); } });
      if (ids.length) enlarge([...new Set(ids)], row.querySelector('.h2') ? row.querySelector('.h2').textContent : '');
    };
    row.appendChild(b);
  });
}
export const redrawAll = () => Object.values(CHARTS).forEach(c => c.resize());

export const line = (label, data, color, o = {}) => ({label, data, borderColor: color, backgroundColor: color + '33', borderWidth: o.width || 2,
  borderDash: o.dash ? [5, 4] : undefined, pointRadius: 0, pointHoverRadius: 3, cubicInterpolationMode: 'monotone',
  clip: 6, group: o.group, fill: o.fill ? 'origin' : false, spanGaps: !!o.span, yAxisID: o.y2 ? 'y2' : 'y', order: o.order ?? 0, fmt: o.fmt, type: o.type});
export const bar = (label, data, color, o = {}) => ({label, data, backgroundColor: color, borderRadius: 3, borderSkipped: 'start',
  categoryPercentage: o.cat || .72, barPercentage: o.bp || .9, order: o.order ?? 1, stack: o.stack, group: o.group, fmt: o.fmt, type: 'bar'});
export const kwFmt = (v, axis) => (axis ? +Math.abs(v).toFixed(1) : Math.abs(v).toFixed(2)) + ' kW';
export const kwhFmt = (v, axis) => v == null ? '–' : (axis ? +Math.abs(v).toFixed(1) : Math.abs(v).toFixed(1)) + ' kWh';
