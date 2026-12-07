All phases of this plan are done; it stays as a record.

# Muxboard redesign: implementation plan

This plan rebuilds Muxboard's interface around projects and history. It adds
a Today home with a timeline, project pages, a conversation reader, global
search and a usage page. Every existing feature moves into the new shell and
keeps working.

All names in examples (acme-api, docs-site, work, personal) are invented.

## 1. What is fixed before work starts

### Owner decisions

| Topic | Decision |
|---|---|
| Structure | Today (home, with timeline), project pages, conversation reader, global search, usage. |
| Colors | Muxboard's current tokens in `public/style.css`, dark and light, unchanged. No contrast changes. |
| Type | System sans-serif for reading screens. JetBrains Mono for terminal content, session names, paths and peek lines. |
| Navigation | Phone: drawer behind a menu button. Desktop: side nav that collapses to icons, expanded from 1440 px wide, the choice remembered per browser. No bottom tabs. |
| Project list | Not every project is in the nav. A project finder holds manual pins, the last five projects by activity (pins excluded) and type-to-filter. A Projects index lists all, sorted by activity. |
| Project | The folder a session starts in, git or not. A session started in a git worktree of a repo, agent worktrees included, belongs to that repo's project. |
| Project page | Live sessions in the folder with status, account and actions (send, fresh, restart, stop, move account). New session there (account, effort, new conversation or resume a past one). History across all accounts. Project-scoped search. Stats (tokens, cost, PRs). |
| History unit | One conversation (one transcript). |
| Resume | Works in any account, because all accounts share one transcripts folder. Resume is the default. "Fresh + restore" sits beside it when the context is large, because resuming a large context costs a full cache write. |
| Second session in a folder | Folder name plus `-2`, editable. |
| Search scope | A scope chip. Inside a project it starts as that project; elsewhere it starts as "All projects". The scope does not persist after leaving the project. |
| Needs-you cards | Can answer permission prompts that offer numbered choices, and nothing else. |
| Cost | Tokens first, then API-equivalent dollars labelled "API-equiv.". |
| Existing features | All keep working: accounts (login, labels, expiry, move by drag), box status and build jobs, restore after reboot, warm handoff, settings, password, control socket and CLI. |

The design mockups recommend some things the owner decided differently. The
owner's decisions win:

- Project = folder, not repo root. Only worktrees fold into the repo.
- Resume in any account, not only the original one.
- No darker light-theme text colors (the mockup uses #6f6349 and #8f600f;
  do not copy them).
- The mockup's tint tokens (`--amb-bg`, `--dg-bg`, `--ok-bg`, `--ended`) are
  not current colors. Derive them from current tokens with `color-mix()`;
  add no new hex values.

### Decisions this plan makes

