// Projects: the list from /api/projects, the project finder in the nav
// (filter, pinned, the five most recent, All projects), pins, and the
// Projects index page.

import { api, toast } from './api.mjs';
import { renderProjectHead } from './project.mjs';
import { page, projectKey } from './router.mjs';
import { saveConfig } from './settings.mjs';
import { conf, state } from './state.mjs';
import { $, age, esc, fmtTokens } from './util.mjs';

const MAX_PINS = 20;
const RECENT = 5;

let projects = null;   // the last list, most recently active first
let historyInfo = null;
let rootKeys = [];     // the configured roots, as keys
let loadedAt = 0;
let loading = null;
let listedNames = '';  // the live sessions that list was built with

export const projectList = () => projects;
export const projectOf = key => projects?.find(p => p.key === key) || null;
export const pinnedKeys = () => conf().projects?.pinned || [];
export const isPinned = key => pinnedKeys().includes(key);

const liveNames = () => (state?.sessions || []).map(s => s.name).sort().join('\n');

// The list is fetched again when the live sessions change, when the drawer or
// the Projects index opens and it is a minute old, and otherwise every five
// minutes. Each fetch can start an index update on the server, so the poll
// loop does not fetch it every time.
export function loadProjects({ maxAge = 60_000 } = {}) {
  if (loading) return loading;
  if (projects && Date.now() - loadedAt < maxAge) return Promise.resolve(projects);
  const names = liveNames();
  loading = api('/api/projects', { timeout: 15000 })
    .then(d => {
      projects = d.projects || [];
      historyInfo = d.history || null;
      rootKeys = d.roots || [];
      loadedAt = Date.now();
      listedNames = names;
      renderFinder();
      if (page === 'projects') renderIndex();
      return projects;
    })
    .catch(e => {
      if (page === 'projects') renderIndex(e.message);
      return projects;
    })
    .finally(() => { loading = null; });
  return loading;
}

export async function togglePin(key) {
  const pinned = pinnedKeys();
  const on = !pinned.includes(key);
  if (on && pinned.length >= MAX_PINS) return toast(`at most ${MAX_PINS} pinned projects`, true);
  const next = on ? [...pinned, key] : pinned.filter(k => k !== key);
  if (await saveConfig({ ...conf(), projects: { ...conf().projects, pinned: next } })) {
    renderFinder();
    if (page === 'projects') renderIndex();
    if (page === 'project') renderProjectHead();
  }
}

// One status dot per live session, from the polled state.
function liveDots(p) {
  const shown = (p?.sessions || []).map(n => state?.sessions.find(s => s.name === n)).filter(Boolean);
  const dots = shown.slice(0, 4).map(s => `<span class="status ${esc(s.status)}" title="${esc(s.name)}: ${esc(s.status)}"></span>`).join('');
  return dots + (shown.length > 4 ? `<span class="pj-more">+${shown.length - 4}</span>` : '');
}

const baseName = key => key.split('/').filter(Boolean).at(-1) || key;
const initials = name => (baseName(name).replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '··').toLowerCase();

// ------------------------------------------------------------------ finder

const finderList = $('#finderList');
const findInput = $('#findInput');
let finderHTML = '';

function finderItem(key, p, pinned) {
  const name = p?.folder || baseName(key);
  const on = page === 'project' && projectKey === key;
  return `<a class="navi pj${on ? ' on' : ''}" href="#/p/${esc(encodeURIComponent(key))}" title="${esc(key)}"${on ? ' aria-current="page"' : ''}>
    <span class="pj-ini" aria-hidden="true">${esc(initials(name))}</span>
    <svg class="ic sm pj-ic${pinned ? ' star' : ''}"><use href="#${pinned ? 'i-star' : 'i-folder'}"/></svg>
    <span class="navi-label">${esc(name)}</span><span class="pj-dots">${liveDots(p)}</span></a>`;
}

// The name, or the whole path once the filter holds a slash.
const matches = (p, q) => (q.includes('/') ? p.key : p.folder || p.name).toLowerCase().includes(q);

// Rewritten only when its HTML changes, so a poll never moves a link under a
// finger. Also checks whether the live sessions changed since the list was
// fetched, and fetches it again when they have.
export function renderFinder() {
  if (!state) return;
  if (liveNames() !== listedNames) loadProjects({ maxAge: 5000 });
  else loadProjects({ maxAge: 300_000 });
  const q = findInput.value.trim().toLowerCase();
  const pinned = pinnedKeys();
  let html;
  if (q) {
    const hits = (projects || []).filter(p => matches(p, q));
    html = hits.slice(0, 12).map(p => finderItem(p.key, p, pinned.includes(p.key))).join('') ||
      `<p class="finder-none">${projects ? 'No project matches.' : 'Loading projects…'}</p>`;
    if (hits.length > 12) html += `<a class="navi more" href="#/projects">${hits.length - 12} more in All projects ›</a>`;
    html = `<div class="pj-hits">${html}</div>`;
  } else {
    const pins = pinned.map(k => finderItem(k, projectOf(k), true)).join('');
    const recent = (projects || []).filter(p => p.lastActivity && p.inRoots && !pinned.includes(p.key)).slice(0, RECENT);
    html = (pins ? `<div class="pj-pinned"><p class="nav-grp">Pinned</p>${pins}</div>` : '') +
      (recent.length ? `<div class="pj-recent"><p class="nav-grp">Recent</p>${recent.map(p => finderItem(p.key, p, false)).join('')}</div>` : '') +
      `<a class="navi more${page === 'projects' ? ' on' : ''}" href="#/projects" title="All projects">
        <svg class="ic sm"><use href="#i-folder"/></svg><span class="navi-label">All projects${projects ? ` · ${projects.filter(p => p.inRoots || pinned.includes(p.key)).length}` : ''}</span><span class="navi-n">›</span></a>`;
  }
  if (html === finderHTML) return;
  finderHTML = html;
  finderList.innerHTML = html;
}

