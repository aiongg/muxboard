# Muxboard

A mobile-first PWA for managing [Claude Code](https://code.claude.com) sessions
that live in tmux on an always-on machine, and for finding your way back through
their history. *(mux, as in multiplexer — the tmux kind.)*

It is built for one workflow: your sessions run on a box at home (or a VPS), you
talk to them from the Claude app on your phone via Remote Control, and you need
a fast way to **see / start / answer / stop** those sessions from that same
phone, and to look up what an earlier conversation said or cost. Muxboard is
the session manager and the history browser, not another terminal.

<p align="center">
  <img src="docs/today.png" alt="Today: sessions that need you, with one button per answer" width="190">
  <img src="docs/live.png" alt="A live session: its screen, a keypad with arrow keys, and send / fresh / stop" width="190">
  <img src="docs/project.png" alt="A project page: usage, live sessions and history" width="190">
  <img src="docs/reader.png" alt="The conversation reader: facts, context chart, subagents and text" width="190">
</p>
<p align="center">
  <img src="docs/search.png" alt="Search results grouped by conversation" width="190">
  <img src="docs/usage.png" alt="Usage: tokens per day and by model" width="190">
  <img src="docs/today-light.png" alt="Today in the light theme" width="190">
</p>
<p align="center">
  <img src="docs/desktop-today.png" alt="Desktop: the menu beside Today" width="440">
  <img src="docs/desktop-project.png" alt="Desktop: a project page" width="440">
</p>

Each session is one tmux session running `claude --remote-control`, so it is
simultaneously:

- visible in the Claude app (work from anywhere),
- attachable from a desktop terminal (`tmux attach -t <name>` — full TUI,
  `/rewind` and `/clear` included),
- manageable from this dashboard.

The menu (a drawer on a phone, a side column on a wide screen) leads to
**Today**, **Live sessions**, **Search**, **History**, **Usage**, **Accounts**,
**Box** and **Settings**, and holds a project finder. Muxboard follows your
system light or dark theme; terminal screens stay dark in both.

## Today

The first page: what needs you, and what happened.

- **Needs you** — a card for each session waiting on a permission prompt, a
  question or a plan approval, with the prompt as the screen shows it.
- **Timeline** — one lane per project, one bar per stretch of a session
  working, waiting for you, idle or ended, for the day (earlier days through the
  arrows; the status journal keeps 14 days). Conversations Muxboard did not
  watch appear as ended bars, drawn from the API calls the index recorded.
- **Projects** by recent activity and the **latest conversations**.
- A box line (memory use) and, with `usage.quotaDir` set, the plan's 5-hour
  and weekly percentages per account.
- The offline, update and reboot-restore banners (below) show here and on Live
  sessions.

### Answering prompts

A session waiting on a permission prompt with numbered choices shows one button
per choice, on Today and on its project page. A button sends only that digit.
The server first reads the session's screen again and refuses unless the
session still waits on you, the prompt text is the one the card showed
(compared by hash) and the choice is one of its numbers. Prompts without
numbered choices only offer **open**; there is no free-text answer.

## Live sessions

- **Session list** — one row per tmux session running Claude: a status light
  (working / idle / needs you), uptime, badges for app-reachability and desktop
  attachment, and the last line on its screen, so a dozen sessions still fit
  on one phone screen. Rows group by account when there are several; drag a
  row to another group to move it. Tap a row to open it; on a wide screen the
  list and the open session sit side by side.
- **Live screen** — the open session's terminal (bottom-anchored, scroll up for
  history), with a keypad underneath: arrows, tab, shift+tab, esc and enter,
  for the TUI's menus and permission prompts. On a desktop, click the screen
  and the arrow keys, enter and esc go straight through.
- **New session** — tap a folder from your configured roots, or type any path
  under `~`; a detached tmux session starts `claude --remote-control` there and
  shows up in the Claude app within seconds. Optional toggle to resume the
  folder's last conversation (`--continue`).
