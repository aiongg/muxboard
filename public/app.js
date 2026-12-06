// Muxboard client. Vanilla, no build step.

const $ = s => document.querySelector(s);
const appEl = $('#app'), rowsEl = $('#rows'), emptyEl = $('#empty'), restoreEl = $('#restoreBanner');
const offlineEl = $('#offline'), toastEl = $('#toast');
const backdrop = $('#backdrop'), newSheet = $('#newSheet'), sendSheet = $('#sendSheet');
const settingsSheet = $('#settingsSheet');
const detailBody = $('#detailBody'), detailEmpty = $('#detailEmpty');
const screenEl = $('#dScreen'), screenText = $('#dScreenText');

let state = null;
let failures = 0;
let pollTimer = null;
let sendTargetName = null;
let selected = null;          // name of the session shown in the detail pane
const armed = new Map();      // "stop:name" / "fresh:name" / "restart:name" -> disarm timer for two-tap confirm

// Two panes side by side on a wide screen; one at a time on a phone.
const wide = matchMedia('(min-width: 880px)');

// ------------------------------------------------------------------- utils

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function age(ms) {
  const m = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

async function api(path, { timeout = 6000, ...opts } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(path, {
      signal: ctrl.signal,
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(t);
  }
}

let toastTimer = null;
function toast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.className = 'toast' + (isError ? ' error' : '');
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3000);
}

// ------------------------------------------------------------------ polling

