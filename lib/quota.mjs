// Optional plan quota per account, read from a folder of status-line files.
// `usage.quotaDir` (set only in the config file on disk) names a folder of
// *.json files, each shaped like what Claude Code's status line receives:
//
//   { "config_dir": "<account's CLAUDE_CONFIG_DIR>", "written_at": <ms, s or ISO>,
//     "rate_limits": { "five_hour": { "used_percentage": 0-100, "resets_at": <epoch s> },
//                      "seven_day": { … } } }
//
// A file is matched to an account by config_dir; a file older than 20 minutes
// is ignored, so a stopped writer never shows a stale number as current.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const QUOTA_MAX_AGE_MS = 20 * 60_000;
const MAX_FILES = 50;
const MAX_BYTES = 64 * 1024;

function timeMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? null : t; }
  return null;
}

function window(w) {
  const pct = Number(w?.used_percentage ?? w?.utilization);
  if (!Number.isFinite(pct)) return null;
  return { pct: Math.min(100, Math.max(0, Math.round(pct * 10) / 10)), resetsAt: timeMs(w?.resets_at) };
}

// The same folder in every spelling a file may use: ~ expanded, no trailing slash.
export function normDir(dir, home) {
  if (dir == null || dir === '') return null;
  const s = String(dir);
  return resolve(s === '~' ? home : s.startsWith('~/') ? join(home, s.slice(2)) : s);
}

// { [configDir]: { five, week, at } } for the fresh files of `quotaDir`.
export function readQuotaFiles(quotaDir, { home, now = Date.now() }) {
  const out = {};
  let names;
  try { names = readdirSync(quotaDir).filter(n => n.endsWith('.json')).slice(0, MAX_FILES); } catch { return out; }
  for (const n of names) {
    try {
      const file = join(quotaDir, n);
      const st = statSync(file);
      if (!st.isFile() || st.size > MAX_BYTES) continue; // a FIFO would block the read
      const j = JSON.parse(readFileSync(file, 'utf8'));
      const at = timeMs(j.written_at);
      if (at == null || now - at > QUOTA_MAX_AGE_MS || at - now > 60_000) continue;
      const five = window(j.rate_limits?.five_hour), week = window(j.rate_limits?.seven_day);
      if (!five && !week) continue;
      const key = normDir(j.config_dir, home);
      if (!key || (out[key] && out[key].at > at)) continue;
      out[key] = { five, week, at };
    } catch { /* an unreadable or foreign file is skipped */ }
  }
  return out;
}

// Quota by account name, or null when no folder is configured or nothing is
// fresh. `accounts` is [{ name, configDir }]; a null configDir is the default home.
export function quotaByAccount(quotaDir, accounts, { home, now = Date.now() }) {
  if (!quotaDir) return null;
  const files = readQuotaFiles(normDir(quotaDir, home) ?? quotaDir, { home, now });
  const out = {};
  for (const a of accounts) {
    const q = files[normDir(a.configDir, home) ?? join(home, '.claude')];
    // A resets_at in the past means the window already rolled over.
    if (q) out[a.name] = { five: live(q.five, now), week: live(q.week, now), at: q.at };
  }
  return Object.keys(out).length ? out : null;
}

const live = (w, now) => (w && (w.resetsAt == null || w.resetsAt > now) ? w : null);
