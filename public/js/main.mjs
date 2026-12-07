// Entry point: registers the service worker, starts the shell, the router and the poll loop.

import { startRouter } from './router.mjs';
import { startShell } from './shell.mjs';
import { poll } from './state.mjs';
import { $ } from './util.mjs';

import './sheets.mjs';
import './settings.mjs';
import './live.mjs';
import './rows.mjs';
import './projects.mjs';
import './project.mjs';
import './history.mjs';
import './today.mjs';
import './usage.mjs';
import './search.mjs';
import './reader.mjs';
import './box.mjs';
import './accounts.mjs';
import './restore.mjs';
import './update.mjs';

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

startShell();
startRouter();
poll();
