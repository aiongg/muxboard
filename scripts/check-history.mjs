#!/usr/bin/env node
// Asserts the history API (lib/routes.mjs) against an index built from the
// invented transcripts of scripts/demo-history.mjs: project folding, accounts,
// token totals with repeated request records counted once, chains, chunks and
// paging, input checks, and the index-less fallback.
//
//   node scripts/check-history.mjs

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRoutes } from '../lib/routes.mjs';
import { INDEX_SCRIPT, localDay } from '../lib/history.mjs';
import { buildDemoHistory } from './demo-history.mjs';

const d = buildDemoHistory();
const LIVE = { 'acme-api': 'acme-api', 'toy-compiler': 'toy-compiler', 'toy-compiler-2': 'toy-compiler', notebooks: 'notebooks' };
const ctx = {
  home: d.home,
  historyDir: d.historyDir,
  historyEnv: d.historyEnv,
  historyUpdate: false,
  loadConfig: async () => ({ roots: ['~/projects'] }),
  listSessions: async () => ({
    sessions: Object.entries(LIVE).map(([name, dir], i) => ({ name, cwd: join(d.home, 'projects', dir), createdAt: Date.now() - i * 60_000 })),
  }),
  peek: async () => ({ status: 'idle', lines: ['…'] }),
  conversationOf: s => d.running[s.name] ?? null,
  accountHomes: async () => d.accounts.map(a => ({ name: a.name, configDir: a.configDir })),
  newSessionName: async dir => (dir.endsWith('/acme-api') ? 'acme-api-2' : 'x'),
};

function caller(c) {
  const handle = createRoutes(c);
  return async path => {
    const url = new URL(path, 'http://x');
    let status = 0, body = '';
    const res = { writeHead: s => { status = s; }, end: b => { body = b; } };
    const handled = await handle({ method: 'GET' }, res, url);
    return handled ? { status, body: JSON.parse(body) } : null;
  };
}

let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks++; };
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); checks++; };

