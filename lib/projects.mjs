// Projects: working folders folded into the repository they belong to. One
// folding for live sessions and history, done here rather than in the index
// so a rule change needs no re-read.

import { readFileSync, statSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute, basename } from 'node:path';

const WORKTREES = '/.claude/worktrees/';
export const PROJECT_KEY = /^(?:~|~\/[^\x00-\x1f]{1,400}|\/[^\x00-\x1f]{0,400})$/;

const statOf = p => { try { return statSync(p); } catch { return null; } };

// A linked worktree's .git file names its git dir, whose commondir leads to
// the main repository's .git; the main work tree is that folder's parent.
// Null for a bare repository or anything unreadable.
function mainWorktree(dotgit) {
  try {
    const m = readFileSync(dotgit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
    if (!m) return null;
    const gitdir = resolve(dirname(dotgit), m[1]);
    const common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim());
    return basename(common) === '.git' ? dirname(common) : null;
  } catch {
    return null;
  }
}

export function createProjects({ home }) {
  const folds = new Map(); // cwd → { path, git }, for the life of the server

  // 1. A cwd under /.claude/worktrees/ belongs to the folder before it; most
  //    of those worktrees are gone from disk later, so this needs no folder.
  // 2. A cwd in a linked git worktree belongs to the repository's main work tree.
  // 3. Anything else is its own project.
  // git says whether the project folder is a git work tree.
  function fold(cwd) {
    let f = folds.get(cwd);
    if (f) return f;
    const i = cwd.indexOf(WORKTREES);
    if (i > 0) {
      f = { path: cwd.slice(0, i), git: true };
    } else {
      f = { path: cwd, git: false };
      for (let d = cwd; ; d = dirname(d)) {
        const st = statOf(join(d, '.git'));
        if (st) {
          // git: the project folder is a work tree itself, not just somewhere below one.
          const main = st.isFile() ? mainWorktree(join(d, '.git')) : null;
          f = main && main !== d ? { path: main, git: true } : { path: cwd, git: d === cwd };
          break;
        }
        if (dirname(d) === d) break;
      }
    }
    folds.set(cwd, f);
    return f;
  }

  const keyOf = path => (path === home ? '~' : path.startsWith(home + '/') ? '~' + path.slice(home.length) : path);
  const pathOf = key => (key === '~' ? home : key.startsWith('~/') ? home + key.slice(1) : key);
  const expand = p => resolve(String(p).replace(/^~(?=\/|$)/, home));

  // The name shown for a project: relative to a configured root (outermost
  // first, so a project in a nested root keeps the nested folder's name), else
  // the ~ form of its path.
  function nameOf(path, roots) {
    const prefixes = [...new Set(roots.map(expand))].filter(r => r !== home).sort((a, b) => a.length - b.length);
    for (const r of prefixes) if (path.startsWith(r + '/')) return path.slice(r.length + 1);
    return keyOf(path);
  }

  // Whether a folder sits under a configured root (other than the home
  // folder itself). Anything else is an "other folder", such as an agent's
  // scratch directory: kept in search and history, left out of the project lists.
  function inRoots(path, roots) {
    return roots.map(expand).some(r => r !== home && path.startsWith(r + '/'));
  }

  // Folders directly under the configured roots.
  function rootFolders(roots) {
    const out = [];
    for (const r of roots) {
      const base = expand(r);
      let entries;
      try { entries = readdirSync(base, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) out.push(join(base, e.name));
    }
    return out;
  }

  // The checked-out branch of a work tree, read from .git/HEAD.
  function branchOf(path) {
    try {
      let gitdir = join(path, '.git');
      if (statSync(gitdir).isFile()) {
        const m = readFileSync(gitdir, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
        if (!m) return null;
        gitdir = isAbsolute(m[1]) ? m[1] : resolve(path, m[1]);
      }
      const head = readFileSync(join(gitdir, 'HEAD'), 'utf8').trim();
      return head.startsWith('ref: refs/heads/') ? head.slice(16) : null;
    } catch {
      return null;
    }
  }

  // Every project from the index's cwd stats, live sessions and root folders,
  // most recently active first. stats: cwdStats() rows; sessions: live
  // sessions with cwd and createdAt.
  function list({ stats, sessions, roots }) {
    const by = new Map();
    const entry = path => {
      let p = by.get(path);
      if (!p) {
        const st = statOf(path);
        p = {
          key: keyOf(path), path, name: nameOf(path, roots), folder: basename(path) || path, inRoots: inRoots(path, roots), git: false, exists: !!st?.isDirectory(),
          live: 0, sessions: [], lastActivity: null, tokensToday: 0, tokens14d: 0, conversations14d: 0, conversations: 0,
          cwds: [],
        };
        by.set(path, p);
      }
      return p;
    };
    const later = (a, b) => (a == null ? b : b == null ? a : Math.max(a, b));
    for (const s of stats) {
      const f = fold(s.cwd);
      const p = entry(f.path);
      p.git ||= f.git;
      p.cwds.push(s.cwd);
      p.lastActivity = later(p.lastActivity, s.last);
      p.tokensToday += s.today;
      p.tokens14d += s.d14;
      p.conversations14d += s.recent;
      p.conversations += s.conversations;
    }
    for (const s of sessions) {
      if (!s.cwd) continue;
      const f = fold(s.cwd);
      const p = entry(f.path);
      p.git ||= f.git;
      p.live++;
      p.sessions.push(s.name);
      p.lastActivity = later(p.lastActivity, s.createdAt);
    }
    for (const path of rootFolders(roots)) {
      const f = fold(path);
      const p = entry(f.path);
      p.git ||= f.git;
    }
    return [...by.values()].sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0) || a.name.localeCompare(b.name));
  }

  return { fold, keyOf, pathOf, nameOf, inRoots, expand, branchOf, list };
}