| Topic | Decision | Why |
|---|---|---|
| History DB access from the server | `node:sqlite`, read-only. Tested on Node 24.22: opens the live index, FTS5 with the porter tokenizer works, an FTS query takes about 16 ms. | No subprocess per request; same SQL as the CLI. |
| Old Node | Load `node:sqlite` with a dynamic `import()`. Without it (Node older than 22.13), the history screens show "needs Node 22.13 or newer" and the rest of the app works. `engines` stays `>=20`. | The core app keeps its current Node range. |
| Who writes the index | Only `history/index.py` and `embed.py`. The server never writes `index.db`. | One schema owner. |
| Server code layout | New code goes in `lib/*.mjs` (zero-dependency ES modules). `server.mjs` gets an import and one dispatch line per area. | Keeps edits to `server.mjs` small while another session edits it, and keeps the macos-port rebase small. |
| Client code layout | Split `public/app.js` into native ES modules under `public/js/`, one per page, loaded with `<script type="module">`. Per-page CSS under `public/css/`. No build step. | Parallel phases then touch different files; shared files get one-line edits. |
| Project folding | Done in Node (`lib/projects.mjs`), not stored in the index. | One implementation for live sessions and history; a rule change needs no reindex. |
| Account of a conversation | From the transcript's `session-owner` records (`accountUuid`), mapped to an account name by reading only `oauthAccount.accountUuid` from each account's `.claude.json`. | The transcript records the account; no guessing. |
| Usage data | New `calls` table (one row per API request) and a `usage_daily` rollup, written by `index.py`. | Usage queries stay fast and never block the server's poll loop. |
| Reader text | Built from the index (cleaned and redacted chunks) plus `calls`, never from raw transcripts. | Keeps the index's redaction; the server never reads arbitrary transcript paths. |
| Fast search | FTS in Node directly for instant results. Hybrid ranking through a Python helper (`embed.py serve`) that the server starts on demand, loads the model on the first meaning-based query, and exits after 10 minutes idle. The client shows FTS hits at once and replaces them with hybrid hits when they arrive. | Typing stays fast; the model costs memory only while in use. |
| "More like this" | Cosine against the hit's stored vector. No model load. | Instant and cheap. |
| Index freshness | The server runs `python3 history/index.py update` (nice 19, idle I/O) at most every 90 s while a client uses a history screen, and once after a session stops or starts a fresh conversation. An incremental update takes about 1 s. The hourly timer stays. | The hourly timer alone leaves Today up to an hour stale. |
| Timeline states | A status journal in `STATE_DIR` records each live session's status changes (sampled once a minute and on every poll). Ended conversations, and ones Muxboard never saw live, get "working" bars from clusters of API calls. | "Needs you" exists only in Muxboard's own observations; transcripts don't record it. |
| Conversation chains | "Earlier" and "continued in" links come from `derived-from` transcript records (for example `/clear`) and from a chain file the server writes when fresh, restart, move or fresh + restore starts a new conversation. | Covers both Claude Code's and Muxboard's rollovers. |
| Fresh + restore threshold | Offered when the conversation's last context (input + cache tokens of its last call) is at or above `warmHandoff.minTokens` (default 200k). | Reuses an existing, already tuned setting. |
| Pins | Server-side in `config.json` as `projects.pinned` (list of folder paths, at most 20), so phone and desktop share them. Client-editable through `saveConfig`. | Pins follow the owner across devices. |
| Nav collapsed state | `localStorage` key `muxboard.nav`. | Owner asked for per-browser. |
| Theme | Follows the system color scheme, as today. No theme toggle. | Not requested. |
| 5-hour quota per account | Optional. `usage.quotaDir` (set only in the config file on disk) names a folder of per-account JSON files in the shape of Claude Code's status-line `rate_limits` (`config_dir`, `written_at`, `rate_limits.five_hour` / `seven_day`). Matched to accounts by config dir. Hidden when unset or older than 20 minutes. | Muxboard has no quota source of its own. |
| API-equivalent prices | A dated table in `lib/prices.mjs` keyed by model id prefix (input, output, cache read, cache write 5 min, cache write 1 h). Unknown model: tokens only, no dollars. `usage.prices` in the disk config overrides it. | Prices change; the date shows how old the table is. |
| PR state | PR number and link come from `pr-link` transcript records. Open/merged state via `gh pr view` only when the disk config sets `prs.state: "gh"`; cached 30 minutes; off by default. | Avoids calling a remote API unless the owner opts in. |
| Answering prompts | New verb `POST /api/sessions/:name/answer {choice, promptHash}`. The server re-reads the pending prompt, compares its hash with the one the card showed, and only then types the digit. | A stale card can never answer a different question. |
| Screenshots | `scripts/shots.mjs`: drives a Chromium headless shell over the DevTools protocol with Node's built-in WebSocket. Loads a demo URL, optionally clicks selectors, saves PNGs at given sizes and color schemes. Browser path from `CHROME`. | Every phase checks its screens the same way, with no dependency. |

## 2. Architecture

### 2.1 Files

New files:

| File | Contents |
|---|---|
| `lib/history.mjs` | Opens `index.db` read-only with `node:sqlite` (lazy, feature-detected). Queries for conversations, chunks, calls, usage. Runs the throttled index update. |
| `lib/projects.mjs` | Folding cwd → project, project list (index + live sessions + configured roots), activity order, pins. |
| `lib/accountmap.mjs` | `accountUuid` → account name, from each account dir's `.claude.json` (reads that one field), cached 5 minutes. |
| `lib/search.mjs` | FTS search in Node; the hybrid helper's lifecycle and protocol. |
| `lib/journal.mjs` | Status journal and conversation chain file in `STATE_DIR`. |
| `lib/usage.mjs`, `lib/prices.mjs` | Aggregates from `usage_daily` and `calls`; price table. |
| `lib/quota.mjs` | Optional quota files. |
| `lib/routes.mjs` | The new `/api/` routes. `server.mjs` calls it with a context object (`listSessions`, `loadConfig`, `accountDirs`, `peek`, `pendingPrompt`, `sendKeys`, `createSession`, `boxStats`). |
| `public/js/*.mjs` | `main`, `api`, `router`, `shell` (nav, drawer, finder), and one module per page: `today`, `live`, `projects`, `project`, `reader`, `search`, `history`, `usage`, `accounts`, `box`, `settings`. Shared: `sheets`, `rows` (session row and actions), `charts` (inline SVG). |
| `public/css/*.css` | `shell.css` and one file per new page. `style.css` keeps tokens and the existing components. |
| `scripts/demo-history.mjs` | Writes invented transcripts and builds a demo index with the real `index.py`. |
| `scripts/check-history.mjs` | Asserts the history API against the demo index (folding, accounts, dedupe totals, FTS parity with `index.py --mode fts`). |
| `scripts/shots.mjs` | Screenshot tool (see decisions). |

`demo.mjs` mounts the real `lib/routes.mjs` against the demo index and its
invented live sessions. The demo then exercises the real SQL and folding.

### 2.2 Index schema v2

`SCHEMA_VERSION` 1 → 2, `PARSER_VERSION` 2 → 3. The migration runs in
`connect()`: `ALTER TABLE files ADD COLUMN …` for each new column, then
`CREATE TABLE` for the new tables.

