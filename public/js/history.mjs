// Conversation lists: the History page (every project) and the history part
// of a project page, both from /api/conversations, filtered by account (and on
// the History page by project), newest first, a page at a time.

import { acctLabel, accountsShown } from './accounts.mjs';
import { api } from './api.mjs';
import { loadProjects, projectList } from './projects.mjs';
import { state } from './state.mjs';
import { $, dayLabel, esc, fmtDur, fmtTokens } from './util.mjs';

// A list bound to an element. opts: project (a key; null for every project),
// first (the size of the first page), total (the count "Show all" names; the
// button says "Show more" without it), projectFilter (show the project
// picker). Pages after the first hold 50.
export function conversationList(el, opts) {
  const list = { el, opts, account: '', project: opts.project || '', items: [], next: null, all: false, loading: false, error: null, seq: 0, html: '' };
  el.innerHTML = `
    <div class="cv-tools">
      ${opts.projectFilter ? '<select class="cv-select" data-f="project" aria-label="Project"><option value="">All projects</option></select>' : ''}
      <select class="cv-select" data-f="account" aria-label="Account"><option value="">All accounts</option></select>
    </div>
    <div class="cv-list"></div>
    <div class="cv-foot"></div>`;
  el.addEventListener('change', e => {
    const f = e.target.dataset.f;
    if (!f) return;
    list[f] = e.target.value;
    reload(list);
  });
  el.querySelector('.cv-foot').addEventListener('click', e => {
    if (!e.target.closest('button') || !list.next) return;
    list.all = true;
    more(list);
  });
  fillFilters(list);
  reload(list);
  return list;
}

function fillFilters(list) {
  const acct = list.el.querySelector('[data-f="account"]');
  const names = state?.accounts?.names || [];
  acct.hidden = !(state && accountsShown() && names.length > 1);
  acct.innerHTML = '<option value="">All accounts</option>' +
    names.map(n => `<option value="${esc(n)}">${esc(acctLabel(n))}</option>`).join('');
  acct.value = list.account;
  const proj = list.el.querySelector('[data-f="project"]');
  if (!proj) return;
  const fill = () => {
    const ps = (projectList() || []).filter(p => p.conversations);
    proj.innerHTML = '<option value="">All projects</option>' +
      ps.map(p => `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join('');
    proj.value = list.project;
  };
  fill();
  loadProjects().then(fill);
}


function query(list, before) {
  const q = new URLSearchParams();
  if (list.project) q.set('project', list.project);
  if (list.account) q.set('account', list.account);
  if (before) q.set('before', before);
  q.set('limit', String(list.items.length ? 50 : list.opts.first));
  return `/api/conversations?${q}`;
}

async function reload(list) {
  list.all = false;
  list.items = [];
  list.next = null;
  list.error = null;
  await more(list);
}

async function more(list) {
  const seq = ++list.seq;
  list.loading = true;
  renderList(list);
  try {
    const d = await api(query(list, list.next), { timeout: 15000 });
    if (seq !== list.seq) return;
    list.items.push(...d.conversations);
    list.next = d.next || null;
  } catch (e) {
    if (seq !== list.seq) return;
    list.error = e.message;
  }
  list.loading = false;
  renderList(list);
}

const liveSession = name => name && state?.sessions.find(s => s.name === name);

function row(c, list) {
  const live = liveSession(c.live);
  const dot = live ? `<span class="status ${esc(live.status)}" title="${esc(live.status)}"></span>` : '<span class="status ended" title="ended"></span>';
  const accts = (c.accounts || []).map(a => `<span class="badge acct">${esc(acctLabel(a))}</span>`).join('');
  const where = [
    !list.opts.project && c.project ? `<a class="cv-proj" href="#/p/${esc(encodeURIComponent(c.project.key))}">${esc(c.project.name)}</a>` : '',
    c.worktree ? `<span class="cv-wt" title="${esc(c.worktree)}">${esc(c.worktree.split('/').at(-1))}</span>` : '',
  ].filter(Boolean).join('');
  // The session's name only when it is not just the project's.
  const liveLabel = live && (live.name === c.project?.name ? 'live' : `live · ${live.name}`);
  const bits = [
    live ? `<a class="cv-live" href="#/live/${esc(encodeURIComponent(live.name))}">${esc(liveLabel)}</a>` : '',
    fmtDur(c.duration),
    `${c.turns} turn${c.turns === 1 ? '' : 's'}`,
    ...(c.prs || []).filter(p => p?.n).map(p => /^https:\/\//.test(p.url || '')
      ? `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">PR #${esc(p.n)}</a>` : `PR #${esc(p.n)}`),
  ].filter(Boolean).map(b => `<span>${b}</span>`).join('<span aria-hidden="true">·</span>');
  return `<div class="cv-row${live ? ' is-live' : ''}">
    ${dot}
    <div class="cv-body">
      <p class="cv-title"><a class="cv-link" href="#/c/${esc(encodeURIComponent(c.id))}">${esc(c.title || 'Untitled conversation')}</a></p>
      <p class="cv-meta">${accts}${where}${bits}</p>
    </div>
    <span class="cv-tok" title="${esc(`${(c.tokens || 0).toLocaleString()} tokens`)}">${fmtTokens(c.tokens)}</span>
  </div>`;
}

// Newest activity first, under a heading per day of the last activity.
function renderList(list) {
  const { el, items, opts } = list;
  let day = null;
  let html = '';
  for (const c of items) {
    const d = dayLabel(c.end || c.start);
    if (d !== day) { html += `<p class="cv-day">${esc(d)}</p>`; day = d; }
    html += row(c, list);
  }
  if (!items.length && !list.loading) {
    html = `<p class="set-hint">${list.error ? `History could not be loaded: ${esc(list.error)}` : 'No conversations yet.'}</p>`;
  }
  // Rewritten only when it changed, so a poll never replaces a link under a finger.
  if (html !== list.html) el.querySelector('.cv-list').innerHTML = list.html = html;
  const foot = el.querySelector('.cv-foot');
  const total = opts.total && !list.account && !list.all ? opts.total : null;
  if (list.loading) foot.innerHTML = '<p class="cv-more-note">loading…</p>';
  else if (list.next) foot.innerHTML = `<button class="linkbtn cv-more">${total ? `Show all ${total} conversations` : 'Show more'} ›</button>`;
  else foot.innerHTML = '';
}

// Each poll: live dots follow the sessions, and the account picker appears
// once the first poll has named the accounts.
export function renderListLive(list) {
  if (!list) return;
  const acct = list.el.querySelector('[data-f="account"]');
  if (acct.options.length !== (state.accounts?.names?.length || 0) + 1) fillFilters(list);
  if (!list.loading) renderList(list);
}

// ----------------------------------------------------------- History page

const pageEl = $('#historyPage');
let pageList = null;

export function openHistoryPage(entering) {
  if (pageList && !entering) return;
  if (!pageList) pageList = conversationList(pageEl, { project: null, first: 50, projectFilter: true });
  else reload(pageList);
}

export function renderHistoryLive() {
  renderListLive(pageList);
}
