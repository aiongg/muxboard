// The settings page: folders, shortcuts, handoff and security tabs, and
// diagnostics.

import { api, toast } from './api.mjs';
import { sendRect } from './live.mjs';
import { go } from './router.mjs';
import { renderChips } from './sheets.mjs';
import { conf, poll, state } from './state.mjs';
import { $, esc } from './util.mjs';

const settingsPage = $('#pageSettings');
const TABS = ['folders', 'shortcuts', 'handoff', 'security'];

// Reflect auth state wherever it shows: the password section swaps between
// "claim this instance" and "change or remove the existing password".
export function renderAuth() {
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

// ---------------------------------------------------------------- settings
// Shortcuts and repo roots live in the server's config file, so they follow
// you to every device instead of living in one browser.

export async function saveConfig(next) {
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

let renderedConfig = ''; // the config the lists and handoff form show

function renderSettings() {
  const c = conf();
  renderedConfig = JSON.stringify(c);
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

function showSettingsTab(name) {
  for (const seg of $('#segments').querySelectorAll('.seg')) {
    const on = seg.dataset.tab === name;
    seg.classList.toggle('on', on);
    seg.setAttribute('aria-selected', String(on));
  }
  for (const panel of settingsPage.querySelectorAll('.panel')) {
    panel.hidden = panel.dataset.panel !== name;
  }
}

$('#segments').addEventListener('click', e => {
  const seg = e.target.closest('.seg');
  if (!seg) return;
  const tab = seg.dataset.tab;
  go(tab === 'folders' ? '#/settings' : `#/settings/${tab}`, { replace: true });
});

function renderDiagnostics() {
  const inset = getComputedStyle(document.documentElement).getPropertyValue('--safe-bottom').trim() || '0px';
  const send = sendRect || { top: 0, bottom: 0 };
  const visual = window.visualViewport ? Math.round(window.visualViewport.height) : innerHeight;
  $('#diag').textContent = `viewport ${innerWidth}×${innerHeight} · visual ${visual} · page ${document.scrollingElement.scrollHeight}`
    + ` · safe-bottom ${inset} · send ${Math.round(send.top)}–${Math.round(send.bottom)}`;
}

// Called by the router. entering is false for a tab switch within the page,
// which keeps what is typed in the forms.
export function openSettingsPage(tab, entering) {
  if (entering) {
    renderSettings();
    renderHandoffSettings();
    renderAuth();
    clearPasswordFields();
    renderDiagnostics();
  }
  showSettingsTab(TABS.includes(tab) ? tab : 'folders');
}

// Called on every poll while the page shows: the lists follow config changes
// made elsewhere, and the handoff form too unless it is being edited.
export function refreshSettings() {
  renderAuth();
  if (JSON.stringify(conf()) === renderedConfig) return;
  renderSettings();
  if (!$('#whForm').contains(document.activeElement)) renderHandoffSettings();
}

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
