// The Usage page (#/usage) and the usage blocks the project page reuses:
// totals, tokens per day, by account, project, model and subagent type, from
// /api/usage. Tokens come first; dollars are always "API-equiv.", the same
// tokens at API list prices (the table's date is in the answer), not a bill.

import { acctLabel } from './accounts.mjs';
import { api } from './api.mjs';
import { stackedBars } from './charts.mjs';
import { $, dayLabel, esc, fmtTokens } from './util.mjs';

const pageEl = $('#usagePage');
const RANGES = [7, 14, 30, 90];
const TYPE_SERIES = ['output', 'uncached input', 'cache write', 'cache read'];

let days = 30;
let mode = 'type';   // the chart's stacking: by token type or by model
let data = null;
let seq = 0;
let error = null;

export function fmtMoney(n) {
  if (n === null || n === undefined) return '—';
  if (n < 10) return `$${n.toFixed(2)}`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

const pct = r => (r === null || r === undefined ? '—' : `${Math.round(r * 100)}%`);
const shortModel = m => String(m).replace(/^claude-/, '').replace(/-\d{8}$/, '');

// The four tiles: tokens, API-equiv., cache hits, subagent share.
export function statTiles(t) {
  const unpriced = t.unpricedTokens ? `<span class="tile-sub">${fmtTokens(t.unpricedTokens)} tokens of unpriced models left out</span>` : '';
  return `
    <div class="tile"><dt>Tokens</dt><dd>${fmtTokens(t.tokens)}</dd><span class="tile-sub">${fmtTokens(t.output)} output</span></div>
    <div class="tile"><dt>API-equiv.</dt><dd>${fmtMoney(t.cost)}</dd>${unpriced || '<span class="tile-sub">list prices, not a bill</span>'}</div>
    <div class="tile"><dt>Cache hits</dt><dd>${pct(t.cacheHit)}</dd><span class="tile-sub">reads of all input</span></div>
    <div class="tile"><dt>Subagent share</dt><dd>${pct(t.subagentShare)}</dd><span class="tile-sub">${fmtTokens(t.subagentTokens)} tokens</span></div>`;
}

// Family names by total tokens over the range, most used first; five at most,
// the rest folded into "other".
function modelSeries(list) {
  const total = {};
  for (const d of list) for (const [m, v] of Object.entries(d.models || {})) total[m] = (total[m] || 0) + v;
  const names = Object.keys(total).sort((a, b) => total[b] - total[a]);
  return names.length > 5 ? [...names.slice(0, 4), 'other'] : names;
}

// Chart and legend of tokens per day. by: 'type' or 'model'.
export function dayChart(list, by) {
  let names, parts;
  if (by === 'model') {
    names = modelSeries(list);
    const main = new Set(names);
    parts = d => names.map(n => (n === 'other'
      ? Object.entries(d.models || {}).filter(([m]) => !main.has(m)).reduce((a, [, v]) => a + v, 0)
      : d.models?.[n] || 0));
  } else {
    names = TYPE_SERIES;
    parts = d => [d.output, Math.max(0, d.tokens - d.output - d.cacheRead - d.cacheWrite), d.cacheWrite, d.cacheRead];
  }
  const bars = list.map(d => ({ label: dayLabel(Date.parse(`${d.day}T12:00:00`)), parts: parts(d) }));
  const max = Math.max(0, ...list.map(d => d.tokens));
  const first = bars[0]?.label || '', last = bars.at(-1)?.label || '';
  return `
    <div class="us-chart"><span class="us-max">${fmtTokens(max)}</span>${stackedBars(bars, names, fmtTokens)}</div>
    <div class="us-axis"><span>${esc(first)}</span><span>${esc(last)}</span></div>
    <p class="us-key">${names.map((n, i) => `<span><i class="us-sw us-s${i}"></i>${esc(n)}</span>`).join('')}</p>`;
}

function table(rows, { name, href, sub }) {
  if (!rows.length) return '<p class="set-hint">Nothing in this range.</p>';
  const max = Math.max(1, ...rows.map(r => r.tokens));
  return `<div class="us-table">${rows.map(r => {
    const label = href?.(r) ? `<a href="${esc(href(r))}">${esc(name(r))}</a>` : `<span>${esc(name(r))}</span>`;
    return `
    <div class="us-row">
      <div class="us-name">${label}${sub ? `<small>${esc(sub(r))}</small>` : ''}</div>
      <div class="us-tok">${fmtTokens(r.tokens)}</div>
      <div class="us-cost">${fmtMoney(r.cost)}</div>
      <div class="us-meter"><i style="width:${(r.tokens / max * 100).toFixed(1)}%"></i></div>
    </div>`;
  }).join('')}</div>`;
}

const head = a => `<div class="us-row us-head"><div class="us-name">${a}</div><div class="us-tok">tokens</div><div class="us-cost">API-equiv.</div></div>`;

function convRows(list, extra) {
  if (!list.length) return '<p class="set-hint">Nothing in this range.</p>';
  return list.map(c => `
    <a class="us-conv" href="#/c/${esc(encodeURIComponent(c.id))}">
      <span class="us-conv-title">${esc(c.title || c.id.slice(0, 8))}</span>
      <span class="us-conv-meta">${esc(c.project?.name || 'unknown')} · ${esc(extra(c))}</span>
    </a>`).join('');
}

function render() {
  if (!data) {
    pageEl.innerHTML = `<p class="set-hint">${error ? `Usage could not be loaded: ${esc(error)}` : 'Loading usage…'}</p>`;
    return;
  }
  const d = data;
  const t = d.totals;
  const seg = RANGES.map(n => `<button class="seg${n === days ? ' on' : ''}" data-days="${n}">${n} days</button>`).join('');
  const modeSeg = ['type', 'model'].map(m => `<button class="seg${m === mode ? ' on' : ''}" data-mode="${m}">by ${m}</button>`).join('');
  const sub = d.subagents;
  pageEl.innerHTML = `
    <div class="segments us-range" role="group" aria-label="Range">${seg}</div>
    <dl class="tiles us-tiles">${statTiles(t)}</dl>
    <section class="card">
      <h2 class="card-title">Tokens per day</h2>
      <div class="segments us-mode" role="group" aria-label="Stack by">${modeSeg}</div>
      ${dayChart(d.days, mode)}
    </section>
    <section class="card">
      <h2 class="card-title">By model<span class="n">${d.models.length}</span></h2>
      ${head('model')}${table(d.models, { name: r => shortModel(r.model) })}
    </section>
    <section class="card">
      <h2 class="card-title">Subagent spend<span class="n">${fmtTokens(sub.tokens)} · ${fmtMoney(sub.cost)}</span></h2>
      ${head('agent type')}${table(sub.byType, { name: r => r.type, sub: r => r.models.map(m => `${shortModel(m.model)} ${fmtTokens(m.tokens)}`).join(' · ') })}
    </section>
    <section class="card" id="usAccounts"${d.accounts.length > 1 ? '' : ' hidden'}>
      <h2 class="card-title">By account</h2>
      ${head('account')}${table(d.accounts, { name: r => (r.name === 'unknown' ? r.name : acctLabel(r.name)) })}
    </section>
    <section class="card">
      <h2 class="card-title">By project<span class="n">${d.projects.length}</span></h2>
      ${head('project')}${table(d.projects, { name: r => r.name, href: r => (r.key ? `#/p/${encodeURIComponent(r.key)}` : null) })}
    </section>
    <section class="card">
      <h2 class="card-title">Costly conversations</h2>
      ${convRows(d.costly, c => `${fmtTokens(c.tokens)} · ${fmtMoney(c.cost)} API-equiv.`)}
    </section>
    <section class="card">
      <h2 class="card-title">Long conversations</h2>
      ${convRows(d.longest, c => `${c.turns} turns`)}
    </section>
    <p class="set-hint us-note">API-equiv. is what these tokens would cost at API list prices as of ${esc(d.prices.asOf)}. Subscription accounts are not billed this way. Cache hits are cache reads over all input read. Models without a listed price count as tokens only.</p>`;
}

async function load() {
  const n = ++seq;
  try {
    const d = await api(`/api/usage?days=${days}`, { timeout: 20000 });
    if (n !== seq) return;
    data = d;
    error = null;
  } catch (e) {
    if (n !== seq) return;
    error = e.status === 503 ? 'the history index is not available' : e.message;
    data = null;
  }
  render();
}

export function openUsage(entering) {
  if (entering || !data) {
    if (!data) render();
    load();
  }
}

pageEl.addEventListener('click', e => {
  const r = e.target.closest('[data-days]');
  if (r) { days = Number(r.dataset.days); load(); render(); return; }
  const m = e.target.closest('[data-mode]');
  if (m) { mode = m.dataset.mode; render(); }
});
