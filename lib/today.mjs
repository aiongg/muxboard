// The Today timeline: one lane per project active on a local day, bars per
// live session or conversation. Bars come from the status journal for what
// Muxboard watched live, and from clusters of API calls (a gap over ten
// minutes ends a cluster) for conversations it never saw.
//
// Bar states: w working, n needs you, i idle, e ended (a finished or unseen
// conversation's activity). Times are epoch ms.

import { title } from './history.mjs';

const CLUSTER_GAP_MS = 10 * 60_000;
const MAX_TRACKS = 4;
const MIN_BAR_MS = 60_000;

// Local midnight of YYYY-MM-DD and of the next day.
export function dayBounds(day) {
  const [y, m, d] = day.split('-').map(Number);
  return [new Date(y, m - 1, d).getTime(), new Date(y, m - 1, d + 1).getTime()];
}

export function shiftDay(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(y, m - 1, d + delta);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

// Calls of main and subagent files in the window, as [{ sid, ts }].
function callsIn(db, from, until) {
  return db.prepare('SELECT f.session_id AS sid, c.ts AS ts FROM calls c JOIN files f ON f.id = c.file_id'
    + ' WHERE c.ts >= ? AND c.ts < ? ORDER BY c.ts').all(new Date(from).toISOString(), new Date(until).toISOString())
    .map(r => ({ sid: r.sid, ts: Date.parse(r.ts) })).filter(r => Number.isFinite(r.ts));
}

function mainFiles(db, sids) {
  if (!sids.length) return new Map();
  const rows = db.prepare('SELECT session_id, cwd, custom_title, ai_title, first_prompt FROM files'
    + ' WHERE agent_id IS NULL AND session_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(sids));
  return new Map(rows.map(r => [r.session_id, r]));
}

// Journal entries of the window (each session's last earlier entry first)
// into items: { cwd, bars } per session name.
function journalItems(entries, from, until, now, liveNames) {
  const by = Map.groupBy(entries, e => e.n);
  const items = [];
  for (const [name, list] of by) {
    const bars = [];
    list.forEach((e, i) => {
      if (e.s === 'e') return;
      const next = list[i + 1];
      const stillThere = liveNames.has(name);
      const end = next ? next.t : stillThere ? now : e.t + MIN_BAR_MS;
      const a = Math.max(e.t, from), b = Math.min(end, until);
      if (b <= a) return;
      const live = stillThere && !next ? name : null;
      bars.push({ s: e.s, a, b, conv: e.v ?? null, live });
    });
    if (bars.length) items.push({ name, cwd: list.at(-1).c, bars, title: name });
  }
  return items;
}

function callItems(calls, files, skip) {
  const by = Map.groupBy(calls.filter(c => !skip.has(c.sid)), c => c.sid);
  const items = [];
  for (const [sid, list] of by) {
    const f = files.get(sid);
    if (!f?.cwd) continue;
    const bars = [];
    let a = list[0].ts, b = a;
    for (const c of list.slice(1)) {
      if (c.ts - b > CLUSTER_GAP_MS) { bars.push({ s: 'e', a, b: Math.max(b, a + MIN_BAR_MS), conv: sid, live: null }); a = c.ts; }
      b = c.ts;
    }
    bars.push({ s: 'e', a, b: Math.max(b, a + MIN_BAR_MS), conv: sid, live: null });
    items.push({ name: null, cwd: f.cwd, bars, title: title(f) });
  }
  return items;
}

const hourFloor = t => new Date(t).setMinutes(0, 0, 0);

// Items of one lane into tracks so that items sharing a track never overlap.
function pack(items) {
  const tracks = [];
  for (const it of items.sort((x, y) => x.bars[0].a - y.bars[0].a)) {
    const a = it.bars[0].a, b = it.bars.at(-1).b;
    let t = tracks.find(t => t.end <= a);
    if (!t && tracks.length < MAX_TRACKS) { t = { end: 0, bars: [] }; tracks.push(t); }
    t ||= tracks.at(-1);
    t.end = Math.max(t.end, b);
    t.bars.push(...it.bars.map(x => ({ ...x, title: it.title })));
  }
  return tracks.map(t => t.bars);
}

// db: the index, or null without one (journal bars only). folded(cwd) →
// { key, name }; entries: journal.window(from, until).
export function buildTimeline({ db, day, now, entries, folded, liveNames, liveIds }) {
  const [from, until] = dayBounds(day);
  const items = journalItems(entries, from, until, now, liveNames);
  if (db) {
    const seen = new Set([...entries.map(e => e.v).filter(Boolean), ...liveIds.keys()]);
    const calls = callsIn(db, from, until);
    items.push(...callItems(calls, mainFiles(db, [...new Set(calls.map(c => c.sid))]), seen));
  }
  const lanes = new Map();
  for (const it of items) {
    if (!it.cwd) continue;
    const p = folded(it.cwd);
    let lane = lanes.get(p.key);
    if (!lane) lanes.set(p.key, lane = { key: p.key, name: p.name, items: [] });
    lane.items.push(it);
  }
  const out = [...lanes.values()].map(l => {
    const bars = l.items.flatMap(i => i.bars);
    return { key: l.key, name: l.name, last: Math.max(...bars.map(b => b.b)), tracks: pack(l.items) };
  }).sort((x, y) => y.last - x.last);

  // The axis: whole hours around the activity, at least six hours wide, and
  // up to now on today's.
  const all = out.flatMap(l => l.tracks.flat());
  const isToday = now >= from && now < until;
  let lo = all.length ? Math.min(...all.map(b => b.a)) : from + 8 * 3_600_000;
  let hi = all.length ? Math.max(...all.map(b => b.b)) : from + 14 * 3_600_000;
  if (isToday) hi = Math.max(hi, now);
  lo = Math.max(from, hourFloor(lo));
  hi = Math.min(until, hourFloor(hi - 1) + 3_600_000);
  if (hi - lo < 6 * 3_600_000) hi = Math.min(until, lo + 6 * 3_600_000);
  if (hi - lo < 6 * 3_600_000) lo = Math.max(from, hi - 6 * 3_600_000);
  return { start: lo, end: hi, now: isToday ? now : null, lanes: out };
}
