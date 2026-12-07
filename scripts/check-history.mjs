#!/usr/bin/env node
// Asserts the history API (lib/routes.mjs) against an index built from the
// invented transcripts of scripts/demo-history.mjs: project folding, accounts,
// token totals with repeated request records counted once, chains, chunks and
// paging, input checks, and the index-less fallback.
//
//   node scripts/check-history.mjs

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRoutes } from '../lib/routes.mjs';
import { ftsSearch } from '../lib/search.mjs';
import { INDEX_SCRIPT, localDay } from '../lib/history.mjs';
import { createJournal } from '../lib/journal.mjs';
import { describePrompt, parseOptions, promptHash } from '../lib/answer.mjs';
import { quotaByAccount } from '../lib/quota.mjs';
import { createPricer } from '../lib/prices.mjs';
import { createPrState, usageReport } from '../lib/usage.mjs';
import { buildDemoHistory } from './demo-history.mjs';

const d = buildDemoHistory();
const LIVE = { 'acme-api': 'acme-api', 'toy-compiler': 'toy-compiler', 'toy-compiler-2': 'toy-compiler', notebooks: 'notebooks' };
const ctx = {
  home: d.home,
  historyDir: d.historyDir,
  historyEnv: d.historyEnv,
  historyUpdate: false,
  searchHelper: false,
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
    if (e.key) continue;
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
    eq(c.project.key, e.key ?? `~/projects/${e.project}`, `${c.title} project`);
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

  // Keyword search: lib/search.mjs returns the hits index.py's fts search does.
  const py = `import json, sys; sys.path.insert(0, sys.argv[1]); import index as ti
a = json.loads(sys.argv[2]); db = ti.connect(readonly=True)
hits, note = ti.search(db, a["q"], since=a.get("since"), until=a.get("until"), main_only=a.get("mainOnly", False),
                       limit=a.get("limit", 10), cwds=a.get("cwds"))
print(json.dumps({"hits": hits, "note": note}))`;
  const pyFts = args => {
    const r = spawnSync('python3', ['-c', py, dirname(INDEX_SCRIPT), JSON.stringify(args)], { env: d.historyEnv, encoding: 'utf8' });
    return r.status === 0 ? JSON.parse(r.stdout) : null;
  };
  const sqlite = await import('node:sqlite');
  const sdb = new sqlite.DatabaseSync(join(d.historyDir, 'index.db'), { readOnly: true });
  const cwdsAcme = [...new Set(sdb.prepare("SELECT cwd FROM files WHERE cwd LIKE '%/acme-api%'").all().map(r => r.cwd))];
  const day = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10);
  const queries = [
    { q: 'trailing commas' }, { q: 'rate limiting' }, { q: 'postgres pool tuning' }, { q: 'parser zebra' },
    { q: '"trailing commas"' }, { q: 'parser NOT commas' }, { q: 'pars*' }, { q: 'e.g. "quoted' },
    { q: 'docs', mainOnly: true }, { q: 'the', limit: 5 }, { q: 'staging', since: day }, { q: 'staging', until: day },
    { q: 'test', cwds: cwdsAcme }, { q: 'test', cwds: [] }, { q: '!!!' }, { q: 'ünïcode café' },
  ];
  let withHits = 0;
  for (const args of queries) {
    const want = pyFts(args);
    let got;
    try { got = ftsSearch(sdb, args.q, args); } catch (e) { got = { error: e.status }; }
    if (!want) { eq(got.error, 400, `bad query ${args.q} is a 400`); continue; }
    eq(got.hits.map(h => [h.ref, h.ts, h.snippet]), want.hits.map(h => [h.ref, h.ts, h.snippet]), `fts parity ${JSON.stringify(args)}`);
    ok(got.hits.every((h, i) => Math.abs(h.score - want.hits[i].score) < 0.002), `fts scores ${args.q}`);
    eq(got.note, want.note, `fts note ${args.q}`);
    if (got.hits.length) withHits++;
  }
  ok(withHits >= 8, 'the parity queries find hits');
  ok(ftsSearch(sdb, 'parser zebra').note, 'any-term fallback leaves a note');
  sdb.close();

  // Search routes: grouped by conversation, three hits at most each.
  const found = (await get('/api/search?q=trailing+commas')).body;
  eq([found.mode, found.note], ['fts', null], 'fts search mode');
  ok(found.conversations.some(c => c.id === sid('toy-compiler/0') && c.project.key === '~/projects/toy-compiler'), 'search finds the conversation with its project');
  ok(found.conversations.every(c => c.hits.length <= 3 && c.title && c.hits.every(h => h.snippet && Number.isInteger(h.seq))), 'grouped hits');
  eq(new Set(found.conversations.map(c => c.id)).size, found.conversations.length, 'one group per conversation');
  const scoped = (await get(`/api/search?q=trailing+commas&project=${enc('~/projects/acme-api')}`)).body;
  eq(scoped.conversations.length, 0, 'project scope leaves out other projects');
  const hy = (await get('/api/search?q=trailing+commas&mode=hybrid')).body;
  eq([hy.mode, hy.conversations.length > 0], ['fts', true], 'hybrid without embeddings falls back to fts');
  ok(/no embeddings/.test(hy.note), 'fallback says why');
  eq((await get('/api/search')).status, 400, 'q required');
  eq((await get('/api/search?q=x&mode=vec')).status, 400, 'bad mode');
  eq((await get('/api/search?q=x&since=yesterday')).status, 400, 'bad date');
  eq((await get('/api/search?q=x&project=nowhere')).status, 400, 'bad project key');
  eq((await get('/api/search?q=%22unterminated')).status, 400, 'bad FTS syntax is a 400');
  eq((await get(`/api/search/similar?ref=${sid('toy-compiler/0')}:0`)).status, 503, 'similar needs embeddings');
  eq((await get('/api/search/similar?ref=zzz')).status, 400, 'bad ref');

  // Other folders: outside the configured roots, flagged, and kept off Today.
  const scratchKey = '~/.cache/agent-scratch/probe-1';
  eq(byKey.get(scratchKey)?.inRoots, false, 'a scratch folder is an other folder');
  eq(byKey.get('~/projects/acme-api').inRoots, true, 'a root folder is a regular project');
  eq(byKey.get(scratchKey).folder, 'probe-1', 'the title is the folder name');
  eq(projects.roots, ['~/projects'], 'roots are listed as keys');
  const todayNow = (await get('/api/today')).body;
  ok(todayNow.projects.length > 0 && todayNow.projects.every(p => p.inRoots), 'Today lists only projects in roots');
  const pinnedToday = (await caller({ ...ctx, loadConfig: async () => ({ roots: ['~/projects'], projects: { pinned: [scratchKey] } }) })('/api/today')).body;
  ok(pinnedToday.projects.some(p => p.key === scratchKey), 'a pinned other folder shows on Today');
  ok((await get(`/api/conversations?project=${enc(scratchKey)}`)).body.conversations.length === 1, 'history still includes the other folder');

  // Chain links from the journal: fresh, restart and move leave no derived-from record.
  const cj = createJournal({ now: () => Date.now() });
  const at = Date.now() - 600_000;
  const samp = (name, conversation, account = 'b', status = 'idle') => [{ name, status, cwd: join(d.home, 'projects', 'infra'), account, conversation }];
  await cj.record(samp('chain-f', sid('infra/1')), at);
  await cj.record(samp('chain-f', sid('infra/0')), at + 20_000);
  await cj.record(samp('chain-r', sid('infra/3')), at);
  await cj.record([], at + 20_000);
  await cj.record(samp('chain-r', sid('infra/2')), at + 40_000);
  await cj.record(samp('chain-m', sid('infra/4'), 'a'), at);
  await cj.record(samp('chain-m', sid('billing/2'), 'b'), at + 20_000);
  await cj.record(samp('chain-d', sid('acme-api/1')), at);
  await cj.record(samp('chain-d', sid('acme-api/0')), at + 20_000);
  const jget = caller({ ...ctx, journal: cj });
  const cv = async key => (await jget(`/api/conversations/${sid(key)}`)).body;
  eq((await cv('infra/1')).later.map(l => [l.id, l.via]), [[sid('infra/0'), 'fresh']], 'fresh: Continued in from the journal');
  eq((await cv('infra/0')).earlier.map(l => [l.id, l.via]), [[sid('infra/1'), 'fresh']], 'fresh: Earlier from the journal');
  eq((await cv('infra/2')).earlier.map(l => l.via), ['restart'], 'a session that ended in between is a restart');
  eq((await cv('billing/2')).earlier.map(l => l.via), ['move'], 'a changed account is a move');
  ok((await cv('infra/1')).later[0].title, 'a journal link carries the title');
  const acme0 = (await cv('acme-api/0')).earlier;
  eq(acme0.length, 1, 'derived-from and journal links are not repeated');
  ok(acme0[0].via, 'the derived-from link wins');

  // Without an index: projects still list, conversations say why.
  const bare = caller({ ...ctx, historyDir: join(d.root, 'none') });
  const p0 = (await bare('/api/projects')).body;
  ok(!p0.history.available && p0.projects.some(p => p.key === '~/projects/acme-api'), 'projects without an index');
  eq((await bare('/api/conversations')).status, 503, 'conversations without an index');

  // Status journal: changes only, the 15 s gap, ended, the file round trip.
  const jdir = join(d.root, 'journal');
  let clock = Date.now() - 3_600_000;
  const j = createJournal({ dir: jdir, now: () => clock });
  const sample = (status, conversation = 'c1') => [{ name: 'acme-api', status, cwd: join(d.home, 'projects', 'acme-api'), account: 'a', conversation }];
  eq((await j.record(sample('working'), clock)).map(c => c.to), ['w'], 'first sample is recorded');
  eq((await j.record(sample('working'), clock + 5_000)).length, 0, 'no change, no entry');
  eq((await j.record(sample('idle'), clock + 10_000)).length, 0, 'a change within 15 s of the last entry waits');
  eq((await j.record(sample('idle'), clock + 40_000)).map(c => [c.from, c.to]), [['w', 'i']], 'a lasting change is recorded');
  eq((await j.record(sample('attention'), clock + 90_000)).map(c => c.to), ['n'], 'needs you is recorded');
  eq((await j.record(sample('attention', 'c2'), clock + 150_000)).map(c => c.conversationChanged), [true], 'a new conversation is a change');
  eq((await j.record([], clock + 200_000)).map(c => c.to), ['e'], 'a vanished session ends');
  eq((await j.record([], clock + 260_000)).length, 0, 'ended once');
  const j2 = createJournal({ dir: jdir, now: () => clock });
  eq((await j2.window(0, Date.now() + 1e9)).map(e => e.s), ['w', 'i', 'n', 'n', 'e'], 'the file reads back');
  eq(j2.lastOf('acme-api').v, 'c2', 'latest conversation kept');

  // /api/today: lanes with journal bars, call clusters for unseen conversations, needs-you cards.
  const tp = (await caller({ ...ctx, journal: j2 })('/api/today')).body;
  ok(tp.lanes.length > 0 && tp.start < tp.end && tp.now > tp.start, 'today has lanes and an axis');
  // The journal entries sit an hour back, so before 01:00 they belong to yesterday.
  if (new Date().getHours() >= 1) {
    const lane = tp.lanes.find(l => l.key === '~/projects/acme-api');
    ok(lane && lane.tracks.flat().every(b => 'wnie'.includes(b.s) && b.b > b.a), 'bars are well formed');
    eq([...new Set(lane.tracks.flat().map(b => b.s))].sort(), ['i', 'n', 'w'], 'journal bars carry each state');
  }
  // The demo's newest conversations ended 20 to 400 minutes ago; before 07:00 some belong to yesterday.
  if (new Date().getHours() >= 7) {
    ok(tp.lanes.some(l => l.tracks.flat().some(b => b.s === 'e' && b.conv)), 'an unseen conversation gets call-cluster bars');
  }
  eq(tp.previous.length, 10, 'previous day');
  eq(tp.next, null, 'no day after today');
  eq(tp.needs, [], 'idle sessions need nothing');
  const needy = caller({ ...ctx, peek: async n => ({ status: n === 'acme-api' ? 'attention' : 'idle', lines: ['Proceed?', '❯ 1. Yes', '  2. No'] }) });
  const need = (await needy('/api/today')).body.needs;
  eq(need.map(n => [n.name, n.project.name]), [['acme-api', 'acme-api']], 'a waiting session is a needs-you card');
  ok(/Proceed\?/.test(need[0].prompt), 'the card carries the prompt');
  eq((await get('/api/today?day=2999-01-01')).status, 400, 'a future day is refused');
  eq((await get('/api/today?day=x')).status, 400, 'a bad day is refused');
  ok((await get('/api/today?day=' + tp.previous)).body.needs.length === 0, 'a past day loads');
  ok((await bare('/api/today')).status === 200, 'today without an index');

  // Usage: sums equal the deduplicated per-call tokens, by day, project, model, account and agent type.
  const us = (await get('/api/usage?days=14')).body;
  // Every conversation counts toward usage, including those outside the project lists.
  let want14 = 0;
  for (const e of Object.values(d.expected)) for (const [t, tok] of e.callsAt) if (localDay(t) >= from) want14 += tok;
  eq([us.from, us.to, us.days.length], [from, today, 14], 'usage range');
  eq(us.totals.tokens, want14, 'usage total equals the transcripts\' deduplicated sum');
  eq(us.days.reduce((n, x) => n + x.tokens, 0), want14, 'usage days add up');
  eq(us.days.at(-1).day, today, 'usage ends today');
  for (const k of ['models', 'accounts', 'projects']) eq(us[k].reduce((n, x) => n + x.tokens, 0), want14, `usage by ${k} adds up`);
  for (const [project, w] of want) {
    const row = us.projects.find(p => p.key === `~/projects/${project}`);
    eq(row?.tokens ?? 0, w.d14, `usage of ${project}`);
  }
  ok(us.accounts.some(a => a.name === 'a') && us.accounts.some(a => a.name === 'b'), 'usage lists the accounts');
  ok(us.totals.cost > 0 && us.totals.unpricedTokens === 0, 'demo models are priced');
  ok(us.totals.cacheHit > 0 && us.totals.cacheHit < 1, 'cache hit rate');
  ok(us.totals.subagentShare > 0 && us.totals.subagentShare < 1, 'subagent share');
  eq(us.subagents.byType.reduce((n, x) => n + x.tokens, 0), us.subagents.tokens, 'subagent types add up');
  eq(us.subagents.byModel.reduce((n, x) => n + x.tokens, 0), us.subagents.tokens, 'subagent models add up');
  eq(us.costly.length > 0 && us.costly.every(c => c.title && c.project), true, 'costly conversations carry titles');
  ok(us.costly.every((c, i) => i === 0 || us.costly[i - 1].cost >= c.cost), 'costly sorted by cost');
  ok(us.longest[0].turns >= us.longest.at(-1).turns, 'longest sorted by turns');
  ok(us.prices.asOf && /API-equivalent/.test(us.prices.label), 'prices carry their date and label');
  const acmeUse = (await get(`/api/usage?days=14&project=${enc('~/projects/acme-api')}`)).body;
  eq(acmeUse.totals.tokens, want.get('acme-api').d14, 'project usage');
  ok(Array.isArray(acmeUse.prs), 'project usage lists PRs');
  eq(Object.keys((await get('/api/usage?days=7&by=model')).body).includes('accounts'), false, 'by=model leaves out the others');
  for (const bad of ['days=0', 'days=999', 'by=week', 'from=x', 'from=2999-01-02&to=2999-01-01', 'project=nowhere']) {
    eq((await get(`/api/usage?${bad}`)).status, 400, `bad usage query ${bad}`);
  }
  eq((await bare('/api/usage')).status, 503, 'usage without an index');

  // Price math: per-million prices for each token kind, longest prefix wins, overrides.
  const pr = createPricer();
  const one = { input: 1e6, output: 1e6, cache_read: 1e6, cache_write_5m: 1e6, cache_write_1h: 1e6 };
  eq(+pr.cost('claude-opus-4-1-20250805', one).toFixed(4), 15 + 75 + 1.5 + 18.75 + 30, 'opus 4.1 price');
  eq(+pr.cost('claude-sonnet-4-5', one).toFixed(4), 3 + 15 + 0.3 + 3.75 + 6, 'sonnet 4.5 price');
  eq(+pr.cost('claude-opus-5-5', one).toFixed(4), 4 + 20 + 0.2 + 5 + 8, 'the longer prefix wins');
  eq(pr.cost('some-other-model', one), null, 'unknown model has no dollars');
  eq(+pr.cost('claude-haiku-4-5', { input: 500_000 }).toFixed(4), 0.5, 'partial usage');
  const over = createPricer({ 'claude-haiku-4-5': { input: 2, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, bad: { input: 'x' } });
  eq([over.cost('claude-haiku-4-5', { input: 1e6 }), over.priceOf('bad')], [2, null], 'config override, bad rows ignored');

  // Haiku 5.5 is priced by each call's prompt size; a model outside the table has no dollars.
  const tiny = { input: 1e6, output: 1e6, cache_read: 1e6, cache_write_5m: 1e6, cache_write_1h: 1e6 };
  eq(+pr.cost('claude-haiku-5-5', tiny).toFixed(4), 0.1 + 0.5 + 0.01 + 0.125 + 0.2, 'haiku 5.5 up to 100k');
  eq(+pr.cost('claude-haiku-5-5 (>100k)', tiny).toFixed(4), 0.5 + 2.5 + 0.05 + 0.625 + 1, 'haiku 5.5 over 100k');
  eq([pr.cost('claude-3-5-haiku-20241022', tiny), pr.cost('claude-3-7-sonnet', tiny), pr.cost('claude-haiku-5', tiny)], [null, null, null], 'unpriced models have no dollars');
  const mem = new sqlite.DatabaseSync(':memory:');
  mem.exec(`CREATE TABLE files(id INTEGER PRIMARY KEY, path TEXT, project TEXT, cwd TEXT, session_id TEXT, agent_id TEXT, agent_type TEXT,
    agent_desc TEXT, custom_title TEXT, ai_title TEXT, first_prompt TEXT, first_ts TEXT, last_ts TEXT, turns INTEGER, account_uuid TEXT, missing INTEGER DEFAULT 0);
    CREATE TABLE usage_daily(day TEXT, file_id INTEGER, model TEXT, account_uuid TEXT, calls INTEGER, input INTEGER, output INTEGER,
    cache_read INTEGER, cache_write_5m INTEGER, cache_write_1h INTEGER, first_ts TEXT, last_ts TEXT);
    INSERT INTO files(id, path, project, cwd, session_id, first_ts, last_ts) VALUES (1, 'f', 'p', '/w', '${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}', '2026-12-05T10:00:00Z', '2026-12-05T10:05:00Z');
    INSERT INTO usage_daily VALUES ('2026-12-05', 1, 'claude-haiku-5-5', '', 1, 50000, 0, 40000, 0, 0, '', '');
    INSERT INTO usage_daily VALUES ('2026-12-05', 1, 'claude-haiku-5-5 (>100k)', '', 1, 20000, 0, 90000, 0, 0, '', '');
    INSERT INTO usage_daily VALUES ('2026-12-05', 1, 'claude-3-5-haiku-20241022', '', 1, 1000, 0, 0, 0, 0, '', '');`);
  const tiers = usageReport(mem, { from: '2026-12-05', to: '2026-12-05' }, { pricer: pr, projectOf: () => null, accountName: () => null });
  const hk = Object.fromEntries(tiers.models.map(m => [m.model, m]));
  eq([hk['claude-haiku-5-5'].input, hk['claude-haiku-5-5 (>100k)'].input, hk['claude-haiku-5-5 (>100k)'].calls], [50000, 20000, 1], 'haiku 5.5 tiers are separate rows');
  eq(+tiers.totals.cost.toFixed(6), +(50000 * 0.1 / 1e6 + 40000 * 0.01 / 1e6 + 20000 * 0.5 / 1e6 + 90000 * 0.05 / 1e6).toFixed(6), 'haiku 5.5 tiers priced per call');
  eq(tiers.totals.unpricedTokens, 1000, 'an unpriced model counts tokens only');

  // PR state: nothing known until the lookup finishes, then cached.
  let runs = 0;
  const url = 'https://github.com/o/r/pull/5';
  const prs = createPrState({ run: async () => { runs++; return 'merged'; } });
  eq(prs.states([url, 'file:///etc/passwd']), { [url]: null, 'file:///etc/passwd': null }, 'pr state unknown at first, bad urls refused');
  await new Promise(r => setTimeout(r, 10));
  eq([prs.states([url])[url], runs], ['merged', 1], 'pr state cached');

  // Answering a numbered prompt: refused unless the hash matches, the choice is
  // listed and the session waits on you. Only invented sessions are involved.
  const PROMPT = ['Run this command?', '  rm -rf build/', '❯ 1. Yes', '  2. Yes, and don’t ask again', '  3. No'];
  const sent = [];
  let screen = { status: 'attention', lines: PROMPT };
  const aj = createJournal({ dir: null });
  const T0 = Date.now() - 120_000;
  await aj.record([{ name: 'acme-api', status: 'attention', cwd: join(d.home, 'projects', 'acme-api'), account: 'a', conversation: 'c1' }], T0);
  const OCC = aj.lastOf('acme-api').t;
  const answerCtx = {
    ...ctx,
    journal: aj,
    peek: async () => screen,
    pendingPrompt: async () => screen.lines.join('\n'),
    sendChoice: async (name, digit) => { sent.push([name, digit]); },
  };
  const answerHandle = createRoutes(answerCtx);
  const post = async (path, body) => {
    const handle = answerHandle;
    const req = (async function* () { yield JSON.stringify(body); })();
    req.method = 'POST';
    let status = 0, out = '';
    await handle(req, { writeHead: s => { status = s; }, end: b => { out = b; } }, new URL(path, 'http://x'));
    return { status, body: JSON.parse(out) };
  };
  const hash = promptHash(PROMPT.join('\n'), OCC);
  eq(parseOptions(PROMPT.join('\n')).map(o => o.n), [1, 2, 3], 'options are the numbered lines');
  eq(parseOptions('Steps:\n1. one\n2. two'), [], 'a numbered list without the cursor is not a dialog');
  eq(describePrompt(PROMPT.join('\n')).question, 'Run this command?\n  rm -rf build/', 'the question leaves out the options');
  eq(promptHash(PROMPT.join('\n').replace('❯ 1.', '  1.').replace('  2.', '❯ 2.'), OCC), hash, 'moving the cursor keeps the hash');
  const cards = (await caller(answerCtx)('/api/today')).body.needs;
  eq(cards.find(c => c.name === 'acme-api').promptHash, hash, 'the card carries the hash');
  eq(cards.find(c => c.name === 'acme-api').options.map(o => o.n), [1, 2, 3], 'the card carries the options');
  const ans = '/api/sessions/acme-api/answer';
  eq((await post(ans, { choice: 2, promptHash: '0123456789abcdef' })).status, 409, 'a stale hash is refused');
  eq((await post(ans, { choice: 4, promptHash: hash })).status, 400, 'a choice outside the options is refused');
  eq((await post(ans, { choice: '2', promptHash: hash })).status, 400, 'a non-number choice is refused');
  eq((await post(ans, { choice: 2 })).status, 400, 'a missing hash is refused');
  eq((await post('/api/sessions/nowhere/answer', { choice: 1, promptHash: hash })).status, 404, 'an unknown session is refused');
  screen = { status: 'idle', lines: PROMPT };
  eq((await post(ans, { choice: 1, promptHash: hash })).status, 409, 'a session not in attention is refused');
  screen = { status: 'attention', lines: ['Proceed?', 'Type a name:'] };
  eq((await post(ans, { choice: 1, promptHash: promptHash('Proceed?\nType a name:', OCC) })).status, 409, 'a prompt without numbers is refused');
  eq(sent, [], 'nothing was typed by any refusal');
  screen = { status: 'attention', lines: PROMPT };
  eq((await post(ans, { choice: 2, promptHash: hash })).body, { ok: true, choice: 2 }, 'a matching answer goes through');
  eq(sent, [['acme-api', '2']], 'exactly the chosen digit was typed');
  eq((await post(ans, { choice: 2, promptHash: hash })).status, 409, 'a second answer to the same prompt is refused');
  eq(sent.length, 1, 'the repeat typed nothing');
  ok(promptHash(PROMPT.join('\n'), OCC + 1) !== hash, 'a later occurrence of identical text hashes differently');
  ok(promptHash('Edit?\n  a\n❯ 1. Yes', OCC) !== promptHash('Edit?\n    a\n❯ 1. Yes', OCC), 'indentation changes the hash');
  eq(parseOptions('❯ 1. one\n  2. two\n─────\n? for shortcuts'), [], 'a list typed into the input box is not a dialog');
  eq(parseOptions('Pick one\n❯ 1. one\n  2. two\n? for shortcuts'), [], 'input-box chrome below the options is refused');
  eq(parseOptions(['Pick', ...Array.from({ length: 12 }, (_, i) => `${i ? '  ' : '❯ '}${i + 1}. opt${i + 1}`)].join('\n')).length, 9, 'only options 1-9');
  const aj2 = createJournal({ dir: null });
  eq((await caller({ ...answerCtx, journal: aj2 })('/api/today')).body.needs.find(c => c.name === 'acme-api')?.promptHash ?? null, null, 'no answer is offered before the journal has seen the wait');

  // Quota: status-line files matched to accounts by config dir; stale ones hidden.
  const qdir = join(d.root, 'quota-check');
  mkdirSync(qdir, { recursive: true });
  const nowMs = Date.now();
  const qfile = (name, dirOf, at, five = 40) => writeFileSync(join(qdir, name), JSON.stringify({
    config_dir: dirOf, written_at: at,
    rate_limits: { five_hour: { used_percentage: five, resets_at: Math.floor(nowMs / 1000) + 3600 }, seven_day: { used_percentage: 10.55, resets_at: Math.floor(nowMs / 1000) + 86400 } },
  }));
  qfile('a.json', d.accounts[0].configDir, nowMs - 60_000);
  qfile('b.json', d.accounts[1].configDir + '/', nowMs - 30 * 60_000);
  writeFileSync(join(qdir, 'junk.json'), '{not json');
  spawnSync('mkfifo', [join(qdir, 'pipe.json')]);
  const accts = d.accounts.map(a => ({ name: a.name, configDir: a.configDir }));
  const q = quotaByAccount(qdir, accts, { home: d.home, now: nowMs });
  eq(Object.keys(q), [d.accounts[0].name], 'only the fresh, valid file counts');
  eq([q[d.accounts[0].name].five.pct, q[d.accounts[0].name].week.pct], [40, 10.6], 'percentages are read');
  eq(quotaByAccount(null, accts, { home: d.home }), null, 'no folder, no quota');
  eq(quotaByAccount(join(qdir, 'missing'), accts, { home: d.home }), null, 'a missing folder, no quota');
  qfile('b.json', d.accounts[1].configDir + '/', nowMs);
  eq(Object.keys(quotaByAccount(qdir, accts, { home: d.home, now: nowMs })).length, 2, 'a trailing slash still matches');
  const viaApi = createRoutes({ ...ctx, loadConfig: async () => ({ roots: ['~/projects'], usage: { quotaDir: qdir } }) });
  ok((await viaApi.quota())?.[d.accounts[0].name], 'the routes read usage.quotaDir');

  console.log(`check-history: ${checks} checks passed`);
} finally {
  rmSync(d.root, { recursive: true, force: true });
}
