// The frame around the pages: the nav (a drawer on a phone, a side column that
// collapses to icons on a desktop), the app bar title and page switching.

import { acctLabel, renderAccountSettings } from './accounts.mjs';
import { boxLevel, renderBoxPage } from './box.mjs';
import { openHistoryPage } from './history.mjs';
import { openProject } from './project.mjs';
import { openReader } from './reader.mjs';
import { openProjectsPage, renderFinder } from './projects.mjs';
import { go, liveHash } from './router.mjs';
import { openSearch } from './search.mjs';
import { openSettingsPage } from './settings.mjs';
import { openToday } from './today.mjs';
import { openUsage } from './usage.mjs';
import { quotaText } from './quota.mjs';
import { state } from './state.mjs';
import { $, esc, fmtGB, wide } from './util.mjs';

const appEl = $('#app');
const navEl = $('#nav');
const scrim = $('#scrim');
const menuBtn = $('#menuBtn');
const navToggle = $('#navToggle');

// Expanded from 1440 px unless this browser saved a choice.
const roomy = matchMedia('(min-width: 1440px)');
const NAV_KEY = 'muxboard.nav';

const TITLES = { today: 'Today', live: 'Live sessions', projects: 'Projects', project: 'Project', history: 'History', usage: 'Usage', search: 'Search', reader: 'Conversation', accounts: 'Accounts', box: 'Box', settings: 'Settings' };

function savedNav() {
  try { return localStorage.getItem(NAV_KEY); } catch { return null; }
}

function applyNav() {
  const saved = savedNav();
  const collapsed = saved ? saved === 'collapsed' : !roomy.matches;
  appEl.dataset.nav = collapsed ? 'collapsed' : 'expanded';
  navToggle.setAttribute('aria-label', !wide.matches ? 'Close the menu'
    : collapsed ? 'Expand the menu' : 'Collapse the menu');
}

// focus moves into the drawer only when it was opened from the keyboard, so a
// tap shows no focus ring.
function setDrawer(open, focus = false) {
  open = open && !wide.matches;
  appEl.dataset.drawer = open ? 'open' : 'closed';
  scrim.hidden = !open;
  menuBtn.setAttribute('aria-expanded', String(open));
  if (open && focus) (navEl.querySelector('.navi.on') || navEl.querySelector('.navi'))?.focus({ preventScroll: true });
}

menuBtn.addEventListener('click', e => setDrawer(true, e.detail === 0));
scrim.addEventListener('click', () => setDrawer(false));
navToggle.addEventListener('click', () => {
  if (!wide.matches) return setDrawer(false);
  try { localStorage.setItem(NAV_KEY, appEl.dataset.nav === 'collapsed' ? 'expanded' : 'collapsed'); } catch {}
  applyNav();
});
wide.addEventListener('change', () => { setDrawer(false); applyNav(); });
roomy.addEventListener('change', applyNav);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && appEl.dataset.drawer === 'open') setDrawer(false);
});

// In-app links (#/…) go through the router, so the drawer closes and the Live
// link returns to the session last open on a desktop. Modified clicks keep
// the browser's own behaviour (new tab, new window).
document.addEventListener('click', e => {
  const a = e.target.closest('a[href^="#/"]');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  setDrawer(false);
  go(a.dataset.nav === 'live' ? liveHash() : a.getAttribute('href'));
});

export function startShell() {
  applyNav();
  setDrawer(false);
}

// Shows the route's page. entering is false when only the route's detail
// changed (a session or a settings tab), so forms are not reset.
export function showPage(route, entering) {
  for (const el of document.querySelectorAll('.page')) el.hidden = el.dataset.page !== route.page;
  const title = TITLES[route.page];
  $('#pageTitle').textContent = title;
  document.title = route.page === 'today' ? 'Muxboard' : `${title} · Muxboard`;
  for (const a of navEl.querySelectorAll('.navi[data-nav]')) {
    const on = a.dataset.nav === route.page;
    a.classList.toggle('on', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  renderFinder();
  if (route.page === 'today') openToday(route, entering);
  else if (route.page === 'settings') openSettingsPage(route.tab, entering);
  else if (route.page === 'accounts' && entering) renderAccountSettings();
  else if (route.page === 'box' && state) renderBoxPage();
  else if (route.page === 'projects') openProjectsPage();
  else if (route.page === 'project') openProject(route.key);
  else if (route.page === 'history') openHistoryPage(entering);
  else if (route.page === 'usage') openUsage(entering);
  else if (route.page === 'search') openSearch(route, entering);
  else if (route.page === 'reader') openReader(route);
}

// The nav's counts, from every poll.
export function renderNav() {
  const n = state.sessions.length;
  const need = state.sessions.filter(s => s.status === 'attention').length;
  $('#navLiveN').textContent = n ? String(n) : '';
  const dot = $('#navLiveDot');
  dot.hidden = !need;
  dot.title = need ? `${need} need${need > 1 ? '' : 's'} you` : '';
  $('#navAccounts').hidden = !state.accounts?.available;
  const quota = $('#navQuota');
  const names = Object.keys(state.quota || {});
  const qHtml = names.map(n => `<div class="nq"><span class="nq-name">${esc(acctLabel(n))}</span>${quotaText(n)}</div>`).join('');
  quota.hidden = !names.length;
  if (quota.innerHTML !== qHtml) quota.innerHTML = `<p class="nav-grp">Plan quota</p>${qHtml}`;

  const box = state.box;
  const boxN = $('#navBoxN');
  if (!box) { boxN.textContent = ''; return; }
  const lv = boxLevel(box);
  boxN.textContent = `${fmtGB(lv.used)}${lv.total ? `/${fmtGB(lv.total)}` : ''}`;
  boxN.className = `navi-n ${lv.mem}`;
  boxN.title = 'memory used / cap';
}
