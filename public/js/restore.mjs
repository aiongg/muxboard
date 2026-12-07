// The reboot restore banner.

import { api, toast } from './api.mjs';
import { poll, state } from './state.mjs';
import { $, esc } from './util.mjs';

const restoreEl = $('#restoreBanner');

// ----------------------------------------------------------------- restore

export function renderRestore() {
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