New `files` columns:

| Column | Source |
|---|---|
| `account_uuid` | Last `session-owner.accountUuid` in the file. A subagent file without one takes its parent's at query time. |
| `git_branch` | Last `gitBranch` on a user or assistant record. |
| `prs` | JSON list of `{n, url, repo}` from `pr-link` records, deduplicated by URL. |
| `derived_from` | JSON list of `{id, via}` from `derived-from` records. |
| `compactions` | JSON list of `{ts, pre_tokens}` from `system`/`compact_boundary` records, when present. |
| `turns` | Count of owner messages (the pieces `parse_record` labels `owner`). |
| `model` | Model of the last real assistant call. |

New tables:

```sql
CREATE TABLE IF NOT EXISTS calls(
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id),
  request_id TEXT NOT NULL,      -- requestId, else message.id
  ts TEXT NOT NULL,
  model TEXT,
  account_uuid TEXT,             -- latest session-owner before this call; NULL if none yet
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  web_search INTEGER NOT NULL DEFAULT 0,
  tools TEXT,                    -- JSON {tool name: count} of tool_use blocks in this call
  UNIQUE(file_id, request_id)
);
CREATE INDEX IF NOT EXISTS calls_ts ON calls(ts);
CREATE INDEX IF NOT EXISTS calls_file ON calls(file_id, ts);

CREATE TABLE IF NOT EXISTS usage_daily(
  day TEXT NOT NULL,             -- local date YYYY-MM-DD
  file_id INTEGER NOT NULL REFERENCES files(id),
  model TEXT NOT NULL DEFAULT '',
  account_uuid TEXT NOT NULL DEFAULT '',
  calls INTEGER, input INTEGER, output INTEGER, cache_read INTEGER,
  cache_write_5m INTEGER, cache_write_1h INTEGER,
  first_ts TEXT, last_ts TEXT,
  PRIMARY KEY(day, file_id, model, account_uuid)
);
```

Parsing rules:

- One API request writes several `assistant` records (one per content block)
  with the same `requestId` and the same `usage`. On the reference install
  about a third of assistant records are such repeats. Upsert on
  `(file_id, request_id)` and keep the last record's values; `tools` merges
  across the records of one request.
- Count usage from sidechain records in main files too (older Claude Code
  versions wrote subagent calls there). Text indexing keeps skipping them.
- Skip `model == "<synthetic>"`.
- Add `session-owner`, `pr-link`, `derived-from` and `system` to
  `_WANT_TYPES`. Parse them defensively: a missing field leaves the column
  NULL and never fails the file.
- `delete_file_rows` also deletes the file's `calls` and `usage_daily` rows.
  `missing` files keep them, like chunks.
- `usage_daily` is rebuilt per file from that file's `calls` whenever the
  file changes (a few rows per file).
- Usage text never enters `chunks`, so chunk text, hashes and embeddings stay
  as they are.

Cost of this bump, and of any later one:

- The next `update` re-reads every transcript (26 GB, 1.4k transcripts on the
  reference install; measure the time on a copy before the live run).
- `chunks` and `files` are emptied and refilled; their row ids change. Nothing
  outside the index holds them (refs use session id and chunk seq).
- Embeddings survive: they key on `sha256(chunk text)`, and chunk text does
  not change. No vector is recomputed.
- FTS is rebuilt through the triggers; the run ends with `VACUUM`.
- Risk: `embed` deletes orphan vectors whose hash no chunk has. Between an
  interrupted full re-read and the next update, most chunks are missing and
  an embed run would delete their vectors (about a CPU-day of work). Guard:
  `update` sets `meta.reindex_in_progress` before emptying the tables and
  clears it only after a complete pass; `embed` skips orphan deletion while
  it is set or while `update.lock` is held.

Because each bump costs a full re-read, this phase captures everything the
redesign needs from the transcripts in one go.

### 2.3 Project folding

`fold(cwd)` in `lib/projects.mjs`:

1. If the path contains `/.claude/worktrees/`, the project is the part
   before it. Most worktree folders are gone from disk later (415 of 706
   indexed cwds on the reference install), so this rule must work without
   the folder.
2. Else, if the folder exists and `git rev-parse --git-common-dir` points
   into another work tree, the project is that main work tree. Cached per
   cwd; spawned at most once per cwd per server run.
3. Else the project is the folder itself.

The project key in URLs is the folded path with `~` for the home folder,
URL-encoded. The project shows which worktree each conversation ran in.

Scoped search and history filter by the list of cwds that fold into the
project. `index.py`'s `filter_sql` gains an exact `cwds` filter for this; the
CLI's `--project SUBSTR` keeps its substring meaning.

### 2.4 API

All routes sit behind the existing auth and same-origin checks. Conversation
ids are validated against `CONVERSATION_ID`; no request parameter becomes a
filesystem path.

