// Answering a numbered permission prompt from a needs-you card.
//
// The card carries the options it showed and a hash of the prompt text. The
// answer re-reads the screen and types the digit only when the session is
// still in attention, shows the same prompt (same hash) and the choice is one
// of its listed numbers. No free text ever goes through here.

import { createHash } from 'node:crypto';

const OPTION = /^\s*(❯\s*)?(\d{1,2})\.\s+(\S.*?)\s*$/;
const HASH = /^[0-9a-f]{16}$/;

// The token a card carries: the prompt text with the ❯ cursor mark replaced
// by a space (the TUI moves it on arrow keys; indentation and blank lines stay,
// since dialogs can differ only there) and the occurrence, which tells a later
// prompt with identical text from this one.
export function promptHash(text, occurrence = 0) {
  const norm = String(text ?? '').split('\n').map(r => r.replace(/^(\s*)❯/, '$1 ').trimEnd()).join('\n');
  return createHash('sha256').update(`${occurrence}\0${norm}`).digest('hex').slice(0, 16);
}

// The input box and the footer chrome below it are never part of a dialog.
const CHROME = /\? for shortcuts|← for agents|shift\+tab to cycle|@ to mention|ctrl\+_ to undo|bypass permissions|plan mode|accept edits on|manual mode|auto mode on|·\s*\/effort/i;

// The numbered options (1-9) of a prompt: the last run of consecutive option
// lines that includes the ❯ cursor and counts 1, 2, 3 … It must have a
// question above it and no input-box chrome below it: text a person typed
// into the input box ("❯ 1. …") starts the block and has neither. When unsure,
// none.
export function parseOptions(text) {
  const rows = String(text ?? '').split('\n');
  let run = [], best = [], bestEnd = -1;
  const isOption = r => OPTION.test(r);
  rows.forEach((r, i) => {
    const m = r.match(OPTION);
    const item = m && { n: Number(m[2]), label: m[3].slice(0, 200), cursor: !!m[1], at: i };
    if (item && item.n === run.length + 1 && item.n <= 9) run.push(item);
    else if (item && item.n === 1) run = [item];
    else if (item || !(r.trim() === '' || /^\s{4,}\S/.test(r))) run = [];
    if (run.length >= 2 && run.some(o => o.cursor)) { best = run.slice(); bestEnd = i; }
  });
  if (!best.length) return [];
  const hasQuestion = rows.slice(0, best[0].at).some(r => r.trim() && !isOption(r));
  const chromeBelow = rows.slice(bestEnd + 1).some(r => CHROME.test(r));
  if (!hasQuestion || chromeBelow) return [];
  return best.map(({ n, label }) => ({ n, label }));
}

// What a card needs: the question without its option lines, the options and the hash.
export function describePrompt(text, occurrence = 0) {
  if (!text) return { question: null, options: [], hash: null };
  const options = parseOptions(text);
  const nums = new Set(options.map(o => o.n));
  const question = text.split('\n').filter(r => { const m = r.match(OPTION); return !(m && nums.has(Number(m[2]))); })
    .join('\n').trim();
  return { question, options, hash: promptHash(text, occurrence) };
}

function refuse(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ctx: peek(name, lines, scrollback), pendingPrompt(name), sendChoice(name, digit),
// occurrenceOf(name): when the session's current wait began, or null when unknown.
const REPEAT_MS = 30_000;
export function createAnswerer(ctx) {
  const busy = new Set();
  const answered = new Map(); // session -> { hash, at } of its last answer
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
      const occurrence = await ctx.occurrenceOf(name);
      if (!text || occurrence == null || promptHash(text, occurrence) !== hash) throw refuse(409, 'the prompt has changed — check it and try again');
      const options = parseOptions(text);
      if (!options.length) throw refuse(409, 'this prompt has no numbered options');
      if (!options.some(o => o.n === choice)) throw refuse(400, `choice ${choice} is not one of the prompt's options`);
      // The screen takes a moment to redraw after a key; a second request in
      // that time would still see this prompt and type into the next one.
      const last = answered.get(name);
      if (last && last.hash === hash && Date.now() - last.at < REPEAT_MS) throw refuse(409, 'this prompt was just answered');
      await ctx.sendChoice(name, String(choice));
      answered.set(name, { hash, at: Date.now() });
      for (const [k, v] of answered) if (Date.now() - v.at > REPEAT_MS) answered.delete(k);
      return { ok: true, choice };
    } finally {
      busy.delete(name);
    }
  };
}
