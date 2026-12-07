// Memory, swap, disk and build jobs of the machine.

import { page } from './router.mjs';
import { state } from './state.mjs';
import { $, esc, fmtGB, waitedFor } from './util.mjs';

// -------------------------------------------------------------------- box
// Memory, swap and disk of the machine, and the build jobs queued on it: a
// one-line summary at the top of Live sessions, and the Box page. Both are
// rewritten only when their HTML changes, so a poll never interrupts a tap or
// a scroll.

export function boxBadges(s) {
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

export function boxLevel(box) {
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

const boxLineEl = $('#boxLine');
const boxPageEl = $('#boxPage');
let boxLineHTML = '';
let boxPageHTML = '';

export function renderBox() {
  const box = state.box;
  boxLineEl.hidden = !box;
  if (!box) boxLineHTML = '';
  else {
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
    ].join('') + '<span class="box-caret" aria-hidden="true">›</span>';
    if (html !== boxLineHTML) { boxLineHTML = html; boxLineEl.innerHTML = html; }
  }
  if (page === 'box') renderBoxPage();
}

// The Box page: the summary as tiles, then the build jobs, the jobs waiting
// for memory and each session's memory.
export function renderBoxPage() {
  const box = state.box;
  let html;
  if (!box) html = '<p class="box-none">No memory or disk figures from this machine.</p>';
  else {
    const lv = boxLevel(box);
    const jobs = box.jobs || [];
    const waiting = box.waiting || [];
    const tile = (cls, label, value, sub = '') =>
      `<div class="tile ${cls}"><dt>${label}</dt><dd>${value}</dd>${sub ? `<span class="tile-sub">${sub}</span>` : ''}</div>`;
    const tiles = [
      tile(lv.mem, 'Memory', `${fmtGB(lv.used)}${lv.total ? `<i> / ${fmtGB(lv.total)}</i>` : ''}`, box.slice ? 'used of the cap' : 'used'),
      tile(lv.swap, 'Swap', fmtGB(box.mem.swapUsedGB), 'in use'),
      tile(lv.disk, 'Disk', fmtGB(box.disk.freeGB), 'free'),
      box.psi ? tile(lv.psi, 'Pressure', `${box.psi.full10}%`, 'stalled, last 10 s') : '',
    ].join('');

    const jobRows = jobs.map(j => {
      const hot = j.capGB && j.memGB / j.capGB > 0.85 ? ' warn' : '';
      return `<li><span><b>${esc(j.session)}</b> <code>${esc(j.cmd)}</code></span>
        <span class="box-meta${hot}">${fmtGB(j.memGB)} now, ${fmtGB(j.peakGB)} peak${j.capGB ? ` of ${fmtGB(j.capGB)}` : ''}${j.estimateGB ? `, est ${fmtGB(j.estimateGB)}` : ''}</span></li>`;
    });
    const waitRows = waiting.map(w => `<li><span><b>${esc(w.session)}</b> <code>${esc(w.cmd)}</code></span>
        <span class="box-meta warn">needs ${fmtGB(w.needGB)}, waiting ${waitedFor(w.since)}${w.reason ? ` — ${esc(w.reason)}` : ''}</span></li>`);
    const mem = Object.entries(box.sessions || {})
      .filter(([, v]) => v?.memGB > 0)
      .sort((a, b) => b[1].memGB - a[1].memGB);

    html = `<dl class="tiles">${tiles}</dl>
      <section class="card">
        <h2 class="card-title">Build jobs<span class="n">${jobs.length || ''}</span></h2>
        ${jobRows.length ? `<ul class="box-list">${jobRows.join('')}</ul>` : '<p class="box-none">No build jobs.</p>'}
      </section>
      ${waitRows.length ? `<section class="card">
        <h2 class="card-title">Waiting for memory<span class="n">${waitRows.length}</span></h2>
        <ul class="box-list">${waitRows.join('')}</ul>
      </section>` : ''}
      ${mem.length ? `<section class="card">
        <h2 class="card-title">Memory by session</h2>
        ${mem.map(([name, v]) => `<div class="mem-row"><span class="r-name">${esc(name)}</span><span class="r-gb">${fmtGB(v.memGB)}</span></div>`).join('')}
      </section>` : ''}`;
  }
  if (html !== boxPageHTML) { boxPageHTML = html; boxPageEl.innerHTML = html; }
}