| Route | Returns |
|---|---|
| `GET /api/projects` | Every project: key, path, name, git or not, live session count, last activity, tokens today and 14 days, conversation count 14 days. Sorted by activity. |
| `GET /api/projects/:key` | One project: header, live sessions (same shape as `/api/state` sessions), worktrees seen, stats. |
| `GET /api/conversations?project=&account=&before=&limit=` | Conversation list: id, title, project, worktree, accounts, start, end, duration, turns, tokens, API-equiv., PRs, live session name if running. |
| `GET /api/conversations/:id` | Reader header: everything above plus model, branch, chain links, subagents (type, model, tokens, description), context per call, compactions. |
| `GET /api/conversations/:id/chunks?from=&n=` | Chunk texts split into messages by role label, with the tool summary for each chunk's time span. |
| `GET /api/search?q=&project=&mode=fts\|hybrid&agents=any\|main` | Hits grouped by conversation, at most three per conversation, with snippet and chunk seq. `mode` in the response says which ranking ran. |
| `GET /api/search/similar?ref=` | Conversations near a hit's stored vector. |
| `GET /api/today?day=` | Timeline lanes per project for a local day, projects by activity, recent conversations, needs-you list. |
| `GET /api/usage?from=&to=&by=day\|model\|account\|project\|type` | Token sums and API-equiv. dollars. |
| `GET /api/sessions/name?dir=` | The name a new session in that folder would get (`acme-api-2`). |
| `POST /api/sessions` | Existing route, extended: `account`, `effort`, `resume`, `restore`. |
| `POST /api/sessions/:name/answer` | `{choice, promptHash}`; see decisions. |

`/api/state` gains `quota` (when configured) and the needs-you prompts with
their numbered options and hash. Its existing fields keep their shape, since
the CLI and control socket read the same session data.

### 2.5 Client routes

| Hash | Page |
|---|---|
| `#/` | Today |
| `#/live`, `#/live/<name>` | Live sessions: the current list and session screen |
| `#/projects` | Projects index |
| `#/p/<key>` | Project page |
| `#/c/<id>`, `#/c/<id>?at=<seq>` | Conversation reader |
| `#/search?q=&scope=` | Search |
| `#/history` | Conversations in all projects |
| `#/usage` | Usage |
| `#/accounts`, `#/box`, `#/settings`, `#/settings/<tab>` | Existing panels as pages |

The old form `#<name>` redirects to `#/live/<name>`, so existing bookmarks
and the CLI's links keep working.

Nav order: project finder (filter, pinned, recent five, "All projects"), then
Today, Live sessions (count), Search, History, Usage, Accounts, Box (memory),
Settings, then each account's 5-hour quota when configured. A page appears in
the nav when its phase ships.

### 2.6 Demo coverage

`scripts/demo-history.mjs` writes about 40 invented conversations into a
temporary `CLAUDE_CONFIG_DIR/projects`, then runs `index.py update` into a
temporary `MUXBOARD_HISTORY_DIR`. The transcripts use the real record shapes:

- 8 projects, two accounts (`session-owner` with two invented UUIDs), one
  logged-out account;
- repeated `assistant` records per `requestId`, several models, cache writes
  of both kinds;
- subagents with `.meta.json`, agent worktree cwds that no longer exist, a
  non-git folder;
- `pr-link`, `derived-from` (via clear) and one `compact_boundary`;
- timestamps relative to now, so Today always has data, including a
  conversation still running.

The demo's invented accounts get `.claude.json` files holding only
`oauthAccount.accountUuid`. The demo also invents quota readings, a status
journal for today and a needs-you session with numbered choices (it already
has one). The demo has no embeddings, so its search runs FTS and says so.

## 3. Phases

Each phase ships on its own, leaves the app working, and fits one implementer
in about 150 tool calls. Each one updates README.md and CLAUDE.md for what it
adds. "Opus" means `implementer-opus`, "Sonnet" means `implementer`.

| # | Phase | Depends on | Runs beside | Agent |
|---|---|---|---|---|
| 1 | Client modules, router, screenshot tool | – | 3 | Opus |
| 2 | Shell: drawer, side nav, existing panels as pages | 1 | 4 | Opus |
| 3 | Index schema v2: usage, accounts, PRs, chains | – | 1 | Opus |
| 4 | Server history layer and demo history | 3 | 2 | Opus |
| 5 | Projects: finder, Projects index, project page, History page | 2, 4 | 7 | Opus |
| 6 | New session here: account, effort, resume, fresh + restore | 5 | 8 | Opus |
| 7 | Search backend: FTS in Node, hybrid helper | 4 | 5 | Opus |
| 8 | Search page | 5, 7 | 6 | Sonnet |
| 9 | Conversation reader | 6 | 10 | Opus |
| 10 | Today page and status journal | 5 | 9 | Opus |
| 11 | Needs-you answers and quota | 10 | 12 | Opus |
| 12 | Usage page and project stats | 5 | 11 | Sonnet |
| 13 | Screenshots, cleanup, final docs | all | – | Sonnet |

