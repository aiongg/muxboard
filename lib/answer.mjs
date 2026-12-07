// Answering a numbered permission prompt from a needs-you card.
//
// The card carries the options it showed and a hash of the prompt text. The
// answer re-reads the screen and types the digit only when the session is
// still in attention, shows the same prompt (same hash) and the choice is one
// of its listed numbers. No free text ever goes through here.

import { createHash } from 'node:crypto';

const OPTION = /^\s*(❯\s*)?(\d{1,2})\.\s+(\S.*?)\s*$/;
const HASH = /^[0-9a-f]{16}$/;

// The text with the cursor mark removed, so moving the cursor (which the TUI
// does on arrow keys) doesn't change the hash; line padding doesn't either.
export function promptHash(text) {
  const norm = String(text ?? '').split('\n').map(r => r.replace(/^(\s*)❯/, '$1 ').trim()).filter(Boolean).join('\n');
  return createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

// The numbered options of a prompt: the last run of consecutive option lines
// that includes the ❯ cursor and counts 1, 2, 3 … Without that, none: a
// numbered list in ordinary text is not a dialog.
export function parseOptions(text) {
  const rows = String(text ?? '').split('\n');
  let run = [], best = [];
  for (const r of rows) {
    const m = r.match(OPTION);
    const item = m && { n: Number(m[2]), label: m[3].slice(0, 200), cursor: !!m[1] };
    if (item && item.n === run.length + 1) run.push(item);
    else if (item && item.n === 1) run = [item];
    else if (item || !(r.trim() === '' || /^\s{4,}\S/.test(r))) run = [];
    if (run.length >= 2 && run.some(o => o.cursor)) best = run.slice();
  }
  return best.map(({ n, label }) => ({ n, label }));
}

// What a card needs: the question without its option lines, the options and the hash.
export function describePrompt(text) {
  if (!text) return { question: null, options: [], hash: null };
  const options = parseOptions(text);
  const nums = new Set(options.map(o => o.n));
  const question = text.split('\n').filter(r => { const m = r.match(OPTION); return !(m && nums.has(Number(m[2]))); })
    .join('\n').trim();
  return { question, options, hash: promptHash(text) };
}

function refuse(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ctx: peek(name, lines, scrollback), pendingPrompt(name), sendChoice(name, digit).
export function createAnswerer(ctx) {
  const busy = new Set();
  return async function answer(name, body) {
    const choice = body?.choice, hash = body?.promptHash;
    if (!Number.isInteger(choice) || choice < 1 || choice > 9) throw refuse(400, 'choice must be a number from 1 to 9');
    if (typeof hash !== 'string' || !HASH.test(hash)) throw refuse(400, 'promptHash is missing or malformed');
    if (busy.has(name)) throw refuse(409, 'an answer to this session is already being sent');
    busy.add(name);
    try {
      const status = (await ctx.peek(name, 0, 0)).status;
      if (status === 'gone') throw refuse(404, 'no such session');
      if (status !== 'attention') throw refuse(409, `session is ${status}, not waiting on you`);
      const text = await ctx.pendingPrompt(name);
      if (!text || promptHash(text) !== hash) throw refuse(409, 'the prompt has changed — check it and try again');
      const options = parseOptions(text);
      if (!options.length) throw refuse(409, 'this prompt has no numbered options');
      if (!options.some(o => o.n === choice)) throw refuse(400, `choice ${choice} is not one of the prompt's options`);
      await ctx.sendChoice(name, String(choice));
      return { ok: true, choice };
    } finally {
      busy.delete(name);
    }
  };
}
