// The conversation reader (#/c/<id>?at=<seq>&agent=<agentId>): header facts,
// context by call, the subagent tree, earlier and continued links and the
// text from index chunks, 40 at a time. A subagent has its own chunks, so a
// hit in one is opened with agent=<id>, which names the file to read.

import { acctLabel } from './accounts.mjs';
import { api } from './api.mjs';
import { contextChart } from './charts.mjs';
import { openResume } from './newsession.mjs';
import { conf } from './state.mjs';
import { $, esc, fmtDur, fmtTokens } from './util.mjs';

const pageEl = $('#readerPage');
const PAGE = 40;
const LABELS = { owner: 'You', claude: 'Claude', brief: 'Brief', agent: 'Subagent' };

let cur = null; // { key, at, data, chunks: Map, next, from, error, busy }
let seq = 0;

const link = id => `#/c/${encodeURIComponent(id)}`;
const when = ms => ms ? new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

export function openReader(route) {
  const key = route.agent || route.id;
  if (cur?.key === key && cur.data) {
    cur.at = route.at;
    if (route.at === null || cur.chunks.has(route.at)) { render(); focusHit(); return; }
  }
  const n = ++seq;
  cur = { key, at: route.at, data: null, chunks: new Map(), next: null, total: 0, error: null, busy: false };
  render();
  const mine = cur;
  api(`/api/conversations/${encodeURIComponent(key)}`, { timeout: 15000 }).then(async data => {
    if (n !== seq) return;
    mine.data = data;
    await fetchChunks(mine, mine.at ? Math.max(0, mine.at - 10) : 0, PAGE);
    if (n !== seq) return;
    render();
    focusHit();
  }).catch(e => {
    if (n !== seq) return;
    mine.error = e.message;
    render();
  });
}

async function fetchChunks(r, from, n, forward = true) {
  const d = await api(`/api/conversations/${encodeURIComponent(r.key)}/chunks?from=${from}&n=${n}`, { timeout: 15000 });
  for (const c of d.chunks) r.chunks.set(c.seq, c);
  if (forward) r.next = d.next;
  r.total = d.total;
}

function focusHit() {
  if (cur?.at === null || cur?.at === undefined) return;
  const el = pageEl.querySelector('.rd-chunk.is-hit');
  if (el) el.scrollIntoView({ block: 'center' });
}

// ------------------------------------------------------------------ pieces

function header(c) {
  const sub = !!c.parent;
  const acct = (c.accounts || []).map(a => `<span class="badge acct">${esc(acctLabel(a))}</span>`).join('');
  const crumb = [
    c.project ? `<a href="#/p/${esc(encodeURIComponent(c.project.key))}">${esc(c.project.name)}</a>` : '',
    `<a href="#/history">history</a>`,
  ].filter(Boolean).join(' › ');
  const state_ = c.live && !sub ? `<span class="rd-pill live">Live · ${esc(c.live)}</span>` : `<span class="rd-pill">Ended ${esc(when(c.end))}</span>`;
  const prs = (c.prs || []).filter(p => p?.n).map(p => /^https:\/\//.test(p.url || '')
    ? `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">#${esc(p.n)}</a>` : `#${esc(p.n)}`).join(', ');
  const facts = [
    ['Duration', fmtDur(c.duration)],
    ['Turns', String(c.turns)],
    ['Tokens', `<span title="${esc((c.tokens || 0).toLocaleString())} tokens">${esc(fmtTokens(c.tokens))}</span>`],
    ['Model', c.model ? esc(c.model.replace(/^claude-/, '')) : ''],
    ['Branch', c.branch ? `<span class="rd-mono">${esc(c.branch)}</span>` : ''],
    ['PR', prs],
    ['Worktree', c.worktree ? `<span class="rd-mono">${esc(c.worktree.split('/').at(-1))}</span>` : ''],
  ].filter(f => f[1]).map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
  return `<header class="rd-head">
    <p class="rd-crumb">${crumb}</p>
    <h2 class="rd-title">${esc(c.title || 'Untitled conversation')}</h2>
    <p class="rd-status">${state_}${acct}<span class="rd-kind">${sub ? `subagent${c.agentType ? ` · ${esc(c.agentType)}` : ''}` : 'main conversation'}</span></p>
    ${sub ? `<p class="rd-up">Part of <a href="${link(c.parent)}">its conversation</a></p>` : ''}
    <dl class="rd-facts">${facts}</dl>
  </header>`;
}

