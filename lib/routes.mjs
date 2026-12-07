// The history and project API. server.mjs and scripts/demo.mjs mount it with
// a context object of server functions:
//
//   home            the home folder (~ in project keys)
//   loadConfig()    the config (roots)
//   listSessions()  { sessions: [{ name, cwd, createdAt, configDir, … }] }
//   peek(name, lines, scrollback)  { status, lines }
//   conversationOf(session)        the session's conversation id, or null
//   accountHomes()  [{ name, configDir }] of the known accounts
//   newSessionName(dir)            the name a new session in dir would get
//   searchHelper    false to never start the semantic search helper
//   historyDir, historyEnv, historyUpdate   index location, the environment
//                   index.py updates run in, and false to never run them
//   stateDir        where the status journal is kept (in memory without it)
//   pendingPrompt(name)  the question a session in attention waits on (optional)
//   sendChoice(name, digit)  types one digit into the session (the answer route needs it)
//
// No request parameter becomes a filesystem path: project keys are looked up
// among known projects and conversation ids are checked against fixed forms.

import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { createHistory, historyDir, localDay } from './history.mjs';
import { createProjects, PROJECT_KEY } from './projects.mjs';
import { createAccountMap } from './accountmap.mjs';
import { createHelper, ftsSearch, hasEmbeddings, isDay, HelperUnavailable } from './search.mjs';
import { CONVERSATION_ID, AGENT_ID, title as fileTitle } from './history.mjs';
import { createJournal } from './journal.mjs';
import { buildTimeline, dayBounds, shiftDay } from './today.mjs';
import { createPricer, PRICES_AS_OF } from './prices.mjs';
import { createAnswerer, describePrompt } from './answer.mjs';
import { quotaByAccount } from './quota.mjs';
import { createPrState, MAX_DAYS, projectPrs, shiftLocalDay, usageReport } from './usage.mjs';

const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const CURSOR = /^\d{4}-\d\d-\d\dT[0-9:.]{2,20}(?:Z|[+-]\d\d:\d\d)?$/;

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function intParam(url, name, def, min, max) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw httpError(400, `${name} must be an integer from ${min} to ${max}`);
  return n;
}

