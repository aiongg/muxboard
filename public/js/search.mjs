// The search page (#/search?q=&scope=&agents=): keyword hits at once, then the
// meaning-based ranking replaces them when the server has it. Hits are grouped
// by conversation. The scope is a project key or empty for every project; it
// lives only in the URL, so leaving the project's page drops it.

import { api } from './api.mjs';
import { go } from './router.mjs';
import { loadProjects, projectList } from './projects.mjs';
import { $, dayLabel, esc } from './util.mjs';

const pageEl = $('#searchPage');

let built = false;
let cur = { q: '', scope: '', agents: '' };
let ranKey = null;     // the query last run, so a re-render of the same route does not search again
let seq = 0;           // the newest search; older answers are dropped
let view = null;       // { convs, mode, note, refining, error, similar }

const LABELS = { Owner: 'You', Claude: 'Claude', Agent: 'Agent', Brief: 'Brief' };

export function openSearch(route, entering) {
  if (!built) build();
  cur = { q: route.q || '', scope: route.scope || '', agents: route.agents || '' };
  fillControls();
  const key = JSON.stringify(cur);
  if (key !== ranKey || (entering && !view)) {
    ranKey = key;
    if (cur.q) run();
    else { seq++; view = null; render(); }
  }
  if (entering && !cur.q && matchMedia('(hover: hover)').matches) $('#srInput').focus();
}

function build() {
  built = true;
  pageEl.innerHTML = `
    <form class="sr-field" id="srForm" role="search">
      <svg class="ic sm"><use href="#i-search"/></svg>
      <input id="srInput" type="search" name="q" placeholder="Search conversations" autocomplete="off" autocapitalize="off"
             spellcheck="false" enterkeyhint="search" aria-label="Search conversations">
    </form>
    <div class="sr-chips">
      <label class="sr-chip on"><span class="sr-chip-label">Scope</span>
        <select id="srScope" aria-label="Scope"></select></label>
      <label class="sr-chip"><span class="sr-chip-label">Agents</span>
        <select id="srAgents" aria-label="Agents">
          <option value="">Main and subagents</option>
          <option value="main">Main sessions only</option>
        </select></label>
    </div>
    <div id="srBody"></div>`;
  $('#srForm').addEventListener('submit', e => {
    e.preventDefault();
    navigate({ q: $('#srInput').value.trim() });
    $('#srInput').blur();
  });
  $('#srScope').addEventListener('change', e => navigate({ scope: e.target.value }));
  $('#srAgents').addEventListener('change', e => navigate({ agents: e.target.value }));
  $('#srBody').addEventListener('click', onBodyClick);
  loadProjects().then(fillControls);
}

function navigate(change) {
  const next = { ...cur, ...change };
  const p = new URLSearchParams();
  if (next.q) p.set('q', next.q);
  if (next.scope) p.set('scope', next.scope);
  if (next.agents) p.set('agents', next.agents);
  go(`#/search${p.size ? `?${p}` : ''}`, { replace: true });
}

