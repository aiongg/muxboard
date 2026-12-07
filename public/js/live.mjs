// The session list, the selected session's screen and its actions.

import { accountBadge, accountsShown, acctLabel } from './accounts.mjs';
import { api, toast } from './api.mjs';
import { boxBadges } from './box.mjs';
import { page, select, selected } from './router.mjs';
import { askMove, backdrop, closeSheets, openSendSheet } from './sheets.mjs';
import { poll, state } from './state.mjs';
import { $, age, esc, wide } from './util.mjs';

const rowsEl = $('#rows');
const emptyEl = $('#empty');
const detailBody = $('#detailBody');
const detailEmpty = $('#detailEmpty');
const screenEl = $('#dScreen');
const screenText = $('#dScreenText');

export let sendRect = null; // where the send button last laid out, while a session was open

const armed = new Map();      // "stop:name" / "fresh:name" / "restart:name" -> disarm timer for two-tap confirm

// ------------------------------------------------------------------- list

// Rows render incrementally — nodes are reused across polls, so a refresh
// never resets the list's scroll position or interrupts a scroll gesture.
// With several accounts the rows sit in one collapsible group per account.
export function renderRows() {
  if (drag) { renderAfterDrag = true; return; } // never move nodes under a dragged row
  const sessions = state.sessions;
  emptyEl.hidden = sessions.length > 0;
  const rowByName = new Map();
  for (const el of rowsEl.querySelectorAll('.row')) rowByName.set(el.dataset.name, el);
  const groups = accountGroups(sessions);
  rowsEl.classList.toggle('grouped', !!groups);

  if (!groups) {
    trimAfter(rowsEl, fillRows(rowsEl, sessions, rowByName));
  } else {
    const secByAcct = new Map();
    for (const el of rowsEl.querySelectorAll(':scope > .acct-group')) secByAcct.set(el.dataset.account, el);
    let prev = null;
    for (const g of groups) {
      let sec = secByAcct.get(g.account);
      if (sec) secByAcct.delete(g.account);
      else sec = createGroup(g.account);
      const want = prev ? prev.nextElementSibling : rowsEl.firstElementChild;
      if (sec !== want) rowsEl.insertBefore(sec, want);
      updateGroup(sec, g);
      const box = sec.querySelector('.group-rows');
      trimAfter(box, fillRows(box, g.sessions, rowByName));
      prev = sec;
    }
    trimAfter(rowsEl, prev);
  }
  for (const gone of rowByName.values()) gone.remove();
}

// Places the rows for list in order at the start of box and returns the last.
// Rows taken from rowByName are removed from it; the rest are left for the caller.
function fillRows(box, list, rowByName) {
  let prev = null;
  for (const s of list) {
    let row = rowByName.get(s.name);
    if (row) rowByName.delete(s.name);
    else row = createRow(s);
    const want = prev ? prev.nextElementSibling : box.firstElementChild;
    if (row !== want) box.insertBefore(row, want);
    updateRow(row, s);
    prev = row;
  }
  return prev;
}

function trimAfter(box, last) {
  let el = last ? last.nextElementSibling : box.firstElementChild;
  while (el) { const next = el.nextElementSibling; el.remove(); el = next; }
}

// One group per account that can take a session (state.accounts.names), plus
// any account a session runs in that is not on that list. The account new
// sessions start in comes first. Null when there is nothing to group.
function accountGroups(sessions) {
  if (!accountsShown()) return null;
  const targets = state.accounts?.names || [];
  const order = [...targets];
  for (const s of sessions) if (!order.includes(acctOf(s))) order.push(acctOf(s));
  if (order.length < 2) return null;
  const active = state.accounts?.active;
  if (order.includes(active)) order.unshift(...order.splice(order.indexOf(active), 1));
  return order.map(account => ({
    account,
    target: targets.includes(account),
    active: account === active,
    sessions: sessions.filter(s => acctOf(s) === account),
  }));
}
const acctOf = s => s.account || 'default';

const collapsed = new Set(JSON.parse(localStorage.getItem('muxboard.collapsed') || '[]'));

