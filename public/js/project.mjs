// The project page (#/p/<key>): header, "Live here" with each session's
// actions, worktrees seen, totals and the history across all accounts.
//
// /api/projects/<key> names the live sessions; their status, peek, badges and
// switches come from the polled state, matched by session name, so they are
// as fresh as Live sessions. The page is fetched again when the set of live
// sessions changes.

import { accountsShown, acctLabel } from './accounts.mjs';
import { api } from './api.mjs';
import { conversationList, renderListLive } from './history.mjs';
import { isPinned, starButton } from './projects.mjs';
import { ANSWERED, needCard } from './needs.mjs';
import { go, page } from './router.mjs';
import { dayChart, statTiles } from './usage.mjs';
import { badges, freshSession, isArmed, lastLine, relaunchSession, stopSession, twoTap } from './rows.mjs';
import { openNewSession } from './newsession.mjs';
import { askMove, openSendSheet } from './sheets.mjs';
import { state } from './state.mjs';
import { $, age, esc, fmtTokens } from './util.mjs';

const pageEl = $('#projectPage');

let shownKey = null;  // the project the page holds
let data = null;      // its /api/projects/<key> answer
let fetchedNames = null; // live sessions when it was fetched; null before the first poll
let seq = 0;
let history = null;   // its conversation list
let headPinned = null; // the pin state the header shows
let usage = null;     // its /api/usage answer for 14 days

// Names, with a mark on the ones waiting on you: the page is fetched again when either changes.
const liveNames = () => (state?.sessions || []).map(s => s.name + (s.status === 'attention' ? '!' : '')).sort().join('\n');

export function openProject(key) {
  if (key === shownKey && data) { setTitle(data.name); renderProjectLive(); return; }
  shownKey = key;
  data = null;
  history = null;
  usage = null;
  setTitle(key.split('/').filter(Boolean).at(-1) || key);
  pageEl.innerHTML = '<p class="set-hint">Loading project…</p>';
  load();
}

function setTitle(name) {
  $('#pageTitle').textContent = name;
  document.title = `${name} · Muxboard`;
}

async function load() {
  const key = shownKey;
  const n = ++seq;
  fetchedNames = state ? liveNames() : null;
  try {
    const d = await api(`/api/projects/${encodeURIComponent(key)}`, { timeout: 15000 });
    if (n !== seq || key !== shownKey) return;
    const first = !data;
    data = d;
    if (first) build();
    else renderProjectHead();
    renderProjectLive();
  } catch (e) {
    if (n !== seq || key !== shownKey) return;
    if (!data) pageEl.innerHTML = `<p class="set-hint">${e.status === 404 ? 'No such project.' : `The project could not be loaded: ${esc(e.message)}`}</p>`;
  }
}

function build() {
  setTitle(data.name);
  pageEl.innerHTML = `
    <div class="pj-head" id="pjHead"></div>
    <form class="sr-field" id="pjSearch" role="search">
      <svg class="ic sm"><use href="#i-search"/></svg>
      <span class="sr-scope" title="${esc(data.key)}">${esc(data.name)}</span>
      <input type="search" name="q" placeholder="Search this project" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" aria-label="Search this project">
    </form>
    <dl class="tiles pj-tiles" id="pjTiles"></dl>
    <section class="card pj-us" id="pjUsage" hidden></section>
    <section class="td-needs pj-needs" id="pjNeeds" aria-label="Needs you" hidden></section>
    <section class="card">
      <h2 class="card-title">Live here<span class="n" id="pjLiveN"></span></h2>
      <div class="pj-sessions" id="pjSessions"></div>
      <p class="set-hint pj-none" id="pjNone" hidden>No session runs in this project.</p>
    </section>
    <section class="card" id="pjWorktrees" hidden></section>
    <section class="card">
      <h2 class="card-title">History · all accounts</h2>
      <div id="pjHistory"></div>
    </section>`;
  renderProjectHead();
  $('#pjSearch').addEventListener('submit', e => {
    e.preventDefault();
    const q = e.target.q.value.trim();
    if (q) go(`#/search?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(data.key)}`);
  });
  loadUsage();
  const h = data.history;
  if (h && !h.available) {
    $('#pjHistory').innerHTML = `<p class="set-hint">History is unavailable: ${esc(h.reason || 'no index')}.</p>`;
  } else {
    history = conversationList($('#pjHistory'), { project: data.key, first: 8, total: data.conversations });
  }
}

