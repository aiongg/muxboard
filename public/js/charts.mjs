// Inline SVG charts. Colors come from classes in css/reader.css.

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
