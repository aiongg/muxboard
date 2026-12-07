# muxboard

A zero-dependency Node server (`server.mjs`) plus a vanilla PWA (`public/`) that
manages Claude Code sessions living in tmux. No build step — the server serves
the working tree directly.

## Ship a change

1. Edit. For any frontend change (`public/`), bump `VERSION` in `public/sw.js` —
   installed PWAs cache the app shell, and users pick up the new version by
   closing and reopening the app once.
2. Restart however the deployment runs it (commonly
   `systemctl --user restart muxboard`).
3. Commit.

If this repo is deployed as a systemd user service that spawns tmux, the unit
must keep `KillMode=process`. Without it, restarting the service kills the tmux
server in its cgroup — and with it every running Claude session.

## How it works

Each session is one tmux session running `claude --remote-control` (details in
README.md). The server drives everything through the tmux CLI: `list-panes` for
discovery, `capture-pane` for the terminal screen, `send-keys` for input
injection (pane targets use the `=name:` exact-match form; named keys such as
arrows go through the `KEYS` whitelist in `server.mjs`). Session and Claude
version detection read `/proc`, which is why this is Linux-only.

The client is native ES modules under `public/js/`, loaded by `index.html` as
`js/main.mjs`, with `style.css` (tokens and components) and per-area CSS under
`public/css/`; there is no build step, and every module and stylesheet is
listed in `SHELL` in `public/sw.js`. `util` (`$`, `esc`, `age`), `api` (`api`,
`toast`) and `state` (the polled `state`, the offline and password screens,
`render()`) are the base. `router` owns the hash and the shown `page`: `#/` (Today; `#/?day=YYYY-MM-DD` for an earlier day), `#/live`
and `#/live/<name>`, `#/projects`, `#/p/<key>` (the project key URL-encoded),
`#/search?q=&scope=&agents=`, `#/history`, `#/usage`, `#/c/<id>?at=&agent=` (the reader), `#/accounts`, `#/box`, `#/settings` and
`#/settings/<tab>` are served, any other hash falls back to `#/`, and the
old `#<name>` form is rewritten to `#/live/<name>`. `shell` is the frame: the
nav (a drawer behind the menu button under 880 px; a side column on wider
screens, collapsed to icons below 1440 px unless `muxboard.nav` in
localStorage saved a choice), the app bar title, the nav counts, and page
switching; in-app links are plain `<a href="#/…">` that it routes. `live`
holds the session list (`#rows`, account groups, drag to move), the detail
pane (`#detailBody`) and the keypad and action buttons; `rows` what every
view of a live session shares (badges, two-tap arming, and the send, fresh,
restart, stop and move calls), used by Live sessions and the project page;
`today` the Today page (`/api/today`: needs-you cards, timeline, projects by activity, recent conversations; the restore and update banners show there and on Live sessions) and `charts` the timeline markup; `projects` the `/api/projects` list, the project finder in the nav (filter,
pins, the five most recent) and the Projects index; `project` the project
page, whose live sessions are named by `/api/projects/<key>` and drawn from
the polled state by session name, and which fetches again when the set of
live sessions changes; `newsession` the "new session here" sheet of a project page (account, effort, new or resumed conversation, name; `openResume` fills it for one conversation); `reader` the conversation reader (header, context chart from `charts`, subagent tree, earlier and continued links, chunks 40 at a time); `history` the conversation lists (History page and a
project's history); `sheets` the new, send
and move sheets; `settings` the settings page (folders, shortcuts, handoff and security tabs); `accounts` the account badges,
the accounts page and login flow; `box` the summary line on Live sessions and
the Box page; `usage` the Usage page and the usage blocks a project page reuses (`/api/usage`); `search` the Search page; `needs` the needs-you cards and their answer buttons; `quota` the plan quota bars; `restore` and `update` their banners. `data-view` on `#app`
switches the Live list and session on narrow screens and a media query shows
both on wide ones. Selection lives in the URL hash so back/forward and reloads
behave. Prose uses `--sans`; screens, peeks, names, paths and the uppercase
controls use `--mono` (the selector list near the top of `style.css`). A
module's mutable `let` is assigned only in the module that declares it
(`state` in `state`, `page` and `selected` in `router`, `sendRect` in `live`);
others import it as a live binding. Modules import each other in cycles, so
top-level code must not call imported functions or read imported constants,
only declare and register handlers.

The peek filter in `server.mjs` (`peek()` / `isChromeFooter()`) strips Claude
Code's TUI chrome and infers status from rendered text — it is inherently
sensitive to Claude Code's TUI layout. If peeks turn noisy or status detection
misbehaves after a Claude Code update, that's where to look.

Session rollover (the **fresh** button) leans on a second internal Claude Code
surface: `~/.claude/sessions/<pid>.json`, which maps a running process to its
transcript UUID. `sessionUuid()` validates it (cwd match, process start time)
and refuses rather than guesses — if rollover starts failing with "could not
identify the session transcript" after a Claude Code update, that file's
schema is the suspect.

Warm handoff (`handoffTick()`, once a minute) adds a third: the transcript
JSONL itself. `readTail()` reads only the last 256 KB and takes the last
non-sidechain, non-synthetic `assistant` record's `timestamp` and `usage`
(idle time and context size) and the `user` records that carry a `promptId`
and a human or absent `origin` (real prompts — tool results, task
notifications and `isMeta` skill text are not). `promptDraft()` reads the input
box between the last two `─` rules from an escaped capture, ignoring dim
suggestion text. If either format shifts, the feature goes quiet rather than
misfiring: a missing record or an unfound input box means no send.

Memory admission: build-slot (an external job wrapper) asks the control socket before it
starts a build or test job (`/job/admit`, polled every 3 s while waiting; a
waiter unseen for 15 s is dropped), then reports the job scope's cgroup
(`/job/started`) and its peak (`/job/end`). Jobs and waiters live in memory
only. A job whose cgroup directory is gone stops reserving on the next check
and is kept 10 s more for its end report, which carries the peak (the scope's
cgroup goes just before it arrives). A restart forgets every job, which costs
only their reservations. A job is
admitted when MemAvailable, and the dev slice's headroom under memory.high
(usage without file cache), each less the running jobs' remaining
reservations (estimate minus the cgroup's memory.current), cover its estimate.
Estimates are the max of the last five peaks per repo and normalized command
(`jobKey()`) × 1.15, kept in `STATE_DIR/job-estimates.json`. Waiters are
ordered by their session's running job count, then arrival, and only the head
is admitted. `boxStats()` feeds `box` in `/api/state`; it runs on every poll,
so it reads `/proc` and `/sys` only and spawns nothing. build-slot falls back
to its own flock-based check whenever the socket doesn't answer within 2 s.

Accounts: Claude Code keeps credentials, `sessions/` and `projects/` under
`CLAUDE_CONFIG_DIR` (default `~/.claude`). `processConfigDir()` reads that one
variable from `/proc/<pid>/environ` (everything else is discarded) and caches
it per pid; `sessionUuid()`, `projectDir()` and `hasConversation()` take the
session's own account home, so rollover, warm handoff and the rolling restart
work in any account. The rolling restart and reboot restore pin the session's
old account; a new session gets whatever the zsh login shell sets, which
`cachedActiveAccount()` reads the same way (`zsh -lc`, cached 10 s, refreshed
in the background, never spawned for a single-account setup). `relaunch()` (restart and move) runs
every check that can fail first, then kills an idle session and recreates it
under the same name: in its own account with `--resume <uuid>` when the
transcript exists. In another account `carry` decides: `resume` (the move
sheet's default) resumes the same uuid, `restore` starts fresh and sends the
rollover command with the uuid once `waitForPrompt()` sees an empty input box
(the same path as `startSession()`), and `new` (the default, and the CLI's
unless `--resume`) starts a new conversation with nothing sent. The move sheet learns the session's
conversation from `GET /api/sessions/<name>/conversation` (not part of the polled
state, because it reads files).
A failed relaunch is retried once in the old account. `rollover()` (fresh)
sends `/clear` and then the rollover command with the old transcript UUID.
`POST /api/sessions` (`startSession()`) accepts `account`, `effort` and
`resume`, a conversation id whose transcript is in the folder's project
directory (all accounts share the transcripts); with `restore` it starts
fresh instead, and `waitForPrompt()` polls `promptDraft()` until the input box
reads empty (30 s at most) before it sends the rollover command with that id.
`accounts.list`, `use`, `dir` and `add` run programs, so
only the config file on disk sets them; `saveConfig()` ignores the client's
values and takes only `accounts.labels` (display names) from it. Pinned
projects (`projects.pinned`, at most 20 project keys) also come from the
client; a save without `projects` keeps the pins on disk, so a client shell
older than the finder can't drop them.

Account management is optional and stays a no-op without a working account
tool. `accountsAvailable()` is true only once `accounts.list` has run cleanly
for the current config; until then the Accounts page and its nav item are hidden and no `dir`,
`auth status` or login process is spawned. A failing `list` is logged once per
config and retried every five minutes. The same run builds the dir → name map
(`accounts.dir` per name) that `accountName()` uses for badges and the active
account, falling back to `accountLabel()`. `authStatus()` runs `claude auth
status` per config dir, cached 60 s, and only `loggedIn`, `email` and
`subscriptionType` leave the server. Login runs `claude auth login --claudeai`
(with `BROWSER=true`) in a tmux session named `muxboard-login-<name>`, which
`listSessions()` skips, so the list, rolling restart, snapshot, restore and
warm handoff never see it; a server holding only login sessions reports
`tmuxRunning: false`, so a login after a reboot can't overwrite the restore
offer. Login sessions with no entry in `logins` are killed by `listSessions()`,
and all of them at startup. The session routes refuse them and
`createSession()` refuses the prefix. The sign-in code is a secret:
`pasteSecret()` hands it to `tmux load-buffer` on stdin (never in an argv) and
pastes it, failures get fixed messages, any pane line holding part of it is
dropped, and it is never logged or stored.

User-tailored settings (repo roots, send-key shortcuts) belong in
`~/.config/muxboard/config.json`, never hardcoded — the Settings page edits them. That file is sent to the client on every poll, so
nothing secret may go in it: the optional password hash and session secret live
in `auth.json` beside it, mode 0600, and are never serialised into a response.

## Status journal and Today

`lib/journal.mjs` records each live session's status changes (working, needs
you, idle, ended) as lines of `STATE_DIR/journal.jsonl`, because transcripts
don't hold "needs you". `historyRoutes.observe()` runs on every `/api/state`
poll and `historyRoutes.sample()` on a one-minute timer (the timer also reads
each session's conversation id). Entries older than 14 days are dropped and at
most 20,000 stay (about 3 MB); a change within 15 s of a session's previous
entry waits for the next sample. A session that stops, ends or starts a fresh
conversation also starts one index update (`kickUpdate({ force: true })`, at
most every 30 s). `lib/today.mjs` builds `/api/today`'s timeline: bars from the
journal for what Muxboard saw, and for other conversations clusters of API
calls (a gap over 10 minutes ends a cluster) drawn as ended bars.

## History

Session history and search live in `history/`, Python with no tie to the
server: `bin/muxboard.mjs` runs `index.py` (`search`, `history update|stats`)
and `slim.py` with `python3`, and `embed.py` (`history embed|bench`) with
`uv run --script`; its PEP 723 header pins CPU-only torch and
sentence-transformers. `embed.py` and `slim.py` import `index.py` from their own
real directory, and `index.py` runs `embed.py rank` in a subprocess for hybrid
and vec queries, falling back to fts when that fails.

`index.py` owns the SQLite schema (`files`, `chunks`, `chunks_fts`,
`embeddings`, `calls`, `usage_daily`). Existing indexes hold many CPU hours of embeddings, so keep the
schema compatible: `SCHEMA_VERSION` changes only with a migration, and
`PARSER_VERSION` is bumped only when parsing, cleaning, redaction or chunking
change, since the next update then re-reads every transcript. Vectors key on
`sha256(chunk text)`, so re-chunking that yields the same text keeps them; any
change to rendered chunk text (the `Owner:`/`Claude:` labels included)
invalidates them, and existing vectors keep the titles `embed_title()` gave
them when they were computed.

Usage comes from assistant records: one API request is written as several
records (one per content block) repeating its `requestId` and `usage`, so
`calls` upserts on `(file_id, request_id)`, keeps the last record's values and
adds up tool counts, also when a request straddles two incremental reads.
`usage_daily` is rebuilt per file from its `calls`; calls of a model priced by
prompt size (`TIERS`: Haiku 5.5 over 100,000 tokens) sum under the model id plus
a suffix that `lib/prices.mjs` has its own row for, and `split_usage_tiers()`
rewrites older rows once from `calls`. A model with no price row shows tokens
only. The `session-owner`,
`pr-link`, `derived-from` and `system`/`compact_boundary` records that fill
the `files` columns are internal Claude Code formats with no documented
schema: parse every field as optional, and never let one fail a file.

Locks in the data folder, all `flock`: `update.lock` (one update at a time; a
second exits at once; `embed` skips orphan deletion while it is held, because a
full update empties the chunks of files on disk before refilling them), `embed.lock` (one embed run),
and `query.lock` (one model load per query at a time). A full update also sets
`meta.reindex_in_progress` in the transaction that empties the tables and
clears it only after a complete pass, so an interrupted re-read keeps `embed`
from deleting the vectors of chunks not yet read back. Rows of transcripts gone
from disk (`missing=1`) survive a full update with their chunks, calls and
vectors, because they cannot be read again. `embed` buffers vectors
and writes them in one short transaction every `COMMIT_EVERY` batches, never
holding a write transaction across model calls, so `update` is never locked
out. Excludes live in `~/.config/muxboard/history-exclude`, never in
config.json, which goes to the browser on every poll. `index.py` reads only
`roots` from config.json, to shorten project names. `python3
history/test_index.py` is the behaviour test.

The server side of history lives in `lib/`, zero-dependency ES modules that
`server.mjs` mounts with one import, one context object (`historyRoutes`) and
one dispatch line before its 404; `scripts/demo.mjs` mounts the same
`lib/routes.mjs` with invented sessions. `lib/history.mjs` opens `index.db`
read-only through `node:sqlite`, loaded with a dynamic `import()` on first use,
so the rest of the app runs on Node without it (history routes answer 503 with
the reason; `/api/projects` still lists live and root folders). Queries are
synchronous on the event loop: keep each one on an index or on `usage_daily`,
and memoize whole-index aggregates by `PRAGMA data_version` (`cached()`), which
changes only when an update commits. A history request also starts `index.py
update` under `ionice -c 3 nice -n 19`, at most every 90 s and one at a time
(`kickUpdate()`); a context with `historyUpdate: false` never runs it.
`lib/projects.mjs` folds a cwd into its project: the part before
`/.claude/worktrees/`, else the main work tree of a linked git worktree (read
from the `.git` file and the git dir's `commondir`, no `git` spawn), else the
folder itself; folds are cached for the server's life. Project keys are the
folded path with `~` for home; routes look them up among known projects, and
conversation ids must match `CONVERSATION_ID` or `AGENT_ID`, so no request
parameter becomes a path. `lib/accountmap.mjs` maps `accountUuid` to an account
name from each known account's `.claude.json` (only `oauthAccount.accountUuid`
is read; the default account's file is `~/.claude.json`), cached 5 minutes.
`lib/search.mjs` is the server's search: keyword search runs in Node on the
FTS5 table, a port of `index.py`'s `fts_query` and `fts_search` that
`check-history.mjs` compares with `index.py` hit by hit. Bind a chunk id with
`CAST(? AS INTEGER)` in an FTS5 `rowid =` constraint: `node:sqlite` binds
JS numbers as REAL, and FTS5 then ignores the constraint. Meaning-based
ranking comes from `embed.py serve`, one helper process (`uv run`, whose
child the Python really is) that the server starts on the first `mode=hybrid`
or `/api/search/similar` request and talks to in JSON lines, one request at a
time. The helper holds the vector matrix in memory (reloaded when the index
changes), loads the model on the first search under `query.lock` and keeps the
lock until it exits, which it does after `MUXBOARD_SEARCH_IDLE` seconds
(default 600) without a request, when stdin closes (the server died; `uv`
does not exec, so a parent-pid check alone would watch `uv`) or when its parent
is gone. It runs `index.py`'s `search()` with an in-process `rank_vec`, so
filters and ranking are the CLI's. The server answers with keyword hits and a
`note` when the helper fails, takes over 20 s (a cold start takes about
13 s), or box memory is short; while a timed-out request is still loading,
later ones fall back at once. `muxboard search` in hybrid or vec mode first
asks the running server (control socket `POST /search`, which uses the warm
helper and answers in `--json` shape); without a server, or when it can't
answer, it runs `index.py search`, whose `embed.py rank` waits at most 15 s for
`query.lock` and then exits non-zero, so the search falls back to keywords
with its one-line note. `--mode fts` never calls the server.
Reader text comes only from index chunks, which `index.py` cleaned and
redacted; the server never reads a transcript for display.
`node scripts/check-history.mjs` asserts the API against an index built from
the invented transcripts of `scripts/demo-history.mjs`.

## Testing UI changes

`node scripts/demo.mjs` serves the real UI backed by invented sessions on
port 8801 (`DEMO_PORT` changes it), so the frontend can be exercised without
touching live sessions. Its history comes from about 40 invented transcripts
that `scripts/demo-history.mjs` writes and indexes with the real `index.py`
into a temporary folder at startup (removed on SIGINT or SIGTERM).

`node scripts/shots.mjs --url <demo url> --name <name>` saves PNGs of a page at
390×844 and 1440×900 in dark and light (`--size`, `--scheme`, `--out`). `--click
<selector>` and `--eval <js>` run in order before the capture, to open a sheet
or a settings tab. It needs no dependency: it drives a headless Chromium over
the DevTools protocol, found through `CHROME` or the Playwright cache, and
prints page errors. Compare the same set before and after a UI change.

## Checks

Run these after a change; none needs a server or the network.

- `node --check` on every `.mjs` (`server.mjs`, `lib/`, `bin/`, `scripts/`, `public/js/`).
- `node scripts/check-history.mjs`: the history API against an index built from the invented transcripts.
- `python3 history/test_index.py`: the indexer.
- Screenshots of every page at 390 wide with `scripts/shots.mjs`, before and after a UI change.
- `public/sw.js` `SHELL` lists exactly the files the shell loads (every module, stylesheet, icon and font), and `VERSION` is bumped for a `public/` change.

`docs/redesign-plan.md` records the design of the current client and history work; it is history, not a to-do list.
