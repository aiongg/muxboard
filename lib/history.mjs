// Read access to the history index (history/index.py owns its schema and is
// its only writer). The database is opened read-only with node:sqlite, loaded
// on first use so the rest of the server runs on Node versions without it.
// Every query here is synchronous: keep them indexed and small, since they
// run on the event loop that also answers /api/state.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const INDEX_SCRIPT = fileURLToPath(new URL('../history/index.py', import.meta.url));
export const CONVERSATION_ID = /^[0-9a-f][0-9a-f-]{34}[0-9a-f]$/;
export const AGENT_ID = /^a[0-9a-f]{6,40}$/;
const SCHEMA_VERSION = 2;
const IONICE = ['/usr/bin/ionice', '/bin/ionice'].find(p => existsSync(p));
// Matches index.py's MUXBOARD_TITLE: Muxboard names conversations host:session,
// which says less than the AI title.
const MUXBOARD_TITLE = /^[\w.-]+:[\w./-]+$/;

export function historyDir(env = process.env) {
  if (env.MUXBOARD_HISTORY_DIR) return env.MUXBOARD_HISTORY_DIR.replace(/^~(?=\/|$)/, homedir());
  return join(env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'muxboard', 'history');
}

export function localDay(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const ms = ts => (ts ? Date.parse(ts) || null : null);

export function unavailable(message) {
  const e = new Error(message);
  e.status = 503;
  return e;
}

let sqliteModule;
async function loadSqlite() {
  if (sqliteModule === undefined) {
    try { sqliteModule = await import('node:sqlite'); } catch { sqliteModule = null; }
  }
  return sqliteModule;
}

const parseList = s => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const parseObj = s => { try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
const marks = n => Array(n).fill('?').join(',');

// Tokens of a usage row: everything the model read or wrote, cache included.
export const tokensOf = u => (u.input || 0) + (u.output || 0) + (u.cache_read || 0)
  + (u.cache_write_5m || 0) + (u.cache_write_1h || 0);

function addUsage(into, u) {
  for (const k of ['calls', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h']) {
    into[k] = (into[k] || 0) + (u[k] || 0);
  }
  return into;
}

const usageView = u => ({
  calls: u.calls || 0, input: u.input || 0, output: u.output || 0, cacheRead: u.cache_read || 0,
  cacheWrite5m: u.cache_write_5m || 0, cacheWrite1h: u.cache_write_1h || 0, tokens: tokensOf(u),
});

export function title(r) {
  if (r.agent_id) return `subagent ${r.agent_type || '?'}: ${r.agent_desc || r.first_prompt || ''}`.trim();
  const custom = r.custom_title && !MUXBOARD_TITLE.test(r.custom_title) ? r.custom_title : null;
  return r.ai_title || custom || (r.first_prompt || '').slice(0, 80);
}

// Splits a chunk's text into messages at the role labels render() writes at
// the start of a chunk and after a blank line. Consecutive pieces of one role
// carry no label, so they come back as one message.
const LABEL = /(?:^|\n\n)(Owner|Claude|Brief|Agent)( \(continued\))?: /g;
export function splitMessages(text) {
  const out = [];
  let m, last = null, at = 0;
  LABEL.lastIndex = 0;
  while ((m = LABEL.exec(text))) {
    if (last) last.text = text.slice(at, m.index);
    else if (m.index > 0) out.push({ role: null, cont: true, text: text.slice(0, m.index) });
    last = { role: m[1].toLowerCase(), cont: !!m[2], text: '' };
    out.push(last);
    at = m.index + m[0].length;
  }
  if (last) last.text = text.slice(at);
  else out.push({ role: null, cont: true, text });
  return out;
}

export function createHistory({ dir = historyDir(), env = process.env, update = true, updateEveryMs = 90_000,
  python = 'python3', log = console.error } = {}) {
  const path = join(dir, 'index.db');
  let db = null, stmts = null;
  const memo = new Map();

  async function open() {
    if (db) return db;
    const mod = await loadSqlite();
    if (!mod) throw unavailable('history needs Node 22.13 or newer');
    if (!existsSync(path)) throw unavailable('no history index yet: run `muxboard history update`');
    const d = new mod.DatabaseSync(path, { readOnly: true, timeout: 2000 });
    let v = 0;
    try { v = Number(d.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value || 0); } catch { /* no meta */ }
    if (v < SCHEMA_VERSION) {
      d.close();
      throw unavailable('the history index is from an older version: run `muxboard history update`');
    }
    db = d;
    stmts = {
      version: db.prepare('PRAGMA data_version'),
      meta: db.prepare("SELECT value FROM meta WHERE key='last_update'"),
    };
    return db;
  }

  // Values computed from the whole index are kept until another connection
  // (an index update) commits.
  function cached(key, fn) {
    const v = stmts.version.get().data_version;
    const hit = memo.get(key);
    if (hit && hit.v === v) return hit.value;
    const value = fn();
    memo.set(key, { v, value });
    return value;
  }

  // One update at a time, at most every updateEveryMs, at idle priority. A
  // second update (the hourly timer's) exits at once on index.py's lock.
  let running = null, lastStart = 0;
  function kickUpdate({ force = false } = {}) {
    if (!update || running || !db) return false;
    if (!force && Date.now() - lastStart < updateEveryMs) return false;
    lastStart = Date.now();
    const argv = [...(IONICE ? [IONICE, '-c', '3'] : []), 'nice', '-n', '19', python, INDEX_SCRIPT, 'update'];
    let err = '';
    const child = spawn(argv[0], argv.slice(1), { env, stdio: ['ignore', 'ignore', 'pipe'] });
    running = child;
    child.stderr.on('data', d => { if (err.length < 4000) err += d; });
    child.on('error', e => { running = null; log(`history update: ${e.message}`); });
    child.on('close', code => {
      running = null;
      if (code) log(`history update exited ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`);
    });
    return true;
  }

  // Use from a request: opens the index and starts an update when due.
  async function use() {
    await open();
    kickUpdate();
    return api;
  }

  const indexedAt = () => ms(stmts.meta.get()?.value);

  // Per main-file cwd: last activity, conversation counts, tokens today and in
  // the 14 days up to today. Subagent usage counts toward its conversation's cwd.
  // sinceDay is a local date, sinceTs the same moment as a UTC timestamp.
  function cwdStats(today, sinceDay, sinceTs) {
    return cached(`cwd ${today} ${sinceTs}`, () => {
      const rows = db.prepare(
        'SELECT cwd, max(last_ts) AS last, count(*) AS conversations, sum(last_ts >= ?) AS recent'
        + ' FROM files WHERE agent_id IS NULL AND cwd IS NOT NULL AND first_ts IS NOT NULL GROUP BY cwd',
      ).all(sinceTs);
      const tokens = db.prepare(
        'SELECT m.cwd AS cwd, sum(CASE WHEN u.day = ? THEN u.input + u.output + u.cache_read + u.cache_write_5m'
        + ' + u.cache_write_1h ELSE 0 END) AS today, sum(u.input + u.output + u.cache_read + u.cache_write_5m'
        + ' + u.cache_write_1h) AS d14'
        + ' FROM usage_daily u JOIN files s ON s.id = u.file_id'
        + ' JOIN (SELECT session_id, max(cwd) AS cwd FROM files WHERE agent_id IS NULL GROUP BY session_id) m'
        + ' ON m.session_id = s.session_id WHERE u.day >= ? AND m.cwd IS NOT NULL GROUP BY m.cwd',
      ).all(today, sinceDay);
      const byCwd = new Map(rows.map(r => [r.cwd, {
        cwd: r.cwd, last: ms(r.last), conversations: r.conversations, recent: r.recent || 0, today: 0, d14: 0,
      }]));
      for (const t of tokens) {
        const s = byCwd.get(t.cwd);
        if (s) { s.today = t.today || 0; s.d14 = t.d14 || 0; }
      }
      return [...byCwd.values()];
    });
  }

  // File id → its usage per account and model. usage_daily has no index on
  // file_id, but one scan against a list of ids is a few milliseconds, far
  // less than summing the indexed calls of long conversations.
  function usageByFile(fileIds) {
    if (!fileIds.length) return new Map();
    return Map.groupBy(db.prepare(
      'SELECT file_id, account_uuid AS acct, model, sum(calls) AS calls, sum(input) AS input, sum(output) AS output,'
      + ' sum(cache_read) AS cache_read, sum(cache_write_5m) AS cache_write_5m, sum(cache_write_1h) AS cache_write_1h'
      + ' FROM usage_daily WHERE file_id IN (SELECT value FROM json_each(?)) GROUP BY 1, 2, 3',
    ).all(JSON.stringify(fileIds)), u => u.file_id);
  }

  // Usage rows of the given sessions' main and subagent files, each tagged
  // with its session (sid) and whether a subagent made it (sub).
  function usageRows(sessionIds) {
    if (!sessionIds.length) return [];
    const files = db.prepare('SELECT id, session_id, agent_id FROM files'
      + ' WHERE session_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(sessionIds));
    const byFile = usageByFile(files.map(f => f.id));
    return files.flatMap(f => (byFile.get(f.id) || []).map(u => ({ ...u, sid: f.session_id, sub: f.agent_id != null })));
  }

  // A conversation as the list shows it. accountName maps an account UUID to
  // a name (null when unknown).
  function summarize(r, usage, accountName) {
    const all = {}, sub = {};
    const uuids = new Set(r.account_uuid ? [r.account_uuid] : []);
    for (const u of usage) {
      addUsage(all, u);
      if (u.sub) addUsage(sub, u);
      else if (u.acct) uuids.add(u.acct);
    }
    const start = ms(r.first_ts), end = ms(r.last_ts);
    return {
      id: r.session_id,
      title: title(r),
      cwd: r.cwd,
      start, end,
      duration: start && end ? end - start : 0,
      turns: r.turns || 0,
      accounts: [...new Set([...uuids].map(u => accountName(u) ?? 'unknown'))],
      model: r.model,
      branch: r.git_branch,
      prs: parseList(r.prs),
      tokens: tokensOf(all),
      subagentTokens: tokensOf(sub),
      usage: usageView(all),
      missing: !!r.missing,
    };
  }

  const CONV_COLUMNS = 'id, session_id, agent_id, agent_type, agent_desc, cwd, custom_title, ai_title, first_prompt,'
    + ' first_ts, last_ts, account_uuid, git_branch, prs, derived_from, compactions, turns, model, missing';

  // cwds: exact main cwds (null for any); accountUuids: null for any.
  function conversations({ cwds = null, accountUuids = null, before = null, limit = 50, accountName }) {
    const where = ['agent_id IS NULL', 'first_ts IS NOT NULL'], params = [];
    if (cwds) { where.push(`cwd IN (${marks(cwds.length)})`); params.push(...cwds); }
    if (accountUuids) {
      const m = marks(accountUuids.length);
      where.push(`(account_uuid IN (${m}) OR id IN (SELECT file_id FROM usage_daily WHERE account_uuid IN (${m})))`);
      params.push(...accountUuids, ...accountUuids);
    }
    if (before) { where.push('last_ts < ?'); params.push(before); }
    const rows = (cwds && !cwds.length) || (accountUuids && !accountUuids.length) ? []
      : db.prepare(`SELECT ${CONV_COLUMNS} FROM files WHERE ${where.join(' AND ')} ORDER BY last_ts DESC LIMIT ?`)
        .all(...params, limit + 1);
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const usage = Map.groupBy(usageRows(page.map(r => r.session_id)), u => u.sid);
    return {
      conversations: page.map(r => summarize(r, usage.get(r.session_id) || [], accountName)),
      next: more ? page.at(-1).last_ts : null,
    };
  }

  // The newest main file of a session, or the subagent file of an agent id.
  function fileOf(id) {
    if (CONVERSATION_ID.test(id)) {
      return db.prepare(`SELECT ${CONV_COLUMNS} FROM files WHERE session_id = ? AND agent_id IS NULL`
        + ' ORDER BY last_ts DESC LIMIT 1').get(id);
    }
    if (AGENT_ID.test(id)) return db.prepare(`SELECT ${CONV_COLUMNS} FROM files WHERE agent_id = ? LIMIT 1`).get(id);
    const e = new Error('invalid conversation id');
    e.status = 400;
    throw e;
  }

  function notFound() {
    const e = new Error('no such conversation in the index');
    e.status = 404;
    return e;
  }

  function conversation(id, accountName, links = null) {
    const r = fileOf(id);
    if (!r) throw notFound();
    const sid = r.session_id;
    const usage = r.agent_id ? (usageByFile([r.id]).get(r.id) || []).map(u => ({ ...u, sub: false })) : usageRows([sid]);
    const out = summarize(r, usage, accountName);
    if (r.agent_id) {
      // Subagent files carry no session-owner record: the parent's account ran them.
      out.id = r.agent_id;
      out.parent = sid;
      out.agentType = r.agent_type;
      const parent = db.prepare('SELECT account_uuid FROM files WHERE session_id = ? AND agent_id IS NULL'
        + ' ORDER BY last_ts DESC LIMIT 1').get(sid);
      if (!out.accounts.length && parent?.account_uuid) out.accounts = [accountName(parent.account_uuid) ?? 'unknown'];
    }

    const byModel = {};
    for (const u of usage) if (!u.sub) addUsage(byModel[u.model || ''] ||= {}, u);
    out.byModel = Object.fromEntries(Object.entries(byModel).map(([k, v]) => [k, usageView(v)]));

    out.compactions = parseList(r.compactions).map(c => ({ ts: ms(c.ts), preTokens: c.pre_tokens ?? null }));
    out.chunks = db.prepare('SELECT count(*) AS n FROM chunks WHERE file_id = ?').get(r.id).n;

    // Context per call: input plus cache tokens, the size of what the model read.
    out.context = db.prepare('SELECT ts, input + cache_read + cache_write_5m + cache_write_1h AS ctx'
      + ' FROM calls WHERE file_id = ? ORDER BY ts').all(r.id).map(c => [ms(c.ts), c.ctx]);

    // Chains: derived-from records name the earlier conversation; the later
    // ones are found by the same records pointing here.
    const titled = (cid, via) => {
      const f = CONVERSATION_ID.test(cid) ? db.prepare(`SELECT ${CONV_COLUMNS} FROM files WHERE session_id = ?`
        + ' AND agent_id IS NULL ORDER BY last_ts DESC LIMIT 1').get(cid) : null;
      return { id: cid, via: via ?? null, title: f ? title(f) : null, start: f ? ms(f.first_ts) : null, indexed: !!f };
    };
    out.earlier = parseList(r.derived_from).filter(d => typeof d?.id === 'string').map(d => titled(d.id, d.via));
    out.later = r.agent_id ? [] : db.prepare(`SELECT ${CONV_COLUMNS} FROM files WHERE agent_id IS NULL`
      + ' AND derived_from LIKE ? ORDER BY first_ts').all(`%"${sid}"%`)
      .flatMap(f => parseList(f.derived_from).filter(d => d?.id === sid)
        .map(d => ({ id: f.session_id, via: d.via ?? null, title: title(f), start: ms(f.first_ts), indexed: true })));

    // Links the status journal saw (a fresh, restart or move leaves no derived-from record).
    if (links && !r.agent_id) {
      const merge = (list, extra, side) => {
        for (const l of extra) {
          if (l.id === sid || list.some(x => x.id === l.id)) continue;
          if (side === 'earlier') list.push(titled(l.id, l.via));
          else {
            const f = CONVERSATION_ID.test(l.id) ? db.prepare(`SELECT ${CONV_COLUMNS} FROM files WHERE session_id = ?`
              + ' AND agent_id IS NULL ORDER BY last_ts DESC LIMIT 1').get(l.id) : null;
            list.push({ id: l.id, via: l.via ?? null, title: f ? title(f) : null, start: f ? ms(f.first_ts) : null, indexed: !!f });
          }
        }
      };
      merge(out.earlier, links.earlier, 'earlier');
      merge(out.later, links.later, 'later');
    }

    if (!r.agent_id) {
      const subs = db.prepare('SELECT id, agent_id, agent_type, agent_desc, first_prompt, first_ts, last_ts, model'
        + ' FROM files WHERE session_id = ? AND agent_id IS NOT NULL ORDER BY first_ts').all(sid);
      const byFile = usageByFile(subs.map(x => x.id));
      const subTokens = id => (byFile.get(id) || []).reduce((n, u) => n + tokensOf(u), 0);
      out.subagents = subs.map(s => ({
        id: s.agent_id, type: s.agent_type, description: s.agent_desc || s.first_prompt || '', model: s.model,
        start: ms(s.first_ts), end: ms(s.last_ts), tokens: subTokens(s.id),
      }));
    } else {
      out.subagents = [];
    }
    return out;
  }

  // Chunks from seq `from`, split into messages, each with the tool calls made
  // between its first message and the next chunk's.
  function chunks(id, from, n) {
    const r = fileOf(id);
    if (!r) throw notFound();
    const total = db.prepare('SELECT count(*) AS n FROM chunks WHERE file_id = ?').get(r.id).n;
    const rows = db.prepare('SELECT seq, ts, text, open FROM chunks WHERE file_id = ? AND seq >= ? ORDER BY seq LIMIT ?')
      .all(r.id, from, n + 1);
    const page = rows.slice(0, n);
    const bounds = page.map((c, i) => [c.ts, rows[i + 1]?.ts ?? null]);
    const lo = page.find(c => c.ts)?.ts;
    const hi = rows.length > n ? rows[n].ts : null;
    const calls = lo ? db.prepare('SELECT ts, tools FROM calls WHERE file_id = ? AND tools IS NOT NULL AND ts >= ?'
      + (hi ? ' AND ts < ?' : '') + ' ORDER BY ts').all(r.id, lo, ...(hi ? [hi] : [])) : [];
    return {
      id, total, from,
      next: from + page.length < total ? from + page.length : null,
      chunks: page.map((c, i) => {
        const [start, end] = bounds[i];
        const tools = {};
        if (start) {
          for (const call of calls) {
            if (call.ts < start || (end && call.ts >= end)) continue;
            for (const [k, v] of Object.entries(parseObj(call.tools))) tools[k] = (tools[k] || 0) + (Number(v) || 0);
          }
        }
        return { seq: c.seq, ts: ms(c.ts), open: !!c.open, messages: splitMessages(c.text), tools };
      }),
    };
  }

  // The open read-only database, for lib/search.mjs.
  const rawDb = () => db;

  const api = { use, kickUpdate, indexedAt, rawDb, cwdStats, conversations, conversation, chunks };
  return api;
}
