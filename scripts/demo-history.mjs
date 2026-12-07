#!/usr/bin/env node
// Invented history for the demo and scripts/check-history.mjs: writes about
// 40 made-up Claude Code transcripts in the real record shapes into a
// temporary config dir, then builds an index from them with the real
// history/index.py.
//
//   node scripts/demo-history.mjs [dir]   # build into dir (default: a new temp dir)
//
// Timestamps are relative to now, so the newest conversations are always
// today's and one is still running.

import { mkdirSync, mkdtempSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { INDEX_SCRIPT } from '../lib/history.mjs';

const ACCOUNTS = [
  { name: 'a', uuid: '0a0a0a0a-1111-4aaa-8aaa-00000000000a' },
  { name: 'b', uuid: '0b0b0b0b-2222-4bbb-8bbb-00000000000b' },
  { name: 'c', uuid: null }, // logged out
];
const MODELS = { big: 'claude-opus-4-1', mid: 'claude-sonnet-4-5', small: 'claude-haiku-4-5' };

// [project, git, live session name or null, topics]. The first topic of each
// project is its newest conversation; the live session holds it.
const PROJECTS = [
  ['acme-api', true, 'acme-api', [
    'Rate limiting for the public endpoints', 'Rate limiting: first design pass', 'Postgres connection pool tuning',
    'OpenAPI schema for the v2 routes', 'Flaky integration test in auth']],
  ['docs-site', true, 'docs-site', [
    'Publish the getting-started guide to staging', 'Search index for the docs', 'Broken links after the reorg',
    'Dark mode code blocks', 'Versioned docs sidebar']],
  ['toy-compiler', true, 'toy-compiler', [
    'Parser drops trailing commas', 'Constant folding pass', 'Better error spans in diagnostics',
    'Register allocation notes', 'Bytecode disassembler']],
  ['website', true, 'website', [
    'Tighten the hero copy', 'Image pipeline to AVIF', 'Pricing table layout', 'Remove the cookie banner',
    'Lighthouse score regressions']],
  ['infra', true, 'infra', [
    'Rotate the staging certs', 'Split the Terraform state', 'Backup restore drill', 'Alert noise from disk checks',
    'Reverse proxy config for previews']],
  ['mobile-app', true, 'mobile-app', [
    'Navigation rewrite', 'Push notification permissions', 'Offline cache for feeds', 'Crash on screen rotation',
    'Release build signing']],
  ['billing', true, 'billing', [
    'Reconcile last month', 'Proration rounding errors', 'Invoice PDF template', 'Webhook retries',
    'Tax rates table']],
  ['toolkit/icon-preview', true, null, ['Compare weights side by side', 'Subset the variable font']],
  ['notebooks', false, 'notebooks', [
    'Summarise the retention analysis', 'Cohort chart cleanup', 'CSV import of events', 'Funnel by plan',
    'Anomaly in weekly actives']],
];
// Folders of live sessions that have no history yet.
const EXTRA_FOLDERS = ['search-index', 'design-system', 'ci-migration', 'toolkit/swatch-tool'];

const FOLLOW_UPS = [
  'Run the tests and fix whatever fails.', 'Keep the change small; no new dependencies.',
  'Write down why in a comment, not what.', 'Check the edge case with an empty list.',
  'Update the README section for this.', 'Good. Commit it with a clear message.',
  'What does this cost at ten times the traffic?', 'Compare the two options before you pick one.',
];
const TOOLS = ['Read', 'Edit', 'Bash', 'Grep', 'Write', 'Glob'];

function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const git = (args, cwd) => spawnSync('git', args, {
  cwd, stdio: 'ignore',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
}).status === 0;

export function buildDemoHistory(root = realpathSync(mkdtempSync(join(tmpdir(), 'muxboard-demo-')))) {
  const rand = rng(42);
  const pick = a => a[Math.floor(rand() * a.length)];
  const between = (lo, hi) => Math.floor(lo + rand() * (hi - lo));
  const hex = n => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;

  const home = join(root, 'home');
  const claudeDir = join(root, 'claude');
  const historyDir = join(root, 'history');
  const configHome = join(root, 'config');
  const now = Date.now();

  // Folders: git repositories, one linked worktree, one plain folder.
  const projectPath = name => join(home, 'projects', name);
  for (const [name, isGit] of PROJECTS) {
    mkdirSync(projectPath(name), { recursive: true });
    if (isGit) git(['init', '-q', '-b', 'main'], projectPath(name));
  }
  for (const name of EXTRA_FOLDERS) {
    mkdirSync(projectPath(name), { recursive: true });
    git(['init', '-q', '-b', 'main'], projectPath(name));
  }
  const linked = join(home, 'worktrees', 'acme-api-auth-flake');
  mkdirSync(join(home, 'worktrees'), { recursive: true });
  const acme = projectPath('acme-api');
  const linkedOk = git(['-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], acme)
    && git(['worktree', 'add', '-q', '-b', 'auth-flake', linked], acme);

  for (const a of ACCOUNTS) {
    mkdirSync(join(root, 'accounts', a.name), { recursive: true });
    writeFileSync(join(root, 'accounts', a.name, '.claude.json'),
      JSON.stringify(a.uuid ? { oauthAccount: { accountUuid: a.uuid } } : {}));
  }
  const uuidOf = name => ACCOUNTS.find(a => a.name === name).uuid;

  const expected = {};
  const running = {};
  const ids = {};

  function write(path, records) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  }

  // One conversation. Records carry offsets from its start; `endAgoMin` places
  // its last record that many minutes before now.
  function conversation(spec) {
    const { project, topic, account, endAgoMin, turns, cwd = projectPath(project) } = spec;
    const sid = uuid();
    const recs = [];
    const subs = [];
    let t = 0;
    let context = between(14000, 22000);
    const exp = { project, tokens: 0, subagentTokens: 0, calls: 0, accounts: [account], subagents: 0, tools: 0 };
    const at = []; // [offset, tokens] per API call, for the day sums
    const base = { isSidechain: false, cwd, sessionId: sid, version: '2.1.219', gitBranch: spec.branch || 'main' };
    let acct = uuidOf(account);
    const owner = u => recs.push({ t, r: { type: 'session-owner', accountUuid: u, sessionId: sid } });

    owner(acct);
    if (spec.derivedFrom) {
      recs.push({ t, r: { type: 'derived-from', v: 1, sessionId: sid, sessions: [{ type: 'claude_code_session', id: spec.derivedFrom, via: 'clear' }] } });
    }
    if (spec.muxName) recs.push({ t, r: { type: 'custom-title', customTitle: `workshop:${spec.muxName}`, sessionId: sid } });

    for (let turn = 0; turn < turns; turn++) {
      if (spec.switchTo && turn === Math.floor(turns / 2)) {
        acct = uuidOf(spec.switchTo);
        exp.accounts.push(spec.switchTo);
        owner(acct);
      }
      if (spec.compactAt === turn) {
        recs.push({ t, r: { type: 'system', subtype: 'compact_boundary', timestamp: null, compactMetadata: { trigger: 'auto', preTokens: context } } });
        context = between(9000, 14000);
      }
      const ask = turn === 0 ? `${topic}. Look at how it works today and propose the smallest fix.` : pick(FOLLOW_UPS);
      recs.push({ t, r: { ...base, type: 'user', uuid: uuid(), promptId: uuid(), origin: { kind: 'human' }, message: { role: 'user', content: ask } } });
      t += between(4, 20) * 1000;
      const requests = between(1, 4);
      for (let q = 0; q < requests; q++) {
        const rid = `req_${hex(20)}`;
        const model = spec.model;
        const big = model === MODELS.big;
        const cw = between(400, 3000);
        const usage = {
          input_tokens: between(2, 60), output_tokens: between(120, 1600), cache_read_input_tokens: context,
          cache_creation_input_tokens: cw,
          cache_creation: { ephemeral_5m_input_tokens: big ? 0 : cw, ephemeral_1h_input_tokens: big ? cw : 0 },
          service_tier: 'standard',
        };
        context += cw;
        const tokens = usage.input_tokens + usage.output_tokens + usage.cache_read_input_tokens + cw;
        exp.tokens += tokens;
        exp.calls++;
        const last = q === requests - 1;
        const text = last
          ? `${topic}: ${pick(['done', 'finished', 'in place'])}. ${pick(['Tests pass', 'The build is clean', 'Nothing else is pending'])}; ${pick(['the change is in one file', 'two files changed', 'the diff is small'])}.`
          : `Looking at ${topic.toLowerCase()} first: ${pick(['reading the current code', 'checking the call sites', 'finding where it is configured'])}.`;
        // One request, written as one record per content block, each repeating its usage.
        const blocks = [{ type: 'text', text }];
        if (!last) for (let k = between(1, 3); k > 0; k--) blocks.push({ type: 'tool_use', id: `toolu_${hex(12)}`, name: pick(TOOLS), input: {} });
        if (spec.subagents && q === 0 && turn < spec.subagents) blocks.push({ type: 'tool_use', id: `toolu_${hex(12)}`, name: 'Agent', input: {} });
        exp.tools += blocks.length - 1;
        for (const b of blocks) {
          recs.push({ t, r: { ...base, type: 'assistant', uuid: uuid(), requestId: rid, message: { model, id: `msg_${rid.slice(4)}`, role: 'assistant', content: [b], usage } } });
          t += 400;
        }
        at.push([t - 400, tokens]);
        if (blocks.some(b => b.name === 'Agent')) subs.push({ at: t, turn });
        t += between(15, 70) * 1000;
      }
    }
    if (spec.pr) {
      recs.push({ t, r: { type: 'pr-link', sessionId: sid, prNumber: spec.pr, prUrl: `https://git.example.com/example/${project}/pull/${spec.pr}`, prRepository: `example/${project}`, timestamp: null } });
    }
    recs.push({ t, r: { type: 'ai-title', aiTitle: topic, sessionId: sid } });

    const start = now - endAgoMin * 60_000 - t;
    const iso = off => new Date(start + off).toISOString();
    const dir = join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    write(join(dir, `${sid}.jsonl`), recs.map(({ t: off, r }) => ('timestamp' in r || r.type === 'user' || r.type === 'assistant' ? { ...r, timestamp: iso(off) } : r)));

    // Subagents: their own transcripts, run in agent worktrees that are gone.
    for (const s of subs) {
      const aid = `a${hex(16)}`;
      const type = pick(['Explore', 'reviewer', 'implementer']);
      const desc = `${pick(['Survey', 'Review', 'Map'])} ${topic.toLowerCase()}`;
      const scwd = `${projectPath(project)}/.claude/worktrees/agent-${aid.slice(1, 9)}`;
      const sbase = { isSidechain: true, cwd: scwd, sessionId: sid, agentId: aid, version: '2.1.219', gitBranch: 'main' };
      let st = s.at;
      const srecs = [{ ...sbase, type: 'user', uuid: uuid(), timestamp: iso(st), message: { role: 'user', content: `${desc}. Report what you find in a short list.` } }];
      for (let q = 0; q < 2; q++) {
        st += between(5, 30) * 1000;
        const usage = { input_tokens: between(2, 30), output_tokens: between(80, 900), cache_read_input_tokens: between(6000, 12000), cache_creation_input_tokens: 600, cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 0 } };
        const tok = usage.input_tokens + usage.output_tokens + usage.cache_read_input_tokens + 600;
        exp.tokens += tok;
        exp.subagentTokens += tok;
        exp.calls++;
        at.push([st, tok]);
        const rid = `req_${hex(20)}`;
        const text = q ? `Findings on ${topic.toLowerCase()}: three call sites, one test gap.` : 'Reading the module first.';
        srecs.push({ ...sbase, type: 'assistant', uuid: uuid(), timestamp: iso(st), requestId: rid, message: { model: MODELS.small, id: `msg_${rid.slice(4)}`, role: 'assistant', content: [{ type: 'text', text }], usage } });
      }
      const spath = join(dir, sid, 'subagents', `agent-${aid}.jsonl`);
      write(spath, srecs);
      writeFileSync(spath.slice(0, -6) + '.meta.json', JSON.stringify({ agentType: type, description: desc }));
      exp.subagents++;
    }
    exp.end = start + t;
    exp.callsAt = at.map(([off, tok]) => [start + off, tok]);
    expected[sid] = exp;
    return sid;
  }

  PROJECTS.forEach(([project, , live, topics], p) => {
    const account = project === 'toy-compiler' || project === 'website' ? 'a' : 'b';
    // Oldest first, so a chain can point back at an earlier conversation.
    for (let i = topics.length - 1; i >= 0; i--) {
      const spec = {
        project, topic: topics[i], account,
        model: i % 3 === 2 ? MODELS.mid : MODELS.big,
        turns: between(2, 7),
        // Newest: today (acme-api's is still running); the rest spread over three weeks.
        endAgoMin: i === 0 ? (project === 'acme-api' ? 1 : 20 + p * 47) : i * 3 * 1440 + p * 211,
        subagents: i % 2 === 0 ? between(1, 3) : 0,
      };
      if (i === 0 && live) spec.muxName = live;
      if (project === 'acme-api' && i === 0) spec.derivedFrom = ids['acme-api/1'];
      if (project === 'acme-api' && i === 2) spec.cwd = `${acme}/.claude/worktrees/pool-tuning`;
      if (project === 'acme-api' && i === 4 && linkedOk) { spec.cwd = linked; spec.branch = 'auth-flake'; }
      if (project === 'billing' && i === 1) spec.switchTo = 'a';
      if (project === 'docs-site' && i === 1) { spec.turns = 12; spec.compactAt = 7; }
      if (i === 3 || (project === 'acme-api' && i === 0)) spec.pr = 40 + p * 3 + i;
      const sid = conversation(spec);
      ids[`${project}/${i}`] = sid;
      if (i === 0 && live) running[live] = sid;
    }
  });

  // A conversation in an agent scratch folder outside every configured root:
  // search and history list it, the project lists do not.
  const scratch = join(home, '.cache', 'agent-scratch', 'probe-1');
  mkdirSync(scratch, { recursive: true });
  const scratchId = conversation({
    project: 'probe-1', cwd: scratch, topic: 'Probe how the font loader fails', account: 'a',
    model: MODELS.big, turns: 3, endAgoMin: 35, subagents: 0,
  });
  expected[scratchId].key = '~/.cache/agent-scratch/probe-1';

  mkdirSync(join(configHome, 'muxboard'), { recursive: true });
  writeFileSync(join(configHome, 'muxboard', 'config.json'), JSON.stringify({ roots: [join(home, 'projects')] }));
  const historyEnv = { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, MUXBOARD_HISTORY_DIR: historyDir, XDG_CONFIG_HOME: configHome };
  const r = spawnSync('python3', [INDEX_SCRIPT, 'update'], { env: historyEnv, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`index.py update failed: ${(r.stderr || r.error?.message || '').trim()}`);

  return {
    root, home, claudeDir, historyDir, historyEnv, linkedWorktree: linkedOk ? linked : null,
    accounts: ACCOUNTS.map(a => ({ name: a.name, uuid: a.uuid, configDir: join(root, 'accounts', a.name) })),
    running, ids, expected, scratch: { id: scratchId, cwd: scratch },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const d = buildDemoHistory(process.argv[2] ? realpathSync(process.argv[2]) : undefined);
  console.log(JSON.stringify({ root: d.root, historyDir: d.historyDir, claudeDir: d.claudeDir, conversations: Object.keys(d.expected).length }, null, 1));
}