function actions(c) {
  if (c.parent) return '';
  if (c.live) {
    return `<div class="rd-acts"><a class="btn pri" href="#/live/${esc(encodeURIComponent(c.live))}">Open live</a></div>`;
  }
  const dir = c.worktree || c.project?.key;
  if (!dir || c.missing) {
    return `<p class="set-hint">${c.missing ? 'The transcript is no longer on disk, so this conversation cannot be resumed.' : 'The folder of this conversation is unknown, so it cannot be resumed.'}</p>`;
  }
  const ctx = c.context?.length ? c.context.at(-1)[1] : 0;
  const large = ctx >= (conf().warmHandoff?.minTokens ?? 200000);
  return `<div class="rd-acts">
    <button type="button" class="btn pri" data-resume="resume">Resume</button>
    ${large ? '<button type="button" class="btn" data-resume="restore">Fresh + restore</button>' : ''}
  </div>
  ${large ? `<p class="set-hint">Its context holds ${esc(fmtTokens(ctx))} tokens. Resuming reads all of it at full price once.</p>` : ''}`;
}

function contextCard(c) {
  if (!c.context?.length) return '';
  const peak = Math.max(...c.context.map(p => p[1]));
  const limit = peak > 200000 ? 1000000 : 200000;
  const cuts = c.compactions || [];
  return `<section class="card rd-ctx">
    <p class="card-title">Context, by call</p>
    ${contextChart(c.context, cuts.map(x => x.ts), limit)}
    <p class="rd-ctxl"><span>${esc(fmtTokens(limit))} limit</span>${cuts.length ? `<span>${cuts.length} compaction${cuts.length === 1 ? '' : 's'}</span>` : ''}<span>${esc(fmtTokens(c.context.at(-1)[1]))} at the end</span></p>
  </section>`;
}

function tree(c) {
  if (!c.subagents?.length) return '';
  const rows = c.subagents.map((s, i) => `<a class="rd-sub" href="${link(c.id)}?agent=${encodeURIComponent(s.id)}">
      <span class="rd-tb" aria-hidden="true">${i === c.subagents.length - 1 ? '└' : '├'}</span>
      <span class="rd-sub-body"><b>${esc(s.type || 'agent')}</b><span class="rd-sub-meta"> · ${esc((s.model || '').replace(/^claude-/, '') || 'model unknown')} · ${esc(fmtTokens(s.tokens))}</span>
      <span class="rd-sub-desc">${esc(s.description)}</span></span></a>`).join('');
  return `<section class="card rd-tree"><p class="card-title">Subagents<span class="n">${c.subagents.length}</span></p>${rows}</section>`;
}

function chain(c) {
  const item = e => e.indexed ? `<a href="${link(e.id)}">${esc(e.title || 'Untitled conversation')}</a>` : '<span>not in the index</span>';
  const via = e => e.via ? `<span class="rd-via">${esc(e.via)}</span>` : '';
  const rows = [
    ...(c.earlier || []).map(e => `<p class="rd-link"><span class="rd-dir">Earlier</span>${item(e)}${via(e)}</p>`),
    ...(c.later || []).map(e => `<p class="rd-link"><span class="rd-dir">Continued in</span>${item(e)}${via(e)}</p>`),
  ];
  return rows.length ? `<section class="card rd-chain">${rows.join('')}</section>` : '';
}

