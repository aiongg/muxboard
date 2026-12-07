// Small helpers shared by every module.

export const $ = s => document.querySelector(s);

// Two panes side by side on a wide screen; one at a time on a phone.
export const wide = matchMedia('(min-width: 880px)');

export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function age(ms) {
  const m = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export const fmtGB = n => (n >= 10 ? n.toFixed(0) : n.toFixed(1)) + 'G';

export function waitedFor(since) {
  const m = Math.max(0, Math.floor((Date.now() - since) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