function createGroup(account) {
  const sec = document.createElement('section');
  sec.className = 'acct-group';
  sec.dataset.account = account;
  sec.innerHTML = `
    <button class="group-head" aria-expanded="true">
      <span class="group-chev" aria-hidden="true">▾</span>
      <span class="group-name"></span>
      <span class="group-tag" hidden>new sessions</span>
      <span class="group-sum"></span>
      <span class="group-count"></span>
    </button>
    <div class="group-rows"></div>
    <p class="group-empty"></p>`;
  sec.querySelector('.group-head').addEventListener('click', () => {
    if (collapsed.has(account)) collapsed.delete(account); else collapsed.add(account);
    localStorage.setItem('muxboard.collapsed', JSON.stringify([...collapsed]));
    renderRows();
  });
  return sec;
}

function updateGroup(sec, g) {
  const shut = collapsed.has(g.account);
  sec.classList.toggle('collapsed', shut);
  sec.classList.toggle('target', g.target);
  sec.querySelector('.group-head').setAttribute('aria-expanded', String(!shut));
  const label = acctLabel(g.account);
  sec.querySelector('.group-name').innerHTML = esc(label) +
    (label !== g.account ? ` <span class="group-id">${esc(g.account)}</span>` : '');
  sec.querySelector('.group-tag').hidden = !g.active;
  // Collapsed groups still say whether something in them waits or works.
  const n = st => g.sessions.filter(s => s.status === st).length;
  const sum = [['attention', n('attention')], ['working', n('working')]]
    .filter(([, c]) => c).map(([st, c]) => `<span class="status ${st}" title="${st}"></span>${c}`).join(' ');
  const sumEl = sec.querySelector('.group-sum');
  if (sumEl.innerHTML !== sum) sumEl.innerHTML = sum;
  sec.querySelector('.group-count').textContent = g.sessions.length;
  const empty = sec.querySelector('.group-empty');
  empty.hidden = g.sessions.length > 0;
  empty.textContent = g.target ? 'no sessions — drag one here' : 'no sessions';
}

// ------------------------------------------------------------ drag to move
// A row dragged onto another account's group restarts that session there.
// Touch starts a drag with a long press, so a swipe still scrolls the list;
// a mouse starts one by moving a few pixels with the button down.

const LONG_PRESS_MS = 380;
const listScroll = $('#listScroll');
let drag = null;          // { row, name, from, ghost, dx, dy, x, y, over, raf }
let press = null;         // a touch or mouse press that may become a drag
let renderAfterDrag = false;
let swallowClick = false; // the click that ends a drag must not open the row

function startDrag(row, x, y) {
  const r = row.getBoundingClientRect();
  const ghost = row.cloneNode(true);
  ghost.classList.add('drag-ghost');
  ghost.removeAttribute('data-name');
  ghost.style.width = `${r.width}px`;
  document.body.append(ghost);
  drag = { row, name: row.dataset.name, from: row.closest('.acct-group')?.dataset.account,
    ghost, dx: x - r.left, dy: y - r.top, x, y, over: null, raf: 0 };
  row.classList.add('dragging');
  rowsEl.classList.add('drag-active');
  navigator.vibrate?.(12);
  moveDrag(x, y);
  drag.raf = requestAnimationFrame(autoScroll);
}

function moveDrag(x, y) {
  drag.x = x; drag.y = y;
  drag.ghost.style.transform = `translate(${x - drag.dx}px, ${y - drag.dy}px)`;
  const sec = document.elementFromPoint(x, y)?.closest('#rows > .acct-group');
  const over = sec && sec.classList.contains('target') && sec.dataset.account !== drag.from ? sec : null;
  if (over === drag.over) return;
  drag.over?.classList.remove('drop');
  over?.classList.add('drop');
  drag.over = over;
}

// Near the top or bottom edge of the list, scroll it so far groups come into reach.
function autoScroll() {
  if (!drag) return;
  const r = listScroll.getBoundingClientRect();
  const edge = 56;
  const up = drag.y - r.top, down = r.bottom - drag.y;
  const step = up < edge ? -Math.ceil((edge - up) / 4) : down < edge ? Math.ceil((edge - down) / 4) : 0;
  if (step) { listScroll.scrollTop += step; moveDrag(drag.x, drag.y); }
  drag.raf = requestAnimationFrame(autoScroll);
}

function endDrag(drop) {
  if (!drag) return;
  const { row, name, over, ghost, raf } = drag;
  cancelAnimationFrame(raf);
  ghost.remove();
  row.classList.remove('dragging');
  over?.classList.remove('drop');
  rowsEl.classList.remove('drag-active');
  drag = null;
  swallowClick = true;
  if (renderAfterDrag) { renderAfterDrag = false; renderRows(); }
  if (drop && over) askMove(name, over.dataset.account);
}

