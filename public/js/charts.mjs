// Charts: the reader's context chart (inline SVG, colors from css/reader.css) and
// Today's timeline (HTML bars, css/today.css).

import { esc } from './util.mjs';

const W = 300, H = 80, PAD = 4, TOP = 8, BASE = H - 8;

// Context size by call: a line and area from `points` ([ts, tokens]), a
// dashed line at `limit`, and a vertical mark at each compaction time in
// `marks` (ms). Long series are thinned to the largest value per bucket, so
// the peaks before a compaction stay.
export function contextChart(points, marks, limit) {
  if (!points.length) return '';
  const max = Math.max(limit, ...points.map(p => p[1]));
  const y = v => (BASE - (v / max) * (BASE - TOP)).toFixed(1);
  const x = i => (PAD + (points.length < 2 ? (W - 2 * PAD) / 2 : (i / (points.length - 1)) * (W - 2 * PAD))).toFixed(1);
  const step = Math.ceil(points.length / 300);
  const pts = [];
  for (let i = 0; i < points.length; i += step) {
    let best = i;
    for (let j = i; j < Math.min(points.length, i + step); j++) if (points[j][1] > points[best][1]) best = j;
    pts.push([x(best), y(points[best][1])]);
  }
  const last = points.length - 1;
  if (pts.at(-1)[0] !== x(last)) pts.push([x(last), y(points[last][1])]);
  const line = pts.map(([px, py], i) => `${i ? 'L' : 'M'}${px} ${py}`).join(' ');
  const area = `${line} L${pts.at(-1)[0]} ${BASE} L${pts[0][0]} ${BASE} Z`;
  const cuts = marks.map(t => {
    const i = points.findIndex(p => p[0] >= t);
    return i < 0 ? null : `<line x1="${x(i)}" y1="${TOP}" x2="${x(i)}" y2="${BASE}" class="ch-cut" vector-effect="non-scaling-stroke"/>`;
  }).filter(Boolean).join('');
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="ch-ctx" aria-hidden="true">
    <line x1="${PAD}" y1="${y(limit)}" x2="${W - PAD}" y2="${y(limit)}" class="ch-lim" vector-effect="non-scaling-stroke"/>
    ${cuts}<path d="${area}" class="ch-fill"/><path d="${line}" class="ch-line" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

// ---- Today's timeline: an hour axis, one row of bars per track, a line at the
// current time and a legend. Bars of a running session open its screen, the
// others the reader.

const HOUR = 3_600_000;
const LEGEND = [['w', 'working'], ['n', 'needs you'], ['i', 'idle'], ['e', 'ended']];

export function hourLabel(t) {
  return String(new Date(t).getHours()).padStart(2, '0');
}

function ticks(start, end) {
  const hours = (end - start) / HOUR;
  const step = hours <= 8 ? 1 : hours <= 16 ? 2 : 3;
  const out = [];
  for (let t = start; t < end; t += step * HOUR) {
    const pct = (t - start) / (end - start) * 100;
    if (pct <= 94) out.push(`<span style="left:${pct.toFixed(2)}%">${hourLabel(t)}</span>`);
  }
  return out.join('');
}

function barHtml(b, start, span) {
  const left = Math.max(0, (b.a - start) / span * 100);
  const width = Math.max(0.7, Math.min(100 - left, (b.b - b.a) / span * 100));
  const style = `left:${left.toFixed(2)}%;width:${width.toFixed(2)}%`;
  const href = b.live ? `#/live/${encodeURIComponent(b.live)}` : b.conv ? `#/c/${encodeURIComponent(b.conv)}` : null;
  const label = `${b.title || ''} · ${hourLabel(b.a)}:${String(new Date(b.a).getMinutes()).padStart(2, '0')}`;
  return href
    ? `<a class="tl-bar ${b.s}" style="${style}" href="${esc(href)}" title="${esc(label)}" aria-label="${esc(label)}"></a>`
    : `<i class="tl-bar ${b.s}" style="${style}" title="${esc(label)}"></i>`;
}

export function legendHtml() {
  return `<p class="tl-key">${LEGEND.map(([s, t]) => `<span><i class="tl-bar ${s}"></i>${t}</span>`).join('')}</p>`;
}

export function timelineHtml(d) {
  const span = d.end - d.start;
  const lanes = d.lanes.map(l => `
    <div class="tl-lane">
      <a class="tl-name" href="#/p/${esc(encodeURIComponent(l.key))}" title="${esc(l.name)}">${esc(l.name)}</a>
      <div class="tl-tracks">${l.tracks.map(t => `<div class="tl-track">${t.map(b => barHtml(b, d.start, span)).join('')}</div>`).join('')}</div>
    </div>`).join('');
  const now = d.now && d.now >= d.start && d.now <= d.end
    ? `<i class="tl-now" style="left:${((d.now - d.start) / span * 100).toFixed(2)}%"></i>` : '';
  return `
    <div class="tl">
      <div class="tl-axis"><span class="tl-name"></span><div class="tl-ticks">${ticks(d.start, d.end)}</div></div>
      <div class="tl-lanes">
        <div class="tl-plot"><div class="tl-grid">${now}</div></div>
        ${lanes || '<p class="set-hint tl-none">No activity this day.</p>'}
      </div>
      ${legendHtml()}
    </div>`;
}

// ---- Usage: tokens per day as stacked bars. bars is [{ label, parts: [n, …] }],
// one number per series, bottom series first; colors come from .us-s0 … .us-s4
// in css/usage.css. Each bar has a <title> with its label and numbers.

export function stackedBars(bars, names, fmt) {
  const n = bars.length;
  if (!n) return '';
  const BW = 10, GAP = 3, H = 100;
  const W = n * (BW + GAP) - GAP;
  const max = Math.max(1, ...bars.map(b => b.parts.reduce((a, v) => a + v, 0)));
  const rects = bars.map((b, i) => {
    let y = H;
    const x = i * (BW + GAP);
    const segs = b.parts.map((v, s) => {
      const h = v / max * H;
      y -= h;
      return h > 0.15 ? `<rect class="us-s${s}" x="${x}" y="${y.toFixed(2)}" width="${BW}" height="${h.toFixed(2)}"/>` : '';
    }).join('');
    const tip = `${b.label}: ${fmt(b.parts.reduce((a, v) => a + v, 0))}` + b.parts.map((v, s) => (v ? ` · ${names[s]} ${fmt(v)}` : '')).join('');
    return `<g><title>${esc(tip)}</title><rect class="us-hit" x="${x - GAP / 2}" y="0" width="${BW + GAP}" height="${H}"/>${segs}</g>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="us-bars" role="img" aria-label="Tokens per day, ${n} days">
    <line x1="0" y1="${H}" x2="${W}" y2="${H}" class="us-base" vector-effect="non-scaling-stroke"/>${rects}</svg>`;
}
