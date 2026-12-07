#!/usr/bin/env node
// Serve the real UI backed by invented sessions. Useful for working on the
// frontend with nothing running, and for capturing screenshots without
// putting anyone's actual projects on display.
//
//   node scripts/demo.mjs        # http://127.0.0.1:8801
//
// Every action is a no-op that just reports success, except that switching,
// adding and labelling accounts, pinning projects, the fake login flow and
// reopening a session update the invented state. The history and project API is the real
// lib/routes.mjs over an index built from invented transcripts
// (scripts/demo-history.mjs) in a temporary folder removed on exit.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, extname, basename } from 'node:path';
import { createRoutes } from '../lib/routes.mjs';
import { buildDemoHistory } from './demo-history.mjs';

const PORT = Number(process.env.DEMO_PORT || 8801);
const PUBLIC_DIR = resolve(new URL('../public/', import.meta.url).pathname);

const SESSIONS = [
  {
    name: 'acme-api',
    repo: '~/projects/acme-api',
    status: 'working',
    ageMinutes: 34,
    remoteControl: true,
    attached: false,
    version: '2.1.219',
    peek: [
      '❯ add rate limiting to the public endpoints',
      '',
      '● Token bucket per API key, refilled on a timer. Starting with the',
      '  middleware, then wiring it into the public router.',
      '',
      '● Read(src/middleware/mod.rs)',
      '  └ Read 84 lines',
      '',
      '● Write(src/middleware/rate_limit.rs)',
      '  └ Wrote 96 lines',
      '',
      '● Bash(cargo test -p acme-api)',
      '  └ running 42 tests …',
      '',
      '✻ Brewing… (esc to interrupt)',
    ],
  },
  {
    name: 'docs-site',
    repo: '~/projects/docs-site',
    status: 'attention',
    ageMinutes: 8,
    remoteControl: true,
    attached: false,
    version: '2.1.219',
    peek: [
      '❯ publish the new getting-started guide to staging',
      '',
      '● The guide builds clean. Deploying to the staging bucket now.',
      '',
      '● Bash(./scripts/deploy.sh --env staging)',
      '  └ This overwrites everything currently in staging.',
      ...Array.from({ length: 12 }, (_, i) => `  │ step ${i + 1}: sync bucket shard ${i + 1}`),
      '',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. Yes, and don’t ask again for deploy.sh',
      '  3. No, tell Claude what to do differently',
    ],
  },
  {
    name: 'toy-compiler',
    repo: '~/projects/toy-compiler',
    status: 'idle',
    ageMinutes: 190,
    remoteControl: true,
    attached: true,
    version: '2.1.219',
    peek: [
      '❯ why does the parser drop trailing commas?',
      '',
      '● parse_list() consumes the comma, then checks for the closing brace',
      '  and breaks — so the element parsed just before it is never pushed.',
      '',
      '● Read(src/parser.rs)',
      '  └ Read 210 lines',
      '',
      '● Edit(src/parser.rs)',
      '  └ Push the pending element before breaking out of the loop.',
      '',
      '● Fixed. Added a regression test for `[1, 2, 3,]` covering both the',
      '  array and object cases.',
      '',
      '✻ Cooked for 8s',
    ],
  },
];

// A fuller board, so the list has to earn its keep.
const MORE = [
  ['website', 'idle', 412, ['❯ tighten the hero copy', '', '● Done — three variants in copy/hero.md.', '', '✻ Cooked for 12s']],
  ['infra', 'working', 3, ['❯ rotate the staging certs', '', '● Bash(./scripts/certs.sh --env staging)', '  └ requesting …', '', '✻ Brewing… (esc to interrupt)']],
  ['mobile-app', 'attention', 27, ['● Edit(app/src/main/Nav.kt)', '', 'Do you want to make this edit?', '❯ 1. Yes', '  2. Yes, allow all edits this session', '  3. No']],
  ['billing', 'idle', 95, ['❯ reconcile last month', '', '● 14 invoices matched, 2 flagged for review — see reconcile.md.']],
  ['search-index', 'working', 61, ['● Bash(cargo bench)', '  └ running 8 benches …', '', '✻ Simmering… (esc to interrupt)']],
  ['design-system', 'idle', 840, ['● Tokens exported. Nothing else pending.']],
  ['ci-migration', 'working', 12, ['● Read(.github/workflows/ci.yml)', '  └ Read 122 lines', '', '✻ Thinking… (esc to interrupt)']],
  ['notebooks', 'idle', 1500, ['❯ summarise the retention analysis', '', '● Weekly retention is flat at 41%; the D30 dip is a tracking bug.']],
  ['toy-compiler-2', 'attention', 5, ['Plan mode is on. Approve the plan?', '❯ 1. Yes, clear context and go', '  2. Yes, keep context', '  3. No, keep planning']],
];
for (const [name, status, ageMinutes, peek] of MORE) {
  SESSIONS.push({ name, repo: `~/projects/${name}`, status, ageMinutes, remoteControl: true, attached: false, version: '2.1.219', peek });
}
// A second session in the same project.
SESSIONS.find(s => s.name === 'toy-compiler-2').repo = '~/projects/toy-compiler';

