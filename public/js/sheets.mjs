// Bottom sheets: new session, send, move.

import { acctLabel } from './accounts.mjs';
import { api, toast } from './api.mjs';
import { doSend, relaunchSession } from './rows.mjs';
import { conf, poll, state } from './state.mjs';
import { $, esc, fmtTokens } from './util.mjs';

export const backdrop = $('#backdrop');
const newSheet = $('#newSheet');
const sendSheet = $('#sendSheet');
const nsSheet = $('#nsSheet');

let sendTargetName = null;

// Moving a session is a restart in the other account. The sheet asks how to
// carry the conversation over: resume it (the default; accounts share the
// transcripts), fresh + restore (offered for a context at or above
// warmHandoff.minTokens, as in the new session form) or a new conversation.
// Busy sessions are refused up front with the same rule the server applies.
const moveSheet = $('#moveSheet');
let moveTarget = null;
let moveSeq = 0;

const minTokens = () => conf().warmHandoff?.minTokens ?? 200000;

function drawMove() {
  const t = moveTarget;
  const opts = [];
  if (t.conversation || t.loading) opts.push(['resume', 'Resume this conversation']);
  if (t.conversation && t.ctx !== null && t.ctx >= minTokens()) opts.push(['restore', 'Fresh + restore']);
  opts.push(['new', 'Start a new conversation']);
  $('#moveHow').innerHTML = opts.map(([k, label]) =>
    `<button type="button" class="seg${t.carry === k ? ' on' : ''}" data-carry="${k}">${label}</button>`).join('');
  $('#moveHint').textContent = t.loading ? '' : !t.conversation ? 'This session has no saved conversation to carry over.'
    : t.ctx !== null && t.ctx >= minTokens()
      ? `This conversation holds ${fmtTokens(t.ctx)} tokens of context. Resuming reads all of it at full price once; fresh + restore starts empty and loads only what the restore command picks.`
      : t.carry === 'new' ? 'Nothing is sent; the old conversation stays in History.' : 'The new account reads the context once at full price.';
}

export function askMove(name, account) {
  const s = state.sessions.find(x => x.name === name);
  if (!s) return;
  if (state.claude?.pending?.includes(name)) return toast(`${name}: a restart is queued — move it after that`, true);
  if (s.status === 'working' || s.status === 'attention') {
    return toast(`${name} is ${s.status === 'working' ? 'working' : 'waiting for you'} — move it when it is idle`, true);
  }
  const killJobs = s.status === 'background';
  moveTarget = { name, account, killJobs, conversation: null, ctx: null, carry: 'resume', loading: true };
  $('#moveName').textContent = name;
  $('#moveText').innerHTML = `to <b>${esc(acctLabel(account))}</b>.` +
    (killJobs ? ' Its background shells and agents are killed.' : '');
  $('#moveGo').textContent = killJobs ? 'kill jobs and move' : 'move';
  drawMove();
  openSheet(moveSheet);
  const n = ++moveSeq;
  const mine = moveTarget;
  api(`/api/sessions/${encodeURIComponent(name)}/conversation`, { timeout: 15000 }).then(async r => {
    if (n !== moveSeq || mine !== moveTarget || !r.conversation) return;
    mine.conversation = r.conversation;
    const c = await api(`/api/conversations/${encodeURIComponent(r.conversation)}`, { timeout: 15000 });
    if (n !== moveSeq || mine !== moveTarget) return;
    mine.ctx = c.context?.length ? c.context.at(-1)[1] : 0;
  }).catch(() => {}).finally(() => {
    if (n !== moveSeq || mine !== moveTarget) return;
    mine.loading = false;
    if (!mine.conversation) mine.carry = 'new';
    drawMove();
  });
}

$('#moveHow').addEventListener('click', e => {
  const b = e.target.closest('button[data-carry]');
  if (!b || !moveTarget) return;
  moveTarget.carry = b.dataset.carry;
  drawMove();
});
$('#moveCancel').addEventListener('click', closeSheets);
$('#moveGo').addEventListener('click', () => {
  const t = moveTarget;
  closeSheets();
  if (t) relaunchSession(t.name, t.account, t.killJobs, t.carry);
});

// ------------------------------------------------------------------ sheets

export function openSheet(sheet) {
  backdrop.hidden = false;
  sheet.hidden = false;
}
export function closeSheets() {
  backdrop.hidden = true;
  newSheet.hidden = true;
  sendSheet.hidden = true;
  moveSheet.hidden = true;
  nsSheet.hidden = true;
}
backdrop.addEventListener('click', closeSheets);

