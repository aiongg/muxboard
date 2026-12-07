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
//   historyDir, historyEnv, historyUpdate   index location, the environment
//                   index.py updates run in, and false to never run them
//
// No request parameter becomes a filesystem path: project keys are looked up
// among known projects and conversation ids are checked against fixed forms.

import { statSync } from 'node:fs';
import { createHistory, historyDir, localDay } from './history.mjs';
import { createProjects, PROJECT_KEY } from './projects.mjs';
import { createAccountMap } from './accountmap.mjs';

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
  const accounts = createAccountMap({ home, accountHomes: ctx.accountHomes || (async () => []) });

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
    return { roots, live, h, stats, list: projects.list({ stats, sessions: live, roots }) };
  }

  function projectRef(cwd, roots) {
    if (!cwd) return { project: null, worktree: null };
    const { path } = projects.fold(cwd);
    return {
      project: { key: projects.keyOf(path), name: projects.nameOf(path, roots) },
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
    const c = h.conversation(id, await accounts.nameOf());
    const liveIds = await liveByConversation(await sessions());
    return { ...decorate(c, roots, liveIds), history: historyView(h) };
  }

  async function handle(req, res, url) {
    if (req.method !== 'GET') return false;
    const path = url.pathname;
    let m;
    try {
      if (path === '/api/projects') {
        const { h, list } = await overview();
        send(res, 200, { history: historyView(h), projects: list.map(strip) });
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
  return handle;
}

function existsDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}