// Three accounts: new sessions start in "b", one idle session still runs in
// "a", so its badge stands out and its detail view offers a reopen, and "c"
// is not logged in, so the accounts tab offers a login.
let activeAccount = 'b';
for (const s of SESSIONS) s.account = s.name === 'toy-compiler' ? 'a' : 'b';
const ACCOUNTS = [
  { name: 'a', loggedIn: true, email: 'sam@example.com', plan: 'pro', expires: Date.now() + 4 * 86_400_000 },
  { name: 'b', loggedIn: true, email: 'sam@example.org', plan: 'max', expires: Date.now() + 26 * 86_400_000 },
  { name: 'c', loggedIn: false, email: null, plan: null },
];

const FOLDERS = ['acme-api', 'docs-site', 'infra', 'toy-compiler', 'website']
  .map(name => ({
    name,
    path: `/home/you/projects/${name}`,
    root: '~/projects',
    running: SESSIONS.filter(s => s.name === name).length,
  }));

const CONFIG = {
  roots: ['~/projects'],
  shortcuts: [
    { label: '/clear', send: '/clear' },
    { label: '/compact', send: '/compact' },
    { label: '↵ enter', key: 'enter' },
    { label: 'esc', key: 'escape' },
  ],
  rolloverCommand: '/restore',
  // minTokens is low so some invented conversations count as large contexts.
  warmHandoff: { enabled: true, idleMinutes: 50, minTokens: 30000, command: '/handoff' },
  accounts: {
    freshAbove: 100000,
    list: ['claude-account', 'names'],
    use: ['claude-account', 'use', '{name}'],
    dir: ['claude-account', 'dir', '{name}'],
    add: ['claude-account', 'add', '{name}'],
    labels: { a: 'personal', b: 'work' },
  },
  projects: { pinned: ['~/projects/acme-api', '~/projects/docs-site'] },
};

// Invented machine load that drifts a little on every poll.
let tick = 0;
function box(now) {
  tick++;
  const wob = (base, amp) => +(base + Math.sin(tick / 3) * amp + Math.random() * amp / 2).toFixed(1);
  const used = wob(39.2, 1.2);
  return {
    mem: { availableGB: wob(21, 1), totalGB: 62, swapUsedGB: 0.5, swapTotalGB: 8 },
    slice: { usedGB: used, cacheGB: 6.4, highGB: 52, maxGB: 56, swapGB: 0.5 },
    psi: { some10: wob(3, 1), full10: wob(0.8, 0.4) },
    disk: { freeGB: 140, totalGB: 450 },
    jobs: [
      { id: 'j1', session: 'acme-api', cmd: 'cargo build --release', memGB: wob(3.2, 0.4), peakGB: 3.9, capGB: 12, estimateGB: 4, startedAt: now - 4 * 60_000 },
      { id: 'j2', session: 'docs-site', cmd: 'pnpm build', memGB: wob(1.4, 0.2), peakGB: 1.8, capGB: 6, estimateGB: 2, startedAt: now - 90_000 },
    ],
    waiting: [
      { id: 'j3', session: 'toy-compiler', cmd: 'gradle assembleRelease', needGB: 10, since: now - 3 * 60_000, reason: 'needs 10G, 8.1G available' },
    ],
    sessions: {
      'acme-api': { memGB: wob(6.8, 0.5), peakGB: 7.4 },
      'docs-site': { memGB: wob(2.3, 0.3), peakGB: 2.6 },
      'toy-compiler': { memGB: 0.6, peakGB: 0.9 },
    },
  };
}