function toolsLine(tools) {
  const ent = Object.entries(tools).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  if (!ent.length) return '';
  const total = ent.reduce((n, e) => n + e[1], 0);
  const fmt = e => `${esc(e[0])} ×${e[1]}`;
  const head = ent.slice(0, 4).map(fmt).join(', ') + (ent.length > 4 ? `, +${ent.length - 4} more` : '');
  const label = `${total} tool call${total === 1 ? '' : 's'} · ${head}`;
  return `<details class="rd-tools"><summary>${label}</summary>${ent.length > 4 ? `<p>${ent.map(fmt).join(', ')}</p>` : ''}</details>`;
}

function compactMark(x) {
  return `<p class="rd-compact">compacted${x.preTokens ? ` · from ${esc(fmtTokens(x.preTokens))}` : ''}</p>`;
}

function message(m) {
  const who = m.role && !m.cont ? `<p class="rd-who ${esc(m.role)}">${esc(LABELS[m.role] || m.role)}</p>` : '';
  const text = m.text.trim();
  return text || who ? `<div class="rd-msg">${who}<p class="rd-text">${esc(text)}</p></div>` : '';
}

function body(r) {
  const list = [...r.chunks.values()].sort((a, b) => a.seq - b.seq);
  if (!list.length) return '<p class="set-hint">No text of this conversation is in the index.</p>';
  const cuts = [...(r.data.compactions || [])].sort((a, b) => a.ts - b.ts);
  let html = '';
  if (list[0].seq > 0) html += `<button type="button" class="linkbtn rd-more" data-earlier>Show earlier ‹</button>`;
  list.forEach((c, i) => {
    while (cuts.length && c.ts && cuts[0].ts <= c.ts) {
      const x = cuts.shift();
      if (i > 0 || list[0].seq === 0) html += compactMark(x);
    }
    html += `<div class="rd-chunk${r.at === c.seq ? ' is-hit' : ''}" id="chunk-${c.seq}">${c.messages.map(message).join('')}${toolsLine(c.tools)}</div>`;
  });
  if (r.next === null) html += cuts.map(compactMark).join('');
  else html += `<button type="button" class="linkbtn rd-more" data-more>${r.busy ? 'loading…' : `Show more · ${list.at(-1).seq + 1} of ${r.total}`} ›</button>`;
  return html;
}

function render() {
  if (!cur) return;
  let html;
  if (cur.error) html = `<p class="set-hint">This conversation could not be loaded: ${esc(cur.error)}</p><p class="set-hint"><a href="#/history">Back to history</a></p>`;
  else if (!cur.data) html = '<p class="set-hint">Loading…</p>';
  else {
    const c = cur.data;
    html = header(c) + actions(c) + contextCard(c) + tree(c) + chain(c) + `<section class="rd-body" aria-label="Conversation text">${body(cur)}</section>`;
  }
  if (pageEl.dataset.html === html) return;
  const top = pageEl.parentElement.scrollTop;
  pageEl.dataset.html = html;
  pageEl.innerHTML = html;
  pageEl.parentElement.scrollTop = cur.data ? top : 0;
}

pageEl.addEventListener('click', async e => {
  const r = cur;
  if (!r?.data) return;
  const res = e.target.closest('[data-resume]');
  if (res) {
    const c = r.data;
    openResume(c.worktree || c.project.key, c.project?.name || 'this folder', c, res.dataset.resume);
    return;
  }
  const more = e.target.closest('[data-more],[data-earlier]');
  if (!more || r.busy) return;
  r.busy = true;
  const first = Math.min(...r.chunks.keys());
  try {
    if (more.hasAttribute('data-earlier')) {
      const from = Math.max(0, first - PAGE);
      const height = pageEl.parentElement.scrollHeight;
      await fetchChunks(r, from, first - from, false);
      r.busy = false;
      render();
      pageEl.parentElement.scrollTop += pageEl.parentElement.scrollHeight - height;
    } else {
      r.busy = true;
      render();
      await fetchChunks(r, r.next, PAGE);
    }
  } catch (err) {
    r.error = err.message;
  }
  r.busy = false;
  render();
});