At most two agents run at once, so the waves are: 1+3, 2+4, 5+7, 6+8, 9+10,
11+12, 13.

### Checks used by every phase

- Implementers run no tests while editing. They run the phase's checks once,
  at the end.
- `node --check` on every changed `.mjs` file.
- `python3 history/test_index.py` when anything under `history/` changed.
- `node scripts/check-history.mjs` from phase 4 on.
- Demo screenshots with `scripts/shots.mjs` (from phase 1 on): run the demo
  on a free port (`DEMO_PORT`), capture the phase's screens at 390×844 and
  1440×900, in dark and light. The implementer looks at each PNG and lists
  them in its report.
- The lead looks at the screenshots, merges, bumps `VERSION` in
  `public/sw.js`, restarts the service and opens the live app once.

### Phase 1: client modules, router, screenshot tool

Goal: the same app, split into modules, with hash routes. No visual change.

- Move `public/app.js` into `public/js/` modules: `main`, `api`, `state`
  (poll and render loop), `router`, `live` (rows, groups, drag move, detail,
  keypad), `sheets` (new, send, move), `settings`, `accounts` (login flow),
  `box`, `restore`, `update`.
- Router: the routes in 2.5, with `#/live` and `#/live/<name>` live and the
  other routes falling back to `#/live` for now. Redirect `#<name>`.
- `index.html` loads `js/main.mjs` as a module. `sw.js` lists every module in
  `SHELL`.
- Add `scripts/shots.mjs`.
- Files: `public/app.js` (removed), `public/js/*`, `public/index.html`,
  `public/sw.js`, `scripts/shots.mjs`, CLAUDE.md (client section).
- Must not break: anything. Selection in the URL, back and forward, two-tap
  confirms, long-press drag, login code paste, offline banner, the
  password screen.
- Check: `node --check` on each module; screenshots of the list, a session,
  each sheet and each settings tab (open them with `--click`); the same set
  before and after must match.

### Phase 2: shell and navigation

Goal: the new frame. Live sessions, Accounts, Box and Settings become pages
in it.

- Phone (under 880 px): header with menu button, host chip and update button;
  the drawer holds the nav. Desktop: side nav, collapsed to icons below
  1440 px and expanded from 1440 px unless the browser saved a choice; pinned
  projects show as initials when collapsed.
- Nav per 2.5. The project finder area shows a placeholder until phase 5.
- Live sessions page: the current list and session screen, side by side on
  wide screens as today.
- Accounts page: the current accounts tab content. Drag-to-move stays on the
  Live sessions list.
- Box page: the current box panel, full width. The one-line box summary
  stays at the top of Live sessions.
- Settings page: folders, shortcuts, warm handoff, password, diagnostics.
- Restore and update banners show on Live sessions (and on Today later).
- Fonts: add `--sans` with the system stack. Reading surfaces use it; screens,
  peeks, names and paths keep `--mono`.
- Files: `public/index.html`, `public/style.css` (tokens unchanged),
  `public/css/shell.css`, `public/js/shell.mjs`, `router.mjs`, the moved page
  modules, `public/sw.js`.
- Must not break: every sheet and flow from phase 1; the narrow-screen list ↔
  detail switch; safe-area insets on iOS.
- Check: screenshots at 390, 1024 and 1440 px wide, both schemes: drawer
  open, side nav collapsed and expanded, each page.

### Phase 3: index schema v2

Goal: the index holds per-call usage, accounts, PRs, chains, branch and
compactions (section 2.2).

- Schema migration, parser additions, dedupe, `usage_daily`, the
  `reindex_in_progress` guard in `index.py` and `embed.py`.
- `filter_sql` gains an exact `cwds` list (used by the server and helper).
- `index.py stats` reports calls and the date range of usage.
- Tests in `test_index.py`: usage dedupe across repeated records of one
  request; a request split across two incremental reads; account taken from
  the latest `session-owner`; a subagent file; `pr-link` and `derived-from`;
  embeddings kept after a parser bump; embed skips orphan deletion while the
  flag is set.
- Files: `history/index.py`, `history/embed.py`, `history/test_index.py`,
  README (history section), CLAUDE.md (History section: the new record types
  are internal Claude Code formats).
- Must not break: `muxboard search` and `muxboard history update|stats|embed|slim`;
  existing vectors.
- Check: `python3 history/test_index.py`. Then copy the live index to a
  scratch `MUXBOARD_HISTORY_DIR`, run `update` there, and record the run time
  and that the embeddings count is unchanged. The live migration is a separate
  step for the lead (section 4).

### Phase 4: server history layer and demo history

Goal: the API from 2.4 for projects and conversations, backed by the index,
and a demo that serves it. No UI yet.

- `lib/history.mjs`, `lib/projects.mjs`, `lib/accountmap.mjs`,
  `lib/routes.mjs` with `/api/projects`, `/api/projects/:key`,
  `/api/conversations`, `/api/conversations/:id`, `.../chunks`,
  `/api/sessions/name`.
