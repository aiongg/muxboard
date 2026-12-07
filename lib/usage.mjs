// Usage reports from the history index: tokens and API-equivalent dollars by
// day, model, account, project and subagent type. Everything is read from
// usage_daily (a few rows per conversation and day), never from calls, which
// holds a row per API request. Dollars are list prices (lib/prices.mjs), not a bill.

import { execFile } from 'node:child_process';
import { CONVERSATION_ID, localDay, ms, title } from './history.mjs';

export const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

const FIELDS = ['calls', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'];

export function shiftLocalDay(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  return localDay(new Date(y, m - 1, d + delta, 12).getTime());
}

export function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to && out.length <= MAX_DAYS; d = shiftLocalDay(d, 1)) out.push(d);
  return out;
}

// Opus, sonnet, haiku, … : the model's family, which is what the charts group by.
export function familyOf(model) {
  const m = /(opus|sonnet|haiku|fable|mythos)/.exec(model || '');
  return m ? m[1] : model || 'unknown';
}

const tokensOf = u => u.input + u.output + u.cache_read + u.cache_write_5m + u.cache_write_1h;
const blank = () => ({ calls: 0, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cost: 0, unpriced: 0 });

function add(into, r, cost) {
  for (const k of FIELDS) into[k] += r[k] || 0;
  if (cost === null) into.unpriced += tokensOf(r);
  else into.cost += cost;
  return into;
}

const view = u => ({
  tokens: tokensOf(u), calls: u.calls, input: u.input, output: u.output, cacheRead: u.cache_read,
  cacheWrite: u.cache_write_5m + u.cache_write_1h, cost: u.cost, unpricedTokens: u.unpriced,
});

// Share of the input side served from cache: reads over everything the model read.
const hitRate = u => {
  const all = u.input + u.cache_read + u.cache_write_5m + u.cache_write_1h;
  return all ? u.cache_read / all : null;
};

// Rows of usage_daily between two local days, with each file's session, its
// main file's cwd and account, and whether a subagent made them. cwds (exact
// main cwds) limits them to a project.
function queryRows(db, from, to, cwds) {
  const filter = cwds ? ' AND m.cwd IN (SELECT value FROM json_each(?))' : '';
  const sql = 'SELECT u.day AS day, u.model AS model, COALESCE(NULLIF(u.account_uuid, \'\'), m.acct, \'\') AS acct,'
    + ' m.cwd AS cwd, f.session_id AS sid, f.agent_id IS NOT NULL AS sub, COALESCE(f.agent_type, \'\') AS atype,'
    + ' sum(u.calls) AS calls, sum(u.input) AS input, sum(u.output) AS output, sum(u.cache_read) AS cache_read,'
    + ' sum(u.cache_write_5m) AS cache_write_5m, sum(u.cache_write_1h) AS cache_write_1h'
    + ' FROM usage_daily u JOIN files f ON f.id = u.file_id'
    + ' LEFT JOIN (SELECT session_id, max(cwd) AS cwd, max(account_uuid) AS acct FROM files'
    + ' WHERE agent_id IS NULL GROUP BY session_id) m ON m.session_id = f.session_id'
    + ` WHERE u.day >= ? AND u.day <= ?${filter} GROUP BY 1, 2, 3, 4, 5, 6, 7`;
  return db.prepare(sql).all(from, to, ...(cwds ? [JSON.stringify(cwds)] : []));
}

// ctx: pricer (lib/prices.mjs), projectOf(cwd) → {key, name} | null,
// accountName(uuid) → name | null.
export function usageReport(db, { from, to, cwds = null }, ctx) {
  const rows = queryRows(db, from, to, cwds);
  const total = blank(), sub = blank();
  const days = new Map(daysBetween(from, to).map(d => [d, { day: d, ...blank(), models: {} }]));
  const models = new Map(), accounts = new Map(), projects = new Map(), types = new Map(), subModels = new Map();
  const sessions = new Map();
  const projectCache = new Map();
  const projectOf = cwd => {
    if (!projectCache.has(cwd)) projectCache.set(cwd, cwd ? ctx.projectOf(cwd) : null);
    return projectCache.get(cwd);
  };
  const slot = (map, key, init = {}) => map.get(key) || (map.set(key, { ...blank(), ...init }), map.get(key));

  for (const r of rows) {
    const cost = ctx.pricer.cost(r.model, r);
    add(total, r, cost);
    const d = days.get(r.day);
    if (d) {
      add(d, r, cost);
      const fam = familyOf(r.model);
      d.models[fam] = (d.models[fam] || 0) + tokensOf(r);
    }
    add(slot(models, r.model || 'unknown', { model: r.model || 'unknown' }), r, cost);
    const acct = r.acct ? ctx.accountName(r.acct) ?? 'unknown' : 'unknown';
    add(slot(accounts, acct, { name: acct }), r, cost);
    const p = projectOf(r.cwd);
    add(slot(projects, p?.key ?? '', { key: p?.key ?? null, name: p?.name ?? 'unknown' }), r, cost);
    if (r.sub) {
      add(sub, r, cost);
      add(slot(types, r.atype || 'unknown', { type: r.atype || 'unknown', models: new Map() }), r, cost);
      add(slot(slot(types, r.atype || 'unknown').models, r.model || 'unknown', { model: r.model || 'unknown' }), r, cost);
      add(slot(subModels, r.model || 'unknown', { model: r.model || 'unknown' }), r, cost);
    }
    if (r.sid) add(slot(sessions, r.sid, { id: r.sid, cwd: r.cwd }), r, cost);
  }

  const byTokens = (a, b) => b.tokens - a.tokens;
  const list = map => [...map.values()].map(m => {
    const { model, name, key, type, id, cwd, models: inner, ...u } = m;
    return { ...(model !== undefined && { model }), ...(name !== undefined && { name }), ...(key !== undefined && { key }), ...(type !== undefined && { type }), ...view(u),
      ...(inner && { models: list(inner) }) };
  }).sort(byTokens);

  const costly = [...sessions.values()].map(s => ({ id: s.id, cwd: s.cwd, ...view(s) }))
    .sort((a, b) => (b.cost - a.cost) || (b.tokens - a.tokens)).slice(0, 6);

  const facts = conversationFacts(db, costly.map(c => c.id));
  return {
    from, to,
    totals: { ...view(total), cacheHit: hitRate(total), subagentTokens: tokensOf(sub), subagentCost: sub.cost,
      subagentShare: tokensOf(total) ? tokensOf(sub) / tokensOf(total) : null },
    days: [...days.values()].map(d => ({ day: d.day, ...view(d), models: d.models })),
    models: list(models),
    accounts: list(accounts),
    projects: list(projects),
    subagents: { ...view(sub), byType: list(types), byModel: list(subModels) },
    costly: costly.map(c => ({ ...c, ...facts.get(c.id), project: c.cwd ? projectOf(c.cwd) : null })),
    longest: longestConversations(db, { sinceTs: new Date(`${from}T00:00:00`).toISOString(), cwds })
      .map(({ cwd, ...c }) => ({ ...c, project: cwd ? projectOf(cwd) : null })),
  };
}

