// "New session here" on a project page: account, effort, a new conversation
// or a past one to resume, and the session's name. Resuming a context at or
// above warmHandoff.minTokens offers "Fresh + restore" beside "Resume",
// because resuming a large context costs a full cache write.

import { accountsShown, acctLabel } from './accounts.mjs';
import { quotaText } from './quota.mjs';
import { api, toast } from './api.mjs';
import { closeSheets, openSheet } from './sheets.mjs';
import { conf, poll, state } from './state.mjs';
import { $, age, esc, fmtTokens } from './util.mjs';

const sheet = $('#nsSheet');
const body = $('#nsBody');
const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

let f = null; // the form's state; null while the sheet is closed
let seq = 0;

export function openNewSession(dir, name) {
  begin(dir, name, {});
}

// The same form for one past conversation: resume mode with it picked, in the
// account it last ran in. `conv` is a /api/conversations/:id answer; how is
// 'resume' or 'restore'.
export function openResume(dir, name, conv, how = 'resume') {
  const names = state?.accounts?.names || [];
  const last = conv.accounts?.at(-1);
  begin(dir, name, {
    mode: 'resume', convs: [conv], picked: conv.id, how,
    ctx: conv.context?.length ? conv.context.at(-1)[1] : 0,
    account: names.includes(last) ? last : state?.accounts?.active || '',
  });
}

function begin(dir, name, preset) {
  f = {
    dir, mode: 'new', account: state?.accounts?.active || '', effort: 'default', name: '', nameEdited: false,
    accounts: null, convs: null, convError: null, picked: null, ctx: null, how: 'resume', busy: false, ...preset,
  };
  body.innerHTML = '';
  $('#nsProject').textContent = name;
  draw();
  openSheet(sheet);
  const n = ++seq;
  api(`/api/sessions/name?dir=${encodeURIComponent(dir)}`).then(r => {
    if (n !== seq || !f) return;
    f.name = r.name;
    const input = $('#nsName');
    if (input && !f.nameEdited) input.value = r.name;
  }).catch(() => {});
  // Sign-in state per account; without it every account stays selectable.
  api('/api/accounts', { timeout: 40000 }).then(r => {
    if (n !== seq || !f) return;
    f.accounts = r.accounts;
    draw();
  }).catch(() => {});
}

async function loadConvs() {
  const n = ++seq;
  const key = f.dir;
  try {
    const r = await api(`/api/conversations?project=${encodeURIComponent(key)}&limit=30`, { timeout: 15000 });
    if (n !== seq || !f) return;
    // Only conversations started in this very folder can be resumed here.
    f.convs = r.conversations.filter(c => !c.worktree && !c.live);
  } catch (e) {
    if (n !== seq || !f) return;
    f.convs = [];
    f.convError = e.message;
  }
  draw();
}

async function pick(id) {
  f.picked = id;
  f.ctx = null;
  f.how = 'resume';
  draw();
  const n = ++seq;
  try {
    const c = await api(`/api/conversations/${encodeURIComponent(id)}`, { timeout: 15000 });
    if (n !== seq || !f || f.picked !== id) return;
    f.ctx = c.context?.length ? c.context.at(-1)[1] : 0;
  } catch {
    if (n !== seq || !f || f.picked !== id) return;
    f.ctx = 0;
  }
  draw();
}

const loggedOut = name => f.accounts?.some(a => a.name === name && a.loggedIn === false);
const minTokens = () => conf().warmHandoff?.minTokens ?? 200000;
const chip = (on, attrs, label, off = false) =>
  `<button type="button" class="ns-chip${on ? ' on' : ''}" ${attrs}${off ? ' disabled' : ''}>${label}</button>`;

