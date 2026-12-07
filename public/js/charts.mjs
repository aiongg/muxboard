// Chart markup shared by pages. timelineHtml draws /api/today's lanes: an
// hour axis, one row of bars per track, a line at the current time and a
// legend. Bars of a running session open its screen, the others the reader.

import { esc } from './util.mjs';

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
