// Search over the history index. Keyword search runs here, in Node, on the
// FTS5 table (a port of history/index.py's fts_search, checked against it by
// scripts/check-history.mjs). Meaning-based ranking comes from a long-lived
// Python helper, `embed.py serve`, which the server starts on the first
// hybrid request; any helper problem falls back to keyword search.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EMBED_SCRIPT = fileURLToPath(new URL('../history/embed.py', import.meta.url));
const WORD = '\\p{L}\\p{N}_';
const FTS_SYNTAX = new RegExp(`["*^]|(?<![${WORD}])(?:AND|OR|NOT|NEAR)(?![${WORD}])`, 'u');
const HAS_WORD = new RegExp(`[${WORD}]`, 'u');

// index.py's fts_query: a query already in FTS5 syntax passes through; else
// every term is quoted and joined with op.
export function ftsQuery(q, op = 'AND') {
  if (FTS_SYNTAX.test(q)) return q;
  return q.split(/\s+/).filter(t => t && HAS_WORD.test(t)).map(t => `"${t.replaceAll('"', '""')}"`).join(` ${op} `);
}

const HITS_SQL = where => `
  WITH hits AS (
    SELECT c.id AS chunk_id, c.seq, c.ts, f.id AS fid, f.session_id, bm25(chunks_fts) AS score
    FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid JOIN files f ON f.id = c.file_id
    WHERE chunks_fts MATCH ?${where}),
  ranked AS (
    SELECT *, row_number() OVER (PARTITION BY session_id ORDER BY score) AS rn FROM hits)
  SELECT r.chunk_id, r.seq, r.ts, r.score, f.session_id, f.agent_id, f.agent_type FROM ranked r
  JOIN files f ON f.id = r.fid WHERE r.rn <= ? ORDER BY r.score LIMIT ?`;

// CAST: node:sqlite binds a JS number as a REAL, and FTS5 then ignores the rowid
// constraint and snippets the first matching row.
const SNIPPET_SQL = "SELECT snippet(chunks_fts, 0, '«', '»', '…', 40) AS s FROM chunks_fts WHERE chunks_fts MATCH ? AND rowid = CAST(? AS INTEGER)";

const DAY = /^\d{4}-\d\d-\d\d$/;
export const isDay = s => DAY.test(s) && !Number.isNaN(Date.parse(s));

// Filters as index.py's filter_sql: cwds (exact working directories; an empty
// list matches nothing), since and until as YYYY-MM-DD (until inclusive).
function filterSql({ cwds = null, since = null, until = null, mainOnly = false }) {
  const parts = [], params = [];
  if (cwds) { parts.push(`f.cwd IN (${cwds.map(() => '?').join(',')})`); params.push(...cwds); }
  if (since) { parts.push('c.ts >= ?'); params.push(since); }
  if (until) { parts.push('c.ts < ?'); params.push(new Date(Date.parse(until) + 864e5).toISOString().slice(0, 10)); }
  if (mainOnly) parts.push('f.agent_id IS NULL');
  return { where: parts.map(p => ` AND ${p}`).join(''), params };
}

export class BadQuery extends Error {
  constructor(message) { super(message); this.status = 400; }
}

// Keyword search: chunks with all the terms, else chunks with any, best
// bm25 first, at most perSession per conversation. Returns { hits, note }
// with hits as { ref, session_id, agent_id, agent_type, seq, ts, score, snippet }.
export function ftsSearch(db, q, { limit = 10, perSession = 3, ...filters } = {}) {
  const { where, params } = filterSql(filters);
  const sql = HITS_SQL(where);
  let fq = ftsQuery(q, 'AND');
  if (!fq) return { hits: [], note: null };
  let rows, note = null;
  try {
    rows = db.prepare(sql).all(fq, ...params, perSession, limit);
    const anyFq = ftsQuery(q, 'OR');
    if (!rows.length && anyFq !== fq) {
      fq = anyFq;
      rows = db.prepare(sql).all(fq, ...params, perSession, limit);
      note = 'no chunk has all the terms; showing chunks with any of them';
    }
    const snip = db.prepare(SNIPPET_SQL);
    const hits = rows.map(r => ({
      ref: `${r.agent_id || r.session_id}:${r.seq}`,
      session_id: r.session_id,
      agent_id: r.agent_id,
      agent_type: r.agent_type,
      seq: r.seq,
      ts: r.ts,
      score: Math.round(-r.score * 1000) / 1000,
      snippet: String(snip.get(fq, r.chunk_id)?.s ?? '').split(/\s+/).filter(Boolean).join(' '),
    }));
    return { hits, note };
  } catch (e) {
    if (/fts5|syntax|unterminated|unknown special query|no such column|malformed MATCH/i.test(e.message)) throw new BadQuery(`bad query: ${e.message}`);
    throw e;
  }
}