const canDrag = row => rowsEl.classList.contains('grouped') && !!row && !drag;

rowsEl.addEventListener('click', e => {
  if (!swallowClick) return;
  swallowClick = false;
  e.stopPropagation();
  e.preventDefault();
}, true);
// A long press would otherwise open the browser's menu or select text.
rowsEl.addEventListener('contextmenu', e => {
  if (rowsEl.classList.contains('grouped') && e.target.closest('.row')) e.preventDefault();
});

rowsEl.addEventListener('touchstart', e => {
  swallowClick = false; // a drag that ended without a click leaves this set
  const row = e.target.closest('.row');
  if (e.touches.length !== 1 || !canDrag(row)) { clearTimeout(press?.timer); press = null; return; }
  const t = e.touches[0];
  press = { row, x: t.clientX, y: t.clientY,
    timer: setTimeout(() => { if (press) startDrag(press.row, press.x, press.y); press = null; }, LONG_PRESS_MS) };
}, { passive: true });

rowsEl.addEventListener('touchmove', e => {
  const t = e.touches[0];
  if (press && Math.hypot(t.clientX - press.x, t.clientY - press.y) > 8) {
    clearTimeout(press.timer); // a swipe: the list scrolls
    press = null;
  }
  if (!drag) return;
  if (e.cancelable) e.preventDefault();
  moveDrag(t.clientX, t.clientY);
}, { passive: false });

rowsEl.addEventListener('touchend', () => {
  clearTimeout(press?.timer);
  press = null;
  endDrag(true);
});
rowsEl.addEventListener('touchcancel', () => {
  clearTimeout(press?.timer);
  press = null;
  endDrag(false);
});

rowsEl.addEventListener('pointerdown', e => {
  if (e.pointerType !== 'mouse' || e.button !== 0) return;
  swallowClick = false;
  const row = e.target.closest('.row');
  if (canDrag(row)) press = { row, x: e.clientX, y: e.clientY, mouse: true };
});
window.addEventListener('pointermove', e => {
  if (e.pointerType !== 'mouse') return;
  if (press?.mouse && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5) {
    startDrag(press.row, press.x, press.y);
    press = null;
  }
  if (drag) moveDrag(e.clientX, e.clientY);
});
window.addEventListener('pointerup', e => {
  if (e.pointerType !== 'mouse') return;
  if (press?.mouse) press = null;
  endDrag(true);
});
window.addEventListener('keydown', e => { if (e.key === 'Escape' && drag) endDrag(false); });

function createRow(s) {
  const tpl = document.createElement('template');
  tpl.innerHTML = `
  <button class="row" data-name="${esc(s.name)}">
    <span class="status"></span>
    <span class="row-body">
      <span class="row-top"><span class="row-name">${esc(s.name)}</span><span class="age"></span></span>
      <span class="row-sub"></span>
      <span class="row-last"></span>
    </span>
    <span class="row-arrow" aria-hidden="true">❯</span>
  </button>`;
  const row = tpl.content.firstElementChild;
  row.addEventListener('click', () => select(s.name));
  return row;
}

function updateRow(row, s) {
  row.classList.toggle('on', s.name === selected);
  row.setAttribute('aria-current', s.name === selected ? 'true' : 'false');
  const dot = row.querySelector('.status');
  dot.className = `status ${s.status}`;
  dot.title = s.status;
  row.querySelector('.age').textContent = age(s.createdAt);
  // Grouped rows sit under their account's header, so they carry no account badge.
  row.querySelector('.row-sub').innerHTML = `<span class="row-repo">${esc(s.repo)}</span>${badges(s, !rowsEl.classList.contains('grouped'))}`;
  // The last thing on screen, so a glance at the list says what each one is up to.
  const last = s.peek.map(l => l.trim()).filter(Boolean).at(-1) || '';
  row.querySelector('.row-last').textContent = last;
}

function badges(s, withAccount = true) {
  return `${withAccount ? accountBadge(s) : ''}${boxBadges(s)}${s.remoteControl ? '<span class="badge app">app</span>' : ''}
      ${s.attached ? '<span class="badge tty">tty</span>' : ''}
      ${s.status === 'attention' ? '<span class="badge state-word">needs you</span>' : ''}
      ${state.claude?.pending?.includes(s.name) ? '<span class="badge queued">restart queued</span>'
        : s.stale ? `<span class="badge stale">${esc(s.version || 'old')}</span>` : ''}`;
}

