// Polled server state, the offline and login screens, and the render pass.

import { renderAccountLine } from './accounts.mjs';
import { api, toast } from './api.mjs';
import { renderBox } from './box.mjs';
import { renderHistoryLive } from './history.mjs';
import { renderDetail, renderRows } from './live.mjs';
import { renderProjectLive } from './project.mjs';
import { renderFinder, renderProjectsLive } from './projects.mjs';
import { renderRestore } from './restore.mjs';
import { page } from './router.mjs';
import { refreshSettings } from './settings.mjs';
import { closeSheets, renderChips, renderFolders } from './sheets.mjs';
import { renderNav } from './shell.mjs';
import { renderTodayLive } from './today.mjs';
import { renderUpdate } from './update.mjs';
import { $ } from './util.mjs';

const offlineEl = $('#offline');

export let state = null;
let failures = 0;
let pollTimer = null;

// ------------------------------------------------------------------ polling

export async function poll() {
  clearTimeout(pollTimer);
  try {
    state = await api('/api/state');
    failures = 0;
    hideOffline();
    showLogin(false);
    render();
  } catch (e) {
    if (e.status === 401) return showLogin(true); // locked: stop polling until unlocked
    failures++;
    if (!state || failures >= 2) showOffline();
  }
  const delay = offlineEl.hidden ? 3500 : 3000;
  if (!document.hidden) pollTimer = setTimeout(poll, delay);
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

function showOffline() {
  offlineEl.hidden = false;
  $('#connDot').className = 'dot off';
  $('#offlineStatus').textContent = 'retrying automatically…';
  // Name the machine once we've ever reached it, even on a cold offline start.
  const host = state?.host || localStorage.getItem('muxboard.host');
  if (host) $('#offlineTitle').textContent = `${host} is unreachable`;
}
function hideOffline() {
  offlineEl.hidden = true;
  $('#connDot').className = 'dot on';
  $('#hostName').textContent = state.host;
  localStorage.setItem('muxboard.host', state.host);
}
$('#retryBtn').addEventListener('click', poll);

// -------------------------------------------------------------------- login

const loginEl = $('#login');

function showLogin(on) {
  if (loginEl.hidden !== on) return; // already in the right state
  loginEl.hidden = !on;
  if (on) {
    clearTimeout(pollTimer);
    offlineEl.hidden = true;
    $('#loginStatus').textContent = '';
    $('#loginPass').value = '';
    $('#loginPass').focus();
  }
}

$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const password = $('#loginPass').value;
  if (!password) return;
  $('#loginStatus').textContent = 'checking…';
  try {
    await api('/api/login', { method: 'POST', body: { password } });
    $('#loginPass').value = '';
    showLogin(false);
    poll();
  } catch (err) {
    $('#loginStatus').textContent = err.message;
    $('#loginPass').select();
  }
});

$('#logoutBtn').addEventListener('click', async () => {
  try {
    await api('/api/logout', { method: 'POST' });
    state = null;
    closeSheets();
    showLogin(true);
  } catch (err) {
    toast(err.message, true);
  }
});

// ----------------------------------------------------------------- render

function render() {
  renderNav();
  renderFinder();
  renderUpdate();
  renderRestore();
  renderBox();
  renderAccountLine();
  renderRows();
  renderDetail();
  renderFolders();
  renderChips();
  if (page === 'today') renderTodayLive();
  else if (page === 'settings') refreshSettings();
  else if (page === 'project') renderProjectLive();
  else if (page === 'projects') renderProjectsLive();
  else if (page === 'history') renderHistoryLive();
}

export const conf = () => state?.config || { roots: [], shortcuts: [] };
