// Hash routes: #/ and #/?day=YYYY-MM-DD (Today), #/live and #/live/<name>, #/projects, #/p/<key>, #/history,
// #/c/<id>?at=&agent=, #/search?q=&scope=&agents=, #/accounts, #/box, #/settings and #/settings/<tab>. Any other hash falls
// back to #/live, and the old form #<name> redirects to #/live/<name>.

import { renderDetail, renderRows } from './live.mjs';
import { showPage } from './shell.mjs';
import { state } from './state.mjs';
import { $, wide } from './util.mjs';

const appEl = $('#app');

// A parsed hash. legacy marks the old #<name> form and fallback a route no
// page serves yet; both get rewritten to the canonical hash.
export function parseHash(hash = location.hash) {
  const h = hash.replace(/^#/, '');
  const decode = s => { try { return decodeURIComponent(s) || null; } catch { return null; } };
  if (!h) return { page: 'today', name: null, day: null };
  if (!h.startsWith('/')) return { page: 'live', name: decode(h), legacy: true };
  const [path, query = ''] = h.split('?');
  const [, page, arg, ...rest] = path.split('/');
  if (!page) {
    const d = new URLSearchParams(query).get('day');
    return { page: 'today', name: null, day: /^\d{4}-\d\d-\d\d$/.test(d || '') ? d : null };
  }
  if (page === 'live') return { page, name: arg ? decode(arg) : null };
  if (page === 'accounts' || page === 'box' || page === 'projects' || page === 'history' || page === 'usage') return { page, name: null };
  // A project key is a path: encoded it is one segment, typed by hand several.
  const key = page === 'p' && arg ? decode([arg, ...rest].join('/')) : null;
  if (key) return { page: 'project', name: null, key };
  if (page === 'c' && arg) {
    const q = new URLSearchParams(query);
    const at = /^\d{1,9}$/.test(q.get('at') || '') ? Number(q.get('at')) : null;
    return { page: 'reader', name: null, id: decode(arg), at, agent: q.get('agent') || '' };
  }
  if (page === 'settings') return { page, name: null, tab: arg ? decode(arg) : null };
  if (page === 'search') {
    const p = new URLSearchParams(query);
    return { page, name: null, q: p.get('q') || '', scope: p.get('scope') || '', agents: p.get('agents') === 'main' ? 'main' : '' };
  }
  return { page: 'today', name: null, day: null, fallback: true };
}

const hashFor = name => name ? `#/live/${encodeURIComponent(name)}` : '#/live';

function hashOf(route) {
  if (route.page === 'today') return route.day ? `#/?day=${route.day}` : '#/';
  if (route.page === 'live') return hashFor(route.name);
  if (route.page === 'settings' && route.tab) return `#/settings/${encodeURIComponent(route.tab)}`;
  if (route.page === 'project') return `#/p/${encodeURIComponent(route.key)}`;
  if (route.page === 'reader') {
    const p = new URLSearchParams();
    if (route.at !== null) p.set('at', String(route.at));
    if (route.agent) p.set('agent', route.agent);
    return `#/c/${encodeURIComponent(route.id)}${p.size ? `?${p}` : ''}`;
  }
  if (route.page === 'search') {
    const p = new URLSearchParams();
    if (route.q) p.set('q', route.q);
    if (route.scope) p.set('scope', route.scope);
    if (route.agents) p.set('agents', route.agents);
    return `#/search${p.size ? `?${p}` : ''}`;
  }
  return `#/${route.page}`;
}

export function nameFromHash() {
  return parseHash().name;
}

export let page = null;       // the page shown: 'today', 'live', 'projects', 'project', 'history', 'usage', 'search', 'reader', 'accounts', 'box' or 'settings'
export let selected = null;   // name of the session shown in the detail pane
export let projectKey = null; // key of the project shown on the project page
let lastLive = null;          // the session last shown, for the Live link on a desktop

function apply(route) {
  const entering = route.page !== page;
  page = route.page;
  selected = page === 'live' ? route.name : null;
  projectKey = page === 'project' ? route.key : null;
  if (selected) lastLive = selected;
  appEl.dataset.page = page;
  appEl.dataset.view = selected ? 'detail' : 'list';
  showPage(route, entering);
  if (state && page === 'live') { renderRows(); renderDetail(); }
}

// Selection drives the URL hash so a reload lands on the same session, and on
// a phone the browser's back button returns to the list.
export function select(name, { replace = false } = {}) {
  const url = hashFor(name);
  if (replace || wide.matches || name === nameFromHash()) history.replaceState({ s: name }, '', url);
  else history.pushState({ s: name, pushed: true }, '', url);
  apply({ page: 'live', name });
}

// Goes to another page or tab; replace keeps it out of the history (a
// settings tab switch).
export function go(hash, { replace = false } = {}) {
  const route = parseHash(hash);
  const url = hashOf(route);
  if (replace || url === location.hash) history.replaceState(history.state, '', url);
  else history.pushState({ pushed: true }, '', url);
  apply(route);
}

// Where the Live link leads: on a desktop, back to the session last shown.
export function liveHash() {
  return wide.matches && lastLive ? hashFor(lastLive) : '#/live';
}

window.addEventListener('popstate', () => {
  const route = parseHash();
  if (route.legacy || route.fallback) history.replaceState(history.state, '', hashOf(route));
  apply(route);
});

$('#backBtn').addEventListener('click', () => {
  if (history.state?.pushed) history.back();
  else select(null, { replace: true });
});

// Canonicalises the first URL (redirecting the old #<name> form) and shows it.
export function startRouter() {
  const route = parseHash();
  history.replaceState({ s: route.name }, '', hashOf(route));
  apply(route);
}
