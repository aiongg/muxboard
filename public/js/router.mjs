// Hash routes. Only #/live and #/live/<name> exist; any other hash falls back to #/live,
// and the old form #<name> redirects to #/live/<name>.

import { renderDetail, renderRows } from './live.mjs';
import { state } from './state.mjs';
import { $, wide } from './util.mjs';

const appEl = $('#app');

// A parsed hash: page is always 'live' for now. legacy marks the old #<name>
// form and fallback a route no page serves yet; both get rewritten to the
// canonical hash.
export function parseHash(hash = location.hash) {
  const h = hash.replace(/^#/, '');
  const decode = s => { try { return decodeURIComponent(s) || null; } catch { return null; } };
  if (!h) return { page: 'live', name: null };
  if (!h.startsWith('/')) return { page: 'live', name: decode(h), legacy: true };
  const [path] = h.split('?');
  const [, page, name] = path.split('/');
  if (page === 'live') return { page: 'live', name: name ? decode(name) : null };
  return { page: 'live', name: null, fallback: true };
}

const hashFor = name => name ? `#/live/${encodeURIComponent(name)}` : '#/live';

// Selection drives the URL hash so a reload lands on the same session, and on
// a phone the browser's back button returns to the list.
export function nameFromHash() {
  return parseHash().name;
}

export let selected = null;   // name of the session shown in the detail pane

export function select(name, { replace = false } = {}) {
  selected = name;
  const url = hashFor(name);
  if (replace || wide.matches || name === nameFromHash()) history.replaceState({ s: name }, '', url);
  else history.pushState({ s: name, pushed: true }, '', url);
  appEl.dataset.view = name ? 'detail' : 'list';
  if (state) { renderRows(); renderDetail(); }
}

window.addEventListener('popstate', () => {
  const route = parseHash();
  if (route.legacy || route.fallback) history.replaceState(history.state, '', hashFor(route.name));
  selected = route.name;
  appEl.dataset.view = selected ? 'detail' : 'list';
  if (state) { renderRows(); renderDetail(); }
});

$('#backBtn').addEventListener('click', () => {
  if (history.state?.pushed) history.back();
  else select(null, { replace: true });
});

// Canonicalises the first URL (redirecting the old #<name> form) and selects.
export function startRouter() {
  select(nameFromHash(), { replace: true });
}
