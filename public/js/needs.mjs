// The needs-you card, shared by Today and the project page. A prompt that
// offers numbered choices gets one button per choice; the click sends the
// choice and the hash the card was drawn with, and the server refuses when
// the prompt on the screen is no longer that one. Other prompts keep "open".

import { accountsShown, acctLabel } from './accounts.mjs';
import { api, toast } from './api.mjs';
import { age, esc } from './util.mjs';

export function needCard(n) {
  const acct = n.account && accountsShown() ? `<span class="badge acct">${esc(acctLabel(n.account))}</span>` : '';
  const proj = n.project && n.project.folder !== n.name ? `<a class="td-proj" href="#/p/${esc(encodeURIComponent(n.project.key))}">${esc(n.project.folder)}</a>` : '';
  const lines = (n.prompt || '').split('\n').filter(l => l.trim()).join('\n');
  const opts = n.promptHash && n.options?.length ? `<div class="td-opts">${n.options.map(o =>
    `<button type="button" class="btn td-opt" data-answer="${o.n}" data-session="${esc(n.name)}" data-hash="${esc(n.promptHash)}"><b>${o.n}</b> ${esc(o.label)}</button>`).join('')}</div>` : '';
  return `<div class="td-need" data-need="${esc(n.name)}">
    <div class="td-need-top">
      <span class="status attention"></span>
      <b class="td-need-name">${esc(n.name)}</b>${acct}${proj}
      <span class="td-need-wait" title="waiting">${esc(age(n.since))}</span>
      <a class="btn small td-open" href="#/live/${esc(encodeURIComponent(n.name))}">open</a>
    </div>
    ${lines ? `<pre class="td-prompt">${esc(lines)}</pre>` : ''}
    ${n.promptTruncated && n.promptHash ? '<p class="td-trunc">prompt truncated — open to see all</p>' : ''}
    ${opts}
  </div>`;
}

// Pages redraw their cards when an answer went through (or was refused).
export const ANSWERED = 'muxboard:answered';

document.addEventListener('click', async e => {
  const b = e.target.closest('button[data-answer]');
  if (!b || b.disabled) return;
  const card = b.closest('.td-need');
  for (const x of card.querySelectorAll('button[data-answer]')) x.disabled = true;
  try {
    await api(`/api/sessions/${encodeURIComponent(b.dataset.session)}/answer`, {
      method: 'POST', body: { choice: Number(b.dataset.answer), promptHash: b.dataset.hash },
    });
    card.classList.add('answered');
    card.querySelector('.td-opts').innerHTML = `<span class="td-sent">Sent ${esc(b.dataset.answer)}</span>`;
    toast(`Sent ${b.dataset.answer} to ${b.dataset.session}`);
  } catch (err) {
    toast(err.message, true);
  }
  document.dispatchEvent(new CustomEvent(ANSWERED));
});

