// The status journal: each live session's status changes, as one JSON line
// per change in <dir>/journal.jsonl. Transcripts don't record "needs you", so
// only Muxboard's own observations can draw it on the Today timeline.
//
// Line: { t, n: session name, s: w|n|i|e, c: cwd, v: conversation id, a: account }
//   s is working (background work counts), needs you, idle, or ended (the
//   session is gone).
//
// Size: entries older than 14 days are dropped, and at most MAX_ENTRIES stay
// (about 3 MB); the file is rewritten once a day or when it grows past the
// cap by a tenth. Changes closer than MIN_GAP_MS to the session's previous
// entry wait for the next sample, which records them if they last.
// With no dir the journal lives in memory only.

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const KEEP_MS = 14 * 86_400_000;
const MAX_ENTRIES = 20_000;
const MIN_GAP_MS = 15_000;

const CODES = { working: 'w', background: 'w', attention: 'n', idle: 'i' };

export function createJournal({ dir = null, log = () => {}, now = Date.now } = {}) {
  const file = dir ? join(dir, 'journal.jsonl') : null;
  let entries = [];
  const last = new Map(); // name → its latest entry
  let loaded = null;
  let chain = Promise.resolve();
  let pruned = 0;

  const queue = fn => (chain = chain.then(fn).catch(e => log(`journal: ${e.message}`)));

  function load() {
    loaded ||= (async () => {
      if (!file) return;
      let text = '';
      try { text = await readFile(file, 'utf8'); } catch { return; }
      const cut = now() - KEEP_MS;
      for (const line of text.split('\n')) {
        try {
          const e = JSON.parse(line);
          if (Number.isFinite(e.t) && e.t >= cut && typeof e.n === 'string' && 'wnie'.includes(e.s)) entries.push(e);
        } catch { /* a torn last line */ }
      }
      entries.sort((a, b) => a.t - b.t);
      for (const e of entries) last.set(e.n, e);
    })();
    return loaded;
  }

  async function rewrite() {
    const cut = now() - KEEP_MS;
    entries = entries.filter(e => e.t >= cut).slice(-MAX_ENTRIES);
    pruned = now();
    if (!file) return;
    await mkdir(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
    await rename(tmp, file);
  }

  // samples: [{ name, status, cwd, account, conversation }] for every live
  // session. Returns the changes recorded: [{ name, from, to, conversationChanged }].
  async function record(samples, t = now()) {
    await load();
    const added = [], changes = [];
    const seen = new Set();
    for (const s of samples) {
      seen.add(s.name);
      const code = CODES[s.status];
      if (!code) continue;
      const prev = last.get(s.name);
      const conversation = s.conversation ?? null;
      const changed = !prev || prev.s === 'e' || prev.s !== code;
      const fresh = !!prev && prev.s !== 'e' && prev.v !== conversation && conversation != null;
      if (!changed && !fresh) continue;
      if (prev && prev.s !== 'e' && t - prev.t < MIN_GAP_MS) continue;
      const e = { t, n: s.name, s: code, c: s.cwd ?? null, v: conversation ?? prev?.v ?? null, a: s.account ?? null };
      added.push(e);
      changes.push({ name: s.name, from: prev && prev.s !== 'e' ? prev.s : null, to: code, conversationChanged: fresh });
    }
    for (const [name, prev] of last) {
      if (seen.has(name) || prev.s === 'e') continue;
      added.push({ t, n: name, s: 'e', c: prev.c, v: prev.v, a: prev.a });
      changes.push({ name, from: prev.s, to: 'e', conversationChanged: false });
    }
    if (!added.length) return changes;
    for (const e of added) { entries.push(e); last.set(e.n, e); }
    const day = Math.floor(t / 86_400_000);
    if (entries.length > MAX_ENTRIES * 1.1 || day !== Math.floor(pruned / 86_400_000)) {
      await queue(rewrite);
    } else if (file) {
      await queue(async () => {
        await mkdir(dir, { recursive: true });
        await appendFile(file, added.map(e => JSON.stringify(e)).join('\n') + '\n');
      });
    }
    return changes;
  }

  // Entries with t < until that matter for the window [from, until): each
  // session's last entry before from, then everything from..until.
  async function window(from, until) {
    await load();
    const carry = new Map();
    const inside = [];
    for (const e of entries) {
      if (e.t >= until) break;
      if (e.t < from) carry.set(e.n, e);
      else inside.push(e);
    }
    return [...carry.values(), ...inside];
  }

  // Conversation links for id: where each session of the same name came from
  // or went on to. A change of conversation under one name is a link A → B;
  // how: move when the account changed, restart when the session ended between,
  // else fresh. Returns { earlier: [{ id, via, t }], later: [...] }.
  async function links(id) {
    await load();
    const out = { earlier: [], later: [] };
    const prev = new Map(); // name → its previous entry with a conversation
    let gap = new Set();    // names that ended since that entry
    for (const e of entries) {
      if (e.s === 'e') { gap.add(e.n); continue; }
      if (!e.v) continue;
      const p = prev.get(e.n);
      if (p && p.v !== e.v && (p.v === id || e.v === id)) {
        const via = p.a && e.a && p.a !== e.a ? 'move' : gap.has(e.n) ? 'restart' : 'fresh';
        if (e.v === id) out.earlier.push({ id: p.v, via, t: e.t });
        else out.later.push({ id: e.v, via, t: e.t });
      }
      prev.set(e.n, e);
      gap.delete(e.n);
    }
    return out;
  }

  return { record, window, links, load, size: () => entries.length, lastOf: name => last.get(name) ?? null };
}
