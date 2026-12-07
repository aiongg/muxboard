// Memory, swap, disk and build jobs of the machine.

import { state } from './state.mjs';
import { $, esc, fmtGB, waitedFor } from './util.mjs';

// -------------------------------------------------------------------- box
// Memory, swap and disk of the machine, and the build jobs queued on it. The
// line and panel are rewritten only when their HTML changes, so a poll never
// interrupts a tap or a scroll.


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

export function renderBox() {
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