export function hasEmbeddings(db) {
  try { return !!db.prepare('SELECT 1 FROM embeddings LIMIT 1').get(); } catch { return false; }
}

function memAvailableGb() {
  try {
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    return m ? Number(m[1]) / (1 << 20) : Infinity;
  } catch { return Infinity; }
}

export class HelperUnavailable extends Error {}

// The semantic helper. One process, one request at a time; started on demand.
// A request that outlasts timeoutMs falls back to keyword search at once; the
// helper is left to finish (a first query spends its time loading the model),
// and requests during that wait fall back without queueing.
export function createHelper({
  command = 'uv', script = EMBED_SCRIPT, env = process.env, timeoutMs = 20_000, lateMs = 180_000,
  startAvailableGb = 4, stopAvailableGb = 1.5, memCheckMs = 30_000, log = console.error,
} = {}) {
  let child = null, buf = '', seq = 0, tail = '';
  let waiting = null;          // { id, resolve, reject, timer } of the request being answered
  let late = null;             // id of a timed-out request the helper may still answer
  let chain = Promise.resolve();
  let memTimer = null;

  function stop() {
    if (memTimer) { clearInterval(memTimer); memTimer = null; }
    const c = child;
    child = null;
    // uv runs the helper as its child and may not forward the signal; the helper also exits when stdin closes.
    if (c) { c.stdin.end(); c.kill('SIGTERM'); }
    fail(new HelperUnavailable('the search helper stopped'));
  }

  function fail(err) {
    late = null;
    buf = '';
    if (waiting) {
      clearTimeout(waiting.timer);
      const w = waiting;
      waiting = null;
      w.reject(err);
    }
  }

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (late === msg.id) { late = null; return; }
    if (!waiting || waiting.id !== msg.id) return;
    clearTimeout(waiting.timer);
    const w = waiting;
    waiting = null;
    if (msg.error) w.reject(new HelperUnavailable(msg.error));
    else w.resolve(msg);
  }

  function start() {
    if (child) return;
    const c = spawn(command, ['run', '--quiet', '--script', script, 'serve'], {
      env: { HF_HUB_OFFLINE: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = c;
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) onLine(line);
      }
    });
    c.stderr.on('data', d => { tail = (tail + d).slice(-2000); });
    c.stdin.on('error', () => {});
    c.on('error', e => { if (child === c) { child = null; fail(new HelperUnavailable(e.code === 'ENOENT' ? `${command} not found` : e.message)); } });
    c.on('exit', code => {
      if (child !== c) return;
      child = null;
      if (memTimer) { clearInterval(memTimer); memTimer = null; }
      const why = tail.trim().split('\n').pop();
      fail(new HelperUnavailable(`the search helper exited${code ? ` (${code})` : ''}${why && code ? `: ${why}` : ''}`));
    });
    memTimer = setInterval(() => {
      if (child && memAvailableGb() < stopAvailableGb) { log('search helper stopped: box memory is short'); stop(); }
    }, memCheckMs);
    memTimer.unref();
  }

  function send(op, body) {
    if (late) return Promise.reject(new HelperUnavailable('the search model is still loading'));
    if (memAvailableGb() < (child ? stopAvailableGb : startAvailableGb)) {
      if (child) stop();
      return Promise.reject(new HelperUnavailable('box memory is short'));
    }
    start();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (waiting?.id !== id) return;
        waiting = null;
        late = id;
        setTimeout(() => { if (late === id) stop(); }, lateMs).unref();
        reject(new HelperUnavailable('the search helper took too long'));
      }, timeoutMs);
      waiting = { id, resolve, reject, timer };
      child.stdin.write(`${JSON.stringify({ id, op, ...body })}\n`);
    });
  }

  function request(op, body) {
    const run = chain.then(() => send(op, body));
    chain = run.catch(() => {});
    return run;
  }

  process.once('exit', () => { if (child) child.kill('SIGTERM'); });
  return { request, stop, running: () => !!child };
}