findInput.addEventListener('input', renderFinder);
findInput.addEventListener('focus', () => loadProjects());
// Enter opens the first match.
findInput.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  finderList.querySelector('a.pj')?.click();
});
// Leaving for a project clears the filter, so the finder shows pins and
// recent projects again next time.
finderList.addEventListener('click', e => {
  if (!e.target.closest('a')) return;
  findInput.value = '';
  setTimeout(renderFinder);
});

// The drawer opening is a good moment to bring the list up to date.
$('#menuBtn').addEventListener('click', () => loadProjects());

// --------------------------------------------------------- Projects index

const indexEl = $('#projectsPage');

export function openProjectsPage() {
  renderIndex();
  loadProjects({ maxAge: 15_000 });
}

export function starButton(key, name) {
  const on = isPinned(key);
  return `<button class="iconbtn star-btn${on ? ' on' : ''}" data-pin="${esc(key)}" aria-pressed="${on}"
    aria-label="${on ? 'Unpin' : 'Pin'} ${esc(name)}" title="${on ? 'Pinned: tap to unpin' : 'Pin to the menu'}">
    <svg class="ic sm"><use href="#i-star"/></svg></button>`;
}
// ---- browse modes: Recent, A-Z, Folders ----

const MODES = [['recent', 'Recent'], ['az', 'A–Z'], ['folders', 'Folders']];
const loadMode = () => { try { const m = localStorage.getItem('muxboard.pjmode'); return MODES.some(x => x[0] === m) ? m : 'recent'; } catch { return 'recent'; } };
let mode = loadMode();
const openState = new Map(); // node key → expanded, for the Other folders section and tree folders

const isOpen = (k, dflt) => (openState.has(k) ? openState.get(k) : dflt);

function projectRow(p) {
  return `
    <div class="pj-row">
      ${starButton(p.key, p.folder)}
      <a class="pj-main" href="#/p/${esc(encodeURIComponent(p.key))}">
        <span class="pj-name">${esc(p.folder)}</span>
        <span class="pj-key"><bdi>${esc(p.key)}${p.git ? '' : ' · folder'}${p.exists ? '' : ' · gone'}</bdi></span>
      </a>
      <span class="pj-live">${p.live ? `${liveDots(p)}<span>${p.live} live</span>` : ''}</span>
      <span class="pj-when">${p.lastActivity ? `${esc(age(p.lastActivity))} ago` : 'no activity'}</span>
      <span class="pj-tok" title="tokens today">${p.tokensToday ? `${fmtTokens(p.tokensToday)} today` : ''}</span>
    </div>`;
}

// ---- folder tree ----

// Segments from a root (or the top of an absolute path) down to a project.
function segments(p, roots) {
  const root = roots.filter(r => p.key.startsWith(r + '/')).sort((a, b) => a.length - b.length)[0];
  const segs = [];
  let cum, rest;
  if (root) { cum = root; rest = p.key.slice(root.length + 1); segs.push({ label: root, key: root }); }
  else if (p.key.startsWith('~')) { cum = '~'; rest = p.key.slice(2); segs.push({ label: '~', key: '~' }); }
  else { cum = ''; rest = p.key.slice(1); }
  for (const part of rest.split('/').filter(Boolean)) {
    cum += '/' + part;
    segs.push({ label: part, key: cum });
  }
  return segs;
}

function buildTree(list, roots) {
  const top = new Map();
  for (const p of list) {
    let level = top, node = null;
    for (const sg of segments(p, roots)) {
      node = level.get(sg.key);
      if (!node) { node = { key: sg.key, label: sg.label, project: null, kids: new Map() }; level.set(sg.key, node); }
      level = node.kids;
    }
    if (node) node.project = p;
  }
  return top;
}

const countProjects = n => (n.project ? 1 : 0) + [...n.kids.values()].reduce((t, k) => t + countProjects(k), 0);
const sortNodes = nodes => [...nodes].sort((a, b) => a.label.localeCompare(b.label));

// A folder with no project of its own and one folder-only child shows as one row.
function squash(n) {
  while (!n.project && n.kids.size === 1) {
    const k = [...n.kids.values()][0];
    if (k.project || k.kids.size === 0) break;
    n = { ...k, label: `${n.label}/${k.label}` };
  }
  return n;
}

