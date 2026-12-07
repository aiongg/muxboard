#!/usr/bin/env node
// Screenshot tool: loads a URL in headless Chromium over the DevTools protocol
// (Node's built-in WebSocket, no dependency) and saves one PNG per size and
// color scheme.
//
//   node scripts/shots.mjs --url 'http://127.0.0.1:8897/#/live' --name list \
//     [--out shots] [--size 390x844,1440x900] [--scheme dark,light] \
//     [--click '#newBtn'] [--click '.tab[data-tab=accounts]'] [--eval 'js'] [--wait 800]
//
// --click and --eval repeat and run in the order given, after the page has
// loaded and settled (--wait ms, default 1200). A click waits 350 ms.
// Files are named <name>-<width>-<scheme>.png.
// The browser comes from $CHROME, else the Playwright cache's headless shell,
// else chromium or google-chrome on PATH.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const args = { click: [], steps: [] };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2), v = argv[++i];
  if (k === 'click' || k === 'eval') args.steps.push({ type: k, v });
  else args[k] = v;
}
if (!args.url || !args.name) {
  console.error('usage: shots.mjs --url URL --name NAME [--out DIR] [--size WxH,...] [--scheme dark,light] [--click SEL | --eval JS]... [--wait MS]');
  process.exit(2);
}
const out = args.out || 'shots';
const sizes = (args.size || '390x844,1440x900').split(',').map(s => s.split('x').map(Number));
const schemes = (args.scheme || 'dark,light').split(',');
const settle = Number(args.wait || 1200);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function findBrowser() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter(d => d.startsWith('chromium_headless_shell')).sort().reverse()) {
      for (const sub of readdirSync(join(cache, d))) {
        const p = join(cache, d, sub, 'chrome-headless-shell');
        if (existsSync(p)) return p;
      }
    }
  }
  for (const n of ['chromium', 'chromium-browser', 'google-chrome']) {
    try { return execFileSync('which', [n], { encoding: 'utf8' }).trim(); } catch {}
  }
  throw new Error('no browser found; set CHROME');
}

const profile = mkdtempSync(join(tmpdir(), 'shots-'));
const proc = spawn(findBrowser(), [
  '--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

const wsUrl = await new Promise((res, rej) => {
  let buf = '';
  const t = setTimeout(() => rej(new Error('browser did not start')), 15000);
  proc.stderr.on('data', d => {
    buf += d;
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) { clearTimeout(t); res(m[1]); }
  });
  proc.on('exit', () => rej(new Error('browser exited')));
});

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Runtime.exceptionThrown') {
    console.error('page error:', m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  }
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? rej(new Error(m.error.message)) : res(m.result);
  }
};
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

mkdirSync(out, { recursive: true });
try {
  for (const [w, h] of sizes) {
    for (const scheme of schemes) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const cmd = (m, p) => send(m, p, sessionId);
      await cmd('Page.enable');
      await cmd('Runtime.enable');
      await cmd('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
      await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      await cmd('Page.navigate', { url: args.url });
      await sleep(settle);
      for (const step of args.steps) {
        const expr = step.type === 'click'
          ? `(() => { const e = document.querySelector(${JSON.stringify(step.v)}); if (!e) throw new Error('no match: ' + ${JSON.stringify(step.v)}); e.click(); return true; })()`
          : step.v;
        const r = await cmd('Runtime.evaluate', { expression: expr, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(`${step.type} ${step.v}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
        await sleep(350);
      }
      const shot = await cmd('Page.captureScreenshot', { format: 'png' });
      const file = join(out, `${args.name}-${w}-${scheme}.png`);
      writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log(file);
      await send('Target.closeTarget', { targetId });
    }
  }
} finally {
  ws.close();
  proc.kill();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // the killed browser may still be writing it
}
