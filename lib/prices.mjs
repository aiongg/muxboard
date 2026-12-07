// API-equivalent prices: list prices of the Anthropic API in US dollars per
// million tokens. They say what the same tokens would cost at API list prices;
// subscription accounts are not billed this way. Source:
// https://platform.claude.com/docs/en/about-claude/pricing, as of PRICES_AS_OF.
// A model with no row has no price: tokens only, no dollars.
// `usage.prices` in the disk config overrides or extends a row by model id prefix.

export const PRICES_AS_OF = '2026-12-07';

// Haiku 5.5 is priced by each call's prompt size (input + cache read + cache
// writes). The history index (history/index.py, TIERS) stores calls over
// 100,000 tokens under the model id plus ' (>100k)', which has its own row.

// prefix -> [input, output, cache read, cache write 5 min, cache write 1 h]
const TABLE = {
  'claude-fable-5-2': [8, 40, 0.2, 10, 16],
  'claude-mythos-5-2': [8, 40, 0.2, 10, 16],
  'claude-fable-5-1': [10, 50, 0.25, 12.5, 20],
  'claude-mythos-5-1': [10, 50, 0.25, 12.5, 20],
  'claude-fable-5': [10, 50, 1, 12.5, 20],
  'claude-mythos-5': [10, 50, 1, 12.5, 20],
  'claude-opus-5-5': [4, 20, 0.2, 5, 8],
  'claude-opus-5': [5, 25, 0.5, 6.25, 10],
  'claude-opus-4-8': [5, 25, 0.5, 6.25, 10],
  'claude-opus-4-7': [5, 25, 0.5, 6.25, 10],
  'claude-opus-4-6': [5, 25, 0.5, 6.25, 10],
  'claude-opus-4-5': [5, 25, 0.5, 6.25, 10],
  'claude-opus-4': [15, 75, 1.5, 18.75, 30], // Opus 4 and 4.1
  'claude-sonnet-5-5': [2, 10, 0.1, 2.5, 4],
  'claude-sonnet-5': [2, 10, 0.2, 2.5, 4],
  'claude-sonnet-4': [3, 15, 0.3, 3.75, 6], // Sonnet 4, 4.5, 4.6
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125, 0.2], // prompts up to 100,000 tokens
  'claude-haiku-5-5 (>100k)': [0.5, 2.5, 0.05, 0.625, 1],
  'claude-haiku-4-5': [1, 5, 0.1, 1.25, 2],
};

const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h'];
const rowOf = a => Object.fromEntries(FIELDS.map((k, i) => [k, a[i]]));

// The table with the config's overrides applied. Overrides with a missing or
// non-numeric field are ignored.
export function priceTable(override) {
  const rows = new Map(Object.entries(TABLE).map(([k, a]) => [k, rowOf(a)]));
  if (override && typeof override === 'object') {
    for (const [prefix, p] of Object.entries(override)) {
      if (p && typeof p === 'object' && FIELDS.every(k => Number.isFinite(p[k]) && p[k] >= 0)) rows.set(prefix, Object.fromEntries(FIELDS.map(k => [k, p[k]])));
    }
  }
  // Longest prefix first, so claude-opus-5-5 beats claude-opus-5.
  return [...rows].sort((a, b) => b[0].length - a[0].length);
}

export function createPricer(override) {
  const table = priceTable(override);
  const known = new Map();
  const priceOf = model => {
    if (!model) return null;
    if (!known.has(model)) known.set(model, table.find(([p]) => model.startsWith(p))?.[1] ?? null);
    return known.get(model);
  };
  // Dollars for a usage row ({input, output, cache_read, cache_write_5m, cache_write_1h}),
  // or null for a model with no price.
  const cost = (model, u) => {
    const p = priceOf(model);
    if (!p) return null;
    return ((u.input || 0) * p.input + (u.output || 0) * p.output + (u.cache_read || 0) * p.cacheRead
      + (u.cache_write_5m || 0) * p.cacheWrite5m + (u.cache_write_1h || 0) * p.cacheWrite1h) / 1e6;
  };
  return { priceOf, cost, table: table.map(([prefix, p]) => ({ prefix, ...p })) };
}