// Tokens, API-equiv., cache hits, subagent share, tokens per day and the
// pull requests of the last 14 days, from /api/usage. The card stays hidden
// without history.
async function loadUsage() {
  const key = shownKey;
  if (data?.history && !data.history.available) return;
  try {
    const u = await api(`/api/usage?days=14&project=${encodeURIComponent(key)}`, { timeout: 20000 });
    if (key !== shownKey) return;
    usage = u;
    renderUsage();
  } catch { /* the card stays hidden */ }
}

function prHtml(p) {
  const href = /^https:\/\//.test(p.url) ? p.url : null;
  const label = `${p.repo ? `${p.repo} ` : ''}#${p.n ?? ''}`.trim();
  return `<div class="pj-pr">${href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label)}
    ${p.state ? `<span class="pj-pr-state ${esc(p.state)}">${esc(p.state)}</span>` : ''}
    <a class="pj-pr-conv" href="#/c/${esc(encodeURIComponent(p.conversation))}">conversation</a></div>`;
}

function renderUsage() {
  const el = $('#pjUsage');
  if (!el || !usage) return;
  el.hidden = false;
  const t = usage.totals;
  el.innerHTML = `
    <h2 class="card-title">Usage · 14 days<span class="n"><a href="#/usage">all projects</a></span></h2>
    <dl class="tiles us-tiles">${statTiles(t)}</dl>
    ${dayChart(usage.days, 'type')}
    <p class="us-sub-h">Pull requests</p>
    ${usage.prs?.length ? usage.prs.map(prHtml).join('') : '<p class="set-hint">No pull requests linked in this project\'s conversations.</p>'}`;
}

// The header, totals and worktrees: everything that changes only with a
// fetch or a pin.
export function renderProjectHead() {
  if (page !== 'project' || !data || !$('#pjHead')) return;
  headPinned = isPinned(data.key);
  const where = data.git ? `git${data.branch ? ` ${esc(data.branch)}` : ''}` : 'folder, not git';
  $('#pjHead').innerHTML = `
    <div class="pj-head-main">
      <p class="pj-path">${esc(data.key)}</p>
      <p class="pj-branch">${where}${data.exists ? '' : ' · folder gone'}</p>
    </div>
    <div class="pj-head-acts">
      ${starButton(data.key, data.name)}
      <button class="btn pj-new" id="pjNew"${data.exists ? '' : ' disabled'}>+ new session here</button>
    </div>`;
  $('#pjNew').addEventListener('click', () => openNewSession(data.key, data.name));
  $('#pjTiles').innerHTML = `
    <div class="tile"><dt>Live now</dt><dd>${data.live}</dd></div>
    <div class="tile"><dt>Conversations · 14 days</dt><dd>${data.conversations14d}</dd></div>
    <div class="tile"><dt>Tokens · 14 days</dt><dd>${fmtTokens(data.tokens14d)}</dd></div>
    <div class="tile"><dt>Tokens today</dt><dd>${fmtTokens(data.tokensToday)}</dd></div>`;
  const wt = $('#pjWorktrees');
  wt.hidden = !data.worktrees?.length;
  wt.innerHTML = `<h2 class="card-title">Worktrees seen<span class="n">${data.worktrees?.length || 0}</span></h2>` +
    (data.worktrees || []).map(w => `
      <div class="pj-wt">
        <span class="pj-wt-name" title="${esc(w.key)}">${esc(w.name)}</span>
        <span class="pj-wt-meta">${w.exists ? '' : 'removed · '}${w.conversations} conversation${w.conversations === 1 ? '' : 's'}${w.lastActivity ? ` · ${esc(age(w.lastActivity))} ago` : ''}</span>
      </div>`).join('');
}

// --------------------------------------------------------- live sessions

// The project's sessions, in the API's order, with the polled state's fields.
function sessions() {
  return (data?.sessions || [])
    .map(a => { const s = state.sessions.find(x => x.name === a.name); return s ? { ...a, ...s } : null; })
    .filter(Boolean);
}