function nodeHTML(node, depth, topOpen) {
  const n = depth ? squash(node) : node;
  const kids = sortNodes(n.kids.values());
  const open = kids.length ? isOpen(n.key, depth === 0 && topOpen) : false;
  const chev = kids.length
    ? `<button class="pj-chev${open ? ' open' : ''}" data-node="${esc(n.key)}" data-open="${open}" aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(n.label)}"><svg class="ic sm"><use href="#i-chevron-right"/></svg></button>`
    : '<span class="pj-chev-sp"></span>';
  const body = n.project
    ? projectRow(n.project)
    : `<div class="pj-folder"><svg class="ic sm"><use href="#i-folder"/></svg><span class="pj-fname" dir="auto">${esc(n.label)}</span><span class="pj-fcount">${countProjects(n)}</span></div>`;
  return `<div class="pj-tr" style="--d:${depth}">${chev}${body}</div>` +
    (open ? kids.map(k => nodeHTML(k, depth + 1, topOpen)).join('') : '');
}

function treeHTML(list, roots) {
  return sortNodes(buildTree(list, roots).values()).map(n => nodeHTML(n, 0, true)).join('');
}

let indexHTML = '';
export function renderIndex(error) {
  if (!projects) {
    indexEl.innerHTML = `<p class="set-hint">${error ? `Projects could not be loaded: ${esc(error)}` : 'Loading projects…'}</p>`;
    indexHTML = '';
    return;
  }
  const note = historyInfo && !historyInfo.available
    ? `<p class="set-hint pj-note">History is unavailable (${esc(historyInfo.reason || 'no index')}), so only live and root folders are listed.</p>` : '';
  const pinned = pinnedKeys();
  const shown = projects.filter(p => p.inRoots || pinned.includes(p.key));
  const other = projects.filter(p => !p.inRoots && !pinned.includes(p.key));
  const modes = `<div class="segments pj-modes" role="group" aria-label="Browse projects">${MODES.map(([m, label]) =>
    `<button class="seg${m === mode ? ' on' : ''}" data-pjmode="${m}" aria-pressed="${m === mode}">${label}</button>`).join('')}</div>`;
  let body;
  let count = `${shown.length} project${shown.length === 1 ? '' : 's'}`;
  if (mode === 'folders') {
    const otherOpen = isOpen('other', false);
    body = treeHTML(shown, rootKeys);
    if (other.length) {
      body += `<div class="pj-tr pj-otherhead"><button class="pj-chev${otherOpen ? ' open' : ''}" data-node="other" data-open="${otherOpen}" aria-expanded="${otherOpen}" aria-label="Other folders"><svg class="ic sm"><use href="#i-chevron-right"/></svg></button>
        <div class="pj-folder"><span class="pj-fname">Other folders</span><span class="pj-fcount">${other.length}</span></div></div>` +
        (otherOpen ? sortNodes(buildTree(other, []).values()).map(n => nodeHTML(n, 1, false)).join('') : '');
    }
    count += ', by folder';
  } else {
    const sorted = mode === 'az'
      ? (l => [...l].sort((a, b) => a.folder.localeCompare(b.folder, undefined, { sensitivity: 'base' }) || a.key.localeCompare(b.key)))
      : (l => l);
    body = sorted(shown).map(projectRow).join('');
    if (other.length) {
      const otherOpen = isOpen('other', false);
      body += `<div class="pj-tr pj-otherhead"><button class="pj-chev${otherOpen ? ' open' : ''}" data-node="other" data-open="${otherOpen}" aria-expanded="${otherOpen}" aria-label="Other folders"><svg class="ic sm"><use href="#i-chevron-right"/></svg></button>
        <div class="pj-folder"><span class="pj-fname">Other folders</span><span class="pj-fcount">${other.length}</span></div></div>` +
        (otherOpen ? sorted(other).map(projectRow).join('') : '');
    }
    count += mode === 'az' ? ', A–Z' : ', most recently active first';
  }
  const html = `${note}${modes}
    <p class="pj-count">${count}</p>
    <div class="pj-rows">${body || '<p class="set-hint">No projects yet.</p>'}</div>`;
  if (html === indexHTML) return;
  indexHTML = html;
  indexEl.innerHTML = html;
}

indexEl.addEventListener('click', e => {
  const m = e.target.closest('[data-pjmode]');
  if (m) {
    mode = m.dataset.pjmode;
    try { localStorage.setItem('muxboard.pjmode', mode); } catch { /* private window */ }
    renderIndex();
    return;
  }
  const c = e.target.closest('[data-node]');
  if (c) {
    openState.set(c.dataset.node, c.dataset.open !== 'true');
    renderIndex();
  }
});

// Stars anywhere on a page pin and unpin.
document.addEventListener('click', e => {
  const b = e.target.closest('[data-pin]');
  if (b) togglePin(b.dataset.pin);
});

// Live dots on the index follow the poll.
export function renderProjectsLive() {
  if (page === 'projects' && projects) renderIndex();
}
