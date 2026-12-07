// The Today page (#/ and #/?day=YYYY-MM-DD): date and box line, needs-you cards, the timeline, projects by recent
// activity and the latest conversations, from /api/today. The restore and
// update banners sit above it in index.html.
//
// The needs-you cards and the timeline come from the server; the live dots and
// the box line come from the polled state. The page is fetched again when the
// set of live or waiting sessions changes, and at most every minute otherwise.

import { accountsShown, acctLabel } from './accounts.mjs';
import { api } from './api.mjs';
import { boxLevel } from './box.mjs';
import { timelineHtml } from './charts.mjs';
import { page } from './router.mjs';
import { state } from './state.mjs';
import { $, age, esc, fmtDur, fmtGB, fmtTokens } from './util.mjs';

const pageEl = $('#todayPage');
const REFRESH_MS = 60_000;

let day = null;       // the day asked for; null is today
let data = null;
let fetchedKey = null; // live and waiting sessions when it was fetched
let fetchedAt = 0;
let seq = 0;
let error = null;
let drawn = false;    // the page shows data; false until the first poll has named the sessions

const waiting = () => (state?.sessions || []).filter(s => s.status === 'attention').map(s => s.name).sort();
const keyNow = () => `${(state?.sessions || []).map(s => s.name).sort().join('\n')}|${waiting().join('\n')}`;

export function openToday(route, entering) {
  const want = route.day || null;
  if (!entering && want === day && data) return;
  if (want !== day) data = null;
  day = want;
  if (!data) pageEl.innerHTML = '<p class="set-hint">Loading…</p>';
  load();
}

async function load() {
  const n = ++seq;
  fetchedKey = state ? keyNow() : null;
  fetchedAt = Date.now();
  try {
    const d = await api(`/api/today${day ? `?day=${encodeURIComponent(day)}` : ''}`, { timeout: 15000 });
    if (n !== seq) return;
    data = d;
    error = null;
  } catch (e) {
    if (n !== seq) return;
    error = e.message;
  }
  draw();
}

// Each poll: fetch again when the sessions changed or the page is a minute
// old (the timeline's right edge follows the clock), otherwise only the parts
// that come from the polled state.
export function renderTodayLive() {
  if (page !== 'today' || !data) return;
  if (!drawn) return draw();
  if (fetchedKey !== keyNow() || (!day && Date.now() - fetchedAt > REFRESH_MS)) load();
  else drawLive();
}

const dateLabel = d => {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(y, m - 1, dd).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
};

const dayHash = d => `#/${d ? `?day=${d}` : ''}`;

function statusDots(names) {
  const dots = (state?.sessions || []).filter(s => names.includes(s.name))
    .map(s => `<span class="status ${esc(s.status)}" title="${esc(`${s.name}: ${s.status}`)}"></span>`);
  return dots.join('');
}

function needCard(n) {
  const acct = n.account && accountsShown() ? `<span class="badge acct">${esc(acctLabel(n.account))}</span>` : '';
  const proj = n.project && n.project.folder !== n.name ? `<a class="td-proj" href="#/p/${esc(encodeURIComponent(n.project.key))}">${esc(n.project.folder)}</a>` : '';
  const lines = (n.prompt || '').split('\n').filter(l => l.trim()).slice(-5).join('\n');
  return `<div class="td-need">
    <div class="td-need-top">
      <span class="status attention"></span>
      <b class="td-need-name">${esc(n.name)}</b>${acct}${proj}
      <span class="td-need-wait" title="waiting">${esc(age(n.since))}</span>
      <a class="btn small td-open" href="#/live/${esc(encodeURIComponent(n.name))}">open</a>
    </div>
    ${lines ? `<pre class="td-prompt">${esc(lines)}</pre>` : ''}
  </div>`;
}

function projectRow(p) {
  return `<a class="td-prow" href="#/p/${esc(encodeURIComponent(p.key))}">
    <span class="td-pname" title="${esc(p.key)}">${esc(p.folder)}</span>
    <span class="td-pdots" data-live="${esc((p.sessions || []).join('\n'))}">${statusDots(p.sessions || [])}</span>
    <span class="td-pwhen">${p.live ? 'now' : esc(age(p.lastActivity))}</span>
    <span class="td-ptok" title="tokens today">${p.tokensToday ? fmtTokens(p.tokensToday) : ''}</span>
  </a>`;
}

