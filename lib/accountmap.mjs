// Account UUID → account name. Transcripts record the account in their
// session-owner records; each account's .claude.json holds its UUID under
// oauthAccount.accountUuid, the one field read from it.

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const TTL_MS = 5 * 60_000;

// accountHomes: async () => [{ name, configDir }], where configDir '' or null
// is the default account. Earlier entries win when two homes share a UUID.
export function createAccountMap({ home, accountHomes, ttlMs = TTL_MS }) {
  let cache = null, reading = null;

  const fileOf = dir => (dir ? join(resolve(String(dir).replace(/^~(?=\/|$)/, home)), '.claude.json') : join(home, '.claude.json'));

  async function uuidOf(dir) {
    try {
      const u = JSON.parse(await readFile(fileOf(dir), 'utf8'))?.oauthAccount?.accountUuid;
      return typeof u === 'string' && u ? u : null;
    } catch {
      return null;
    }
  }

  async function read() {
    let homes = [];
    try { homes = await accountHomes(); } catch { /* the default account still counts */ }
    homes = [...homes, { name: 'default', configDir: '' }];
    const uuids = await Promise.all(homes.map(h => uuidOf(h.configDir)));
    const byUuid = new Map(), byName = new Map();
    homes.forEach((h, i) => {
      const u = uuids[i];
      if (!u || !h.name || byUuid.has(u)) return;
      byUuid.set(u, h.name);
      if (!byName.has(h.name)) byName.set(h.name, new Set());
      byName.get(h.name).add(u);
    });
    return { at: Date.now(), byUuid, byName };
  }

  async function get() {
    if (cache && Date.now() - cache.at < ttlMs) return cache;
    reading ||= read().then(v => { cache = v; reading = null; return v; }, e => { reading = null; throw e; });
    return reading;
  }

  return {
    get,
    // A name for each UUID (null when no known account has it).
    async nameOf() {
      const { byUuid } = await get();
      return uuid => (uuid ? byUuid.get(uuid) ?? null : null);
    },
    async uuidsOf(name) {
      const { byName } = await get();
      return [...(byName.get(name) || [])];
    },
  };
}