export function renderProjectLive() {
  if (page !== 'project' || !data || !state) return;
  // A fetch made before the first poll saw the server's sessions of that moment.
  if (fetchedNames === null) fetchedNames = liveNames();
  else if (liveNames() !== fetchedNames) load();
  const box = $('#pjSessions');
  if (!box) return;
  // The config, and with it the pins, may arrive after the page was built.
  if (isPinned(data.key) !== headPinned) renderProjectHead();
  const list = sessions();
  const needs = (data.needs || []).filter(n => list.some(s => s.name === n.name && s.status === 'attention'));
  const needsEl = $('#pjNeeds');
  needsEl.hidden = !needs.length;
  // Not redrawn while the cards are unchanged, so a click in progress keeps its card.
  const html = needs.map(n => `${n.name}|${n.promptHash}`).join('\n');
  if (needsEl.dataset.key !== html) { needsEl.dataset.key = html; needsEl.innerHTML = needs.map(needCard).join(''); }
  $('#pjLiveN').textContent = list.length;
  $('#pjNone').hidden = list.length > 0;
  const byName = new Map([...box.children].map(el => [el.dataset.name, el]));
  let prev = null;
  for (const s of list) {
    let card = byName.get(s.name);
    if (card) byName.delete(s.name);
    else card = createCard(s.name);
    const want = prev ? prev.nextElementSibling : box.firstElementChild;
    if (card !== want) box.insertBefore(card, want);
    updateCard(card, s);
    prev = card;
  }
  for (const gone of byName.values()) gone.remove();
  renderListLive(history);
}

function createCard(name) {
  const el = document.createElement('div');
  el.className = 'pj-sess';
  el.dataset.name = name;
  const href = `#/live/${esc(encodeURIComponent(name))}`;
  el.innerHTML = `
    <div class="pj-s-top">
      <span class="status"></span>
      <a class="pj-s-name" href="${href}">${esc(name)}</a>
      <span class="pj-s-badges"></span>
      <span class="age"></span>
    </div>
    <p class="pj-s-peek"></p>
    <div class="pj-s-acts">
      <a class="btn mini" href="${href}">open</a>
      <button class="btn mini" data-act="send">send</button>
      <button class="btn mini" data-act="fresh">fresh</button>
      <button class="btn mini" data-act="restart">restart</button>
      <button class="btn mini danger" data-act="stop">stop</button>
      <select class="mini-select" data-act="move" aria-label="Move ${esc(name)} to another account"></select>
    </div>`;
  return el;
}

const killsJobs = new Map(); // session -> its restart was armed while it ran background jobs

function updateCard(el, s) {
  const dot = el.querySelector('.status');
  dot.className = `status ${s.status}`;
  dot.title = s.status;
  el.classList.toggle('attn', s.status === 'attention');
  const b = badges(s);
  const bEl = el.querySelector('.pj-s-badges');
  if (bEl.innerHTML !== b) bEl.innerHTML = b;
  el.querySelector('.age').textContent = age(s.createdAt);
  el.querySelector('.pj-s-peek').textContent = lastLine(s);
  syncButtons(el, s.name);
  renderMove(el.querySelector('[data-act="move"]'), s);
}

function syncButtons(el, name) {
  for (const act of ['fresh', 'restart', 'stop']) {
    const btn = el.querySelector(`[data-act="${act}"]`);
    const on = isArmed(`${act}:${name}`);
    btn.textContent = on ? (act === 'restart' && killsJobs.get(name) ? 'kill jobs — sure?' : 'sure?') : act;
    btn.classList.toggle('armed', on);
  }
}

// Move: a picker of the other accounts; picking one asks for confirmation in
// the move sheet, like a drag between account groups on Live sessions.
function renderMove(sel, s) {
  const names = (state.accounts?.names || []).filter(n => n !== s.account);
  sel.hidden = !(accountsShown() && names.length);
  if (sel.hidden) return;
  const opts = '<option value="">move…</option>' + names.map(n => `<option value="${esc(n)}">to ${esc(acctLabel(n))}</option>`).join('');
  if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
}

pageEl.addEventListener('click', e => {
  const btn = e.target.closest('button[data-act]');
  const card = btn?.closest('.pj-sess');
  if (!card) return;
  const name = card.dataset.name;
  const act = btn.dataset.act;
  const resync = () => syncButtons(card, name);
  if (act === 'send') return openSendSheet(name);
  if (act === 'fresh') return twoTap(`fresh:${name}`, () => freshSession(name), resync);
  if (act === 'stop') return twoTap(`stop:${name}`, () => stopSession(name), resync);
  if (act === 'restart') {
    if (!isArmed(`restart:${name}`)) killsJobs.set(name, state.sessions.find(x => x.name === name)?.status === 'background');
    twoTap(`restart:${name}`, () => relaunchSession(name, null, killsJobs.get(name)), resync);
  }
});

pageEl.addEventListener('change', e => {
  const sel = e.target.closest('select[data-act="move"]');
  if (!sel || !sel.value) return;
  const name = sel.closest('.pj-sess').dataset.name;
  const account = sel.value;
  sel.value = '';
  askMove(name, account);
});

document.addEventListener(ANSWERED, () => { if (page === 'project') setTimeout(() => { if (page === 'project') load(); }, 1500); });