// ----------------------------------------------------------------- detail

let shownName = null; // which session the detail pane currently displays

export function renderDetail() {
  if (page !== 'live') return; // other pages leave the selection alone
  const s = selected && state.sessions.find(x => x.name === selected);
  if (!s) {
    if (selected) {
      // The session we were looking at is gone (stopped, or never existed).
      select(null, { replace: true });
      return;
    }
    if (!selected && wide.matches && state.sessions.length) {
      select(state.sessions[0].name, { replace: true }); // never an empty pane on desktop
      return;
    }
    detailBody.hidden = true;
    detailEmpty.hidden = false;
    shownName = null;
    return;
  }
  detailEmpty.hidden = true;
  detailBody.hidden = false;
  const fresh = shownName !== s.name;
  shownName = s.name;

  const dot = $('#dStatus');
  dot.className = `status ${s.status}`;
  dot.title = s.status;
  $('#dName').textContent = s.name;
  $('#dAge').textContent = age(s.createdAt);
  $('#dMeta').innerHTML = `<span>${esc(s.repo)}</span>${badges(s)}`;
  renderRestartAccounts(s, fresh);
  renderHandoff(s);
  if (!controlSaving) $('#dControl').checked = !!s.control;

  // The screen sticks to the bottom like a terminal: follow new output unless
  // the user has scrolled up to read.
  const text = s.peek.join('\n');
  if (fresh || screenText.textContent !== text) {
    const stick = fresh || screenEl.scrollTop + screenEl.clientHeight >= screenEl.scrollHeight - 8;
    screenText.textContent = text;
    if (stick) screenEl.scrollTop = screenEl.scrollHeight;
  }
  syncActionButtons();
  sendRect = $('#sendBtn').getBoundingClientRect();
}

// Warm handoff: the per-session switch, and when this idle period's handoff
// went out. A tap is shown at once; polls don't overwrite it until the server
// has answered.
let handoffSaving = false;