async function poll() {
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

// Reflect auth state wherever it shows: the password section swaps between
// "claim this instance" and "change or remove the existing password".
function renderAuth() {
  const on = !!state?.auth?.enabled;
  $('#pwState').textContent = on
    ? 'A password is required to use this Muxboard.'
    : 'No password — anyone who can reach this Muxboard can use it.';
  $('#pwCurrentField').hidden = !on;
  $('#pwRemove').hidden = !on;
  $('#logoutBtn').hidden = !on;
  $('#pwSubmit').textContent = on ? 'change password' : 'set password';
  $('#pwNew').placeholder = on ? 'new password' : 'password';
}

// One field with a reveal toggle beats asking people to type it twice.
for (const btn of document.querySelectorAll('.reveal')) {
  btn.addEventListener('click', () => {
    const input = document.getElementById(btn.dataset.reveal);
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.textContent = showing ? 'show' : 'hide';
  });
}

function clearPasswordFields() {
  for (const id of ['#pwCurrent', '#pwNew']) {
    $(id).value = '';
    $(id).type = 'password';
  }
  for (const btn of document.querySelectorAll('.reveal')) btn.textContent = 'show';
}

$('#pwForm').addEventListener('submit', async e => {
  e.preventDefault();
  const next = $('#pwNew').value;
  if (next.length < 8) return toast('password must be at least 8 characters', true);
  try {
    await api('/api/password', {
      method: 'POST',
      body: { password: next, current: $('#pwCurrent').value },
    });
    clearPasswordFields();
    toast('password saved — other devices must log in again');
    poll();
  } catch (err) {
    toast(err.message, true);
  }
});

$('#pwRemove').addEventListener('click', async () => {
  try {
    await api('/api/password', { method: 'POST', body: { remove: true, current: $('#pwCurrent').value } });
    clearPasswordFields();
    toast('password removed');
    poll();
  } catch (err) {
    toast(err.message, true);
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
  renderUpdate();
  renderRestore();
  renderBox();
  renderAccountLine();
  renderRows();
  renderDetail();
  renderFolders();
  renderChips();
  // Only the labels, never the list DOM — a poll must not disturb the sheet.
  if (!settingsSheet.hidden) renderAuth();
}

// ------------------------------------------------------------ claude update

const updateBanner = $('#updateBanner');
let wasUpdating = false;
let updateKey = '';

$('#updateBtn').addEventListener('click', async () => {
  if (state?.claude?.updating) return;
  try {
    await api('/api/update', { method: 'POST' });
    toast('updating claude code…');
    poll();
  } catch (e) {
    toast(e.message, true);
  }
});

function renderUpdate() {
  const c = state.claude || {};
  const btn = $('#updateBtn');
  btn.classList.toggle('busy', !!c.updating);
  btn.title = c.version ? `Claude Code ${c.version}` : 'Update Claude Code';

  if (wasUpdating && !c.updating && c.lastUpdate) {
    const u = c.lastUpdate;
    toast(u.error ? `update failed: ${u.error}`
      : u.changed ? `claude updated: ${u.before} → ${u.after}`
      : `claude is up to date (${c.version})`, !!u.error);
  }
  wasUpdating = !!c.updating;

  // Offer a rolling restart whenever sessions run an older version than the
  // installed binary — however that gap came to be (update button, an update
  // run elsewhere, or long-lived sessions outliving several releases).
  const stale = state.sessions.filter(s => s.stale && !c.pending?.includes(s.name));
  const show = stale.length > 0 && c.version &&
    localStorage.getItem('muxboard.dismissStale') !== c.version;
  if (!show) { updateBanner.hidden = true; updateKey = ''; return; }
  updateBanner.hidden = false;
  const key = c.version + ':' + stale.map(s => s.name).join(',');
  if (updateKey === key) return; // keep nodes stable across polls
  updateKey = key;
  updateBanner.innerHTML = `
    <h3>${stale.length} session${stale.length > 1 ? 's' : ''} on older claude</h3>
    <p class="restore-sub">Installed: ${esc(c.version)} —
      ${stale.map(s => `${esc(s.name)} runs ${esc(s.version || '?')}`).join(', ')}.
      Rolling restart recycles each session once it goes idle — its
      conversation resumes where it left off.</p>
    <div class="restore-actions">
      <button class="btn small" id="updRestartAll">restart ${stale.length > 1 ? 'all' : 'it'}</button>
      <button class="btn small" id="updDismiss">later</button>
    </div>`;
  $('#updRestartAll').addEventListener('click', async () => {
    try {
      await api('/api/restart', { method: 'POST', body: { names: stale.map(s => s.name) } });
      toast('restarting sessions as each goes idle');
      poll();
    } catch (e) {
      toast(e.message, true);
    }
  });
  $('#updDismiss').addEventListener('click', () => {
    localStorage.setItem('muxboard.dismissStale', c.version);
    updateBanner.hidden = true;
  });
}

// ------------------------------------------------------------------- list

// Rows render incrementally — nodes are reused across polls, so a refresh
// never resets the list's scroll position or interrupts a scroll gesture.
// With several accounts the rows sit in one collapsible group per account.
function renderRows() {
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

// Moving a session is a restart in the other account: it starts a new
// conversation there, so the drop asks first. Busy sessions are refused
// up front with the same rule the server applies.
const moveSheet = $('#moveSheet');
let moveTarget = null;

function askMove(name, account) {
  const s = state.sessions.find(x => x.name === name);
  if (!s) return;
  if (state.claude?.pending?.includes(name)) return toast(`${name}: a restart is queued — move it after that`, true);
  if (s.status === 'working' || s.status === 'attention') {
    return toast(`${name} is ${s.status === 'working' ? 'working' : 'waiting for you'} — move it when it is idle`, true);
  }
  const killJobs = s.status === 'background';
  moveTarget = { name, account, killJobs };
  $('#moveName').textContent = name;
  $('#moveText').innerHTML = `to <b>${esc(acctLabel(account))}</b>. The session restarts there in a new conversation.` +
    (killJobs ? ' Its background shells and agents are killed.' : '');
  $('#moveGo').textContent = killJobs ? 'kill jobs and move' : 'move';
  openSheet(moveSheet);
}

$('#moveCancel').addEventListener('click', closeSheets);
$('#moveGo').addEventListener('click', () => {
  const t = moveTarget;
  closeSheets();
  if (t) relaunchSession(t.name, t.account, t.killJobs);
});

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

// -------------------------------------------------------------------- box
// Memory, swap and disk of the machine, and the build jobs queued on it. The
// line and panel are rewritten only when their HTML changes, so a poll never
// interrupts a tap or a scroll.

const fmtGB = n => (n >= 10 ? n.toFixed(0) : n.toFixed(1)) + 'G';

function boxBadges(s) {
  const box = state?.box;
  if (!box) return '';
  const mine = j => j.session === s.name;
  const mem = box.sessions?.[s.name]?.memGB;
  const jobs = (box.jobs || []).filter(mine);
  const waiting = (box.waiting || []).filter(mine);
  return (mem >= 1 ? `<span class="badge mem" title="memory of this session's processes">${fmtGB(mem)}</span>` : '') +
    jobs.map(j => `<span class="badge job" title="${esc(j.cmd)}">build ${fmtGB(j.memGB)}</span>`).join('') +
    (waiting.length ? `<span class="badge waiting" title="${esc(waiting.map(w => w.cmd).join(', '))}">waiting for memory</span>` : '');
}

function boxLevel(box) {
  const { mem, slice, psi, disk } = box;
  const cap = slice?.maxGB;
  const used = slice ? slice.usedGB : mem.totalGB - mem.availableGB;
  const total = cap ?? (slice ? null : mem.totalGB);
  const ratio = total ? used / total : 0;
  const swap = mem.swapUsedGB;
  return {
    used, total,
    mem: ratio > 0.95 ? 'bad' : ratio > 0.85 ? 'warn' : '',
    swap: swap > 4 ? 'bad' : swap > 2 ? 'warn' : '',
    psi: psi?.full10 > 25 ? 'bad' : psi?.full10 > 10 ? 'warn' : '',
    disk: disk.freeGB < 15 ? 'bad' : disk.freeGB < 30 ? 'warn' : '',
  };
}

function waitedFor(since) {
  const m = Math.max(0, Math.floor((Date.now() - since) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

const boxEl = $('#box');
const boxLineEl = $('#boxLine');
const boxPanelEl = $('#boxPanel');
let boxLineHTML = '';
let boxPanelHTML = '';
let boxOpen = localStorage.getItem('muxboard.boxOpen') === '1';

boxLineEl.addEventListener('click', () => {
  boxOpen = !boxOpen;
  localStorage.setItem('muxboard.boxOpen', boxOpen ? '1' : '0');
  renderBox();
});

function renderBox() {
  const box = state.box;
  boxEl.hidden = !box;
  if (!box) { boxLineHTML = boxPanelHTML = ''; return; }
  const lv = boxLevel(box);
  const jobs = box.jobs || [];
  const waiting = box.waiting || [];
  const part = (cls, text, title) => `<span class="box-part ${cls}" title="${title}">${text}</span>`;
  const html = [
    part(lv.mem, `mem ${fmtGB(lv.used)}${lv.total ? `<i>/${fmtGB(lv.total)}</i>` : ''}`, 'memory used / cap'),
    part(lv.swap, `swap ${fmtGB(box.mem.swapUsedGB)}`, 'swap in use'),
    part(lv.disk, `disk ${fmtGB(box.disk.freeGB)} free`, 'free disk'),
    box.psi && lv.psi ? part(lv.psi, 'stalled', `memory pressure: tasks stalled ${box.psi.full10}% of the last 10 s`) : '',
    jobs.length ? part('', `${jobs.length} job${jobs.length > 1 ? 's' : ''}`, 'running build jobs') : '',
    waiting.length ? part('warn', `${waiting.length} waiting`, 'jobs waiting for memory') : '',
  ].join('') + `<span class="box-caret" aria-hidden="true">${boxOpen ? '▴' : '▾'}</span>`;
  if (html !== boxLineHTML) { boxLineHTML = html; boxLineEl.innerHTML = html; }
  boxLineEl.setAttribute('aria-expanded', boxOpen);
  boxPanelEl.hidden = !boxOpen;
  if (!boxOpen) { boxPanelHTML = ''; return; }

  const rows = [
    ...jobs.map(j => {
      const hot = j.capGB && j.memGB / j.capGB > 0.85 ? ' warn' : '';
      return `<li><b>${esc(j.session)}</b> <code>${esc(j.cmd)}</code>
        <span class="box-meta${hot}">${fmtGB(j.memGB)} now, ${fmtGB(j.peakGB)} peak${j.capGB ? ` of ${fmtGB(j.capGB)}` : ''}${j.estimateGB ? `, est ${fmtGB(j.estimateGB)}` : ''}</span></li>`;
    }),
    ...waiting.map(w => `<li class="waiting"><b>${esc(w.session)}</b> <code>${esc(w.cmd)}</code>
        <span class="box-meta warn">needs ${fmtGB(w.needGB)}, waiting ${waitedFor(w.since)}${w.reason ? ` — ${esc(w.reason)}` : ''}</span></li>`),
  ];
  const panel = rows.length ? `<ul>${rows.join('')}</ul>` : '<p class="box-none">No build jobs.</p>';
  if (panel !== boxPanelHTML) { boxPanelHTML = panel; boxPanelEl.innerHTML = panel; }
}

// --------------------------------------------------------------- accounts
// Which Claude account each session runs in, and which one a new session
// would get. All of it stays out of sight for a setup with a single account.

function accountsShown() {
  const a = state?.accounts || {};
  return !!(a.available || (a.active && a.active !== 'default') ||
    state.sessions.some(s => s.account && s.account !== 'default'));
}

// Accounts show their label from the config, else their name.
const acctLabel = name => {
  const labels = conf().accounts?.labels;
  return labels && Object.hasOwn(labels, name) && labels[name] || name;
};

// True when the session runs in an account other than the one new sessions use.
function otherAccount(s) {
  const active = state?.accounts?.active;
  return !!(active && s.account && s.account !== active);
}

function accountBadge(s) {
  if (!s.account || !accountsShown()) return '';
  const other = otherAccount(s);
  const title = other ? `account ${s.account} — new sessions start in ${state.accounts.active}` : `account ${s.account}`;
  return `<span class="badge acct${other ? ' other' : ''}" title="${esc(title)}">${esc(acctLabel(s.account))}</span>`;
}

let accountLineHTML = '';
function renderAccountLine() {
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

// ----------------------------------------------------------------- detail

let shownName = null; // which session the detail pane currently displays

function renderDetail() {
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

// Selection drives the URL hash so a reload lands on the same session, and on
// a phone the browser's back button returns to the list.
function nameFromHash() {
  try { return decodeURIComponent(location.hash.slice(1)) || null; } catch { return null; }
}

function select(name, { replace = false } = {}) {
  selected = name;
  const url = name ? `#${encodeURIComponent(name)}` : location.pathname;
  if (replace || wide.matches || name === nameFromHash()) history.replaceState({ s: name }, '', url);
  else history.pushState({ s: name, pushed: true }, '', url);
  appEl.dataset.view = name ? 'detail' : 'list';
  if (state) { renderRows(); renderDetail(); }
}

window.addEventListener('popstate', () => {
  selected = nameFromHash();
  appEl.dataset.view = selected ? 'detail' : 'list';
  if (state) { renderRows(); renderDetail(); }
});

$('#backBtn').addEventListener('click', () => {
  if (history.state?.pushed) history.back();
  else select(null, { replace: true });
});

// ----------------------------------------------------------------- actions

async function doSend(name, payload, doneMsg) {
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
const stillRunning = e => e.name === 'AbortError' ? 'may still be running; check the list' : e.message;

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

function relaunchSession(name, account, killJobs) {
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

// ------------------------------------------------------------------ sheets

function openSheet(sheet) {
  backdrop.hidden = false;
  sheet.hidden = false;
}
function closeSheets() {
  backdrop.hidden = true;
  newSheet.hidden = true;
  sendSheet.hidden = true;
  settingsSheet.hidden = true;
  moveSheet.hidden = true;
}
backdrop.addEventListener('click', closeSheets);

// Drag a sheet downward to dismiss it. The first decisive move owns the
// gesture: dragging down while the sheet is at scroll-top is ours (claimed
// with preventDefault before the browser starts a scroll); anything else is
// the browser's. State resets on every touchstart so a cancelled or scrolled
// gesture can never leak into the next one.
for (const sheet of [newSheet, sendSheet, settingsSheet, moveSheet]) {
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
function renderFolders() {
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

function openSendSheet(name) {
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

// ---------------------------------------------------------------- settings
// Shortcuts and repo roots live in the server's config file, so they follow
// you to every device instead of living in one browser.

const conf = () => state?.config || { roots: [], shortcuts: [] };
let chipsHTML = '';

function renderChips() {
  const html = conf().shortcuts.map(s => s.key
    ? `<button class="chip" data-key="${esc(s.key)}">${esc(s.label)}</button>`
    : `<button class="chip" data-send="${esc(s.send)}">${esc(s.label)}</button>`).join('');
  if (html === chipsHTML) return;
  chipsHTML = html;
  $('#chips').innerHTML = html || '<span class="set-hint">No shortcuts yet — add some below.</span>';
}

async function saveConfig(next) {
  try {
    const saved = await api('/api/config', { method: 'PUT', body: next });
    if (state) state.config = saved;
    renderSettings();
    renderChips();
    poll();
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

function renderSettings() {
  const c = conf();
  $('#rootList').innerHTML = c.roots.map((r, i) => `
    <div class="setrow">
      <span class="setrow-main">${esc(r)}</span>
      <button class="btn small danger" data-root="${i}" aria-label="Remove ${esc(r)}">remove</button>
    </div>`).join('') || '<p class="set-hint">No folders configured.</p>';
  for (const b of $('#rootList').querySelectorAll('[data-root]')) {
    b.addEventListener('click', () => {
      const roots = c.roots.filter((_, i) => i !== Number(b.dataset.root));
      if (!roots.length) return toast('keep at least one folder', true);
      saveConfig({ ...c, roots });
    });
  }

  $('#shortcutList').innerHTML = c.shortcuts.map((s, i) => `
    <div class="setrow">
      <span class="setrow-main">${esc(s.label)}</span>
      <span class="setrow-sub">${esc(s.key ? `@${s.key}` : s.send)}</span>
      <button class="btn small danger" data-sc="${i}" aria-label="Remove ${esc(s.label)}">remove</button>
    </div>`).join('') || '<p class="set-hint">No shortcuts yet.</p>';
  for (const b of $('#shortcutList').querySelectorAll('[data-sc]')) {
    b.addEventListener('click', () =>
      saveConfig({ ...c, shortcuts: c.shortcuts.filter((_, i) => i !== Number(b.dataset.sc)) }));
  }
}

function renderHandoffSettings() {
  const w = conf().warmHandoff || {};
  $('#whEnabled').checked = !!w.enabled;
  $('#whIdle').value = w.idleMinutes ?? '';
  $('#whTokens').value = w.minTokens ?? '';
  $('#whCommand').value = w.command ?? '';
}

$('#whForm').addEventListener('submit', async e => {
  e.preventDefault();
  const warmHandoff = {
    enabled: $('#whEnabled').checked,
    idleMinutes: Number($('#whIdle').value),
    minTokens: Number($('#whTokens').value),
    command: $('#whCommand').value.trim(),
  };
  if (await saveConfig({ ...conf(), warmHandoff })) {
    renderHandoffSettings(); // the server swaps an invalid value for its default
    toast('handoff settings saved');
  }
});

// The accounts tab: one row per name the list command prints, with its
// sign-in state, fetched each time the tab opens.
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const LOGIN_CODE = /^[A-Za-z0-9#_.~+\/=-]{1,512}$/;
let accountsData = null;

async function renderAccountSettings() {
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

function showSettingsTab(name) {
  for (const seg of $('#segments').querySelectorAll('.seg')) {
    const on = seg.dataset.tab === name;
    seg.classList.toggle('on', on);
    seg.setAttribute('aria-selected', String(on));
  }
  for (const panel of settingsSheet.querySelectorAll('.panel')) {
    panel.hidden = panel.dataset.panel !== name;
  }
}

$('#segments').addEventListener('click', e => {
  const seg = e.target.closest('.seg');
  if (!seg) return;
  showSettingsTab(seg.dataset.tab);
  if (seg.dataset.tab === 'accounts') renderAccountSettings();
});

// A few layout facts, for diagnosing a phone that hides part of the UI: the
// viewport the page laid out in, what the browser reports as the bottom
// system-bar inset, and where the send button actually landed.
let sendRect = null; // where the send button last laid out, while a session was open
function renderDiagnostics() {
  const inset = getComputedStyle(document.documentElement).getPropertyValue('--safe-bottom').trim() || '0px';
  const send = sendRect || { top: 0, bottom: 0 };
  const visual = window.visualViewport ? Math.round(window.visualViewport.height) : innerHeight;
  $('#diag').textContent = `viewport ${innerWidth}×${innerHeight} · visual ${visual} · page ${document.scrollingElement.scrollHeight}`
    + ` · safe-bottom ${inset} · send ${Math.round(send.top)}–${Math.round(send.bottom)}`;
}

function openSettings(tab = 'folders') {
  renderSettings();
  renderHandoffSettings();
  renderAuth();
  clearPasswordFields();
  renderDiagnostics();
  const available = !!state?.accounts?.available;
  $('#segments [data-tab="accounts"]').hidden = !available;
  if (tab === 'accounts' && !available) tab = 'folders';
  showSettingsTab(tab);
  if (tab === 'accounts') renderAccountSettings();
  openSheet(settingsSheet);
}

$('#settingsBtn').addEventListener('click', () => { closeSheets(); openSettings(); });

$('#rootForm').addEventListener('submit', async e => {
  e.preventDefault();
  const v = $('#rootInput').value.trim();
  if (!v) return;
  if (await saveConfig({ ...conf(), roots: [...conf().roots, v] })) $('#rootInput').value = '';
});

// "@up" in the add form → a keypress chip. Server-side names in KEYS (server.mjs).
const KEY_SHORTHAND = {
  enter: 'enter', return: 'enter', esc: 'escape', escape: 'escape',
  up: 'up', down: 'down', left: 'left', right: 'right', tab: 'tab',
  'shift-tab': 'btab', shifttab: 'btab', btab: 'btab', backspace: 'backspace', bs: 'backspace',
};
function keyFromShorthand(v) {
  const m = /^@([a-z-]+)$/i.exec(v.trim());
  return m ? KEY_SHORTHAND[m[1].toLowerCase()] || null : null;
}

$('#shortcutForm').addEventListener('submit', async e => {
  e.preventDefault();
  const label = $('#scLabel').value.trim();
  const value = $('#scSend').value.trim();
  if (!label || !value) return;
  const key = keyFromShorthand(value);
  const entry = key ? { label, key } : { label, send: value };
  if (await saveConfig({ ...conf(), shortcuts: [...conf().shortcuts, entry] })) {
    $('#scLabel').value = '';
    $('#scSend').value = '';
  }
});

$('#sendGo').addEventListener('click', () => {
  const text = $('#sendText').value.trim();
  if (!text || !sendTargetName) return;
  closeSheets();
  doSend(sendTargetName, { kind: text.startsWith('/') ? 'command' : 'text', text }, `sent to ${sendTargetName}`);
});

// ----------------------------------------------------------------- restore

function renderRestore() {
  const r = state.restore;
  const dismissed = localStorage.getItem('muxboard.dismissRestore');
  if (!r || String(r.savedAt) === dismissed) { restoreEl.hidden = true; return; }
  restoreEl.hidden = false;
  restoreEl.innerHTML = `
    <h3>rebooted — these were open</h3>
    ${r.sessions.map(s => `
      <div class="restore-row">
        <span class="r-name">${esc(s.name)}<span class="r-path">${esc(s.repo)}</span></span>
        <button class="btn small" data-restore="${esc(s.name)}">restore</button>
      </div>`).join('')}
    <div class="restore-actions">
      <button class="btn small" id="restoreAll">restore all</button>
      <button class="btn small" id="restoreDismiss">dismiss</button>
    </div>`;
  for (const btn of restoreEl.querySelectorAll('[data-restore]')) {
    btn.addEventListener('click', () => doRestore([btn.dataset.restore]));
  }
  $('#restoreAll').addEventListener('click', () => doRestore(r.sessions.map(s => s.name)));
  $('#restoreDismiss').addEventListener('click', () => {
    localStorage.setItem('muxboard.dismissRestore', String(r.savedAt));
    restoreEl.hidden = true;
  });
}

async function doRestore(names) {
  try {
    await api('/api/restore', { method: 'POST', body: { names } });
    toast(`restoring ${names.length} session${names.length > 1 ? 's' : ''} — resuming last conversations`);
    setTimeout(poll, 800);
  } catch (e) {
    toast(e.message, true);
  }
}

// ------------------------------------------------------------------- boot

// The shell is served cache-first, so a new service worker's assets would
// otherwise only appear on some later launch. Reload once as soon as the new
// worker takes control, and the app updates on the first reopen.
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return; // first install: nothing stale yet
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('/sw.js').then(reg => {
    // Browsers only look for a new worker on navigation, and a phone that
    // resumes a backgrounded PWA never navigates. Check on every foreground
    // instead, and every so often while open.
    const check = () => { if (!document.hidden) reg.update().catch(() => {}); };
    document.addEventListener('visibilitychange', check);
    setInterval(check, 15 * 60 * 1000);
  }).catch(() => {});
  // The cache name is the shell version actually being served, for diagnosis.
  caches.keys().then(keys => { $('#shellVersion').textContent = keys.join(', ') || 'none'; }).catch(() => {});
} else {
  $('#shellVersion').textContent = 'no service worker';
}
select(nameFromHash(), { replace: true });
poll();
