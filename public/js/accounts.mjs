// Account badges and groups, the accounts settings tab and the login flow.

import { api, toast } from './api.mjs';
import { stillRunning } from './live.mjs';
import { openSettings, saveConfig } from './settings.mjs';
import { closeSheets } from './sheets.mjs';
import { conf, poll, state } from './state.mjs';
import { $, esc } from './util.mjs';

// --------------------------------------------------------------- accounts
// Which Claude account each session runs in, and which one a new session
// would get. All of it stays out of sight for a setup with a single account.

export function accountsShown() {
  const a = state?.accounts || {};
  return !!(a.available || (a.active && a.active !== 'default') ||
    state.sessions.some(s => s.account && s.account !== 'default'));
}

// Accounts show their label from the config, else their name.
export const acctLabel = name => {
  const labels = conf().accounts?.labels;
  return labels && Object.hasOwn(labels, name) && labels[name] || name;
};

// True when the session runs in an account other than the one new sessions use.
function otherAccount(s) {
  const active = state?.accounts?.active;
  return !!(active && s.account && s.account !== active);
}

export function accountBadge(s) {
  if (!s.account || !accountsShown()) return '';
  const other = otherAccount(s);
  const title = other ? `account ${s.account} — new sessions start in ${state.accounts.active}` : `account ${s.account}`;
  return `<span class="badge acct${other ? ' other' : ''}" title="${esc(title)}">${esc(acctLabel(s.account))}</span>`;
}

let accountLineHTML = '';
export function renderAccountLine() {
  const el = $('#accountLine');
  const active = state.accounts?.active;
  const show = accountsShown() && !!active;
  el.hidden = !show;
  const html = show ? `<span>new sessions: <b>${esc(acctLabel(active))}</b></span>` +
    (state.accounts.available ? '<button class="linkbtn" id="accountChange">change</button>' : '') : '';
  if (html === accountLineHTML) return;
  accountLineHTML = html;
  el.innerHTML = html;
  $('#accountChange')?.addEventListener('click', () => { closeSheets(); openSettings('accounts'); });
}


// The accounts tab: one row per name the list command prints, with its
// sign-in state, fetched each time the tab opens.
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const LOGIN_CODE = /^[A-Za-z0-9#_.~+\/=-]{1,512}$/;
let accountsData = null;

export async function renderAccountSettings() {
  const list = $('#accountList');
  if (!accountsData) list.innerHTML = '<p class="set-hint">loading…</p>';
  let data;
  try {
    data = await api('/api/accounts', { timeout: 40000 });
  } catch (e) {
    accountsData = null;
    $('#accountAddForm').hidden = true;
    list.innerHTML = `<p class="set-hint">${e.status === 503 ? 'Accounts are unavailable.' : esc(e.message)}</p>`;
    return;
  }
  accountsData = data;
  // A login still waiting on the server (muxboard reloaded, or the tab was
  // left) gets its code box back.
  const pending = data.accounts.find(a => a.login);
  if (pending && loginBox.hidden) showSignIn(pending.name, pending.login);
  $('#accountAddForm').hidden = !data.canAdd;
  // A login lasts about a month; flag the last week so it can be renewed early.
  const loginExpiry = ms => {
    if (!ms) return '';
    const days = (ms - Date.now()) / 86_400_000;
    if (days <= 0) return ' · <span class="acct-exp out">login expired</span>';
    const when = new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
    return ` · <span class="acct-exp${days < 7 ? ' soon' : ''}">login until ${esc(when)}</span>`;
  };
  list.innerHTML = data.accounts.map(a => {
    const mark = a.loggedIn == null ? '' : a.loggedIn
      ? '<span class="acct-state in">logged in</span>' : '<span class="acct-state out">not logged in</span>';
    const meta = [a.name, a.email, a.plan].filter(Boolean).map(esc).join(' · ') + loginExpiry(a.expires);
    return `
    <div class="acctrow">
      <div class="acct-head">
        <input class="acct-label" data-label="${esc(a.name)}" value="${esc(a.label ?? '')}" placeholder="${esc(a.name)}"
               maxlength="32" autocomplete="off" spellcheck="false" enterkeyhint="done" aria-label="Label for ${esc(a.name)}">
        ${mark}
      </div>
      <div class="acct-meta">${meta}</div>
      <div class="acct-actions">
        ${a.active ? '<span class="setrow-on">new sessions</span>'
          : data.canUse ? `<button class="btn small" data-account="${esc(a.name)}">use</button>` : ''}
        ${a.canLogin ? `<button class="btn small" data-login="${esc(a.name)}">log in</button>` : ''}
      </div>
    </div>`;
  }).join('') || '<p class="set-hint">The list command printed no accounts.</p>';

  for (const input of list.querySelectorAll('[data-label]')) {
    input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); });
    input.addEventListener('change', () => saveLabel(input.dataset.label, input.value));
  }
  for (const b of list.querySelectorAll('[data-account]')) {
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const r = await api('/api/accounts/active', { method: 'POST', body: { name: b.dataset.account }, timeout: 30000 });
        toast(`new sessions: ${r.active ? acctLabel(r.active) : '?'}`);
        poll();
        renderAccountSettings();
      } catch (e) {
        b.disabled = false;
        toast(`account switch ${stillRunning(e)}`, true);
      }
    });
  }
  for (const b of list.querySelectorAll('[data-login]')) {
    b.addEventListener('click', () => startLogin(b.dataset.login, b));
  }
}