function renderHandoff(s) {
  const h = s.handoff || { enabled: false, sentAt: null };
  if (!handoffSaving) $('#dHandoff').checked = h.enabled;
  const sent = $('#dHandoffSent');
  sent.hidden = !h.sentAt;
  if (h.sentAt) {
    sent.textContent = `handoff sent ${new Date(h.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  }
}

$('#dHandoff').addEventListener('change', async e => {
  const name = selected;
  const enabled = e.target.checked;
  handoffSaving = true;
  try {
    await api(`/api/sessions/${encodeURIComponent(name)}/handoff`, { method: 'POST', body: { enabled } });
    toast(`${name}: auto handoff ${enabled ? 'on' : 'off'}`);
  } catch (err) {
    e.target.checked = !enabled;
    toast(err.message, true);
  } finally {
    handoffSaving = false;
    poll();
  }
});

// "may manage sessions": lets the muxboard command, run from this session,
// create and restart other sessions.
let controlSaving = false;
$('#dControl').addEventListener('change', async e => {
  const name = selected;
  const enabled = e.target.checked;
  controlSaving = true;
  try {
    await api(`/api/sessions/${encodeURIComponent(name)}/control`, { method: 'POST', body: { enabled } });
    toast(`${name}: ${enabled ? 'may' : 'may not'} manage other sessions`);
  } catch (err) {
    e.target.checked = !enabled;
    toast(err.message, true);
  } finally {
    controlSaving = false;
    poll();
  }
});

// ----------------------------------------------------------------- actions

export async function doSend(name, payload, doneMsg) {
  try {
    await api(`/api/sessions/${encodeURIComponent(name)}/keys`, { method: 'POST', body: payload });
    if (doneMsg) toast(`${name}: ${doneMsg}`);
    setTimeout(poll, doneMsg ? 600 : 350);
  } catch (e) {
    toast(e.message, true);
  }
}

// A single keypress — arrows to pick a menu option, enter, esc. No toast: the
// screen itself shows the result a moment later.
function sendKey(key) {
  if (selected) doSend(selected, { kind: 'key', key });
}

$('#keypad').addEventListener('click', e => {
  const btn = e.target.closest('[data-key]');
  if (btn) sendKey(btn.dataset.key);
});

// On a desktop, focus the screen and the navigation keys go straight through.
const KEY_FROM_EVENT = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'enter', Escape: 'escape' };
document.addEventListener('keydown', e => {
  if (document.activeElement === screenEl && backdrop.hidden && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const key = KEY_FROM_EVENT[e.key];
    if (key) { e.preventDefault(); sendKey(key); return; }
  }
  if (e.key === 'Escape') closeSheets();
});

$('#sendBtn').addEventListener('click', () => { if (selected) openSendSheet(selected); });

// Disruptive actions take two taps: the first arms the button for 3s.
function twoTap(act, btn, run) {
  const key = `${act}:${selected}`;
  if (armed.has(key)) {
    clearTimeout(armed.get(key));
    armed.delete(key);
    syncActionButtons();
    run(selected);
  } else {
    armed.set(key, setTimeout(() => { armed.delete(key); syncActionButtons(); }, 3000));
    syncActionButtons();
  }
}

function syncActionButtons() {
  const labels = { fresh: 'fresh', stop: 'stop', restart: 'restart' };
  for (const [act, btn] of [['fresh', $('#freshBtn')], ['stop', $('#stopBtn')], ['restart', $('#restartBtn')]]) {
    const on = armed.has(`${act}:${selected}`);
    btn.textContent = on ? (act === 'restart' && restartKillsJobs ? 'kill jobs — sure?' : 'sure?') : labels[act];
    btn.classList.toggle('armed', on);
  }
}

// Roll the session over to a fresh context: the server captures the
// transcript UUID, /clear s, and invokes the restore skill.
$('#freshBtn').addEventListener('click', e => twoTap('fresh', e.currentTarget, name => {
  api(`/api/sessions/${encodeURIComponent(name)}/rollover`, { method: 'POST' })
    .then(() => { toast(`${name}: fresh chat — restoring from the transcript`); setTimeout(poll, 800); })
    .catch(e => toast(e.message, true));
}));

// A request the client gave up on may still be working on the server.
export const stillRunning = e => e.name === 'AbortError' ? 'may still be running; check the list' : e.message;

// The picker defaults to the session's own account each time a session is
// shown, and keeps the user's pick across polls.
function renderRestartAccounts(s, fresh) {
  const sel = $('#restartAcct');
  const names = state.accounts?.names || [];
  sel.hidden = !(accountsShown() && names.length > 1);
  if (sel.hidden) return;
  const opts = names.map(n => `<option value="${esc(n)}">${esc(acctLabel(n))}</option>`).join('');
  if (fresh || sel.dataset.opts !== opts) {
    const keep = fresh ? s.account : sel.value;
    sel.innerHTML = opts;
    sel.dataset.opts = opts;
    sel.value = names.includes(keep) ? keep : (names.includes(s.account) ? s.account : '');
  }
}
$('#restartAcct').addEventListener('change', () => {
  armed.forEach((t, k) => k.startsWith('restart:') && (clearTimeout(t), armed.delete(k)));
  syncActionButtons();
});

// Relaunch in the picked account. The account is read when the button is
// armed, so a change between the two taps disarms it.
// Restarting kills background shells and agents. The armed label says so,
// and only a restart armed that way may kill them.
let restartKillsJobs = false;
$('#restartBtn').addEventListener('click', e => {
  if (!armed.has(`restart:${selected}`)) {
    restartKillsJobs = state?.sessions?.find(x => x.name === selected)?.status === 'background';
  }
  twoTap('restart', e.currentTarget, restartSession);
});

function restartSession(name) {
  const sel = $('#restartAcct');
  relaunchSession(name, sel.hidden ? null : sel.value || null, restartKillsJobs);
}

export function relaunchSession(name, account, killJobs) {
  toast(`${name}: restarting…`);
  api(`/api/sessions/${encodeURIComponent(name)}/restart`, { method: 'POST', body: { account, killJobs }, timeout: 60000 })
    .then(r => {
      const where = r.account ? ` in ${acctLabel(r.account)}` : '';
      const prev = r.uuid ? ` — previous conversation ${r.uuid.slice(0, 8)}` : '';
      toast(r.resumed ? `${name}: restarted${where}` : `${name}: restarted${where}, new conversation${prev}`);
      setTimeout(poll, 800);
    })
    .catch(e => toast(`${name}: ${stillRunning(e)}`, true));
}

$('#stopBtn').addEventListener('click', e => twoTap('stop', e.currentTarget, name => {
  api(`/api/sessions/${encodeURIComponent(name)}`, { method: 'DELETE' })
    .then(() => { toast(`${name} stopped`); poll(); })
    .catch(e => toast(e.message, true));
}));