function fillControls() {
  if (!built) return;
  const input = $('#srInput');
  if (document.activeElement !== input) input.value = cur.q;
  const sel = $('#srScope');
  const ps = (projectList() || []).filter(p => p.conversations || p.key === cur.scope);
  const known = ps.some(p => p.key === cur.scope);
  const opts = '<option value="">All projects</option>' +
    (cur.scope && !known ? `<option value="${esc(cur.scope)}">${esc(cur.scope.split('/').filter(Boolean).at(-1) || cur.scope)}</option>` : '') +
    ps.map(p => `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join('');
  if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
  sel.value = cur.scope;
  sel.closest('.sr-chip').classList.toggle('on', !!cur.scope);
  $('#srAgents').value = cur.agents;
}

function params(extra) {
  const p = new URLSearchParams(extra);
  if (cur.scope) p.set('project', cur.scope);
  if (cur.agents) p.set('agents', cur.agents);
  return p;
}

async function run() {
  const n = ++seq;
  view = { convs: null, mode: 'fts', note: null, refining: false, error: null, similar: null };
  render();
  try {
    const d = await api(`/api/search?${params({ q: cur.q, mode: 'fts' })}`, { timeout: 15000 });
    if (n !== seq) return;
    Object.assign(view, { convs: d.conversations, note: d.note, unavailable: d.history && !d.history.available, refining: true });
    render();
  } catch (e) {
    if (n !== seq) return;
    Object.assign(view, { error: e.message });
    render();
    return;
  }
  // The first meaning-based request can take a while: the server loads the model.
  try {
    const d = await api(`/api/search?${params({ q: cur.q, mode: 'hybrid' })}`, { timeout: 40000 });
    if (n !== seq) return;
    view.refining = false;
    if (d.mode === 'hybrid') Object.assign(view, { convs: d.conversations, mode: 'hybrid', note: d.note });
    else if (d.note) view.note = d.note;
    render();
  } catch {
    if (n !== seq) return;
    view.refining = false;
    render();
  }
}

// ---------------------------------------------------------------- results

// Snippets come as plain text with « » around matches and … where cut. The
// speaker labels the index writes into chunk text start new lines.
function snippetHTML(text) {
  const parts = String(text).split(/(?<=^|[\s…])(Owner|Claude|Agent|Brief): /);
  const lines = [];
  const mark = s => esc(s).replace(/«/g, '<mark>').replace(/»/g, '</mark>');
  const first = parts[0].trim();
  if (first && first !== '…') lines.push(`<span class="sr-line">${mark(first)}</span>`);
  for (let i = 1; i < parts.length; i += 2) {
    lines.push(`<span class="sr-line"><span class="sr-who">${LABELS[parts[i]]}</span>${mark(parts[i + 1].trim())}</span>`);
  }
  return lines.join('');
}

function dateOf(ms) {
  return ms ? dayLabel(ms) : '';
}

function group(c) {
  const n = c.hits.length;
  const where = [
    c.project ? `<a class="sr-proj" href="#/p/${esc(encodeURIComponent(c.project.key))}">${esc(c.project.name)}</a>` : '',
    c.worktree ? `<span class="cv-wt" title="${esc(c.worktree)}">${esc(c.worktree.split('/').at(-1))}</span>` : '',
    dateOf(c.start) ? `<span>${esc(dateOf(c.start))}</span>` : '',
    `<span>${n} match${n === 1 ? '' : 'es'}</span>`,
    c.live ? `<a class="cv-live" href="#/live/${esc(encodeURIComponent(c.live))}">live · ${esc(c.live)}</a>` : '',
  ].filter(Boolean).join('');
  const hits = c.hits.map(h => {
    const at = `#/c/${encodeURIComponent(c.id)}?at=${h.seq}${h.agent ? `&agent=${encodeURIComponent(h.agent.id)}` : ''}`;
    return `<div class="sr-hit" data-ref="${esc(h.ref)}">
      ${h.agent ? `<p class="sr-agent">subagent${h.agent.type ? `: ${esc(h.agent.type)}` : ''}</p>` : ''}
      <p class="sr-snip">${snippetHTML(h.snippet)}</p>
      <p class="sr-acts"><a href="${at}">Open here ›</a><button class="linkbtn" data-similar="${esc(h.ref)}">More like this</button></p>
      <p class="sr-err" hidden></p>
    </div>`;
  }).join('');
  return `<section class="card sr-res">
    <p class="sr-title"><a href="#/c/${esc(encodeURIComponent(c.id))}">${esc(c.title || 'Untitled conversation')}</a></p>
    <p class="sr-meta">${where}</p>
    ${hits}
  </section>`;
}

function render() {
  const body = $('#srBody');
  if (!view) {
    body.innerHTML = `<p class="set-hint sr-empty">Search every conversation, on every account. Keyword results appear first; when the index has embeddings, a ranking by meaning replaces them.</p>`;
    return;
  }
  let html = '';
  if (view.error) html = `<p class="set-hint">Search failed: ${esc(view.error)}</p>`;
  else if (!view.convs) html = '<p class="set-hint">Searching…</p>';
  else {
    const hits = view.convs.reduce((a, c) => a + c.hits.length, 0);
    const mode = view.similar ? 'similar passages' : view.mode === 'hybrid' ? 'ranked by meaning' : 'keyword match';
    const head = view.similar
      ? `<p class="sr-sum">More like this <button class="linkbtn" data-back>Back to results</button></p>`
      : `<p class="sr-sum"><b>${hits}</b> match${hits === 1 ? '' : 'es'} in <b>${view.convs.length}</b> conversation${view.convs.length === 1 ? '' : 's'}</p>`;
    html = `<div class="sr-status">${head}<span class="sr-mode">${mode}${view.refining ? '<span class="sr-refine"> · refining</span>' : ''}</span></div>` +
      (view.note ? `<p class="sr-note">${esc(view.note)}</p>` : '') +
      (view.unavailable ? '<p class="set-hint">History is unavailable: there is no index yet.</p>' : '') +
      (view.convs.length ? view.convs.map(group).join('') : '<p class="set-hint">No matches.</p>');
  }
  if (body.dataset.html === html) return;
  body.dataset.html = html;
  body.innerHTML = html;
}

async function onBodyClick(e) {
  if (e.target.closest('[data-back]')) { view.similar = null; ranKey = null; return openSearch(cur, false); }
  const btn = e.target.closest('[data-similar]');
  if (!btn) return;
  const hit = btn.closest('.sr-hit');
  const err = hit.querySelector('.sr-err');
  err.hidden = true;
  btn.disabled = true;
  const n = ++seq;
  try {
    const d = await api(`/api/search/similar?${params({ ref: btn.dataset.similar })}`, { timeout: 40000 });
    if (n !== seq) return;
    view = { convs: d.conversations, mode: 'hybrid', note: null, refining: false, error: null, similar: btn.dataset.similar };
    render();
    $('#searchPage').closest('.page').scrollTop = 0;
  } catch (x) {
    btn.disabled = false;
    // The hit is still on screen, so the message goes beside it; the next
    // render (a fresh search) clears it.
    err.textContent = `More like this is unavailable: ${x.message}`;
    err.hidden = false;
    seq = n - 1;
  }
}