async function saveLabel(name, value) {
  const accounts = conf().accounts || {};
  const labels = { ...accounts.labels, [name]: value.trim() };
  if (await saveConfig({ ...conf(), accounts: { ...accounts, labels } })) toast('label saved');
}

$('#accountAddForm').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#accountAddInput');
  const name = input.value.trim();
  if (!ACCOUNT_NAME.test(name)) return toast('lowercase letters, digits, - and _ only', true);
  const btn = e.submitter;
  if (btn) btn.disabled = true;
  try {
    await api('/api/accounts', { method: 'POST', body: { name }, timeout: 40000 });
    input.value = '';
    toast(`account ${name} added`);
    renderAccountSettings();
  } catch (err) {
    toast(`add account ${stillRunning(err)}`, true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

// Logging in: the server starts `claude auth login` and returns its sign-in
// URL; the user signs in on this device and pastes back the code it shows.
// The code is only ever sent to the server, never kept here.
let loginName = null;
const loginBox = $('#loginBox');

let loginUrl = null;

function showSignIn(name, url) {
  const reopened = loginName === name && loginUrl === url;
  loginName = name;
  loginUrl = url;
  $('#loginTitle').textContent = `Log in: ${acctLabel(name)}`;
  $('#loginUrl').href = url;
  $('#loginUrlText').textContent = url;
  if (!reopened) $('#loginCode').value = '';
  $('#loginPaste').hidden = !navigator.clipboard?.readText;
  loginBox.hidden = false;
  loginBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

$('#loginPaste').addEventListener('click', async () => {
  try {
    $('#loginCode').value = (await navigator.clipboard.readText()).trim();
  } catch {
    toast('could not read the clipboard; paste into the field', true);
  }
});

async function startLogin(name, btn) {
  btn.disabled = true;
  try {
    const { url } = await api(`/api/accounts/${encodeURIComponent(name)}/login`, { method: 'POST', timeout: 40000 });
    showSignIn(name, url);
  } catch (e) {
    toast(`log in: ${stillRunning(e)}`, true);
  } finally {
    btn.disabled = false;
  }
}

function closeLogin() {
  loginName = null;
  loginUrl = null;
  loginBox.hidden = true;
  $('#loginCode').value = '';
}

$('#loginCopy').addEventListener('click', async () => {
  const url = loginUrl;
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    // The clipboard API needs a secure context; plain-http tailnet access falls back to a selection.
    const ta = Object.assign(document.createElement('textarea'), { value: url });
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast('link copied');
});

$('#acctLoginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#loginCode');
  const code = input.value.trim();
  if (!LOGIN_CODE.test(code)) return toast('that does not look like a sign-in code', true);
  const name = loginName;
  const btn = e.submitter;
  if (btn) btn.disabled = true;
  input.value = '';
  try {
    const r = await api(`/api/accounts/${encodeURIComponent(name)}/login/code`, { method: 'POST', body: { code }, timeout: 60000 });
    closeLogin();
    if (r.loggedIn) toast(`${acctLabel(name)}: logged in${r.email ? ` as ${r.email}` : ''}`);
    else toast(`${acctLabel(name)}: ${r.error || 'not logged in'}`, true);
    renderAccountSettings();
  } catch (err) {
    toast(`log in: ${stillRunning(err)}`, true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('#loginCancel').addEventListener('click', () => {
  const name = loginName;
  closeLogin();
  if (name) api(`/api/accounts/${encodeURIComponent(name)}/login`, { method: 'DELETE' }).catch(() => {});
});