function convRow(c) {
  const live = c.live && state?.sessions.find(s => s.name === c.live);
  const accts = accountsShown() ? (c.accounts || []).map(a => `<span class="badge acct">${esc(acctLabel(a))}</span>`).join('') : '';
  return `<a class="td-crow" href="#/c/${esc(encodeURIComponent(c.id))}">
    <span class="status ${live ? esc(live.status) : 'ended'}"></span>
    <span class="td-ctitle">${esc(c.title || 'Untitled conversation')}</span>
    <span class="td-cmeta">
      <span class="td-cproj">${esc(c.project?.folder || '')}</span>
      <span class="td-cacct">${accts}</span>
      <span class="td-cwhen">${esc(c.end ? age(c.end) + ' ago' : '')}</span>
      <span class="td-cdur">${esc(fmtDur(c.duration))}</span>
    </span>
    <span class="td-ctok">${fmtTokens(c.tokens)}</span>
  </a>`;
}

function boxLine() {
  const live = state?.sessions || [];
  if (!state) return '';
  const working = live.filter(s => s.status === 'working' || s.status === 'background').length;
  const bits = [`${live.length} live`, `${working} working`];
  if (state.box) {
    const lv = boxLevel(state.box);
    bits.push(`memory ${fmtGB(lv.used)}${lv.total ? `/${fmtGB(lv.total)}` : ''}`);
  }
  return `<a class="td-box" href="#/box">${bits.map(esc).join(' · ')}</a>`;
}

function draw() {
  if (!state) { drawn = false; return; } // the account and live parts need the first poll
  drawn = true;
  if (error && !data) { pageEl.innerHTML = `<p class="set-hint">Today could not be loaded: ${esc(error)}</p>`; return; }
  const d = data;
  const isToday = d.day === d.today;
  const needs = d.needs || [];
  const note = d.history && !d.history.available
    ? `<p class="set-hint">${esc(d.history.reason || 'History is unavailable')}. The timeline shows only what Muxboard saw live.</p>` : '';
  pageEl.innerHTML = `
    <header class="td-head">
      <div>
        <h2 class="td-date">${esc(dateLabel(d.day))}</h2>
        <p class="td-sub"><span class="td-boxline">${isToday ? boxLine() : ''}</span></p>
      </div>
    </header>
    ${needs.length ? `<section class="td-needs" aria-label="Needs you">
      <h3 class="td-h">${needs.length} need${needs.length === 1 ? 's' : ''} you</h3>
      ${needs.map(needCard).join('')}
    </section>` : ''}
    <section class="card td-card" aria-label="Timeline">
      <h3 class="card-title">Timeline<span class="n td-nav">
        <a href="${dayHash(d.previous === d.today ? null : d.previous)}">‹ ${isToday ? 'Yesterday' : esc(dateLabel(d.previous))}</a>
        ${d.next ? `<a href="${dayHash(d.next === d.today ? null : d.next)}">${d.next === d.today ? 'Today' : esc(dateLabel(d.next))} ›</a>` : ''}
      </span></h3>
      ${timelineHtml(d)}
    </section>
    ${note}
    ${isToday ? `<section aria-label="Projects">
      <h3 class="td-h">Projects by recent activity<a class="td-all" href="#/projects">All ${d.projectCount} ›</a></h3>
      <div class="td-prows" id="todayProjects">${d.projects.map(projectRow).join('') || '<p class="set-hint">No projects yet.</p>'}</div>
    </section>
    <section aria-label="Recent conversations">
      <h3 class="td-h">Recent conversations<a class="td-all" href="#/history">All ›</a></h3>
      <div class="td-crows">${d.recent.map(convRow).join('') || '<p class="set-hint">No conversations yet.</p>'}</div>
    </section>` : ''}`;
}

function drawLive() {
  const box = pageEl.querySelector('.td-boxline');
  if (box && data.day === data.today) box.innerHTML = boxLine();
  for (const el of pageEl.querySelectorAll('.td-pdots')) {
    const html = statusDots(el.dataset.live.split('\n').filter(Boolean));
    if (el.innerHTML !== html) el.innerHTML = html;
  }
}
