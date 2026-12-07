// The Claude Code update button and the stale-sessions banner.

import { api, toast } from './api.mjs';
import { poll, state } from './state.mjs';
import { $, esc } from './util.mjs';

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

export function renderUpdate() {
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