try {
  const get = caller(ctx);
  const sid = key => d.ids[key];
  const enc = encodeURIComponent;

  // Projects: worktree cwds fold into their project; history, live sessions
  // and root folders all count.
  const { status, body: projects } = await get('/api/projects');
  eq(status, 200, '/api/projects status');
  ok(projects.history.available && projects.history.indexedAt > 0, 'history available with indexedAt');
  const byKey = new Map(projects.projects.map(p => [p.key, p]));
  for (const name of ['acme-api', 'docs-site', 'toy-compiler', 'website', 'infra', 'mobile-app', 'billing', 'notebooks', 'search-index']) {
    ok(byKey.has(`~/projects/${name}`), `project ${name} listed`);
  }
  ok(![...byKey.keys()].some(k => k.includes('worktrees')), 'no worktree listed as a project');
  eq(byKey.get('~/projects/notebooks').git, false, 'notebooks is not git');
  eq(byKey.get('~/projects/acme-api').git, true, 'acme-api is git');
  eq(byKey.get('~/projects/toy-compiler').live, 2, 'two live sessions in toy-compiler');
  eq(byKey.get('~/projects/search-index').conversations, 0, 'root folder without history');
  eq(byKey.get('~/projects/acme-api').name, 'acme-api', 'name relative to the root');
  ok(projects.projects[0].lastActivity >= projects.projects.at(-1).lastActivity, 'sorted by activity');

  // Day sums match the per-call usage the transcripts hold.
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 13);
  const today = localDay(), from = localDay(start.getTime());
  const want = new Map();
  for (const e of Object.values(d.expected)) {
    const w = want.get(e.project) || { today: 0, d14: 0, n: 0 };
    for (const [t, tok] of e.callsAt) {
      const day = localDay(t);
      if (day === today) w.today += tok;
      if (day >= from) w.d14 += tok;
    }
    w.n++;
    want.set(e.project, w);
  }
  for (const [project, w] of want) {
    const p = byKey.get(`~/projects/${project}`);
    eq([p.tokensToday, p.tokens14d, p.conversations], [w.today, w.d14, w.n], `${project} token sums and count`);
  }

  // Conversations: every one, with totals counted once per request.
  const all = [];
  let next = null;
  do {
    const page = (await get(`/api/conversations?limit=15${next ? `&before=${enc(next)}` : ''}`)).body;
    all.push(...page.conversations);
    next = page.next;
  } while (next);
  eq(all.length, Object.keys(d.expected).length, 'paging returns every conversation once');
  eq(new Set(all.map(c => c.id)).size, all.length, 'no conversation repeated across pages');
  for (const c of all) {
    const e = d.expected[c.id];
    ok(e, `conversation ${c.id} is one of the demo's`);
    eq([c.tokens, c.subagentTokens, c.usage.calls], [e.tokens, e.subagentTokens, e.calls], `${e.project} "${c.title}" totals`);
    eq(new Set(c.accounts), new Set(e.accounts), `${c.title} accounts`);
    eq(c.project.key, `~/projects/${e.project}`, `${c.title} project`);
  }
  const conv = key => all.find(c => c.id === sid(key));
  eq(conv('acme-api/0').live, 'acme-api', 'live session of the running conversation');
  eq(conv('acme-api/2').worktree, '~/projects/acme-api/.claude/worktrees/pool-tuning', 'vanished worktree folds');
  if (d.linkedWorktree) {
    eq(conv('acme-api/4').worktree, '~/worktrees/acme-api-auth-flake', 'linked git worktree folds');
    eq(conv('acme-api/4').branch, 'auth-flake', 'branch of the linked worktree');
  }
  eq(conv('acme-api/0').title, 'Rate limiting for the public endpoints', 'AI title wins over the Muxboard name');

  // Filters.
  const acme = (await get(`/api/conversations?project=${enc('~/projects/acme-api')}&limit=100`)).body.conversations;
  eq(acme.length, 5, 'project filter covers its worktrees');
  const inA = (await get('/api/conversations?account=a&limit=100')).body.conversations;
  eq(new Set(inA.map(c => c.id)), new Set(Object.entries(d.expected).filter(([, e]) => e.accounts.includes('a')).map(([k]) => k)), 'account filter');
  eq((await get('/api/conversations?account=c')).body.conversations.length, 0, 'logged-out account has none');

  // One conversation: chains, PRs, compactions, subagents, context.
  const head = (await get(`/api/conversations/${sid('acme-api/0')}`)).body;
  eq(head.earlier.map(x => [x.id, x.via, x.indexed]), [[sid('acme-api/1'), 'clear', true]], 'earlier link');
  eq((await get(`/api/conversations/${sid('acme-api/1')}`)).body.later.map(x => x.id), [sid('acme-api/0')], 'later link');
  ok(head.prs.length === 1 && head.prs[0].url.endsWith(`/pull/${head.prs[0].n}`), 'PR link');
  eq(head.context.length, d.expected[sid('acme-api/0')].calls - d.expected[sid('acme-api/0')].subagents * 2, 'one context point per main call');
  eq(head.subagents.length, d.expected[sid('acme-api/0')].subagents, 'subagents listed');
  eq(Object.values(head.byModel).reduce((n, u) => n + u.calls, 0), head.context.length, 'byModel counts main calls');
  const compacted = (await get(`/api/conversations/${sid('docs-site/1')}`)).body;
  ok(compacted.compactions.length === 1 && compacted.compactions[0].preTokens > 0, 'compaction');
  if (head.subagents.length) {
    const sub = (await get(`/api/conversations/${head.subagents[0].id}`)).body;
    eq([sub.parent, sub.accounts], [head.id, head.accounts], 'subagent takes its parent account');
    ok(sub.title.startsWith('subagent '), 'subagent title');
  }

  // Chunks: messages by role, tools per chunk add up to the transcript's.
  const chunks = (await get(`/api/conversations/${sid('acme-api/3')}/chunks?n=100`)).body;
  eq(chunks.next, null, 'all chunks on one page');
  const msgs = chunks.chunks.flatMap(c => c.messages);
  eq(msgs[0].role, 'owner', 'first message is the owner');
  ok(msgs[0].text.startsWith('OpenAPI schema for the v2 routes'), 'owner text');
  ok(msgs.some(m => m.role === 'claude'), 'Claude messages');
  const tools = chunks.chunks.reduce((n, c) => n + Object.values(c.tools).reduce((a, b) => a + b, 0), 0);
  eq(tools, d.expected[sid('acme-api/3')].tools, 'tool counts over the chunks');
  const paged = (await get(`/api/conversations/${sid('docs-site/1')}/chunks?from=1&n=1`)).body;
  ok(paged.chunks.length === 1 && paged.chunks[0].seq === 1 && paged.next === (paged.total > 2 ? 2 : null), 'chunk paging');

  // Project page.
  const page = (await get(`/api/projects/${enc('~/projects/acme-api')}`)).body;
  eq(page.sessions.map(s => [s.name, s.conversation]), [['acme-api', sid('acme-api/0')]], 'live session with its conversation');
  ok(page.worktrees.some(w => w.key === '~/projects/acme-api/.claude/worktrees/pool-tuning' && !w.exists), 'gone worktree seen');
  if (d.linkedWorktree) ok(page.worktrees.some(w => w.key === '~/worktrees/acme-api-auth-flake' && w.exists), 'linked worktree seen');
  eq(page.branch, 'main', 'branch read from the work tree');
  eq((await get('/api/projects/~/projects/toy-compiler')).body.sessions.length, 2, 'unencoded key works');

  // Names, bad input, unknown ids.
  eq((await get(`/api/sessions/name?dir=${enc('~/projects/acme-api')}`)).body.name, 'acme-api-2', 'session name');
  eq((await get('/api/conversations/zzz')).status, 400, 'bad id');
  eq((await get('/api/conversations/00000000-0000-4000-8000-000000000000')).status, 404, 'unknown id');
  eq((await get('/api/projects/relative')).status, 400, 'bad project key');
  eq((await get(`/api/projects/${enc('~/nowhere')}`)).status, 404, 'unknown project');
  eq((await get('/api/conversations?limit=0')).status, 400, 'bad limit');
  eq((await get('/api/conversations?before=yesterday')).status, 400, 'bad cursor');
  eq(await get('/api/state'), null, 'other routes fall through');

  // FTS over the demo index answers through index.py; phase 7's Node search
  // is checked against these hits.
  const r = spawnSync('python3', [INDEX_SCRIPT, 'search', '--mode', 'fts', '--json', 'trailing commas'], { env: d.historyEnv, encoding: 'utf8' });
  eq(r.status, 0, `index.py search: ${r.stderr}`);
  ok(JSON.parse(r.stdout).hits.some(h => h.session_id === sid('toy-compiler/0')), 'fts finds the conversation');

  // Without an index: projects still list, conversations say why.
  const bare = caller({ ...ctx, historyDir: join(d.root, 'none') });
  const p0 = (await bare('/api/projects')).body;
  ok(!p0.history.available && p0.projects.some(p => p.key === '~/projects/acme-api'), 'projects without an index');
  eq((await bare('/api/conversations')).status, 503, 'conversations without an index');

  console.log(`check-history: ${checks} checks passed`);
} finally {
  rmSync(d.root, { recursive: true, force: true });
}