- The throttled index update runner.
- `server.mjs`: one import, one dispatch line in the HTTP handler, the
  context object.
- `scripts/demo-history.mjs`; `demo.mjs` mounts `lib/routes.mjs`.
- `scripts/check-history.mjs`.
- Budget: each history route answers in under 50 ms on the live index. If one
  doesn't, move it to a `worker_thread`; `node:sqlite` is synchronous and
  would hold back the poll loop.
- Files: `lib/*`, `server.mjs` (small), `scripts/demo.mjs`,
  `scripts/demo-history.mjs`, `scripts/check-history.mjs`, CLAUDE.md.
- Must not break: `/api/state` shape and timing, the control socket, build
  admission.
- Check: `node --check`; `node scripts/check-history.mjs`; curl each route on
  the demo and on the live server; time the routes on the live index.

### Phase 5: projects

Goal: the project finder, the Projects index, the project page (live and
history parts) and the History page.

- Finder: filter field over every project; pinned (star to pin or unpin,
  saved to `projects.pinned`); recent five by activity; "All projects".
- Projects index: sorted by last activity; live count, last activity, tokens
  today.
- Project page: header (path, git branch, worktrees seen); "Live here" with
  each session's status, account, memory and peek line, and the actions
  open, send, fresh, restart, stop, move (shared with Live sessions through
  `rows.mjs`); "History · all accounts" with an account filter and "Show
  all"; a "Search this project" field that opens Search scoped to it (Search
  arrives in phase 8; until then the field is hidden).
- History page: the same list over all projects, with project and account
  filters.
- Server: `saveConfig` accepts `projects.pinned` (paths, at most 20, each at
  most 400 characters).
- Files: `public/js/projects.mjs`, `project.mjs`, `history.mjs`, `rows.mjs`,
  `shell.mjs`, `public/css/project.css`, `server.mjs` (`normalizeConfig`,
  `saveConfig`), `public/sw.js`.
- Must not break: the Live sessions page actions; drag move.
- Check: screenshots of the finder with a filter typed, the Projects index, a
  project with two live sessions on two accounts, a non-git project, the
  History page.

### Phase 6: new session here

Goal: start a session from a project page, in any account, new or resumed.

- Form: account chips (logged-out accounts disabled), effort (default, low …
  max), "A new conversation" or "Resume a past conversation" with a picker
  over this project's history, name field prefilled from
  `/api/sessions/name` (`acme-api-2` when `acme-api` runs) and editable.
- When the chosen conversation's last context is at or above
  `warmHandoff.minTokens`, show "Fresh + restore" beside "Resume", with the
  context size and a one-line reason.
- Server: `POST /api/sessions` accepts `account` (through `accountConfigDir`),
  `effort`, `resume` (a conversation id present in the index or the projects
  folder) and `restore` (start fresh, poll `promptDraft()` until it reads an
  empty input box, at most 30 s, then send the configured `rolloverCommand`
  with the old id, as `rollover()` does after `/clear`). The poll is a new
  helper; nothing in `server.mjs` waits for the prompt today.
- The "move" action (`relaunch()` to another account) keeps its current
  behaviour: a new conversation with nothing sent.
- CLAUDE.md's account paragraph names `reopen()` and `waitForPrompt()`, which
  `server.mjs` does not have; rewrite it to describe `relaunch()`,
  `rollover()` and the new resume path.
- The existing "+ new session" sheet keeps working and links to the folder's
  project page for these options.
- Files: `public/js/project.mjs`, `public/js/newsession.mjs`, `server.mjs`
  (`/api/sessions` route), `lib/routes.mjs`, `public/sw.js`.
- Must not break: the CLI's `muxboard new`, rolling restart, reboot restore,
  the plain new-session sheet.
- Check: screenshots of the form in both modes; on the live server, start a
  throwaway session in a scratch folder in each account, resume a short past
  conversation in an account other than its own, then stop them.

### Phase 7: search backend

Goal: fast search for the UI.

- `lib/search.mjs`, FTS path: port `fts_query` and the filters to Node; all
  terms first, any term as fallback with a note; three hits per conversation;
  snippets from FTS5 `snippet()`.
- Hybrid path: `embed.py serve` reads JSON requests on stdin and writes JSON
  replies on stdout. It loads the model on the first meaning-based request,
  holding `query.lock` while loading and while encoding. It caches the vector
  matrix and reloads it when the embeddings table's max rowid changes. It runs
  the ranking through `index.py`'s `search()` with an in-process `rank_vec`.
  It refuses to load when MemAvailable is under `MIN_AVAILABLE_GB`, exits
  after 10 minutes idle (`MUXBOARD_SEARCH_IDLE` overrides), and exits when
  stdin closes.
- The server starts the helper on the first hybrid request, serialises its
  requests, falls back to FTS on any helper error or a 20 s timeout, and
  stops it when box memory is short (build jobs waiting for admission).