function state() {
  const now = Date.now();
  return {
    box: box(now),
    host: 'workshop',
    now,
    tmuxRunning: true,
    sessions: SESSIONS.map(s => ({
      name: s.name,
      cwd: s.repo,
      repo: s.repo,
      createdAt: now - s.ageMinutes * 60_000,
      attached: s.attached,
      remoteControl: s.remoteControl,
      pid: 1000,
      version: s.version,
      stale: s.version !== '2.1.219',
      status: s.status,
      peek: s.peek,
      // One idle session shows a handoff that already went out.
      handoff: { enabled: s.name !== 'notebooks', sentAt: s.name === 'toy-compiler' ? now - 12 * 60_000 : null },
      account: s.account,
    })),
    folders: FOLDERS,
    restore: null,
    config: CONFIG,
    accounts: { active: activeAccount, available: true, switchable: true, names: ACCOUNTS.map(a => a.name) },
    claude: { version: '2.1.219', updating: false, lastUpdate: null, pending: [] },
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

const history = buildDemoHistory();
const cleanup = () => { rmSync(history.root, { recursive: true, force: true }); process.exit(0); };
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

// An invented status journal: each session's states back to when it started
// (or midnight), ending in its current status, plus a few sessions that have
// ended. The newest state of every live session matches the board.
function demoJournal() {
  const now = Date.now();
  const midnight = new Date().setHours(0, 0, 0, 0);
  let seed = 7;
  const rnd = (lo, hi) => { seed = (seed * 48271) % 2147483647; return lo + (seed % (hi - lo + 1)); };
  const out = [];
  const cwdOf = repo => join(history.home, repo.slice(2));
  const code = { working: 'w', attention: 'n', idle: 'i' };
  for (const s of SESSIONS) {
    const start = Math.max(midnight + 60_000, now - s.ageMinutes * 60_000);
    const final = code[s.status];
    // Walk back from now so the last state matches.
    const states = [];
    let t = now, st = final;
    while (t > start) {
      const len = rnd(4, st === 'w' ? 55 : 35) * 60_000;
      states.unshift({ t: Math.max(start, t - len), s: st });
      t -= len;
      st = st === 'w' ? (rnd(0, 4) === 0 ? 'n' : 'i') : 'w';
    }
    for (const e of states) out.push({ t: e.t, n: s.name, s: e.s, c: cwdOf(s.repo), v: history.running[s.name] ?? null, a: s.account });
  }
  // A conversation chain only the journal knows: the infra session moved on
  // from an earlier conversation without a derived-from record.
  const first = out.filter(e => e.n === 'infra').reduce((m, e) => Math.min(m, e.t), now);
  const infra = SESSIONS.find(x => x.name === 'infra');
  if (history.ids['infra/1'] && infra) {
    out.push({ t: first - 50 * 60_000, n: 'infra', s: 'w', c: cwdOf(infra.repo), v: history.ids['infra/1'], a: infra.account });
    out.push({ t: first - 40 * 60_000, n: 'infra', s: 'i', c: cwdOf(infra.repo), v: history.ids['infra/1'], a: infra.account });
  }
  // Sessions that have ended: [name, project, hours ago started, hours ago ended].
  for (const [name, repo, from, to] of [['acme-api-pool', 'acme-api', 7.5, 5.2], ['infra-2', 'infra', 5, 3.1], ['docs-site-old', 'docs-site', 9, 6.4], ['website-2', 'website', 3.6, 2.4]]) {
    const a = Math.max(midnight + 60_000, now - from * 3_600_000), b = now - to * 3_600_000;
    if (b <= a) continue;
    let t = a, st = 'w';
    while (t < b) {
      out.push({ t, n: name, s: st, c: cwdOf(`~/projects/${repo}`), v: null, a: 'b' });
      t += rnd(8, 40) * 60_000;
      st = st === 'w' ? 'i' : 'w';
    }
    out.push({ t: b, n: name, s: 'e', c: cwdOf(`~/projects/${repo}`), v: null, a: 'b' });
  }
  out.sort((x, y) => x.t - y.t);
  writeFileSync(join(history.root, 'journal.jsonl'), out.map(e => JSON.stringify(e)).join('\n') + '\n');
}
demoJournal();

// Invented plan quota in the status-line file shape lib/quota.mjs reads,
// rewritten every minute so the readings never go stale.
const QUOTA_DIR = join(history.root, 'quota');
CONFIG.usage = { quotaDir: QUOTA_DIR };
function writeQuota() {
  mkdirSync(QUOTA_DIR, { recursive: true });
  const readings = { a: [88, 41], b: [23, 62] };
  const now = Date.now();
  for (const a of history.accounts) {
    const r = readings[a.name];
    if (!r) continue;
    writeFileSync(join(QUOTA_DIR, `${a.name}.json`), JSON.stringify({
      config_dir: a.configDir, written_at: now,
      rate_limits: {
        five_hour: { used_percentage: r[0], resets_at: Math.floor((now + 95 * 60_000) / 1000) },
        seven_day: { used_percentage: r[1], resets_at: Math.floor((now + 3 * 86_400_000) / 1000) },
      },
    }));
  }
}
writeQuota();
setInterval(writeQuota, 60_000).unref();

const historyRoutes = createRoutes({
  home: history.home,
  stateDir: history.root,
  pendingPrompt: async name => (SESSIONS.find(x => x.name === name)?.peek ?? []).join('\n'),
  // Answering only moves the invented session on; nothing is typed anywhere.
  sendChoice: async (name, digit) => {
    const s = SESSIONS.find(x => x.name === name);
    if (!s) return;
    s.status = 'working';
    s.peek = [...s.peek.filter(l => !/^\s*(?:❯\s*)?\d+\.\s/.test(l)), '', `● Option ${digit} chosen — continuing.`, '', '✻ Working… (esc to interrupt)'];
  },
  historyDir: history.historyDir,
  historyEnv: history.historyEnv,
  loadConfig: async () => CONFIG,
  listSessions: async () => {
    const now = Date.now();
    return {
      tmuxRunning: true,
      sessions: SESSIONS.map(s => ({
        name: s.name, cwd: join(history.home, s.repo.slice(2)), repo: s.repo, createdAt: now - s.ageMinutes * 60_000,
        attached: s.attached, remoteControl: s.remoteControl, pid: 1000, version: s.version, account: s.account,
      })),
    };
  },
  peek: async name => {
    const s = SESSIONS.find(x => x.name === name);
    return { status: s?.status ?? 'idle', lines: s?.peek ?? [] };
  },
  conversationOf: s => history.running[s.name] ?? null,
  accountHomes: async () => history.accounts.map(a => ({ name: a.name, configDir: a.configDir })),
  newSessionName: async dir => {
    const base = basename(String(dir)).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40) || 'session';
    const taken = new Set(SESSIONS.map(s => s.name));
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  },
});

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const { pathname } = url;

  if (pathname === '/api/state') return send(res, 200, { ...state(), quota: await historyRoutes.quota() });
  if (pathname === '/api/config' && req.method === 'PUT') {
    const body = await readJson(req);
    const labels = body.accounts?.labels || {};
    CONFIG.accounts.labels = Object.fromEntries(Object.entries(labels)
      .map(([k, v]) => [k, String(v).trim().slice(0, 32)]).filter(([, v]) => v));
    if (Array.isArray(body.projects?.pinned)) {
      CONFIG.projects.pinned = [...new Set(body.projects.pinned.filter(k => typeof k === 'string' && k.length <= 400))].slice(0, 20);
    }
    return send(res, 200, CONFIG);
  }
  if (pathname === '/api/sessions' && req.method === 'POST') {
    const b = await readJson(req);
    return send(res, 201, { name: String(b.name || 'session'), restore: b.restore === true });
  }
  if (pathname === '/api/config') return send(res, 200, CONFIG);
  if (pathname === '/api/accounts' && req.method === 'POST') {
    const { name } = await readJson(req);
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) return send(res, 400, { error: 'invalid account name' });
    if (!ACCOUNTS.some(a => a.name === name)) ACCOUNTS.push({ name, loggedIn: false, email: null, plan: null });
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/accounts') {
    return send(res, 200, {
      active: activeAccount, canUse: true, canAdd: true,
      accounts: ACCOUNTS.map(a => ({ ...a, label: Object.hasOwn(CONFIG.accounts.labels, a.name) ? CONFIG.accounts.labels[a.name] : null, active: a.name === activeAccount, canLogin: true })),
    });
  }
  if (pathname === '/api/accounts/active' && req.method === 'POST') {
    const { name } = await readJson(req);
    if (ACCOUNTS.some(a => a.name === name)) activeAccount = name;
    return send(res, 200, { active: activeAccount });
  }
  // Fake login: any code with a "#" in it signs the account in.
  const login = pathname.match(/^\/api\/accounts\/([^/]+)\/login(\/code)?$/);
  if (login) {
    const acct = ACCOUNTS.find(a => a.name === decodeURIComponent(login[1]));
    if (!acct) return send(res, 404, { error: 'no such account' });
    if (req.method === 'POST' && !login[2]) {
      return send(res, 200, { url: `https://claude.ai/oauth/authorize?code=true&client_id=demo-client&response_type=code&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&state=demo-${acct.name}` });
    }
    if (req.method === 'POST') {
      const { code } = await readJson(req);
      if (!String(code).includes('#')) return send(res, 200, { loggedIn: false, email: null, error: 'OAuth error: invalid code' });
      Object.assign(acct, { loggedIn: true, email: `${acct.name}@example.net`, plan: 'pro' });
      return send(res, 200, { loggedIn: true, email: acct.email });
    }
    return send(res, 200, { ok: true });
  }
  const reopen = pathname.match(/^\/api\/sessions\/([^/]+)\/reopen$/);
  if (reopen && req.method === 'POST') {
    const { account } = await readJson(req);
    if (account !== activeAccount) return send(res, 409, { error: `new sessions now start in ${activeAccount} — check and try again` });
    const s = SESSIONS.find(x => x.name === decodeURIComponent(reopen[1]));
    if (s) s.account = activeAccount;
    return send(res, 200, { name: s?.name, account: activeAccount, path: 'continue', tokens: 42000, sent: false });
  }
  // The conversation a session runs, which the move sheet offers to resume.
  const convOf = pathname.match(/^\/api\/sessions\/([^/]+)\/conversation$/);
  if (convOf && req.method === 'GET') {
    return send(res, 200, { conversation: history.running[decodeURIComponent(convOf[1])] ?? null });
  }
  // Restart, which the list's drag between account groups also uses: another
  // account carries the conversation over as asked (resume, restore or new).
  const restart = pathname.match(/^\/api\/sessions\/([^/]+)\/restart$/);
  if (restart && req.method === 'POST') {
    const { account, carry } = await readJson(req);
    const s = SESSIONS.find(x => x.name === decodeURIComponent(restart[1]));
    if (!s) return send(res, 404, { error: 'no such session' });
    if (s.status !== 'idle' && s.status !== 'background') return send(res, 409, { error: `session is ${s.status} — restart it when it is idle` });
    const moved = !!account && account !== s.account;
    if (moved) s.account = account;
    s.status = 'idle';
    s.ageMinutes = 0;
    return send(res, 200, { name: s.name, account: s.account, resumed: !moved || carry === 'resume', restored: moved && carry === 'restore', uuid: moved ? '3f2a9c1e-demo' : null });
  }
  if (await historyRoutes(req, res, url)) return;
  if (pathname.startsWith('/api/')) return send(res, 200, { ok: true, demo: true });

  const full = resolve(join(PUBLIC_DIR, pathname === '/' ? '/index.html' : pathname));
  if (!full.startsWith(PUBLIC_DIR)) return notFound(res);
  try {
    if (!(await stat(full)).isFile()) return notFound(res);
    res.writeHead(200, { 'Content-Type': MIME[extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(await readFile(full));
  } catch {
    notFound(res);
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`muxboard demo on http://127.0.0.1:${PORT} (invented sessions, nothing real)`);
});

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function notFound(res) { res.writeHead(404); res.end('not found'); }
async function readJson(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  try { return JSON.parse(data || '{}'); } catch { return {}; }
}