function draw() {
  if (!f) return;
  const names = state?.accounts?.names || [];
  const acct = accountsShown() && names.length ? `
    <p class="ns-label">Account</p>
    <div class="ns-chips">${names.map(n =>
      chip(f.account === n, `data-account="${esc(n)}"`, esc(acctLabel(n)) + (quotaText(n) ? ` <span class="ns-q">${quotaText(n)}</span>` : '') + (loggedOut(n) ? ' · logged out' : ''), loggedOut(n))).join('')}</div>` : '';
  const effort = `
    <p class="ns-label">Effort</p>
    <div class="ns-chips">${EFFORTS.map(e => chip(f.effort === e, `data-effort="${e}"`, e)).join('')}</div>`;
  const mode = `
    <div class="segments ns-modes">
      <button type="button" class="seg${f.mode === 'new' ? ' on' : ''}" data-mode="new">A new conversation</button>
      <button type="button" class="seg${f.mode === 'resume' ? ' on' : ''}" data-mode="resume">Resume a past one</button>
    </div>`;
  let pickerHtml = '';
  if (f.mode === 'resume') {
    if (!f.convs) pickerHtml = '<p class="set-hint">Loading conversations…</p>';
    else if (!f.convs.length) {
      pickerHtml = `<p class="set-hint">${f.convError ? `History could not be loaded: ${esc(f.convError)}` : 'No past conversation here can be resumed.'}</p>`;
    } else {
      pickerHtml = `<div class="ns-convs" role="listbox" aria-label="Past conversations">${f.convs.map(c => `
        <button type="button" class="ns-conv${f.picked === c.id ? ' on' : ''}" role="option" aria-selected="${f.picked === c.id}" data-conv="${esc(c.id)}">
          <span class="ns-conv-title">${esc(c.title || 'Untitled conversation')}</span>
          <span class="ns-conv-meta">${esc(age(c.end || c.start))} ago · ${c.turns} turn${c.turns === 1 ? '' : 's'} · ${fmtTokens(c.tokens)}</span>
        </button>`).join('')}</div>`;
    }
    if (f.picked && f.ctx !== null && f.ctx >= minTokens()) {
      pickerHtml += `
        <div class="segments ns-how">
          <button type="button" class="seg${f.how === 'resume' ? ' on' : ''}" data-how="resume">Resume</button>
          <button type="button" class="seg${f.how === 'restore' ? ' on' : ''}" data-how="restore">Fresh + restore</button>
        </div>
        <p class="set-hint">This conversation holds ${esc(fmtTokens(f.ctx))} tokens of context. Resuming reads all of it at full price once; fresh + restore starts empty and loads only what the restore command picks.</p>`;
    }
  }
  const ready = f.mode === 'new' || (f.picked && f.ctx !== null);
  const go = f.mode === 'new' ? 'start' : f.how === 'restore' ? 'start fresh + restore' : 'resume';
  // The name field keeps what the user typed across redraws.
  const typed = $('#nsName') ? $('#nsName').value : f.name;
  body.innerHTML = `${acct}${effort}${mode}${pickerHtml}
    <label class="field ns-name"><span>Name</span>
      <input id="nsName" value="${esc(typed)}" maxlength="40" autocomplete="off" spellcheck="false" enterkeyhint="go" aria-label="Session name">
    </label>
    <button type="button" id="nsGo" class="cta"${ready && !f.busy ? '' : ' disabled'}>${go}</button>`;
}

body.addEventListener('input', e => {
  if (e.target.id === 'nsName') { f.nameEdited = true; f.name = e.target.value; }
});

body.addEventListener('click', e => {
  const t = e.target.closest('button');
  if (!t || !f) return;
  if (t.dataset.account) { f.account = t.dataset.account; return draw(); }
  if (t.dataset.effort) { f.effort = t.dataset.effort; return draw(); }
  if (t.dataset.mode) {
    f.mode = t.dataset.mode;
    draw();
    if (f.mode === 'resume' && !f.convs) loadConvs();
    return;
  }
  if (t.dataset.conv) return pick(t.dataset.conv);
  if (t.dataset.how) { f.how = t.dataset.how; return draw(); }
  if (t.id === 'nsGo') submit();
});

body.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'nsName') { e.preventDefault(); if (!$('#nsGo').disabled) submit(); }
});

async function submit() {
  const req = { dir: f.dir, name: $('#nsName').value.trim() || undefined };
  if (f.account) req.account = f.account;
  if (f.effort !== 'default') req.effort = f.effort;
  if (f.mode === 'resume') {
    req.resume = f.picked;
    if (f.how === 'restore') req.restore = true;
  }
  f.busy = true;
  draw();
  try {
    const made = await api('/api/sessions', { method: 'POST', body: req });
    closeSheets();
    f = null;
    toast(`${made.name} starting${made.restore ? ' — the restore command follows once its prompt is up' : ''}`);
    setTimeout(poll, 800);
  } catch (e) {
    f.busy = false;
    draw();
    toast(e.message, true);
  }
}

// A dismissed sheet drops its form, so late answers do nothing.
new MutationObserver(() => { if (sheet.hidden) { f = null; seq++; } }).observe(sheet, { attributes: true, attributeFilter: ['hidden'] });
