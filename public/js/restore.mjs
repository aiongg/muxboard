// The reboot restore banner.

import { api, toast } from './api.mjs';
import { poll, state } from './state.mjs';
import { $, esc } from './util.mjs';

// One banner on Today and one on Live sessions, so it shows wherever the owner lands.
const restoreEls = [...document.querySelectorAll('[data-banner="restore"]')];

// ----------------------------------------------------------------- restore

export function renderRestore() {
  const r = state.restore;
  const dismissed = localStorage.getItem('muxboard.dismissRestore');
  const hide = !r || String(r.savedAt) === dismissed;
  for (const el of restoreEls) {
    el.hidden = hide;
    if (hide) continue;
    el.innerHTML = `
    <h3>rebooted — these were open</h3>
    ${r.sessions.map(s => `
      <div class="restore-row">
        <span class="r-name">${esc(s.name)}<span class="r-path">${esc(s.repo)}</span></span>
        <button class="btn small" data-restore="${esc(s.name)}">restore</button>
      </div>`).join('')}
    <div class="restore-actions">
      <button class="btn small" data-act="all">restore all</button>
      <button class="btn small" data-act="dismiss">dismiss</button>
    </div>`;
    for (const btn of el.querySelectorAll('[data-restore]')) {
      btn.addEventListener('click', () => doRestore([btn.dataset.restore]));
    }
    el.querySelector('[data-act="all"]').addEventListener('click', () => doRestore(r.sessions.map(s => s.name)));
    el.querySelector('[data-act="dismiss"]').addEventListener('click', () => {
      localStorage.setItem('muxboard.dismissRestore', String(r.savedAt));
      for (const e of restoreEls) e.hidden = true;
    });
  }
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