export function createRoutes(ctx) {
  const { home } = ctx;
  const history = createHistory({
    dir: ctx.historyDir ?? historyDir(), env: ctx.historyEnv ?? process.env, update: ctx.historyUpdate !== false,
  });
  const projects = createProjects({ home });
  const searchHelper = ctx.searchHelper === false ? null : createHelper({ env: ctx.historyEnv ?? process.env });
  const accounts = createAccountMap({ home, accountHomes: ctx.accountHomes || (async () => []) });
  const journal = ctx.journal || createJournal({ dir: ctx.stateDir || null, log: e => console.error(e) });
  let lastKick = 0;
  const prState = createPrState();
  const usageCache = new Map();

  // The index, or { reason } when the history screens can't have it.
  async function index() {
    try {
      return await history.use();
    } catch (e) {
      if (e.status === 503) return { reason: e.message };
      throw e;
    }
  }
  async function indexOrFail() {
    const h = await index();
    if (h.reason) throw httpError(503, h.reason);
    return h;
  }
  const historyView = h => (h.reason ? { available: false, reason: h.reason } : { available: true, indexedAt: h.indexedAt() });

  function window14() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 13);
    return [localDay(), localDay(start.getTime()), start.toISOString()];
  }

  async function sessions() {
    return (await ctx.listSessions()).sessions || [];
  }

  async function liveByConversation(live) {
    const out = new Map();
    for (const s of live) {
      let id = null;
      try { id = await ctx.conversationOf?.(s); } catch { /* unknown */ }
      if (id) out.set(id, s.name);
    }
    return out;
  }

  async function overview() {
    const cfg = await ctx.loadConfig();
    const roots = Array.isArray(cfg.roots) ? cfg.roots : [];
    const [live, h] = await Promise.all([sessions(), index()]);
    const stats = h.reason ? [] : h.cwdStats(...window14());
    return { roots, pinned: Array.isArray(cfg.projects?.pinned) ? cfg.projects.pinned : [], live, h, stats, list: projects.list({ stats, sessions: live, roots }) };
  }

  function projectRef(cwd, roots) {
    if (!cwd) return { project: null, worktree: null };
    const { path } = projects.fold(cwd);
    return {
      project: { key: projects.keyOf(path), name: projects.nameOf(path, roots), folder: basename(path) || path },
      worktree: cwd === path ? null : projects.keyOf(cwd),
    };
  }

  function decorate(c, roots, liveIds) {
    const { cwd, ...rest } = c;
    return { ...rest, ...projectRef(cwd, roots), live: liveIds.get(c.parent ?? c.id) ?? null };
  }

  const strip = ({ cwds, ...p }) => p;

  async function projectPage(key) {
    const { roots, live, h, stats, list } = await overview();
    const p = list.find(x => x.key === key);
    if (!p) throw httpError(404, 'no such project');
    const here = live.filter(s => s.cwd && projects.fold(s.cwd).path === p.path);
    const ids = await liveByConversation(here);
    const convOf = new Map([...ids].map(([id, name]) => [name, id]));
    const liveViews = await Promise.all(here.map(async ({ configDir, ...s }) => {
      const pk = await ctx.peek(s.name, 0, 300);
      return { ...s, status: pk.status, peek: pk.lines, conversation: convOf.get(s.name) ?? null };
    }));

    const worktrees = new Map();
    for (const s of stats) {
      if (s.cwd === p.path || projects.fold(s.cwd).path !== p.path) continue;
      worktrees.set(s.cwd, { lastActivity: s.last, conversations: s.conversations });
    }
    for (const s of here) if (s.cwd !== p.path && !worktrees.has(s.cwd)) worktrees.set(s.cwd, { lastActivity: s.createdAt, conversations: 0 });

    let branch = projects.branchOf(p.path);
    if (!branch && !h.reason && p.cwds.length) {
      branch = h.conversations({ cwds: [p.path], limit: 1, accountName: () => null }).conversations[0]?.branch ?? null;
    }
    return {
      ...strip(p),
      branch,
      sessions: liveViews,
      needs: await Promise.all(liveViews.filter(v => v.status === 'attention').map(v => needEntry(v, roots))),
      worktrees: [...worktrees].map(([cwd, w]) => ({
        key: projects.keyOf(cwd),
        name: cwd.startsWith(p.path + '/') ? cwd.slice(p.path.length + 1) : projects.keyOf(cwd),
        exists: existsDir(cwd),
        ...w,
      })).sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0)),
      history: historyView(h),
    };
  }

  async function conversationList(url) {
    const h = await indexOrFail();
    const cfg = await ctx.loadConfig();
    const roots = Array.isArray(cfg.roots) ? cfg.roots : [];
    let cwds = null, accountUuids = null;
    const key = url.searchParams.get('project');
    if (key) {
      if (!PROJECT_KEY.test(key)) throw httpError(400, 'invalid project key');
      const path = projects.pathOf(key);
      cwds = h.cwdStats(...window14()).map(s => s.cwd).filter(c => projects.fold(c).path === path);
    }
    const account = url.searchParams.get('account');
    if (account) {
      if (!ACCOUNT_NAME.test(account)) throw httpError(400, 'invalid account name');
      accountUuids = await accounts.uuidsOf(account);
    }
    const before = url.searchParams.get('before') || null;
    if (before && !CURSOR.test(before)) throw httpError(400, 'before must be a cursor from an earlier page');
    const limit = intParam(url, 'limit', 50, 1, 100);
    const accountName = await accounts.nameOf();
    const page = h.conversations({ cwds, accountUuids, before, limit, accountName });
    const liveIds = await liveByConversation(await sessions());
    return {
      history: historyView(h),
      conversations: page.conversations.map(c => decorate(c, roots, liveIds)),
      next: page.next,
    };
  }

  async function conversationPage(id) {
    const h = await indexOrFail();
    const cfg = await ctx.loadConfig();
    const roots = Array.isArray(cfg.roots) ? cfg.roots : [];
    const c = h.conversation(id, await accounts.nameOf(), await journal.links(id));
    const liveIds = await liveByConversation(await sessions());
    return { ...decorate(c, roots, liveIds), history: historyView(h) };
  }

  // ---- Today and the status journal ----

  const PROMPT_LINES = 14;

  // Called with every live session (status included) on each /api/state poll
  // and (deep) once a minute. Records status changes; a session that stops or starts
  // a fresh conversation makes the index update once, at most every 30 s.
  async function observe(list, { deep = false } = {}) {
    const samples = await Promise.all(list.map(async s => {
      // Reading the conversation costs file reads, so a poll does it only for
      // a session the journal has not seen; the minute tick does it for all.
      let conversation = null;
      if (deep || !journal.lastOf(s.name)) {
        try { conversation = (await ctx.conversationOf?.(s)) ?? null; } catch { /* unknown */ }
      }
      return { name: s.name, status: s.status, cwd: s.cwd, account: s.account, conversation };
    }));
    const changes = await journal.record(samples);
    const stopped = changes.some(c => (c.from === 'w' || c.from === 'n') && (c.to === 'i' || c.to === 'e') || c.conversationChanged);
    if (stopped && ctx.historyUpdate !== false && Date.now() - lastKick > 30_000) {
      lastKick = Date.now();
      const h = await index();
      if (!h.reason) h.kickUpdate({ force: true });
    }
  }

  // The minute tick: statuses from the screens, for sessions no client polls.
  async function sample() {
    const live = await sessions();
    await observe(await Promise.all(live.map(async s => ({ ...s, status: (await ctx.peek(s.name, 0, 0)).status }))), { deep: true });
  }

  // One card: the question, its numbered options and the hash an answer must
  // repeat. The hash covers the whole prompt text; the shown question is cut.
  // When the session's current wait began, from the journal; unknown (null)
  // until the journal has recorded it, and then no answer is offered.
  const occurrenceOf = name => { const e = journal.lastOf(name); return e?.s === 'n' ? e.t : null; };

  async function needEntry(s, roots) {
    let prompt = null;
    try {
      prompt = ctx.pendingPrompt ? await ctx.pendingPrompt(s.name) : (await ctx.peek(s.name, PROMPT_LINES, 0)).lines.join('\n');
    } catch { /* none */ }
    const since = journal.lastOf(s.name);
    const d = describePrompt(prompt, occurrenceOf(s.name));
    const shown = d.question ? d.question.split('\n').slice(-PROMPT_LINES).join('\n').slice(0, 1200) : null;
    return {
      name: s.name, account: s.account ?? null, ...projectRef(s.cwd, roots),
      since: since?.s === 'n' ? since.t : Date.now(),
      prompt: shown,
      promptTruncated: !!d.question && shown !== d.question,
      options: d.options, promptHash: d.options.length && occurrenceOf(s.name) != null ? d.hash : null,
    };
  }

  async function needsYou(live, roots) {
    const out = [];
    for (const s of live) {
      if ((await ctx.peek(s.name, 0, 0)).status !== 'attention') continue;
      out.push(await needEntry(s, roots));
    }
    return out.sort((a, b) => a.since - b.since);
  }

  const answerer = ctx.sendChoice && ctx.pendingPrompt
    ? createAnswerer({ peek: ctx.peek, pendingPrompt: ctx.pendingPrompt, sendChoice: ctx.sendChoice, occurrenceOf: async n => occurrenceOf(n) }) : null;

  // ---- quota ----

  let quotaCache = { at: 0, value: null };
  async function quota() {
    if (Date.now() - quotaCache.at < 5000) return quotaCache.value;
    const cfg = await ctx.loadConfig();
    const dir = typeof cfg.usage?.quotaDir === 'string' ? cfg.usage.quotaDir : '';
    const value = dir ? quotaByAccount(dir, await ctx.accountHomes?.() ?? [], { home }) : null;
    quotaCache = { at: Date.now(), value };
    return value;
  }

  async function todayPage(url) {
    const now = Date.now();
    const today = localDay(now);
    const day = url.searchParams.get('day') || today;
    if (!isDay(day) || day > today) throw httpError(400, 'day must be a date as YYYY-MM-DD, today or earlier');
    const { roots, pinned, live, h, list } = await overview();
    const liveIds = await liveByConversation(live);
    const [from, until] = dayBounds(day);
    const folded = cwd => { const r = projectRef(cwd, roots).project; return r || { key: cwd, name: cwd }; };
    const timeline = buildTimeline({
      db: h.reason ? null : h.rawDb(), day, now, entries: await journal.window(from, until), folded,
      liveNames: new Set(live.map(s => s.name)), liveIds,
    });
    const accountName = h.reason ? null : await accounts.nameOf();
    return {
      day, today, previous: shiftDay(day, -1), next: day < today ? shiftDay(day, 1) : null,
      history: historyView(h),
      ...timeline,
      needs: day === today ? await needsYou(live, roots) : [],
      projects: list.filter(p => p.lastActivity && (p.inRoots || pinned.includes(p.key))).slice(0, 8).map(strip),
      projectCount: list.length,
      recent: h.reason ? [] : h.conversations({ limit: 8, accountName }).conversations.map(c => decorate(c, roots, liveIds)),
    };
  }

  // ---- usage ----

  const USAGE_BREAKDOWNS = { day: 'days', model: 'models', account: 'accounts', project: 'projects', type: 'subagents' };

  async function usagePage(url) {
    const h = await indexOrFail();
    const today = localDay();
    let from = url.searchParams.get('from'), to = url.searchParams.get('to') || today;
    if (!from) from = shiftLocalDay(to, 1 - intParam(url, 'days', 30, 1, MAX_DAYS));
    if (!isDay(from) || !isDay(to)) throw httpError(400, 'from and to must be dates as YYYY-MM-DD');
    if (from > to) throw httpError(400, 'from must not be after to');
    if (Date.parse(to) - Date.parse(from) >= MAX_DAYS * 86_400_000) throw httpError(400, `the range is at most ${MAX_DAYS} days`);
    const by = url.searchParams.get('by');
    if (by && !USAGE_BREAKDOWNS[by]) throw httpError(400, 'by must be day, model, account, project or type');
    const key = url.searchParams.get('project');
    let cwds = null;
    if (key) {
      if (!PROJECT_KEY.test(key)) throw httpError(400, 'invalid project key');
      const path = projects.pathOf(key);
      cwds = h.cwdStats(...window14()).map(s => s.cwd).filter(c => projects.fold(c).path === path);
    }
    const cfg = await ctx.loadConfig();
    const roots = Array.isArray(cfg.roots) ? cfg.roots : [];
    const cacheKey = `${h.indexedAt()} ${from} ${to} ${key || ''}`;
    let report = usageCache.get(cacheKey);
    if (!report) {
      const pricer = createPricer(cfg.usage?.prices);
      const accountName = await accounts.nameOf();
      report = usageReport(h.rawDb(), { from, to, cwds }, {
        pricer, accountName,
        projectOf: cwd => projectRef(cwd, roots).project,
      });
      report.prices = { asOf: PRICES_AS_OF, label: 'API-equivalent list prices, not a bill', table: pricer.table };
      if (key) report.prs = projectPrs(h.rawDb(), cwds);
      if (usageCache.size >= 16) usageCache.clear();
      usageCache.set(cacheKey, report);
    }
    const out = { ...report, history: historyView(h) };
    if (by) for (const [k, field] of Object.entries(USAGE_BREAKDOWNS)) if (k !== by) delete out[field];
    if (key && cfg.prs?.state === 'gh') {
      const states = prState.states(report.prs.map(p => p.url));
      out.prs = report.prs.map(p => ({ ...p, state: states[p.url] ?? null }));
    }
    return out;
  }

  // ---- search ----

  const SEARCH_LIMIT = 100;

  // The project filter and the other parameters shared by both search routes.
  async function searchFilters(url, h) {
    const f = { mainOnly: url.searchParams.get('agents') === 'main' };
    const agents = url.searchParams.get('agents');
    if (agents && agents !== 'any' && agents !== 'main') throw httpError(400, 'agents must be any or main');
    const key = url.searchParams.get('project');
    if (key) {
      if (!PROJECT_KEY.test(key)) throw httpError(400, 'invalid project key');
      const path = projects.pathOf(key);
      f.cwds = h.cwdStats(...window14()).map(s => s.cwd).filter(c => projects.fold(c).path === path);
    }
    for (const name of ['since', 'until']) {
      const v = url.searchParams.get(name);
      if (!v) continue;
      if (!isDay(v)) throw httpError(400, `${name} must be a date as YYYY-MM-DD`);
      f[name] = v;
    }
    return f;
  }

  // Hits (rows of ftsSearch or the helper) grouped by conversation, in the
  // order of each conversation's best hit.
  async function groupHits(db, hits, roots) {
    const sids = [...new Set(hits.map(x => x.session_id))];
    const files = new Map();
    if (sids.length) {
      const rows = db.prepare('SELECT session_id, agent_id, agent_type, agent_desc, cwd, custom_title, ai_title,'
        + ' first_prompt, first_ts, last_ts FROM files WHERE session_id IN (SELECT value FROM json_each(?))'
        + ' ORDER BY agent_id IS NOT NULL, last_ts DESC').all(JSON.stringify(sids));
      for (const r of rows) if (!files.has(r.session_id)) files.set(r.session_id, r);
    }
    const liveIds = await liveByConversation(await sessions());
    const groups = new Map();
    for (const x of hits) {
      let g = groups.get(x.session_id);
      if (!g) {
        const r = files.get(x.session_id);
        g = {
          id: x.session_id,
          title: r ? fileTitle(r) : '',
          ...projectRef(r?.cwd, roots),
          start: r?.first_ts ? Date.parse(r.first_ts) : null,
          live: liveIds.get(x.session_id) ?? null,
          hits: [],
        };
        groups.set(x.session_id, g);
      }
      g.hits.push({
        ref: x.ref, seq: x.seq, ts: x.ts ? Date.parse(x.ts) || null : null,
        agent: x.agent_id ? { id: x.agent_id, type: x.agent_type } : null,
        snippet: x.snippet, score: x.score,
      });
    }
    return [...groups.values()];
  }

  async function searchPage(url) {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q) throw httpError(400, 'q is required');
    if (q.length > 500) throw httpError(400, 'q is too long');
    const mode = url.searchParams.get('mode') || 'fts';
    if (mode !== 'fts' && mode !== 'hybrid') throw httpError(400, 'mode must be fts or hybrid');
    const limit = intParam(url, 'limit', 30, 1, SEARCH_LIMIT);
    const h = await indexOrFail();
    const filters = await searchFilters(url, h);
    const cfg = await ctx.loadConfig();
    const roots = Array.isArray(cfg.roots) ? cfg.roots : [];
    const db = h.rawDb();
    let ran = 'fts', note = null, found = null;
    if (mode === 'hybrid') {
      if (!hasEmbeddings(db)) note = 'no embeddings yet; showing keyword results';
      else if (!searchHelper) note = 'meaning-based search is turned off; showing keyword results';
      else {
        try {
          const r = await searchHelper.request('search', {
            query: q, mode: 'hybrid', limit, per_session: 3, main_only: filters.mainOnly,
            cwds: filters.cwds, since: filters.since, until: filters.until,
          });
          found = { hits: r.hits.map(x => ({ ...x, seq: Number(x.ref.slice(x.ref.lastIndexOf(':') + 1)) })), note: r.note };
          ran = 'hybrid';
        } catch (e) {
          if (!(e instanceof HelperUnavailable)) throw e;
          note = `meaning-based search is unavailable (${e.message}); showing keyword results`;
        }
      }
    }
    found ||= ftsSearch(db, q, { limit, ...filters });
    return {
      q, mode: ran, note: [note, found.note].filter(Boolean).join('; ') || null,
      history: historyView(h),
      conversations: await groupHits(db, found.hits, roots),
    };
  }

  async function similarPage(url) {
    const ref = url.searchParams.get('ref') || '';
    const m = ref.match(/^([0-9a-f-]+):(\d{1,9})$/);
    if (!m || !(CONVERSATION_ID.test(m[1]) || AGENT_ID.test(m[1]))) throw httpError(400, 'ref must be CONVERSATION:CHUNK or AGENT:CHUNK');
    const limit = intParam(url, 'limit', 10, 1, 50);
    const h = await indexOrFail();
    const filters = await searchFilters(url, h);
    if (!hasEmbeddings(h.rawDb())) throw httpError(503, 'no embeddings yet');
    if (!searchHelper) throw httpError(503, 'meaning-based search is turned off');
    let r;
    try {
      r = await searchHelper.request('similar', { ref, limit, main_only: filters.mainOnly, cwds: filters.cwds });
    } catch (e) {
      if (!(e instanceof HelperUnavailable)) throw e;
      throw httpError(503, `meaning-based search is unavailable: ${e.message}`);
    }
    const cfg = await ctx.loadConfig();
    const hits = r.hits.map(x => ({ ...x, seq: Number(x.ref.slice(x.ref.lastIndexOf(':') + 1)) }));
    return {
      ref, history: historyView(h),
      conversations: await groupHits(h.rawDb(), hits, Array.isArray(cfg.roots) ? cfg.roots : []),
    };
  }

  // `muxboard search` through the control socket: the CLI's own filters in,
  // index.py's `--json` shape out ({mode, note, hits}). Throws with a status
  // when the warm helper can't answer, and the command then runs locally.
  async function cliSearch(body) {
    const query = String(body.query || '').trim();
    if (!query) throw httpError(400, 'query is required');
    const mode = body.mode === 'vec' ? 'vec' : 'hybrid';
    const h = await indexOrFail();
    if (!hasEmbeddings(h.rawDb())) throw httpError(503, 'no embeddings yet');
    if (!searchHelper) throw httpError(503, 'meaning-based search is turned off');
    try {
      const r = await searchHelper.request('search', {
        query, mode, project: body.project || null, since: body.since || null, until: body.until || null,
        main_only: !!body.mainOnly, limit: Math.min(Math.max(Number(body.limit) || 10, 1), 100), per_session: 3,
      });
      return { mode, note: r.note, hits: r.hits };
    } catch (e) {
      if (!(e instanceof HelperUnavailable)) throw e;
      throw httpError(503, e.message);
    }
  }

  async function readJson(req) {
    let data = '';
    for await (const chunk of req) {
      data += chunk;
      if (data.length > 4096) throw httpError(413, 'body too large');
    }
    try { return JSON.parse(data || '{}'); } catch { throw httpError(400, 'invalid JSON'); }
  }

  async function handle(req, res, url) {
    const path = url.pathname;
    let m;
    if (req.method === 'POST' && (m = path.match(/^\/api\/sessions\/([^/]+)\/answer$/))) {
      try {
        if (!answerer) throw httpError(501, 'answering is not available here');
        let name;
        try { name = decodeURIComponent(m[1]); } catch { throw httpError(400, 'invalid session name'); }
        if (!(await sessions()).some(s => s.name === name)) throw httpError(404, 'no such session');
        send(res, 200, await answerer(name, await readJson(req)));
      } catch (err) {
        send(res, err.status || 500, { error: err.message });
      }
      return true;
    }
    if (req.method !== 'GET') return false;
    try {
      if (path === '/api/projects') {
        const { roots, h, list } = await overview();
        send(res, 200, { history: historyView(h), roots: roots.map(r => projects.keyOf(projects.expand(r))), projects: list.map(strip) });
      } else if ((m = path.match(/^\/api\/projects\/(.+)$/))) {
        let key;
        try { key = decodeURIComponent(m[1]); } catch { throw httpError(400, 'invalid project key'); }
        if (!PROJECT_KEY.test(key)) throw httpError(400, 'invalid project key');
        send(res, 200, await projectPage(key));
      } else if (path === '/api/conversations') {
        send(res, 200, await conversationList(url));
      } else if ((m = path.match(/^\/api\/conversations\/([0-9a-f-]{7,40})(\/chunks)?$/))) {
        if (m[2]) {
          const h = await indexOrFail();
          const from = intParam(url, 'from', 0, 0, 1e9);
          const n = intParam(url, 'n', 20, 1, 100);
          send(res, 200, h.chunks(m[1], from, n));
        } else {
          send(res, 200, await conversationPage(m[1]));
        }
      } else if (path.startsWith('/api/conversations/')) {
        throw httpError(400, 'invalid conversation id');
      } else if (path === '/api/search') {
        send(res, 200, await searchPage(url));
      } else if (path === '/api/search/similar') {
        send(res, 200, await similarPage(url));
      } else if (path === '/api/usage') {
        send(res, 200, await usagePage(url));
      } else if (path === '/api/today') {
        send(res, 200, await todayPage(url));
      } else if (path === '/api/sessions/name') {
        const dir = url.searchParams.get('dir');
        if (!dir) throw httpError(400, 'dir is required');
        send(res, 200, { name: await ctx.newSessionName(dir) });
      } else {
        return false;
      }
    } catch (err) {
      send(res, err.status || 500, { error: err.message });
    }
    return true;
  }

  handle.history = history;
  handle.searchHelper = searchHelper;
  handle.cliSearch = cliSearch;
  handle.observe = observe;
  handle.sample = sample;
  handle.journal = journal;
  handle.quota = quota;
  return handle;
}

function existsDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}
