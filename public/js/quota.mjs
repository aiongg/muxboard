// Plan quota per account (state.quota, present only when the server has a
// quota folder configured): the 5-hour and weekly windows' used percentage.

import { state } from './state.mjs';
import { esc } from './util.mjs';

export const quotaOf = name => state?.quota?.[name] || null;

const level = pct => (pct >= 95 ? 'bad' : pct >= 80 ? 'warn' : '');
const resets = ms => {
  if (!ms) return '';
  const m = Math.max(0, Math.round((ms - Date.now()) / 60_000));
  return m >= 1440 ? `${Math.round(m / 1440)}d` : m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
};

// "5h 23% · wk 62%" as spans that color by level, or '' when unknown.
export function quotaText(name) {
  const q = quotaOf(name);
  if (!q) return '';
  const bits = [['5h', q.five], ['wk', q.week]].filter(([, w]) => w)
    .map(([label, w]) => `<span class="q-win ${level(w.pct)}" title="${esc(`${label === '5h' ? '5-hour' : 'weekly'} window${w.resetsAt ? `, resets in ${resets(w.resetsAt)}` : ''}`)}">${label} ${Math.round(w.pct)}%</span>`);
  return bits.join('<span class="q-sep"> · </span>');
}