// Title, turns and span of each of the given conversations.
export function conversationFacts(db, ids) {
  const out = new Map();
  const valid = ids.filter(i => CONVERSATION_ID.test(i));
  if (!valid.length) return out;
  const rows = db.prepare('SELECT session_id, agent_type, agent_desc, custom_title, ai_title, first_prompt, first_ts, last_ts, turns'
    + ' FROM files WHERE agent_id IS NULL AND session_id IN (SELECT value FROM json_each(?)) ORDER BY last_ts').all(JSON.stringify(valid));
  for (const r of rows) out.set(r.session_id, { title: title(r), turns: r.turns || 0, start: ms(r.first_ts), end: ms(r.last_ts) });
  return out;
}

// The conversations with the most turns that had activity since sinceTs.
export function longestConversations(db, { sinceTs, cwds = null, limit = 6 }) {
  const filter = cwds ? ' AND cwd IN (SELECT value FROM json_each(?))' : '';
  return db.prepare('SELECT session_id, cwd, agent_type, agent_desc, custom_title, ai_title, first_prompt, first_ts, last_ts, turns'
    + ` FROM files WHERE agent_id IS NULL AND first_ts IS NOT NULL AND last_ts >= ?${filter}`
    + ' ORDER BY turns DESC LIMIT ?').all(sinceTs, ...(cwds ? [JSON.stringify(cwds)] : []), limit)
    .map(r => ({ id: r.session_id, cwd: r.cwd, title: title(r), turns: r.turns || 0, start: ms(r.first_ts), end: ms(r.last_ts) }));
}

// Pull requests the project's conversations linked, newest conversation first,
// each once. Each carries the conversation that named it.
export function projectPrs(db, cwds, limit = 20) {
  if (!cwds.length) return [];
  const rows = db.prepare('SELECT session_id, prs, last_ts FROM files WHERE agent_id IS NULL AND prs IS NOT NULL AND prs != \'[]\''
    + ' AND cwd IN (SELECT value FROM json_each(?)) ORDER BY last_ts DESC LIMIT 200').all(JSON.stringify(cwds));
  const seen = new Set(), out = [];
  for (const r of rows) {
    let list = [];
    try { list = JSON.parse(r.prs); } catch { /* ignored */ }
    for (const p of Array.isArray(list) ? list : []) {
      if (typeof p?.url !== 'string' || seen.has(p.url)) continue;
      seen.add(p.url);
      out.push({ n: p.n ?? null, url: p.url, repo: p.repo ?? null, conversation: r.session_id, ts: ms(r.last_ts) });
    }
  }
  return out.slice(0, limit);
}

// ---- PR state through `gh`, only when the disk config sets prs.state to "gh".
// A state is cached for 30 minutes; a request never waits for gh: it gets the
// cached state (null until the first lookup finishes) and starts lookups for
// the rest.

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d{1,9}$/;
const PR_TTL = 30 * 60_000;

export function createPrState({ run = defaultRun, now = Date.now } = {}) {
  const cache = new Map(); // url → { state, at } while fresh
  const pending = new Set();
  function lookup(url) {
    if (pending.has(url) || pending.size >= 4) return;
    pending.add(url);
    run(url).then(state => cache.set(url, { state, at: now() }), () => cache.set(url, { state: null, at: now() }))
      .finally(() => pending.delete(url));
  }
  return {
    // The state (open, merged, closed) of each url, or null when unknown yet.
    states(urls) {
      const out = {};
      for (const url of urls) {
        if (!PR_URL.test(url)) { out[url] = null; continue; }
        const hit = cache.get(url);
        out[url] = hit?.state ?? null;
        if (!hit || now() - hit.at > PR_TTL) lookup(url);
      }
      return out;
    },
  };
}

function defaultRun(url) {
  return new Promise((resolve, reject) => {
    execFile('gh', ['pr', 'view', url, '--json', 'state', '-q', '.state'], { timeout: 15_000 }, (err, stdout) => {
      if (err) return reject(err);
      const s = String(stdout).trim().toLowerCase();
      resolve(['open', 'merged', 'closed'].includes(s) ? s : null);
    });
  });
}