// Drag a sheet downward to dismiss it. The first decisive move owns the
// gesture: dragging down while the sheet is at scroll-top is ours (claimed
// with preventDefault before the browser starts a scroll); anything else is
// the browser's. State resets on every touchstart so a cancelled or scrolled
// gesture can never leak into the next one.
for (const sheet of [newSheet, sendSheet, moveSheet, nsSheet]) {
  let startY = 0, delta = 0, mode = null; // null = undecided, 'drag' | 'scroll'
  let lastY = 0, lastT = 0, vel = 0;

  const settle = () => {
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
    mode = null;
    delta = 0;
  };

  sheet.addEventListener('touchstart', e => {
    mode = null;
    delta = 0;
    vel = 0;
    startY = lastY = e.touches[0].clientY;
    lastT = e.timeStamp;
    if (e.touches.length > 1 || e.target.closest('textarea, input')) mode = 'scroll';
  }, { passive: true });

  sheet.addEventListener('touchmove', e => {
    if (mode === 'scroll') return;
    const y = e.touches[0].clientY;
    const dy = y - startY;
    if (mode === null) {
      if (Math.abs(dy) < 6) return; // jitter — intent not clear yet
      mode = dy > 0 && sheet.scrollTop <= 1 ? 'drag' : 'scroll';
      if (mode === 'scroll') return;
    }
    if (!e.cancelable) return settle(); // browser already owns this gesture
    e.preventDefault();
    if (e.timeStamp > lastT) vel = (y - lastY) / (e.timeStamp - lastT);
    lastY = y;
    lastT = e.timeStamp;
    delta = Math.max(0, dy);
    sheet.classList.add('dragging');
    sheet.style.transform = `translateY(${delta}px)`;
  }, { passive: false });

  sheet.addEventListener('touchend', () => {
    if (mode !== 'drag') { mode = null; return; }
    sheet.classList.remove('dragging');
    const flick = vel > 0.6 && delta > 24;
    if (flick || delta > Math.min(160, sheet.offsetHeight * 0.3)) dismissSheet(sheet);
    else sheet.style.transform = '';
    mode = null;
    delta = 0;
  });

  sheet.addEventListener('touchcancel', settle);
}

// Slide the sheet off-screen from wherever the finger left it, then hide.
function dismissSheet(sheet) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    sheet.removeEventListener('transitionend', finish);
    closeSheets();
    sheet.style.transform = '';
  };
  sheet.addEventListener('transitionend', finish);
  setTimeout(finish, 240);
  sheet.style.transform = 'translateY(110%)';
}

$('#newBtn').addEventListener('click', () => openSheet(newSheet));

// Only touch the DOM when the list actually changed — the 3.5s poll must not
// replace nodes under the user's finger mid-gesture.
let folderListHTML = '';
export function renderFolders() {
  const multi = conf().roots.length > 1;
  const html = state.folders.map(f => `
    <button class="folder" data-path="${esc(f.path)}">
      <span class="f-name">${esc(f.name)}${multi ? `<span class="f-root">${esc(f.root)}</span>` : ''}</span>
      ${f.running ? `<span class="f-live">${f.running} live</span>` : ''}
      <span class="f-arrow">❯</span>
    </button>`).join('');
  if (html === folderListHTML) return;
  folderListHTML = html;
  $('#folderList').innerHTML = html;
  for (const el of $('#folderList').querySelectorAll('.folder')) {
    el.addEventListener('click', () => createSession(el.dataset.path));
  }
}

$('#customForm').addEventListener('submit', e => {
  e.preventDefault();
  const dir = $('#customDir').value.trim();
  if (dir) createSession(dir);
});

async function createSession(dir) {
  closeSheets();
  const cont = $('#resumeToggle').checked;
  try {
    const made = await api('/api/sessions', { method: 'POST', body: { dir, continue: cont } });
    toast(`${made.name} starting — appears in the Claude app shortly`);
    setTimeout(poll, 800);
  } catch (e) {
    toast(e.message, true);
  }
}

export function openSendSheet(name) {
  sendTargetName = name;
  $('#sendTarget').textContent = name;
  $('#sendText').value = '';
  openSheet(sendSheet);
}

$('#chips').addEventListener('click', e => {
  const chip = e.target.closest('.chip');
  if (!chip || !sendTargetName) return;
  closeSheets();
  if (chip.dataset.key) doSend(sendTargetName, { kind: 'key', key: chip.dataset.key }, `sent ${chip.textContent.trim()}`);
  else doSend(sendTargetName, { kind: 'command', text: chip.dataset.send }, `sent ${chip.dataset.send}`);
});

let chipsHTML = '';

export function renderChips() {
  const html = conf().shortcuts.map(s => s.key
    ? `<button class="chip" data-key="${esc(s.key)}">${esc(s.label)}</button>`
    : `<button class="chip" data-send="${esc(s.send)}">${esc(s.label)}</button>`).join('');
  if (html === chipsHTML) return;
  chipsHTML = html;
  $('#chips').innerHTML = html || '<span class="set-hint">No shortcuts yet — add some below.</span>';
}

$('#sendGo').addEventListener('click', () => {
  const text = $('#sendText').value.trim();
  if (!text || !sendTargetName) return;
  closeSheets();
  doSend(sendTargetName, { kind: text.startsWith('/') ? 'command' : 'text', text }, `sent to ${sendTargetName}`);
});