- `/api/search/similar`: cosine over stored vectors against the hit's own
  vector, in the helper, without loading the model.
- Files: `history/embed.py`, `history/index.py` (only if `search()` needs a
  hook), `history/test_index.py`, `lib/search.mjs`, `lib/routes.mjs`,
  README, CLAUDE.md.
- Must not break: `muxboard search` (CLI path unchanged; it still runs
  `embed.py rank`), the embed timer.
- Check: `python3 history/test_index.py` (add a protocol test with the
  stand-in model the hybrid test uses); `node scripts/check-history.mjs` (FTS
  parity); on the live server, one hybrid query cold and one warm with the
  times recorded, and the helper gone after a 30 s idle setting.

### Phase 8: search page

Goal: global and project-scoped search.

- Field, scope chip (project when opened from a project page, "All projects"
  otherwise; tapping it picks a project or all; not kept after leaving),
  agent filter (any, main sessions only).
- FTS hits show at once; hybrid hits replace them when they arrive, with a
  quiet "refining" mark. The result says which ranking ran.
- Hits grouped by conversation: title, project, account, date, match count,
  snippets with the owner/Claude label. Actions: "Open here" (reader at that
  chunk) and "More like this".
- The project page's search field appears.
- Files: `public/js/search.mjs`, `public/css/search.css`, `project.mjs`,
  `shell.mjs`, `public/sw.js`.
- Must not break: nav, finder.
- Check: screenshots of empty, results, a project scope and the scope picker.

### Phase 9: conversation reader

Goal: read a past conversation and act on it.

- Header: title, end time, account(s), main or subagent, duration, turns,
  API-equiv., model, branch, PRs, worktree.
- Context by turn: inline SVG line from `calls` (input + cache tokens per
  call), the model's context limit as a line, compaction marks when present.
- Body: chunk messages in sans, owner and Claude labelled; between chunks a
  collapsed tool summary ("14 tool calls · Read ×6, Grep ×4, Bash ×4"); a
  subagent tree with type, model, tokens and brief. Chunks load 40 at a time;
  `?at=<seq>` scrolls to and marks a hit.
- Chain links: "earlier" and "continued in", from `derived_from` and the chain
  file. The server writes the chain file in `lib/journal.mjs` when fresh,
  restart, move or fresh + restore starts a new conversation (a small hook in
  `rollover()`, `relaunch()` and the phase 6 restore path).
- Actions: Resume (account picker, defaulting to the conversation's last
  account), "Fresh + restore" when the context is large, "Open live" in place
  of Resume when a live session holds this conversation (`conversationOf`).
- Files: `public/js/reader.mjs`, `public/css/reader.css`, `public/js/charts.mjs`,
  `lib/routes.mjs`, `lib/journal.mjs`, `server.mjs` (two hook lines),
  `public/sw.js`.
- Must not break: fresh and restart flows.
- Check: screenshots of a long demo conversation with subagents, a hit
  anchor, a running conversation (Open live), a conversation with a large
  context (both buttons).

### Phase 10: Today page and status journal

Goal: the home screen.

- Status journal (`lib/journal.mjs`): each live session's status change
  (working, needs you, idle, ended) with time, sampled once a minute by the
  existing one-minute tick and on every `/api/state` poll; kept 14 days.
- `/api/today`: one lane per project active that day, one row per live
  session or conversation in it; bars from the journal for what Muxboard saw
  and from call clusters (gap over 10 minutes = idle) for the rest.