- **Send keys** — inject input into a session's TUI via `tmux send-keys`: your
  own shortcut chips (`/clear` is handy — the Claude app can't do it remotely),
  plus a free-text field for any message or command. Slash commands get a short
  delay before Enter so the TUI's autocomplete settles.
- **Fresh chat** — once a long session's prompt cache has expired, any further
  turn (a `/compact` included) re-ingests the entire context at full token
  cost. **fresh** (tap twice to confirm) sidesteps that: it looks up the
  session's transcript UUID, sends `/clear` — a local TUI command, no model
  turn — and then invokes your restore command with that UUID, so the new
  context can mine the old transcript for just what it needs. Requires a
  skill or slash command in your Claude Code setup that accepts a session
  UUID (name configurable via `rolloverCommand`, default `/restore`); only
  offered while the session is idle.
- **Restart** — **restart** (tap twice) relaunches an idle session under the
  same name, or one that only runs background shells or agents (the second
  tap reads "kill jobs — sure?", and the jobs die with the old process), in the account picked beside it (the session's own by default).
  In its own account it resumes the same conversation, and the new process
  re-reads CLAUDE.md, skills and settings. Moving a session to another account
  (the move sheet, a drag to another account group, or the project page's move
  picker) asks how to carry the work over: **Resume this conversation** (the
  default; accounts share the transcripts, but the prompt cache is per account,
  so the context is read cold once), **Fresh + restore** (offered when the
  context holds at least `warmHandoff.minTokens`; starts empty and hands the
  conversation to your restore command), or **Start a new conversation**
  (sends nothing). The toast shows the old conversation's UUID prefix.
- **Warm handoff** — the prompt cache of a main Claude Code session lasts an
  hour on a subscription. When a session has sat idle for `idleMinutes`
  (default 50) with more than `minTokens` of context (default 200k), Muxboard
  types your handoff command (default `/handoff`) into it once, while the cache
  is still warm. Nothing is cleared: the session stays idle with a handoff
  written, and the detail view shows "handoff sent hh:mm". It fires only when
  the session is idle with an empty input line, never past 58 minutes idle, and
  not again until you send the session a new prompt. Each session has an **auto
  handoff** switch; `warmHandoff.enabled` sets its default.
- **Stop** — kill the tmux session (tap twice to confirm).
- **Update + rolling restart** — run `claude update` from the app; sessions
  keep running their old binary until restarted, so Muxboard flags stale
  sessions and can recycle each one with `--continue` (same conversation, same
  account, new version) as soon as it goes idle.
- **Reboot restore** — the server snapshots the open sessions and their
  conversations every minute; after a reboot the app offers to restore each
  one into its own conversation, and keeps offering the rest until each is
  restored or the offer is dismissed.
- **Offline screen** — the shell is cached by a service worker, so with the VPN
  off the app still opens, says so, and reconnects by itself.

## Projects

A project is a repository: working folders and git worktrees (including
`.claude/worktrees/`) fold into their main work tree. The menu's finder filters
projects, lists the ones you pinned with the star, and the five most recent;
**All projects** opens the index.

A project page shows its path and branch, a search box limited to the project,
counts (live now, conversations and tokens in 14 days, tokens today), usage with
a chart, linked pull requests, its **live sessions** with the same actions as
Live sessions, worktrees seen, and its conversation history across all
accounts. **New session here** starts a session in the project: account, effort,
a new conversation or a past one to resume, and a name. Resuming a context at
or above `warmHandoff.minTokens` offers **Fresh + restore** beside **Resume**,
because resuming a large context costs a full cache write. With
`"prs": { "state": "gh" }` in the config file, pull requests show open or
merged, looked up through the `gh` command and cached for 30 minutes.

## Search

The Search page (and the search box on a project page) finds earlier
conversations in every project, or one. Hits are grouped by conversation; each
group shows the matching passages with the words marked, **Open here** (the
reader at that passage) and **More like this**. Keyword hits appear at once; when
embeddings exist, the meaning-based ranking replaces them a moment later. A
filter limits results to main sessions or includes subagents. The page works
from the same index as `muxboard search` (below).

**Memory.** Meaning-based ranking runs in one helper process (`embed.py
serve`) that the server starts on the first such query. It loads the model
(about 13 s), answers later queries in about 0.2 s, holds about 2 GB while it
runs, exits after 10 minutes without queries (`MUXBOARD_SEARCH_IDLE` sets the
seconds), and is not started when box memory is short. When it can't answer,
the server returns keyword hits and says so.

## History

**History** lists every conversation, newest first, with its title, project,
accounts, duration, turns, tokens and pull requests, filtered by project or
account; a project page lists its own. Opening one shows the **reader**: the
facts (duration, turns, tokens, model, branch, PRs), a **context chart** of the
context size at each API call with its compactions counted, the subagent tree,
links to the conversation it continued from and the one that continued it, and
the text, 40 chunks at a time. A conversation still running has **Open live**.

The data comes from `muxboard history`, a SQLite index of Claude Code's
transcripts; the server reads it read-only through Node's built-in
`node:sqlite` (Node 22.13 or newer; on older Node the rest of the app works and
the history pages say why they are empty). While a history page is in use the
server runs `update` at idle priority at most every 90 seconds, so recent
conversations show up without waiting for the timer. A session that stops or
starts a fresh conversation also starts an update.

**What is indexed.** What you typed and the text Claude wrote back in main
sessions, plus each subagent's brief and its text replies, in pieces of about
300–400 tokens. Thinking, tool calls, tool output, injected reminders, hook
output and compaction summaries are left out, so search for words someone said
in the conversation, not for file contents or command output.

**Usage and session facts.** The same pass records the token usage of every
API request (input, output, cache reads and writes, web searches, tool calls),
the Claude account, git branch, linked pull requests, the conversation a
`/clear` continued from, and compactions. None of it enters the searchable
text. `muxboard history stats` shows the number of requests and the dates they
span.

### Command line search and index

`muxboard search` runs without the server.

```sh
muxboard history update                  # index new transcript lines
muxboard search how we rotate the staging keys
muxboard search --project acme-api --since 30d --mode fts ERR_TLS_CERT
muxboard search --show 3f2c9a1e:12       # the conversation around a hit
muxboard history stats
```

**Search modes.** `--mode fts` is keyword search (SQLite FTS5 with stemming):
instant, and right for identifiers, file names and error messages. All words
must appear; with no such piece it falls back to any of them and says so.
FTS5 syntax (`"exact phrase"`, `prefix*`, `a OR b`) works too. `--mode vec`
ranks by meaning, and `--mode hybrid` merges both rankings; hybrid is the
default once embeddings exist. With a server running, hybrid and vec queries
use its warm helper; otherwise they take a few seconds, because the embedding
model loads. `--project` matches the project folder, `--since` and `--until`
take `YYYY-MM-DD` (`--since` also `30d`, `2w`, `3m`), and `--main-only` leaves
out subagents. At most three hits come from one session. Each hit has a ref
(`SESSION:CHUNK`, or `AGENT_ID:CHUNK` for a subagent); `--show REF` prints the
chunks around it and the `claude --resume` command for that session; six
characters of the id are enough. `--json` prints hits as JSON.

**Embeddings.** `muxboard history embed` computes a vector for each piece with
[EmbeddingGemma](https://huggingface.co/google/embeddinggemma-2) on the CPU.
The first pass is slow: about a CPU-day for 70,000 pieces. Later runs embed
only new pieces and take minutes. A session's last piece waits until the
session has been idle for an hour. `muxboard history bench 200` times 200
pieces and projects the full pass.

**Slimming.** Claude Code transcripts keep copies of tool output, images and
API request records that the conversation doesn't need. `muxboard history slim`
rewrites transcripts untouched for 30 days (`--days N`) without them, keeping
the conversation text, so the index keeps its pieces and vectors. Each original is
first compressed to `~/.local/share/muxboard/slim-backup/` with zstd; nothing
prunes those backups. A file that grows while it is processed is skipped.
`--dry-run` reports the savings without writing.

### It stays on your machine

- Secrets of common shapes (API keys, access tokens, private keys, and
  random-looking values assigned to names like `token` or `password`) are
  replaced with `[REDACTED]` before anything is stored.
- The index lives in `~/.local/share/muxboard/history/` (folder mode 0700,
  `index.db` mode 0600). The model runs locally, queries never leave the
  machine, and only `embed` downloads the model.
- To keep projects out, list globs over their folder names in
  `~/.config/muxboard/history-exclude`, one per line (`#` starts a comment),
  for example `*-acme-payroll*`. The next update removes them from the index,
  and slim skips them.
- Excerpts can still hold personal or business details that redaction misses.
  Treat search output like the transcripts themselves.

With `CLAUDE_CONFIG_DIR` set, transcripts are read from
`$CLAUDE_CONFIG_DIR/projects`; symlinks are resolved, so accounts that link one
projects folder share one index. `XDG_DATA_HOME` and `XDG_CONFIG_HOME` move the
data and the exclude file, and `MUXBOARD_HISTORY_DIR` points at another index
folder.

### History requirements

- **python3** (standard library only; its SQLite must include FTS5, as
  standard builds do) for update, keyword search, `--show`, stats and slim;
  **zstd** for slim.
- **[uv](https://docs.astral.sh/uv/)** for embeddings and hybrid or vec
  search. The first `embed` run installs CPU-only PyTorch and
  sentence-transformers into uv's cache and downloads the model (about
  1.5 GB). Without uv, or without embeddings, search uses keywords and says so.
- Memory: embedding and each hybrid query load the model (about 2 GB).
  `embed` waits while less than 4 GB is available.

### Keep the index current with systemd timers

`contrib/systemd/` has user units that update the index hourly, embed new
pieces at a quarter past each hour, and slim weekly (Sunday 04:00), each at
low CPU and IO priority under a memory cap. They call
`~/.local/bin/muxboard`; if `command -v muxboard` says otherwise, edit
`ExecStart` (and add node's and uv's folders to `PATH` if they are not in it).

```sh
cp contrib/systemd/muxboard-history-* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now muxboard-history-update.timer \
  muxboard-history-embed.timer muxboard-history-slim.timer
```

A run that finds the previous one still going exits at once. To run one
outside the timers under the same cap: `systemd-run --user --scope -p
MemoryMax=6G muxboard history embed`.

## Usage

The Usage page totals the token use recorded in the index over 7, 14, 30 or 90
days: tokens, output tokens, cache hit share and subagent share, tokens per day
(by type or by model), and breakdowns by account, project, model and subagent
type. Dollar figures are always labelled **API-equiv.**: the same tokens at
Anthropic API list prices, not a bill, and subscription accounts are not billed
that way. A model missing from the price table (`lib/prices.mjs`) shows tokens
only. `usage.prices` in the config file overrides the price table.

## Accounts

Claude Code picks its account from `CLAUDE_CONFIG_DIR` (unset means
`~/.claude`). If your login shell sets it, Muxboard shows each session's account
as a badge (`~/.claude-b` shows as `b`), names the account new sessions will
start in, and highlights sessions running in a different one. Each session's
**restart** can move it to another account. With a single account none of this
appears.

With an account tool configured (`accounts.list`, see below), the **Accounts**
page lists each account with its label (tap to rename), name, email, plan,
whether it is logged in and when the login runs out (amber in its last week;
read from the account's `.credentials.json`, so not on macOS). **Use** makes
it the account new sessions start in. **Log in** signs it in from the phone:
Muxboard runs `claude auth login --claudeai` in a hidden tmux session, shows
the sign-in URL as a link, and types the code you paste back into that session.
A **paste** button fills in the code, and a login still waiting keeps its code
box when you come back. A field below the list creates an account.

Without a working `accounts.list` — none configured, or the program missing
or failing — the page, labels, login and add stay hidden and Muxboard runs
none of these commands; it logs the failure once and tries again when the
config changes or after five minutes.

## Box

The Box page shows the machine's memory, swap and disk, and the build jobs that
run on it or wait for memory. A one-line summary sits at the top of Live
sessions and in the menu. Jobs appear when a wrapper such as `build-slot` asks
the control socket for admission before it starts a build or test job
(`/job/admit`, then `/job/started` and `/job/end`); without one, the page shows
memory only.

## Settings

Settings has four tabs, kept in the URL (`#/settings/<tab>`):

- **folders** — the roots offered when starting a session.
- **shortcuts** — the chips of the send sheet.
- **handoff** — the warm handoff defaults and the fresh command.
- **security** — the password and **log out** (see *Password*).

A line of layout diagnostics (viewport and safe-area sizes) sits at the bottom,
for debugging phone layouts. The settings are stored in `config.json` (see
*Configure*).

## Command line

`bin/muxboard.mjs` (installed as `muxboard` by `npm link`, or symlink it onto
your `PATH`) controls a running Muxboard from inside a session, so Claude can
list and restart sessions:

```sh
muxboard ls                      # each session's account and status
muxboard new --account b --trust ~/code/craft-z
muxboard restart --account b craft-x craft-y
muxboard new --effort high ~/code/craft-z
muxboard watch                   # report sessions that wait for input
```

`muxboard search` and `muxboard history` search and maintain the index of past
conversations without the server; see *Search* and *History* above.

`new` starts a session in a folder under `~`, named after the folder unless
`--name` is given, in the active account unless `--account` is given.

`restart` follows the rules of the **restart** button: in the session's own
account it resumes the conversation, in another it starts a new one and sends
nothing (`--resume` resumes it there instead), and it refuses sessions that are not idle. `--kill-jobs` also restarts
sessions that only run background shells or agents. A session cannot restart
itself.

`--effort LEVEL` (on `new` and `restart`; `low`, `medium`, `high`, `xhigh` or
`max`) launches Claude Code with `--effort LEVEL`. A restart without it uses
Claude Code's default effort.

`--trust` (on `new` and `restart`) answers Claude Code's "trust this folder"
prompt, which appears the first time an account opens a folder; a session
already waiting on that prompt shows as `attention` and can be restarted with
`--trust`. Muxboard reads
the screen and moves the cursor to the "Yes, I trust" option before pressing
Enter, so it does not depend on the order of the options. The command reports
when the prompt could not be answered.

`watch` reports each session that starts waiting for input (a permission
prompt, a question, a plan approval, the trust prompt) with the question as
its screen shows it, and again when it moves on. It watches every session but
the caller's own, or the ones named, until stopped; `--once` exits after the
first report and `--json` prints one object per event.

The command talks to a Unix socket at `$XDG_RUNTIME_DIR/muxboard.sock` (else in
the state folder) that only your user can open, so it needs no password.
Listing and watching work from anywhere. Creating and restarting work only from a session
whose **may manage sessions** switch is on in its detail view; the command names its
session through `$TMUX_PANE`. Every session runs as your user, so the switch
keeps a Claude from managing sessions by mistake, not on purpose.

## Status from Claude Code hooks (optional)

Muxboard reads each session's status from its screen. Registering
`bin/muxboard-hook.sh` as a Claude Code hook makes sessions also report their
state themselves, which keeps working when the TUI's wording changes and gives
the exact conversation ID, also after `/clear`. Add to `~/.claude/settings.json`
(use the script's full path):

```json
"hooks": {
  "SessionStart":     [{ "hooks": [{ "type": "command", "command": "/path/to/muxboard/bin/muxboard-hook.sh", "timeout": 5 }] }],
  "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "/path/to/muxboard/bin/muxboard-hook.sh", "timeout": 5 }] }],
  "PostToolUse":      [{ "matcher": "*", "hooks": [{ "type": "command", "command": "/path/to/muxboard/bin/muxboard-hook.sh", "timeout": 5 }] }],
  "Notification":     [{ "hooks": [{ "type": "command", "command": "/path/to/muxboard/bin/muxboard-hook.sh", "timeout": 5 }] }],
  "Stop":             [{ "hooks": [{ "type": "command", "command": "/path/to/muxboard/bin/muxboard-hook.sh", "timeout": 5 }] }],
  "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "/path/to/muxboard/bin/muxboard-hook.sh", "timeout": 5 }] }]
}
```

The script needs `jq` and `curl`, sends only the event name, conversation ID
and notification type to the control socket, prints nothing, and exits 0 even
when Muxboard is not running. A session picks the hooks up when it starts;
sessions started earlier keep their screen-only status. The screen still
decides where it is clear (a numbered choice dialog, the trust dialog, "esc to
interrupt"); hooks decide otherwise. "Working" from a hook lapses after two
minutes without an event, because an interrupted turn sends no `Stop`.

## Requirements

- **Linux.** Session and version detection read `/proc`, so macOS is not
  supported (parts of the UI will simply come up empty there).
- **Node.js 20+** — no runtime dependencies, no build step.
- **tmux 3.x** — pane targets use the `=name:` exact-match form.
- **Claude Code** installed for the same user, with a Claude account that can
  use Remote Control.
- Optional, for session history and search: **python3**, plus **uv** for
  semantic search (see that section).

## Install

```sh
git clone https://github.com/aiongg/muxboard.git
cd muxboard
node server.mjs          # http://127.0.0.1:8800
```

Open it, tap **new session**, pick a folder — the session appears in the Claude
app shortly after.

Muxboard binds to localhost only. To use it from a phone, see *Reaching it from
your phone* below.

## Configure

Settings live in `~/.config/muxboard/config.json`, editable from the app or
by hand:

```json
{
  "roots": ["~/projects", "~/work"],
  "shortcuts": [
    { "label": "/clear", "send": "/clear" },
    { "label": "yes", "send": "yes, go ahead" },
    { "label": "↵ enter", "key": "enter" },
    { "label": "esc", "key": "escape" }
  ],
  "rolloverCommand": "/restore",
  "warmHandoff": { "enabled": true, "idleMinutes": 50, "minTokens": 200000, "command": "/handoff" },
  "accounts": {
    "list": ["~/bin/accounts", "names"],
    "use": ["~/bin/accounts", "use", "{name}"],
    "dir": ["~/bin/accounts", "dir", "{name}"],
    "add": ["~/bin/accounts", "add", "{name}"],
    "labels": { "work": "Work (max)" }
  },
  "projects": { "pinned": ["~/projects/acme-api"] },
  "usage": { "quotaDir": "~/.local/state/claude-quota" },
  "prs": { "state": "gh" }
}
```

- **`roots`** — folders whose immediate subdirectories are offered when starting
  a session (max 8). Must resolve to a real path inside `$HOME`; symlinks
  pointing outside it are rejected.
- **`shortcuts`** — the chips in the send sheet (max 12). Use `send` for text or
  a slash command (200 chars), or `key` for a keypress: `enter`, `escape`,
  `up`, `down`, `left`, `right`, `tab`, `btab` (shift+tab) or `backspace`;
  labels are capped at 24 characters. In the app's add form, type `@enter`,
  `@up`, `@shift-tab` and so on to create a keypress chip.
- **`rolloverCommand`** — the slash command **fresh** runs in the cleared
  session, invoked as `<rolloverCommand> <previous-session-uuid>`. Point it at
  a skill that restores context by reading the previous transcript
  (`~/.claude/projects/<munged-cwd>/<uuid>.jsonl`) selectively.
- **`warmHandoff`** — the warm handoff above. `enabled` is the default for
  each session's switch; `idleMinutes` is 1–55; `minTokens` counts the last
  answer's input plus cache-read and cache-write tokens; `command` is a slash
  command or plain text, one line, 200 chars. Point it at a skill that writes a
  handoff file.
- **`accounts`** — multiple Claude accounts (see *Accounts* above; the **Accounts** page needs `list`).
  `list`, `use`, `dir` and `add` are optional commands, each an argv
  array run without a shell (a leading `~/` in the program path is expanded).
  They are read from the config file only: saving settings from the app keeps
  the stored values and ignores any the app sends. In `use`, `dir` and `add`,
  `{name}` is replaced by the account name. Names must match
  `[a-z0-9][a-z0-9_-]{0,39}`.
  - `list` prints one account name per line. Every other account feature
    needs it to run cleanly.
  - `use` switches the account your login shell gives new sessions. The
    active account is whatever a login shell (`zsh -lc`) sets as
    `CLAUDE_CONFIG_DIR`, so `use` has to change what a new login shell sets.
  - `dir` prints the account's config dir (absolute or `~/…`), or nothing for
    the default `~/.claude`. Badges and the active account then show the
    tool's names, and the accounts tab can show sign-in state (from
    `claude auth status`, cached for a minute) and offer **log in**. Without
    it, a dir like `~/.claude-b` shows as `b`.
  - `add` creates an account.
  - `labels` maps account names to display names (at most 32 characters),
    shown on badges, buttons and the accounts tab. The app edits them; an empty
    label removes the entry.

  Muxboard only runs the login shell when `list` works or some session uses a
  non-default account.
- **`projects`** — `pinned` lists the projects pinned in the menu's project
  finder (at most 20), as project folders with `~` for home. The app's star
  buttons edit it, so the pins are the same on every device.
- **`usage`** — optional, read from the config file only (saving settings from
  the app keeps the stored value). `quotaDir` turns on plan quota: a folder of
  `*.json` files, one per account, each in the shape of what Claude Code's
  status line receives, written by a status-line script of yours:

  ```json
  { "config_dir": "~/.claude-work", "written_at": 1767225600,
    "rate_limits": { "five_hour": { "used_percentage": 23, "resets_at": 1767243600 },
                     "seven_day": { "used_percentage": 62, "resets_at": 1767484800 } } }
  ```

  `config_dir` is the account's `CLAUDE_CONFIG_DIR` (the default account's is
  `~/.claude`); it is matched to Muxboard's accounts by that folder.
  `written_at` is epoch seconds, epoch milliseconds or an ISO time. A file
  older than 20 minutes is ignored, so a stopped writer never shows an old
  number. The 5-hour and weekly percentages then show in the menu, on Today
  and on the account buttons of **New session here**. Without `quotaDir` nothing
  of this appears. `usage.prices` overrides the price table of the Usage
  page: an object keyed by model id prefix, each value an object with `input`,
  `output`, `cacheRead`, `cacheWrite5m` and `cacheWrite1h` in US dollars per
  million tokens.
- **`prs`** — read from the config file only. `"state": "gh"` makes project
  pages look up the state of linked pull requests with `gh` (cached 30 minutes).

Environment overrides:

| Variable           | Default               | Meaning                              |
| ------------------ | --------------------- | ------------------------------------ |
| `PORT`             | `8800`                | Listen port                          |
| `HOST`             | `127.0.0.1`           | Listen address — leave it on loopback |
| `MUX_ROOT`         | `$HOME`               | Seeds `roots` on first run           |
| `MUX_CLAUDE`       | `~/.local/bin/claude` | Claude Code binary                   |
| `XDG_CONFIG_HOME`  | `~/.config`           | Where `muxboard/config.json` lives  |
| `XDG_STATE_HOME`   | `~/.local/state`      | Where `muxboard/` state files live   |

Session state is snapshotted to `~/.local/state/muxboard/snapshot.json`; after a
reboot the previous boot's list moves to `restore.json` for the restore offer.
Per-session handoff switches and sent handoffs are kept in `handoff.json`
beside it, so a restart neither forgets a switch nor sends a handoff twice.

## Password (optional)

Muxboard asks for nothing by default. Set a password from **settings** in the
app, or from a terminal:

```sh
node scripts/password.mjs           # prompts, stores the hash
node scripts/password.mjs --remove  # back to no password
```

Every other device then gets a login screen; the one that set it stays signed
in. Sessions last 30 days and survive service restarts, and **log out** sits
next to the password controls. Changing or removing the password always
requires the current one, and signs out every device. Changes take effect
immediately — no restart needed.

Set it via the prompt rather than as a shell argument: arguments land in your
shell history, and — since Muxboard streams terminal screens — in its own
session peeks.

The password is stored as a scrypt hash in `~/.config/muxboard/auth.json`
(mode `0600`), deliberately not in `config.json`, which is sent to the browser
on every poll. Session cookies are HMAC-signed with a secret that rotates on
each password change, and are `HttpOnly` + `SameSite=Strict` (plus `Secure`
when Muxboard is reached over HTTPS). Failed logins are throttled.

## Run it as a service

```ini
# ~/.config/systemd/user/muxboard.service
[Unit]
Description=Muxboard — Claude Code session dashboard

[Service]
Type=exec
WorkingDirectory=%h/muxboard
# Use an absolute node path — `command -v node` — since systemd user units
# don't run your shell's profile (nvm/fnm/volta installs are not on PATH here).
ExecStart=/usr/bin/node %h/muxboard/server.mjs
Environment=PORT=8800
# Hybrid search runs uv; add its folder (and claude's) if they are not in /usr/bin.
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
Restart=always
# Critical: Muxboard spawns tmux, so the tmux server may live in this unit's
# cgroup. Without this, restarting Muxboard kills every Claude session on the box.
KillMode=process

[Install]
WantedBy=default.target
```

```sh
systemctl --user enable --now muxboard
loginctl enable-linger "$USER"     # keep it running when you log out
```

## Reaching it from your phone

Installing a PWA requires a secure context, so you need HTTPS (or localhost).
Pick whichever fits:

**Tailscale (easiest, no DNS or certificates of your own).** With MagicDNS and
HTTPS certificates enabled in your tailnet:

```sh
tailscale serve --bg 8800
```

Muxboard is then at `https://<machine>.<tailnet>.ts.net` for your devices only, with
a real certificate — installable as a PWA, no port forwarding, nothing public.
If something else already owns `:443` on that host, use a distinct port instead:
`tailscale serve --bg --https=8443 8800`.

**Disable key expiry on the host.** Tailscale node keys expire after 180 days by
default, and an expired key drops the machine off the tailnet until someone
reauthenticates it at a terminal — which is exactly what you can't do when the
box is a VPS you reach through Muxboard. In the admin console, open **Machines**,
find the host, and choose **Disable key expiry** from its menu. Tailscale
recommends this for always-on servers and hard-to-reach devices.

**Your own domain behind a reverse proxy.** If you already run one, point a
hostname at `127.0.0.1:8800` and restrict it to your VPN — for example with
Caddy:

```
muxboard.example.com {
    reverse_proxy 127.0.0.1:8800
}
```

**Desktop only.** `http://localhost:8800` is already a secure context, so Chrome
will install it as an app with no extra setup.

## Security

**There is no authentication unless you set a password** (see above). Without
one, anyone who can reach the port can start Claude Code in your files, send
input to your sessions, and read your transcripts.

A password is worth setting, but it is a lock on the door rather than a moat:
keep `HOST` on loopback and put Muxboard behind something that limits who
can reach it — a tailnet, a VPN, or an authenticating proxy. Do not expose it
to the public internet.

Muxboard does reject cross-site requests: browsers will happily send a "simple"
POST from any page to `localhost:8800` without asking anyone's permission, so
requests carrying a foreign `Origin` or `Sec-Fetch-Site` are refused. That
closes the drive-by path where a web page you visit types into your sessions;
it is not a substitute for putting a real access control in front of Muxboard.

Terminal screens are transmitted verbatim, so anything visible in a session —
including a secret someone typed into it — is served to whoever can reach
Muxboard.

Sessions run with your user's privileges and `roots` are confined to `$HOME`,
but that is a guardrail against mistakes, not a sandbox: a session started in a
folder can read anything your user can.

## Develop

No build step; the frontend is vanilla HTML/CSS/JS in `public/`.

```sh
node scripts/demo.mjs    # http://127.0.0.1:8801 — the UI with invented sessions and history
node scripts/check-history.mjs   # the history API against an invented index
python3 history/test_index.py    # the indexer's behaviour test
node scripts/shots.mjs --url 'http://127.0.0.1:8801/#/' --name today   # PNGs at 390 and 1440 wide, dark and light
pnpm icons               # re-render icons from public/icons/icon.svg (needs sharp)
```

Bump `VERSION` in `public/sw.js` with every frontend change, or installed PWAs
keep serving cached assets.

The peek filter in `server.mjs` (`peek()` / `isChromeFooter()`) strips Claude
Code's TUI chrome and infers status from rendered text, so it is sensitive to
Claude Code's TUI layout. If peeks turn noisy or status detection misbehaves
after a Claude Code update, that is the place to look.

## License

MIT — see [LICENSE](LICENSE). Bundled JetBrains Mono is licensed under the SIL
Open Font License 1.1 (`public/fonts/OFL.txt`).

Muxboard is an independent project, not affiliated with, sponsored by, or
endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic and
are used here only to describe what this tool works with.
