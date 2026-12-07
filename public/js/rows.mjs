// What every view of a live session shares: its badges and its actions (send,
// fresh, restart, stop, move). Live sessions and the project page both call
// these, so a session behaves the same wherever it is shown.

import { accountBadge, acctLabel } from './accounts.mjs';
import { api, toast } from './api.mjs';
import { boxBadges } from './box.mjs';
import { poll, state } from './state.mjs';
import { esc } from './util.mjs';

export function badges(s, withAccount = true) {
  return `${withAccount ? accountBadge(s) : ''}${boxBadges(s)}${s.remoteControl ? '<span class="badge app">app</span>' : ''}
      ${s.attached ? '<span class="badge tty">tty</span>' : ''}
      ${s.status === 'attention' ? '<span class="badge state-word">needs you</span>' : ''}
      ${state.claude?.pending?.includes(s.name) ? '<span class="badge queued">restart queued</span>'
        : s.stale ? `<span class="badge stale">${esc(s.version || 'old')}</span>` : ''}`;
}

// The last line on the session's screen, so a glance says what it is up to.
export const lastLine = s => (s.peek || []).map(l => l.trim()).filter(Boolean).at(-1) || '';

// ------------------------------------------------------------- two taps
// Disruptive actions take two taps: the first arms the key ("stop:name") for
// 3 s, the second runs it. changed() redraws the buttons after either.

const armed = new Map(); // key -> disarm timer

export const isArmed = key => armed.has(key);

export function twoTap(key, run, changed) {
  if (armed.has(key)) {
    clearTimeout(armed.get(key));
    armed.delete(key);
    changed();
    run();
  } else {
    armed.set(key, setTimeout(() => { armed.delete(key); changed(); }, 3000));
    changed();
  }
}

export function disarm(prefix) {
  for (const [k, t] of armed) if (k.startsWith(prefix)) { clearTimeout(t); armed.delete(k); }
}

// -------------------------------------------------------------- actions

// A request the client gave up on may still be working on the server.
export const stillRunning = e => e.name === 'AbortError' ? 'may still be running; check the list' : e.message;

export async function doSend(name, payload, doneMsg) {
  try {
    await api(`/api/sessions/${encodeURIComponent(name)}/keys`, { method: 'POST', body: payload });
    if (doneMsg) toast(`${name}: ${doneMsg}`);
    setTimeout(poll, doneMsg ? 600 : 350);
  } catch (e) {
    toast(e.message, true);
  }
}

// Roll the session over to a fresh context: the server captures the
// transcript UUID, /clear s, and invokes the restore skill.
export function freshSession(name) {
  api(`/api/sessions/${encodeURIComponent(name)}/rollover`, { method: 'POST' })
    .then(() => { toast(`${name}: fresh chat — restoring from the transcript`); setTimeout(poll, 800); })
    .catch(e => toast(e.message, true));
}

export function stopSession(name) {
  api(`/api/sessions/${encodeURIComponent(name)}`, { method: 'DELETE' })
    .then(() => { toast(`${name} stopped`); poll(); })
    .catch(e => toast(e.message, true));
}

// Relaunch in account (null: the session's own). Restarting kills background
// shells and agents, so only a restart the user armed knowing that passes
// killJobs.
export function relaunchSession(name, account, killJobs, carry) {
  toast(`${name}: restarting…`);
  api(`/api/sessions/${encodeURIComponent(name)}/restart`, { method: 'POST', body: { account, killJobs, carry }, timeout: 60000 })
    .then(r => {
      const where = r.account ? ` in ${acctLabel(r.account)}` : '';
      const prev = r.uuid ? ` — previous conversation ${r.uuid.slice(0, 8)}` : '';
      toast(r.resumed ? `${name}: restarted${where}` : r.restored ? `${name}: restarted${where}, fresh + restore${prev}` : `${name}: restarted${where}, new conversation${prev}`);
      setTimeout(poll, 800);
    })
    .catch(e => toast(`${name}: ${stillRunning(e)}`, true));
}