- Page: header with date and box line; restore and update banners;
  needs-you cards (session, account, waiting time, prompt text, "Open
  project"; answering arrives in phase 11); timeline with hour axis, legend
  and a link to yesterday; projects by recent activity with tokens; recent
  conversations (table on desktop, list on phone).
- A bar opens the live screen if running, the reader if ended.
- Today becomes `#/`.
- Files: `public/js/today.mjs`, `public/css/today.css`, `charts.mjs`,
  `lib/journal.mjs`, `lib/routes.mjs`, `server.mjs` (tick and poll hooks),
  `scripts/demo.mjs` (invented journal), `public/sw.js`.
- Must not break: the one-minute tick's warm handoff timing; `/api/state`
  latency.
- Check: screenshots of Today at 390 and 1440 px, both schemes, with three
  needs-you cards and a busy timeline.

### Phase 11: needs-you answers and quota

Goal: answer numbered prompts from cards; show account quota.

- `/api/state` adds, for sessions needing input, the parsed numbered options
  and a hash of the prompt text (from `pendingPrompt`).
- `POST /api/sessions/:name/answer`: refuse unless the session shows a
  numbered prompt whose hash matches and the choice is one of its numbers;
  then type the digit. The trust-folder dialog counts as a numbered prompt.
- Cards on Today and on project pages show the full question and one button
  per option. Prompts without numbered options keep only "Open".
- `lib/quota.mjs` and `usage.quotaDir`; quota in the nav footer, the Today
  header and the new-session account chips. The demo invents readings.
- Files: `server.mjs` (state fields, answer route), `lib/quota.mjs`,
  `lib/routes.mjs`, `public/js/today.mjs`, `project.mjs`, `shell.mjs`,
  `newsession.mjs`, `scripts/demo.mjs`, README (config keys), `public/sw.js`.
- Must not break: peek status detection; the keypad.
- Check: screenshots; on the live server, answer one real numbered prompt in a
  throwaway session and confirm a changed prompt is refused (409).

### Phase 12: usage page and project stats

Goal: tokens and cost.

- `lib/usage.mjs`, `lib/prices.mjs` (table dated with its source), optional
  PR state through `gh` (`prs.state`).
- Usage page: range (7, 14, 30, 90 days); totals (tokens, API-equiv., cache
  hit rate = cache read / all input, subagent share); tokens per day as bars,
  stacked by type or by model; by account; by project (table).
- Project page stats: 14-day tokens, API-equiv., cache hits, subagent share,
  tokens per day, PR list.
- Charts are inline SVG in current tokens; dollars always labelled
  "API-equiv.".
- Files: `lib/usage.mjs`, `lib/prices.mjs`, `lib/routes.mjs`,
  `public/js/usage.mjs`, `project.mjs`, `charts.mjs`, `public/css/usage.css`,
  `public/sw.js`.
- Must not break: project page layout from phases 5 and 6.
- Check: `node scripts/check-history.mjs` (usage totals equal the demo
  transcripts' deduplicated sums); screenshots; on the live server, the usage
  route answers within the 50 ms budget for 90 days.

### Phase 13: screenshots, cleanup, final docs

- Regenerate `docs/*.png` from the demo with `scripts/shots.mjs`.
- Remove CSS and code no page uses.
- README: screens, history in the UI, the search helper's memory use, config
  keys (`projects.pinned`, `usage.quotaDir`, `usage.prices`, `prs.state`).
- CLAUDE.md: architecture (lib modules, client modules, routes), the
  transcript record types read, the checks.
- Check: full pass: `node --check` on all modules, `test_index.py`,
  `check-history.mjs`, screenshots of every page.

## 4. Running the phases

- Each implementer works in its own git worktree on its own branch from
  master. The lead merges in phase order.
- The live service serves the master checkout. A merge plus a restart is a
  deploy, so the lead merges only after looking at the screenshots.
- The lead bumps `VERSION` in `public/sw.js` once per merge that touches
  `public/`. Implementers in a parallel wave do not bump it, so two branches
  never conflict on it. Every new module and stylesheet must be in `SHELL`.
- Live migration after phase 3 merges: run `muxboard history update` once at
  a quiet time, under the update unit's memory cap, and check
  `muxboard history stats` (chunk and embedding counts as before, calls
  present). Phase 4 can merge before this finishes; until then usage reads
  as empty.

## 5. Risks

| Risk | Handling |
|---|---|
| Another session edits `server.mjs` in the master checkout (uncommitted). | New server code lives in `lib/`; `server.mjs` edits are a few lines. The lead merges a phase that touches `server.mjs` only when the checkout has no uncommitted changes in it, and asks the other session to commit first. |
| `sw.js` `VERSION` bump rule. | The lead bumps once per merge; every module listed in `SHELL`; a module missing from `SHELL` breaks the offline shell. |
| `KillMode=process`. | Never change the unit. With it, a restart leaves the server's children running: the search helper must exit when its stdin closes, and the index update finishes and releases `update.lock` on its own. |
| Linux-only `/proc`. | New code reads `/proc` only through existing helpers (`boxStats`, `processConfigDir`). Git, SQLite and file reads are portable. |
| The `macos-port` branch on origin replaces `/proc` reads in `server.mjs`. | New code stays out of the process-inspection functions it changes (`listSessions`, `procInfo`, `processConfigDir`, `claudeExeVersion`), so its rebase stays small. |
| Internal Claude Code formats: `session-owner`, `pr-link`, `derived-from`, `compact_boundary`, `usage` fields, `requestId`. | Parse defensively; a missing field gives NULL, never a failed file. A format change costs a parser bump (full re-read, vectors kept). |
| Full re-read after the schema bump. | Measured on a copy first; `reindex_in_progress` guard protects vectors. |
| Synchronous `node:sqlite` on the poll loop. | `usage_daily` rollup, indexes on `calls`, a 50 ms budget per route, a `worker_thread` for any route over it. |
| Hybrid helper memory (about 2 GB while loaded). | Loaded only on a meaning-based query, refused under low memory, stopped when build jobs wait for memory, exits after 10 minutes idle. |
| Answering the wrong prompt. | Prompt hash check on the server; numbered choices only. |
| Account mapping reads `.claude.json`. | Only `oauthAccount.accountUuid` is kept; nothing else from the file is stored or sent. |
| Public repo. | Demo data, screenshots and docs use invented names only. |

## 6. Out of scope

- Theme toggle, model picker in the new-session form, editing history
  excludes from the UI.
- Writing to the index from the server.
- Any hosted service.
