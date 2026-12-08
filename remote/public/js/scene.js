/* Live house picture: flows, battery level, and four figures with leader lines (Home, Solar, Battery, Grid).
   Tapping the battery figure switches % <-> kWh. */
import {SVG, VIEW, STRIP, ANCH} from './house_svg.js';
import {$, app, cap, pw, sellRate, buyRate} from './util.js';

const BLUE = '#257de0', ORANGE = '#f47230', INK = '#111827', MIN_W = 50;
const T = 44, B = 46, H = VIEW[1] + T + B;   // extra room above / below the house for the figures (view units)
// figure: anchor key, top or bottom row, text to the right of the line (left) or to its left (right)
const FIG = [['home', 'top', 'left'], ['solar', 'top', 'left'], ['bat', 'bot', 'right'], ['grid', 'bot', 'right']];

export function mountScene(el) {
  const lines = FIG.map(([k, row]) => { const [x, y] = ANCH[k];
    return `<line class="sc-lead" x1="${x}" x2="${x}" y1="${row === 'top' ? -T + 2 : VIEW[1] + B - 2}" y2="${y}"></line><circle class="sc-dot" cx="${x}" cy="${y}" r="1.8"></circle>`; }).join('');
  const figs = FIG.map(([k, row, side]) => {
    const x = ANCH[k][0] / VIEW[0] * 100, pos = side === 'left' ? `left:${x}%` : `right:${100 - x}%`;
    const tag = k === 'bat' ? 'button' : 'div';
    return `<${tag} class="sc-fig ${row} ${side}" id="sf-${k}" style="${pos}"${k === 'bat' ? ' aria-label="Battery, tap to switch between percent and kWh"' : ''}><b></b><span></span></${tag}>`;
  }).join('');
  el.innerHTML = `<svg role="img" id="sc-svg" viewBox="0 ${-T} ${VIEW[0]} ${H}" preserveAspectRatio="xMidYMid meet">${SVG}${lines}</svg>${figs}`;
  $('sf-bat').onclick = () => { localStorage.setItem('batUnit', localStorage.getItem('batUnit') === 'kwh' ? 'pct' : 'kwh'); updateScene(); };
}

function flow(id, w, fwdColor, revColor) {
  const p = document.getElementById(id); if (!p) return;
  const on = Math.abs(w) >= MIN_W;
  p.style.display = on ? '' : 'none';
  if (!on) return;
  p.setAttribute('stroke', w > 0 ? fwdColor : revColor);
  p.style.animationDirection = w > 0 ? 'normal' : 'reverse';
  p.style.animationDuration = Math.max(0.45, 2.4 - Math.abs(w) / 1000 * 0.38).toFixed(2) + 's';
}

const num = w => { const [v, u] = pw(w); return `${v}<small>${u}</small>`; };
function fig(k, big, small, cls = '') {
  const f = $('sf-' + k); f.className = f.className.replace(/ (sell|buy)\b/g, '') + (cls ? ' ' + cls : '');
  f.querySelector('b').innerHTML = big; f.querySelector('span').innerHTML = small;
}

export function updateScene() {
  const S = app.S; if (!S || !S.reading || !$('sc-svg')) return;
  const r = S.reading, s = S.settings, rv = S.reserve || {}, now = new Date();
  // bat: + charging, − discharging. Cable path runs battery -> house, so discharging = forward.
  flow('f-bat', -r.bat, INK, INK);
  // grid: + export. Wire path runs house -> pole, so exporting = forward (blue), importing = reverse (orange).
  flow('f-grid', r.grid, BLUE, ORANGE);
  // battery level strip
  const f = Math.max(0, Math.min(100, r.soc)) / 100, [bl, br, tr, tl] = STRIP;
  const lerp = (a, b) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  const fill = document.getElementById('soc-fill');
  if (fill) {
    const pts = [bl, br, lerp(br, tr), lerp(bl, tl)];
    fill.setAttribute('points', pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '));
    fill.setAttribute('fill', r.soc <= (s.floor_soc || 20) + 2 ? ORANGE : '#10B981');
  }
  // panels glow when there is solar, windows lit when there isn't
  $('sc-svg').classList.toggle('sun', r.pv >= MIN_W);
  $('sc-svg').classList.toggle('night', r.pv < MIN_W);
  const batState = r.bat > MIN_W ? 'charging' : r.bat < -MIN_W ? 'discharging' : 'idle';
  const gridState = r.grid > MIN_W ? 'exporting' : r.grid < -MIN_W ? 'importing' : 'idle';
  $('sc-svg').setAttribute('aria-label', `Load ${pw(r.load).join(' ')}, solar ${pw(r.pv).join(' ')}, ` +
    `battery ${Math.round(r.soc)}% ${batState} ${pw(r.bat).join(' ')}, grid ${gridState} ${pw(r.grid).join(' ')}`);
  // figures
  fig('home', num(r.load), 'Load');
  fig('solar', num(r.pv), 'Solar');
  const kwhMode = localStorage.getItem('batUnit') === 'kwh';
  const lvl = kwhMode ? `${(r.soc / 100 * cap()).toFixed(1)}<small>kWh</small>` : `${Math.round(r.soc)}<small>%</small>`;
  fig('bat', Math.abs(r.bat) >= MIN_W ? `${num(r.bat)}<i></i>${lvl}` : lvl,
    'Battery' + (batState === 'idle' ? '' : ' · ' + batState) +
    (kwhMode ? ` · ${Math.max(0, (r.soc - (rv.stop ?? s.floor_soc)) / 100 * cap()).toFixed(1)} above stop SoC` : ''));
  fig('grid', num(r.grid), gridState === 'exporting' ? `Export · ${Math.round(sellRate(s, now) * 100)}c`
    : gridState === 'importing' ? `Import · ${Math.round(buyRate(s, now) * 100)}c` : 'Grid',
    gridState === 'exporting' ? 'sell' : gridState === 'importing' ? 'buy' : '');
}
