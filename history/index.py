#!/usr/bin/env python3
"""Muxboard session history: a search index over the Claude Code transcripts.

    index.py update [--reindex] [-v]          index new transcript lines
    index.py stats                            what the index holds
    index.py search QUERY [options]           search it
    index.py search --show REF [--context N]  print a session around a hit

`muxboard search` and `muxboard history update|stats` run this file.

What gets indexed: text the user typed and assistant text blocks of main
sessions, and the brief and assistant text of subagents. Thinking, tool calls,
tool results, injected reminders, hook output, command and skill expansions and
compaction summaries are left out. Secrets of common shapes are replaced with
[REDACTED] before anything is stored. Projects whose directory name matches a
glob in the exclude file are never read.

Paths (environment overrides in brackets):
  transcripts  $CLAUDE_CONFIG_DIR/projects, else ~/.claude/projects, resolved
               through symlinks so accounts that link one projects folder share
               one index
  index        $XDG_DATA_HOME/muxboard/history/index.db  [MUXBOARD_HISTORY_DIR]
  exclude      $XDG_CONFIG_HOME/muxboard/history-exclude, one glob per line

Each assistant record's token usage is stored too, one row per API request,
with the account, branch, linked PRs, parent conversations and compactions of
each file. None of it enters the searchable text.

Schema:
  files   one row per transcript file: session/agent ids, titles, read offset,
          size/inode/tail checksum for change detection, unfinished chunk state,
          account, git branch, PRs, derived-from links, compactions, owner
          turns, last model
  chunks  ~300-400-token pieces of consecutive turns; (file_id, seq) is the
          chunk ref, hash = sha256 of text; embeddings key on it, so they
          survive a file being re-chunked with the same text
  chunks_fts  FTS5 over chunks.text (external content, kept in sync by triggers)
  embeddings  one vector per chunk text (keyed by hash), written by embed.py;
          search ranks by them in --mode hybrid and vec
  calls   one row per API request (file_id, request_id): time, model, account,
          token counts by kind, web searches, tool_use counts
  usage_daily  calls summed per local day, file, model and account; rebuilt
          for a file whenever it is read
"""
import argparse
import datetime as dt
import fcntl
import fnmatch
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import zlib

HOME = os.path.expanduser("~")
_DATA_HOME = os.environ.get("XDG_DATA_HOME") or os.path.join(HOME, ".local/share")
CONFIG_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join(HOME, ".config"), "muxboard")
PROJECTS = os.path.realpath(os.path.join(
    os.path.expanduser(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude"), "projects"))
DATA_DIR = os.path.expanduser(os.environ.get("MUXBOARD_HISTORY_DIR")
                              or os.path.join(_DATA_HOME, "muxboard", "history"))
SLIM_BACKUP_DIR = os.path.join(_DATA_HOME, "muxboard", "slim-backup")
EXCLUDE_FILE = os.path.join(CONFIG_DIR, "history-exclude")
DB_PATH = os.path.join(DATA_DIR, "index.db")

SCHEMA_VERSION = 2
# Bump when parsing, cleaning, redaction or chunking rules change: the next
# update then re-reads every file.
PARSER_VERSION = 3

# Chunk sizes in characters (~3.5-4 characters per token).
TARGET = 1200   # close a chunk at the next turn boundary once it is this long
MAX = 1800      # never grow a chunk past this if it already has MIN characters
MIN = 400
PIECE = 1400    # split a single message longer than MAX into pieces this long
MSG_CAP = 40000  # keep only the head of a message longer than this (pasted logs)

FADVISE_EVERY = 64 << 20

# Semantic side (embed.py). Vectors are the model's 768-d output cut
# to its first 256 dimensions (Matryoshka) and renormalised, stored as float32.
EMBED_MODEL = "google/embeddinggemma-2"
EMBED_DIM = 256
OPEN_EMBED_AGE = 3600  # embed a session's growing last chunk once its file is this quiet (s)
CANDIDATES = 200       # hits taken from each ranking before fusion
RRF_K = 60

# Muxboard names sessions host:repo; that says less than the AI title.
MUXBOARD_TITLE = re.compile(r"[\w.-]+:[\w./-]+")

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS files(
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  project TEXT NOT NULL,          -- directory name under the projects folder
  cwd TEXT,
  session_id TEXT NOT NULL,       -- parent session for subagents
  agent_id TEXT,                  -- NULL for a main session
  agent_type TEXT,
  agent_desc TEXT,
  custom_title TEXT,
  ai_title TEXT,
  first_prompt TEXT,
  first_ts TEXT,
  last_ts TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  inode INTEGER,
  mtime REAL,
  offset INTEGER NOT NULL DEFAULT 0,  -- byte after the last complete line read
  tail_crc INTEGER,                   -- crc32 of the 64 bytes before offset
  next_seq INTEGER NOT NULL DEFAULT 0,
  pending TEXT,                       -- JSON pieces of the open (last) chunk
  missing INTEGER NOT NULL DEFAULT 0, -- file deleted from disk; chunks kept
  account_uuid TEXT,  -- last session-owner record; NULL in subagent files
  git_branch TEXT,    -- last gitBranch of a user or assistant record
  prs TEXT,           -- JSON [{n, url, repo}] from pr-link records
  derived_from TEXT,  -- JSON [{id, via}] from derived-from records
  compactions TEXT,   -- JSON [{ts, pre_tokens}] from compact_boundary records
  turns INTEGER,      -- owner messages
  model TEXT          -- model of the last API call
);
CREATE INDEX IF NOT EXISTS files_session ON files(session_id);
CREATE INDEX IF NOT EXISTS files_agent ON files(agent_id);
CREATE TABLE IF NOT EXISTS chunks(
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id),
  seq INTEGER NOT NULL,
  open INTEGER NOT NULL DEFAULT 0,  -- last chunk of a file, rewritten as it grows
  uuid TEXT,                        -- record uuid of the first message
  ts TEXT,                          -- its timestamp (ISO 8601 UTC)
  text TEXT NOT NULL,
  hash TEXT NOT NULL,               -- sha256(text) hex
  UNIQUE(file_id, seq)
);
CREATE INDEX IF NOT EXISTS chunks_hash ON chunks(hash);
CREATE INDEX IF NOT EXISTS chunks_ts ON chunks(ts);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text, content='chunks', content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TABLE IF NOT EXISTS embeddings(
  hash TEXT PRIMARY KEY,   -- chunks.hash; rows whose hash no chunk has are deleted
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL        -- dim float32 values, unit length
);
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
"""

# Columns added to files in schema 2; connect() adds them to an older index.
FILES_V2_COLUMNS = [("account_uuid", "TEXT"), ("git_branch", "TEXT"), ("prs", "TEXT"),
                    ("derived_from", "TEXT"), ("compactions", "TEXT"), ("turns", "INTEGER"),
                    ("model", "TEXT")]
JSON_LIST_COLUMNS = ("prs", "derived_from", "compactions")
# files columns carried across incremental reads of a file.
META_COLUMNS = ("cwd", "custom_title", "ai_title", "first_prompt", "first_ts", "last_ts",
                *(name for name, _ in FILES_V2_COLUMNS))

# ---------------------------------------------------------------- redaction

_REDACT = [
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\Z)", re.S),
    re.compile(r"\bsk-ant-[A-Za-z0-9_-]{8,}"),
    re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"),
    re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{35}"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
    re.compile(r"(?<=\bBearer )[A-Za-z0-9._~+/=-]{20,}"),
    re.compile(r"\bops_[A-Za-z0-9_-]{30,}"),
]
_ASSIGN = re.compile(
    r"(?i)(\b[\w.-]*(?:token|secret|passw(?:or)?d|api[_-]?key|apikey|access[_-]?key)[\w.-]*"
    r"[\"']?\s*(?::|=|=>)\s*[\"']?)([A-Za-z0-9+/_.=~-]{16,})")



def _drop_cache(fd):
    """Read data leaves the page cache, which is charged to the reading cgroup (macOS has no fadvise)."""
    if hasattr(os, "posix_fadvise"):
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)

def _assign_sub(m):
    v = m.group(2)
    # A random-looking value has letters and digits; plain words and
    # identifiers such as `get_token_from_env` stay.
    if re.search(r"\d", v) and re.search(r"[A-Za-z]", v):
        return m.group(1) + "[REDACTED]"
    return m.group(0)


def redact(text):
    for rx in _REDACT:
        text = rx.sub("[REDACTED]", text)
    return _ASSIGN.sub(_assign_sub, text)

# ---------------------------------------------------------------- cleaning

# Wrappers Claude Code or hooks inject into user messages; dropped with their content.
_DROP_TAGS = [
    "system-reminder", "task-notification", "local-command-stdout", "local-command-stderr",
    "local-command-caveat", "user-prompt-submit-hook", "bash-stdout", "bash-stderr",
    "artifact-view-context", "cross-session-message", "agent-message", "ide_opened_file",
    "ide_selection", "ide_diagnostics", "command-message", "command-name", "command-args",
    "command-contents", "post-tool-use-hook", "session-start-hook",
]
_DROP_RE = re.compile(r"<(%s)\b[^>]*>.*?</\1>" % "|".join(map(re.escape, _DROP_TAGS)), re.S)
_UNCLOSED_RE = re.compile(r"<(?:system-reminder|task-notification)\b.*\Z", re.S)
_CMD_NAME = re.compile(r"<command-name>\s*(.*?)\s*</command-name>", re.S)
_CMD_ARGS = re.compile(r"<command-args>\s*(.*?)\s*</command-args>", re.S)
_BASH_IN = re.compile(r"<bash-input>(.*?)</bash-input>", re.S)
_SKIP_PREFIXES = (
    "[Request interrupted by user",
    "This session is being continued from a previous conversation",
    "Caveat: The messages below were generated",
    "[SYSTEM NOTIFICATION",
)


def clean_owner_text(text):
    """Owner-typed part of a user message, or '' when nothing typed remains."""
    cmd = ""
    m = _CMD_NAME.search(text)
    if m:
        a = _CMD_ARGS.search(text)
        args = a.group(1).strip() if a else ""
        # A bare command (/clear, /exit) says nothing; a command with
        # arguments carries what the owner typed.
        if args:
            cmd = f"{m.group(1)} {args}"
    text = _BASH_IN.sub(lambda m: "! " + m.group(1).strip(), text)
    text = _DROP_RE.sub("", text)
    text = _UNCLOSED_RE.sub("", text)
    text = (cmd + "\n\n" + text if cmd else text).strip()
    if text.startswith(_SKIP_PREFIXES):
        return ""
    return text


def clean_assistant_text(text):
    text = _DROP_RE.sub("", text).strip()
    if text in ("No response requested.", "(no content)"):
        return ""
    return text

# ---------------------------------------------------------------- parsing

_WANT_TYPES = {b"user", b"assistant", b"ai-title", b"custom-title", b"session-owner", b"pr-link",
               b"derived-from", b"system"}
# Substrings that mark a wanted record whose line does not lead with "type".
_PROBES = (b'"type":"user"', b'"type":"assistant"', b'"subtype":"compact_boundary"', b'"type":"session-owner"',
           b'"type":"pr-link"', b'"type":"derived-from"')


def classify(path):
    """(project, session_id, agent_id) for a transcript path, or None."""
    rel = os.path.relpath(path, PROJECTS).split(os.sep)
    if len(rel) == 2 and rel[1].endswith(".jsonl"):
        return rel[0], rel[1][:-6], None
    if len(rel) >= 4 and rel[2] == "subagents" and rel[-1].startswith("agent-") and rel[-1].endswith(".jsonl"):
        return rel[0], rel[1], rel[-1][6:-6]
    return None


def _quick_type(line):
    """Record type read from the line head when it leads with "type"; None otherwise."""
    if line.startswith(b'{"type":"'):
        end = line.find(b'"', 9, 80)
        if end > 0:
            return line[9:end]
    return None


def _int(v, default=0):
    return v if isinstance(v, int) and not isinstance(v, bool) else default


def _str(v):
    return v if isinstance(v, str) and v else None


def note_record(r, meta, calls):
    """Facts outside the text of one decoded record: account, branch, PRs,
    chains, compactions into meta, and the API usage of an assistant record
    into calls ({request_id: call}). The session-owner, pr-link, derived-from
    and compact_boundary records are internal Claude Code formats, so every
    field is optional."""
    t = r.get("type")
    if t == "session-owner":
        if _str(r.get("accountUuid")):
            meta["account_uuid"] = r["accountUuid"]
    elif t == "pr-link":
        url = _str(r.get("prUrl"))
        if url and all(p["url"] != url for p in meta["prs"]):
            meta["prs"].append({"n": _int(r.get("prNumber"), None), "url": url,
                                "repo": _str(r.get("prRepository"))})
    elif t == "derived-from":
        sessions = r.get("sessions")
        for x in sessions if isinstance(sessions, list) else []:
            sid = _str(x.get("id")) if isinstance(x, dict) else None
            if sid and all(d["id"] != sid for d in meta["derived_from"]):
                meta["derived_from"].append({"id": sid, "via": _str(x.get("via"))})
    elif t == "system":
        if r.get("subtype") == "compact_boundary":
            cm = r.get("compactMetadata")
            pre = _int(cm.get("preTokens"), None) if isinstance(cm, dict) else None
            meta["compactions"].append({"ts": _str(r.get("timestamp")), "pre_tokens": pre})
    elif t in ("user", "assistant"):
        if _str(r.get("gitBranch")):
            meta["git_branch"] = r["gitBranch"]
        if t == "assistant":
            _note_call(r, meta, calls)


def _note_call(r, meta, calls):
    # One API request is written as several assistant records (one per content
    # block) that repeat its requestId and usage: the last record's values win,
    # tool counts add up. Sidechain records count too: older Claude Code
    # versions wrote subagent calls into the main transcript.
    msg = r.get("message")
    if not isinstance(msg, dict) or msg.get("model") == "<synthetic>":
        return
    usage = msg.get("usage")
    rid = _str(r.get("requestId")) or _str(msg.get("id"))
    ts = _str(r.get("timestamp"))
    if not isinstance(usage, dict) or not rid or not ts:
        return
    cc = usage.get("cache_creation")
    if isinstance(cc, dict):
        w5, w1h = _int(cc.get("ephemeral_5m_input_tokens")), _int(cc.get("ephemeral_1h_input_tokens"))
    else:
        w5, w1h = _int(usage.get("cache_creation_input_tokens")), 0
    stu = usage.get("server_tool_use")
    model = _str(msg.get("model"))
    call = calls.get(rid) or {"tools": {}}
    call.update(ts=ts, model=model, account_uuid=meta.get("account_uuid"),
                input=_int(usage.get("input_tokens")), output=_int(usage.get("output_tokens")),
                cache_read=_int(usage.get("cache_read_input_tokens")), cache_write_5m=w5, cache_write_1h=w1h,
                web_search=_int(stu.get("web_search_requests")) if isinstance(stu, dict) else 0)
    content = msg.get("content")
    for b in content if isinstance(content, list) else []:
        if isinstance(b, dict) and b.get("type") == "tool_use" and _str(b.get("name")):
            call["tools"][b["name"]] = call["tools"].get(b["name"], 0) + 1
    calls[rid] = call
    if model:
        meta["model"] = model


def parse_record(r, subagent, meta):
    """Pieces (role, text, uuid, ts) from one decoded record; updates meta in place."""
    t = r.get("type")
    if t == "ai-title":
        if r.get("aiTitle"):
            meta["ai_title"] = r["aiTitle"]
        return []
    if t == "custom-title":
        if r.get("customTitle"):
            meta["custom_title"] = r["customTitle"]
        return []
    if t not in ("user", "assistant"):
        return []
    if r.get("isMeta") or r.get("isCompactSummary") or r.get("isVisibleInTranscriptOnly"):
        return []
    if not subagent and r.get("isSidechain"):
        return []
    if r.get("cwd") and not meta.get("cwd"):
        meta["cwd"] = r["cwd"]
    msg = r.get("message") or {}
    content = msg.get("content")
    if isinstance(content, str):
        texts = [content]
    elif isinstance(content, list):
        texts = [b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text"]
    else:
        return []
    if t == "user":
        origin = r.get("origin")
        if isinstance(origin, dict) and origin.get("kind") in ("task-notification", "peer"):
            return []
        texts = [clean_owner_text(x) for x in texts]
        role = "brief" if subagent else "owner"
    else:
        if msg.get("model") == "<synthetic>":
            return []
        texts = [clean_assistant_text(x) for x in texts]
        role = "agent" if subagent else "claude"
    text = "\n\n".join(x for x in texts if x)
    if not text:
        return []
    if len(text) > MSG_CAP:
        text = text[:MSG_CAP] + "\n[... message truncated in the index]"
    text = redact(text)
    ts = r.get("timestamp")
    if ts:
        meta.setdefault("first_ts", ts)
        meta["last_ts"] = ts
    # Title fallback: the first owner message, preferring typed text over a
    # slash command such as `/pickup <handoff path>`.
    fp = meta.get("first_prompt")
    if role == "owner" and (not fp or (fp.startswith("/") and not text.startswith("/"))):
        meta["first_prompt"] = " ".join(text.split())[:100]
    if role == "owner":
        meta["turns"] = meta.get("turns", 0) + 1
    return [[role, text, r.get("uuid"), ts]]

# ---------------------------------------------------------------- chunking

LABELS = {"owner": "Owner", "claude": "Claude", "brief": "Brief", "agent": "Agent"}


def split_long(text, size=PIECE):
    parts = []
    while len(text) > MAX:
        win = text[:size]
        cut = -1
        for sep in ("\n\n", "\n", ". ", " "):
            i = win.rfind(sep)
            if i > size // 2:
                cut = i + len(sep)
                break
        if cut < 0:
            cut = size
        parts.append(text[:cut].rstrip())
        text = text[cut:].lstrip()
    parts.append(text)
    return [p for p in parts if p]


class Chunker:
    """Groups pieces into chunks. Cuts depend only on the pieces seen so far,
    so reading a file in several runs gives the same chunks as one run."""

    def __init__(self, pending=None):
        self.cur = pending or []   # [role, text, uuid, ts, cont]
        self.done = []

    def _len(self):
        return sum(len(p[1]) for p in self.cur)

    def add(self, role, text, uuid, ts):
        parts = split_long(text) if len(text) > MAX else [text]
        for i, part in enumerate(parts):
            cont = i > 0
            if self.cur:
                n, last = self._len(), self.cur[-1][0]
                if (n >= TARGET and role != last) or (n + len(part) > MAX and n >= MIN):
                    self.flush()
                    cont = cont or role == last
            # cont: this piece continues a turn that began in an earlier chunk.
            self.cur.append([role, part, uuid, ts, cont])

    def flush(self):
        if self.cur:
            self.done.append(self.cur)
            self.cur = []


def render(pieces):
    out = []
    prev = None
    for i, (role, text, _uuid, _ts, cont) in enumerate(pieces):
        if role != prev:
            label = LABELS[role] + (" (continued)" if i == 0 and cont else "")
            out.append(f"{label}: {text}")
        else:
            out.append(text)
        prev = role
    return "\n\n".join(out)


def chunk_row(pieces):
    text = render(pieces)
    first = pieces[0]
    return first[2], first[3], text, hashlib.sha256(text.encode()).hexdigest()

# ---------------------------------------------------------------- database


def connect(readonly=False):
    if readonly:
        if not os.path.exists(DB_PATH):
            sys.exit(f"no index at {DB_PATH}; run `muxboard history update` first")
        db = sqlite3.connect(f"file:{DB_PATH}?mode=rw", uri=True, timeout=30)
    else:
        os.makedirs(DATA_DIR, mode=0o700, exist_ok=True)
        os.chmod(DATA_DIR, 0o700)
        db = sqlite3.connect(DB_PATH, timeout=60)
        os.chmod(DB_PATH, 0o600)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=NORMAL")
        db.executescript(SCHEMA)
        migrate(db)
    db.row_factory = sqlite3.Row
    return db


def migrate(db):
    """Add the schema 2 columns to a schema 1 index. update and embed both
    connect, so the check is repeated under the write lock."""
    def todo():
        have = {r[1] for r in db.execute("PRAGMA table_info(files)")}
        return [(n, t) for n, t in FILES_V2_COLUMNS if n not in have]
    if not todo():
        return
    db.execute("BEGIN IMMEDIATE")
    for name, typ in todo():
        db.execute(f"ALTER TABLE files ADD COLUMN {name} {typ}")
    db.commit()


def meta_get(db, key, default=None):
    row = db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def meta_set(db, key, value):
    db.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", (key, str(value)))


def load_excludes():
    pats = []
    try:
        with open(EXCLUDE_FILE) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#"):
                    pats.append(line)
    except FileNotFoundError:
        pass
    return pats


def excluded(project, pats):
    return any(fnmatch.fnmatchcase(project, p) for p in pats)


def delete_file_rows(db, file_id, keep_file=False):
    for table in ("chunks", "calls", "usage_daily"):
        db.execute(f"DELETE FROM {table} WHERE file_id=?", (file_id,))
    if not keep_file:
        db.execute("DELETE FROM files WHERE id=?", (file_id,))


def tail_crc(f, offset):
    if offset <= 0:
        return 0
    start = max(0, offset - 64)
    f.seek(start)
    return zlib.crc32(f.read(offset - start))


def agent_meta(path):
    try:
        with open(path[:-6] + ".meta.json") as f:
            m = json.load(f)
        return m.get("agentType"), m.get("description")
    except (OSError, ValueError):
        return None, None


def index_file(db, path, project, session_id, agent_id, st):
    """Read new complete lines of one file into the index. Returns chunks written."""
    row = db.execute("SELECT * FROM files WHERE path=?", (path,)).fetchone()
    if row and row["inode"] == st.st_ino and row["size"] == st.st_size and row["mtime"] == st.st_mtime \
            and not row["missing"]:
        return 0
    with open(path, "rb") as f:
        fd = f.fileno()
        reset = False
        if row:
            if row["inode"] != st.st_ino or st.st_size < row["offset"]:
                reset = True
            elif tail_crc(f, row["offset"]) != row["tail_crc"]:
                reset = True
        if row is None:
            atype, adesc = agent_meta(path) if agent_id else (None, None)
            cur = db.execute(
                "INSERT INTO files(path, project, session_id, agent_id, agent_type, agent_desc)"
                " VALUES (?,?,?,?,?,?)", (path, project, session_id, agent_id, atype, adesc))
            file_id = cur.lastrowid
            offset, next_seq, pending = 0, 0, []
            meta = {}
        else:
            file_id = row["id"]
            if reset:
                delete_file_rows(db, file_id, keep_file=True)
                offset, next_seq, pending = 0, 0, []
                meta = {}
            else:
                db.execute("DELETE FROM chunks WHERE file_id=? AND open=1", (file_id,))
                offset, next_seq = row["offset"], row["next_seq"]
                pending = json.loads(row["pending"] or "[]")
                meta = {k: row[k] for k in META_COLUMNS if row[k] is not None}
                for k in JSON_LIST_COLUMNS:
                    meta[k] = json.loads(meta.get(k) or "[]")
        for k in JSON_LIST_COLUMNS:
            meta.setdefault(k, [])
        meta.setdefault("turns", 0)
        calls = {}
        chunker = Chunker(pending)
        subagent = agent_id is not None
        f.seek(offset)
        since_advise = 0
        while True:
            line = f.readline()
            if not line or not line.endswith(b"\n"):
                break
            offset += len(line)
            since_advise += len(line)
            if since_advise >= FADVISE_EVERY:
                _drop_cache(fd)
                since_advise = 0
            qt = _quick_type(line)
            if qt is not None:
                if qt not in _WANT_TYPES or (qt == b"system" and b'"compact_boundary"' not in line):
                    continue
            elif not any(p in line for p in _PROBES):
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if not isinstance(r, dict):
                continue
            note_record(r, meta, calls)
            for p in parse_record(r, subagent, meta):
                chunker.add(*p)
        crc = tail_crc(f, offset)
        _drop_cache(fd)
    written = 0
    for pieces in chunker.done:
        uuid, ts, text, h = chunk_row(pieces)
        db.execute("INSERT INTO chunks(file_id, seq, open, uuid, ts, text, hash) VALUES (?,?,0,?,?,?,?)",
                   (file_id, next_seq, uuid, ts, text, h))
        next_seq += 1
        written += 1
    if chunker.cur:
        uuid, ts, text, h = chunk_row(chunker.cur)
        db.execute("INSERT INTO chunks(file_id, seq, open, uuid, ts, text, hash) VALUES (?,?,1,?,?,?,?)",
                   (file_id, next_seq, uuid, ts, text, h))
        written += 1
    if calls:
        write_calls(db, file_id, calls)
    for k in JSON_LIST_COLUMNS:
        meta[k] = json.dumps(meta[k]) if meta[k] else None
    db.execute(
        "UPDATE files SET size=?, inode=?, mtime=?, offset=?, tail_crc=?, next_seq=?, pending=?, missing=0, "
        + ", ".join(f"{k}=?" for k in META_COLUMNS) + " WHERE id=?",
        (st.st_size, st.st_ino, st.st_mtime, offset, crc, next_seq, json.dumps(chunker.cur),
         *(meta.get(k) for k in META_COLUMNS), file_id))
    return written


def write_calls(db, file_id, calls):
    """Upsert the calls read from one file, then rebuild its usage_daily rows."""
    for rid, c in calls.items():
        # A request can straddle two reads of a growing file: add the tool
        # counts already stored for it.
        old = db.execute("SELECT tools FROM calls WHERE file_id=? AND request_id=?", (file_id, rid)).fetchone()
        tools = c["tools"]
        for name, k in json.loads(old[0] or "{}").items() if old else ():
            tools[name] = tools.get(name, 0) + k
        db.execute(
            "INSERT INTO calls(file_id, request_id, ts, model, account_uuid, input, output, cache_read,"
            " cache_write_5m, cache_write_1h, web_search, tools) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
            " ON CONFLICT(file_id, request_id) DO UPDATE SET ts=excluded.ts, model=excluded.model,"
            " account_uuid=excluded.account_uuid, input=excluded.input, output=excluded.output,"
            " cache_read=excluded.cache_read, cache_write_5m=excluded.cache_write_5m,"
            " cache_write_1h=excluded.cache_write_1h, web_search=excluded.web_search, tools=excluded.tools",
            (file_id, rid, c["ts"], c["model"], c["account_uuid"], c["input"], c["output"], c["cache_read"],
             c["cache_write_5m"], c["cache_write_1h"], c["web_search"], json.dumps(tools, sort_keys=True) if tools else None))
    rebuild_usage_daily(db, file_id)


# Models priced by prompt size (input + cache read + cache writes of a call):
# calls over the limit are summed under the model id plus the suffix, which
# lib/prices.mjs has a row for.
TIERS = (("claude-haiku-5-5", 100000, " (>100k)"),)


def usage_model_expr():
    whens = "".join(
        f" WHEN model LIKE '{p}%' AND input + cache_read + cache_write_5m + cache_write_1h > {n} THEN '{suffix}'"
        for p, n, suffix in TIERS)
    return f"coalesce(model, '') || CASE{whens} ELSE '' END"


def rebuild_usage_daily(db, file_id):
    db.execute("DELETE FROM usage_daily WHERE file_id=?", (file_id,))
    db.execute(
        "INSERT INTO usage_daily SELECT coalesce(date(ts, 'localtime'), substr(ts, 1, 10)), file_id,"
        f" {usage_model_expr()}, coalesce(account_uuid, ''), count(*), sum(input), sum(output), sum(cache_read),"
        " sum(cache_write_5m), sum(cache_write_1h), min(ts), max(ts)"
        " FROM calls WHERE file_id=? GROUP BY 1, 3, 4", (file_id,))


def split_usage_tiers(db):
    """One-off: files indexed before TIERS existed get their usage_daily rows split from their calls."""
    if meta_get(db, "usage_tiers") == "1":
        return
    likes = " OR ".join(f"model LIKE '{p}%'" for p, _n, _s in TIERS)
    for (fid,) in db.execute(f"SELECT DISTINCT file_id FROM calls WHERE {likes}").fetchall():
        rebuild_usage_daily(db, fid)
    meta_set(db, "usage_tiers", 1)


def walk_transcripts(pats):
    for project in sorted(os.listdir(PROJECTS)):
        pdir = os.path.join(PROJECTS, project)
        if not os.path.isdir(pdir) or excluded(project, pats):
            continue
        for dirpath, _dirs, names in os.walk(pdir):
            for n in names:
                if n.endswith(".jsonl"):
                    p = os.path.join(dirpath, n)
                    c = classify(p)
                    if c:
                        yield p, c


def cmd_update(args):
    os.umask(0o077)
    os.makedirs(DATA_DIR, mode=0o700, exist_ok=True)
    lock = open(os.path.join(DATA_DIR, "update.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 0  # another update is running
    t0 = time.time()
    db = connect()
    pats = load_excludes()
    # Projects excluded after they were indexed leave the index now.
    for row in db.execute("SELECT id, project FROM files").fetchall():
        if excluded(row["project"], pats):
            delete_file_rows(db, row["id"])
    full = args.reindex or meta_get(db, "parser_version") != str(PARSER_VERSION)
    # Set from the start of a full re-read until a pass completes, also across
    # an interrupted run: while set, most chunks are missing, and embed.py must
    # not delete their vectors as orphans.
    rereading = full or meta_get(db, "reindex_in_progress") is not None
    if full:
        meta_set(db, "reindex_in_progress", dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"))
        # Rows of transcripts already gone from disk stay: they cannot be read
        # again, and search keeps covering them.
        on_disk = "SELECT id FROM files WHERE missing=0"
        for table in ("usage_daily", "calls", "chunks"):
            db.execute(f"DELETE FROM {table} WHERE file_id IN ({on_disk})")
        db.execute("DELETE FROM files WHERE missing=0")
        meta_set(db, "parser_version", PARSER_VERSION)
    meta_set(db, "schema_version", SCHEMA_VERSION)
    split_usage_tiers(db)
    db.commit()
    seen = set()
    changed = chunks = 0
    for path, (project, session_id, agent_id) in walk_transcripts(pats):
        seen.add(path)
        try:
            st = os.stat(path)
            n = index_file(db, path, project, session_id, agent_id, st)
        except OSError as e:
            if args.verbose:
                print(f"skip {path}: {e}", file=sys.stderr)
            db.rollback()
            continue
        if db.in_transaction:
            db.commit()
            changed += 1
            chunks += n
            if args.verbose:
                print(f"{n:6d} {path}", file=sys.stderr)
    known = db.execute("SELECT id, path FROM files WHERE missing=0").fetchall()
    gone = [r["id"] for r in known if r["path"] not in seen]
    db.executemany("UPDATE files SET missing=1 WHERE id=?", [(i,) for i in gone])
    meta_set(db, "last_update", dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"))
    db.execute("DELETE FROM meta WHERE key='reindex_in_progress'")
    db.commit()
    if changed > 2000:
        db.execute("INSERT INTO chunks_fts(chunks_fts) VALUES ('optimize')")
        db.commit()
    if rereading:
        db.execute("VACUUM")  # a full re-read leaves the old rows' pages free
    db.close()
    if args.verbose or changed:
        print(f"muxboard history: {changed} files updated, {chunks} chunks written, "
              f"{len(gone)} files gone from disk, {time.time() - t0:.0f}s")
    return 0


def cmd_stats(_args):
    db = connect(readonly=True)
    q = lambda sql: db.execute(sql).fetchone()[0]
    print(f"index        {DB_PATH} ({os.path.getsize(DB_PATH) / 1e6:.0f} MB)")
    print(f"last update  {meta_get(db, 'last_update', 'never')}")
    print(f"sessions     {q('SELECT count(DISTINCT session_id) FROM files')}")
    print(f"files        {q('SELECT count(*) FROM files WHERE agent_id IS NULL')} main, "
          f"{q('SELECT count(*) FROM files WHERE agent_id IS NOT NULL')} subagent, "
          f"{q('SELECT count(*) FROM files WHERE missing=1')} gone from disk")
    print(f"chunks       {q('SELECT count(*) FROM chunks')} "
          f"({q('SELECT count(*) FROM chunks c JOIN files f ON f.id=c.file_id WHERE f.agent_id IS NULL')} main), "
          f"{q('SELECT coalesce(sum(length(text)),0) FROM chunks') / 1e6:.0f}M characters")
    print(f"time span    {q('SELECT min(ts) FROM chunks')} .. {q('SELECT max(ts) FROM chunks')}")
    try:
        n = db.execute("SELECT count(*) FROM chunks c JOIN embeddings e ON e.hash=c.hash"
                       " AND e.model=? AND e.dim=?", (EMBED_MODEL, EMBED_DIM)).fetchone()[0]
        print(f"embeddings   {n} chunks ({EMBED_MODEL}, {EMBED_DIM}-d)")
    except sqlite3.OperationalError:
        pass
    try:
        n, lo, hi = db.execute("SELECT count(*), min(ts), max(ts) FROM calls").fetchone()
        accounts = q("SELECT count(DISTINCT account_uuid) FROM calls")
        print(f"calls        {n} API requests, {accounts} accounts, {lo} .. {hi}")
    except sqlite3.OperationalError:
        print("calls        none (schema 1 index; the next update re-reads every transcript)")
    since = meta_get(db, "reindex_in_progress")
    if since:
        print(f"re-read      started {since}, not finished; the next update continues it")
    return 0


def embed_todo(db, now=None):
    """(chunk_id, hash) of chunks without an embedding, main sessions before
    subagents and newest first within each, one per distinct text. A session's open last chunk is rewritten whenever the session
    grows, so it waits until its file has been quiet for OPEN_EMBED_AGE."""
    now = time.time() if now is None else now
    rows = db.execute(
        "SELECT c.id, c.hash FROM chunks c JOIN files f ON f.id = c.file_id"
        " LEFT JOIN embeddings e ON e.hash = c.hash AND e.model = ? AND e.dim = ?"
        " WHERE e.hash IS NULL AND (c.open = 0 OR f.mtime < ?) ORDER BY f.agent_id IS NOT NULL, c.ts DESC, c.id DESC",
        (EMBED_MODEL, EMBED_DIM, now - OPEN_EMBED_AGE))
    seen, out = set(), []
    for cid, h in rows:
        if h not in seen:
            seen.add(h)
            out.append((cid, h))
    return out


def embed_title(row):
    """Title for the model's document prompt: the subagent's task, or the
    session's custom title (unless it is a Muxboard host:repo name), else its
    AI title, else 'none'."""
    if row["agent_id"]:
        t = row["agent_desc"]
    else:
        t = row["custom_title"]
        if t and MUXBOARD_TITLE.fullmatch(t):
            t = None
        t = t or row["ai_title"]
    return " ".join((t or "").split()) or "none"

# ---------------------------------------------------------------- search


_roots = None


def project_roots():
    """Prefixes short_project() strips: the `roots` in Muxboard's config.json,
    outermost first, so a project in a nested root keeps the nested folder's
    name. Read once per process."""
    global _roots
    if _roots is None:
        try:
            with open(os.path.join(CONFIG_DIR, "config.json")) as f:
                roots = json.load(f).get("roots") or []
        except (OSError, ValueError, AttributeError):
            roots = []
        paths = {os.path.normpath(os.path.expanduser(r)) for r in roots if isinstance(r, str)}
        _roots = sorted((p + "/" for p in paths if p != HOME), key=len)
    return _roots


def short_project(cwd, project):
    """A cwd without its worktree suffix, relative to a configured root or
    shown under ~; the encoded directory name when the cwd is unknown."""
    if cwd:
        s = re.sub(r"/\.claude/worktrees/.*", "", cwd)
        for pre in (*project_roots(), HOME + "/"):
            if s.startswith(pre):
                rest = s[len(pre):]
                return ("~/" + rest if pre == HOME + "/" else rest) or s
        return s
    return project


def display_title(row):
    if row["agent_id"]:
        return f"subagent {row['agent_type'] or '?'}: {row['agent_desc'] or row['first_prompt'] or ''}".strip()
    custom = row["custom_title"]
    if custom and MUXBOARD_TITLE.fullmatch(custom):
        custom = None
    return row["ai_title"] or custom or (row["first_prompt"] or "")[:80]


def doc_id(row):
    return row["agent_id"] or row["session_id"]


def parse_date(s, end=False):
    m = re.fullmatch(r"(\d+)([dwm])", s)
    if m:
        days = int(m.group(1)) * {"d": 1, "w": 7, "m": 30}[m.group(2)]
        d = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)
        return d.strftime("%Y-%m-%dT%H:%M:%S")
    try:
        d = dt.date.fromisoformat(s)
    except ValueError:
        sys.exit(f"bad date {s!r}: use YYYY-MM-DD or a span like 30d, 2w, 3m")
    if end:
        d += dt.timedelta(days=1)
    return d.isoformat()


def fts_query(q, op="AND"):
    if re.search(r'["*^]|\b(?:AND|OR|NOT|NEAR)\b', q):
        return q  # already FTS5 syntax
    terms = [t for t in q.split() if re.search(r"\w", t)]
    return f" {op} ".join('"' + t.replace('"', '""') + '"' for t in terms)


def filter_sql(project=None, since=None, until=None, main_only=False, cwds=None):
    """WHERE fragment (each part led by ' AND ', over chunks c and files f) and its params.
    cwds: exact working directories (an empty list matches nothing)."""
    filters, params = [], []
    if project:
        filters.append("(f.project LIKE ? OR f.cwd LIKE ?)")
        params += [f"%{project}%"] * 2
    if cwds is not None:
        filters.append(f"f.cwd IN ({','.join('?' * len(cwds))})")
        params += list(cwds)
    if since:
        filters.append("c.ts >= ?")
        params.append(parse_date(since))
    if until:
        filters.append("c.ts < ?")
        params.append(parse_date(until, end=True))
    if main_only:
        filters.append("f.agent_id IS NULL")
    return "".join(" AND " + x for x in filters), params


class VecUnavailable(Exception):
    pass


def has_embeddings(db):
    try:
        return db.execute("SELECT 1 FROM embeddings WHERE model=? AND dim=? LIMIT 1",
                          (EMBED_MODEL, EMBED_DIM)).fetchone() is not None
    except sqlite3.OperationalError:
        return False


def vector_rank(query, where, params, k):
    """[(chunk_id, cosine)] of the k chunks nearest the query, from embed.py."""
    exe = os.path.join(os.path.dirname(os.path.realpath(__file__)), "embed.py")
    if not shutil.which("uv"):
        raise VecUnavailable("uv not found")
    env = dict(os.environ)
    env.setdefault("HF_HUB_OFFLINE", "1")  # a query never downloads; the embed run fetches the model
    try:
        p = subprocess.run(["uv", "run", "--quiet", "--script", exe, "rank"],
                           input=json.dumps({"query": query, "where": where, "params": params, "k": k}),
                           capture_output=True, text=True, timeout=300, env=env)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise VecUnavailable(str(e))
    if p.returncode:
        lines = [x for x in p.stderr.splitlines() if x.strip()]
        raise VecUnavailable(lines[-1] if lines else f"embed.py exited {p.returncode}")
    return [tuple(x) for x in json.loads(p.stdout)["hits"]]


def rrf(*rankings):
    """Reciprocal rank fusion of ranked chunk-id lists: [(chunk_id, score)], best first."""
    score = {}
    for ranking in rankings:
        for rank, cid in enumerate(ranking, 1):
            score[cid] = score.get(cid, 0.0) + 1.0 / (RRF_K + rank)
    return sorted(score.items(), key=lambda kv: -kv[1])


def fts_candidates(db, query, where, params, n):
    """Chunk ids by bm25: chunks with all the terms first, then chunks with any."""
    sql = ("SELECT c.id FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid"
           f" JOIN files f ON f.id = c.file_id WHERE chunks_fts MATCH ?{where}"
           " ORDER BY bm25(chunks_fts) LIMIT ?")
    out, seen = [], set()
    for fq in dict.fromkeys(fts_query(query, op) for op in ("AND", "OR")):
        if not fq or len(out) >= n:
            break
        try:
            rows = db.execute(sql, [fq, *params, n]).fetchall()
        except sqlite3.OperationalError as e:
            sys.exit(f"bad query {fq!r}: {e}")
        for (cid,) in rows:
            if cid not in seen:
                seen.add(cid)
                out.append(cid)
    return out[:n]


def make_hit(r, score, snippet):
    return {
        "ref": f"{doc_id(r)}:{r['seq']}",
        "date": (r["ts"] or "")[:10],
        "ts": r["ts"],
        "project": short_project(r["cwd"], r["project"]),
        "title": display_title(r),
        "session_id": r["session_id"],
        "agent_id": r["agent_id"],
        "agent_type": r["agent_type"],
        "score": score,
        "snippet": " ".join(snippet.split()),
        "path": r["path"],
    }


def ranked_hits(db, query, ranked, limit, per_session):
    """Hits for [(chunk_id, score)], best first, at most per_session per session."""
    ids = [cid for cid, _ in ranked]
    rows = {}
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        for r in db.execute("SELECT c.id AS chunk_id, c.seq, c.ts, c.text, f.* FROM chunks c"
                            f" JOIN files f ON f.id = c.file_id WHERE c.id IN ({','.join('?' * len(part))})",
                            part):
            rows[r["chunk_id"]] = r
    fq = fts_query(query, "OR")
    taken, hits = {}, []
    for cid, score in ranked:
        r = rows.get(cid)
        if r is None or taken.get(r["session_id"], 0) >= per_session:
            continue
        taken[r["session_id"]] = taken.get(r["session_id"], 0) + 1
        snip = None
        if fq:
            try:
                snip = db.execute("SELECT snippet(chunks_fts, 0, '«', '»', '…', 40) FROM chunks_fts"
                                  " WHERE chunks_fts MATCH ? AND rowid = ?", (fq, cid)).fetchone()
            except sqlite3.OperationalError:
                pass
        text = snip[0] if snip else r["text"][:300] + ("…" if len(r["text"]) > 300 else "")
        hits.append(make_hit(r, round(score, 4), text))
        if len(hits) >= limit:
            break
    return hits


def search(db, query, project=None, since=None, until=None, main_only=False, limit=10, per_session=3,
           mode="fts", rank_vec=vector_rank, cwds=None):
    """(hits, note). mode: fts (bm25), vec (cosine to the query embedding), or
    hybrid (both, merged by reciprocal rank fusion). vec and hybrid raise
    VecUnavailable when the query cannot be embedded."""
    where, params = filter_sql(project, since, until, main_only, cwds)
    if mode == "fts":
        return fts_search(db, query, where, params, limit, per_session)
    vec = rank_vec(query, where, params, CANDIDATES)
    if mode == "vec":
        ranked = vec
    else:
        ranked = rrf(fts_candidates(db, query, where, params, CANDIDATES), [cid for cid, _ in vec])
    return ranked_hits(db, query, ranked, limit, per_session), None


def fts_search(db, query, where, params, limit, per_session):
    sql = f"""
      WITH hits AS (
        SELECT c.id AS chunk_id, c.seq, c.ts, f.id AS fid, f.session_id, bm25(chunks_fts) AS score
        FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid JOIN files f ON f.id = c.file_id
        WHERE chunks_fts MATCH ?{where}),
      ranked AS (
        SELECT *, row_number() OVER (PARTITION BY session_id ORDER BY score) AS rn FROM hits)
      SELECT r.chunk_id, r.seq, r.ts, r.score, f.* FROM ranked r JOIN files f ON f.id = r.fid
      WHERE r.rn <= ? ORDER BY r.score LIMIT ?"""
    note = None
    fq = fts_query(query, "AND")
    if not fq:
        return [], None
    try:
        rows = db.execute(sql, [fq, *params, per_session, limit]).fetchall()
        any_fq = fts_query(query, "OR")
        if not rows and any_fq != fq:
            fq = any_fq
            rows = db.execute(sql, [fq, *params, per_session, limit]).fetchall()
            note = "no chunk has all the terms; showing chunks with any of them"
    except sqlite3.OperationalError as e:
        sys.exit(f"bad query {fq!r}: {e}")
    hits = []
    for r in rows:
        snip = db.execute(
            "SELECT snippet(chunks_fts, 0, '«', '»', '…', 40) FROM chunks_fts"
            " WHERE chunks_fts MATCH ? AND rowid = ?", (fq, r["chunk_id"])).fetchone()[0]
        hits.append(make_hit(r, round(-r["score"], 3), snip))
    return hits, note


def resolve_ref(db, ref):
    m = re.fullmatch(r"([0-9A-Za-z-]+?)(?::(\d+))?", ref.strip())
    if not m:
        sys.exit(f"bad ref {ref!r}: use SESSION[:CHUNK] or AGENT_ID[:CHUNK]")
    key, seq = m.group(1), m.group(2)
    if len(key) < 6:
        sys.exit("give at least 6 characters of the session or agent id")
    rows = db.execute("SELECT * FROM files WHERE agent_id IS NULL AND session_id LIKE ?", (key + "%",)).fetchall()
    if not rows:
        rows = db.execute("SELECT * FROM files WHERE agent_id LIKE ?", (key + "%",)).fetchall()
    if not rows:
        sys.exit(f"no indexed session or subagent matches {key!r}")
    if len(rows) > 1:
        ids = ", ".join(doc_id(r) for r in rows[:5])
        sys.exit(f"{key!r} matches several: {ids}")
    return rows[0], (int(seq) if seq is not None else None)


def cmd_show(args):
    db = connect(readonly=True)
    f, seq = resolve_ref(db, args.show)
    total = db.execute("SELECT count(*) FROM chunks WHERE file_id=?", (f["id"],)).fetchone()[0]
    n = args.context
    lo, hi = (0, 2 * n) if seq is None else (max(0, seq - n), seq + n)
    chunks = db.execute("SELECT seq, ts, text FROM chunks WHERE file_id=? AND seq BETWEEN ? AND ? ORDER BY seq",
                        (f["id"], lo, hi)).fetchall()
    print(f"# {display_title(f)}")
    print(f"project  {short_project(f['cwd'], f['project'])}" + (f"  (cwd {f['cwd']})" if f["cwd"] else ""))
    if f["agent_id"]:
        print(f"subagent {f['agent_id']} of session {f['session_id']}")
    else:
        print(f"session  {f['session_id']}")
    print(f"file     {f['path']}" + ("  (deleted from disk)" if f["missing"] else ""))
    cd = f"cd {f['cwd']} && " if f["cwd"] else ""
    print(f"resume   {cd}claude --resume {f['session_id']}")
    print(f"chunks   {lo}-{min(hi, total - 1)} of {total}")
    for c in chunks:
        mark = "  <<< hit" if c["seq"] == seq else ""
        print(f"\n--- chunk {c['seq']} · {(c['ts'] or '')[:16].replace('T', ' ')}{mark}")
        print(c["text"])
    return 0


def print_hits(hits, note):
    if note:
        print(f"({note})")
    if not hits:
        print("no matches")
        return
    for i, h in enumerate(hits, 1):
        sub = f"  [subagent of {h['session_id'][:8]}]" if h["agent_id"] else ""
        print(f"{i:2d}. {h['date']}  {h['project']}  {h['title'][:90]}")
        print(f"    ref {h['ref']}{sub}")
        print(f"    {h['snippet'][:260]}")


def search_main(argv):
    ap = argparse.ArgumentParser(
        prog="muxboard search",
        description="Search the indexed Claude Code transcripts, or show a session around a hit.")
    ap.add_argument("query", nargs="*", help="words to find (all of them; FTS5 syntax also works)")
    ap.add_argument("--show", metavar="REF", help="print SESSION[:CHUNK] or AGENT_ID[:CHUNK] around that chunk")
    ap.add_argument("--context", type=int, default=2, metavar="N", help="chunks before and after (--show)")
    ap.add_argument("--project", metavar="SUBSTR", help="only projects whose directory or cwd contains this")
    ap.add_argument("--since", metavar="DATE", help="YYYY-MM-DD, or a span back from now: 30d, 2w, 3m")
    ap.add_argument("--until", metavar="DATE", help="YYYY-MM-DD (inclusive)")
    ap.add_argument("--main-only", action="store_true", help="leave out subagent transcripts")
    ap.add_argument("--limit", type=int, default=10)
    ap.add_argument("--mode", choices=["hybrid", "fts", "vec"],
                    help="ranking: hybrid (keyword and meaning, merged; the default once embeddings exist),"
                         " fts (bm25 keyword only; instant), vec (meaning only)")
    ap.add_argument("--json", action="store_true", help="print hits as JSON")
    args = ap.parse_args(argv)
    if args.show:
        return cmd_show(args)
    if not args.query:
        ap.error("give a query or --show REF")
    db = connect(readonly=True)
    mode = args.mode or ("hybrid" if has_embeddings(db) else "fts")
    if mode != "fts" and not has_embeddings(db):
        print("muxboard search: no embeddings yet (run `muxboard history embed`); using fts", file=sys.stderr)
        mode = "fts"
    query = " ".join(args.query)
    filters = (args.project, args.since, args.until, args.main_only, args.limit)
    try:
        hits, note = search(db, query, *filters, mode=mode)
    except VecUnavailable as e:
        print(f"muxboard search: semantic ranking unavailable ({e}); using fts", file=sys.stderr)
        mode = "fts"
        hits, note = search(db, query, *filters, mode=mode)
    if args.json:
        print(json.dumps({"mode": mode, "note": note, "hits": hits}, ensure_ascii=False, indent=1))
    else:
        print_hits(hits, note)
    return 0


def index_main(argv):
    ap = argparse.ArgumentParser(prog="muxboard history", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    u = sub.add_parser("update", help="index new transcript lines (exits quietly if another update runs)")
    u.add_argument("--reindex", action="store_true", help="drop the index contents and read every file again")
    u.add_argument("-v", "--verbose", action="store_true")
    sub.add_parser("stats", help="what the index holds")
    args = ap.parse_args(argv)
    return cmd_update(args) if args.cmd == "update" else cmd_stats(args)


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:2] == ["search"]:
        sys.exit(search_main(sys.argv[2:]))
    sys.exit(index_main(sys.argv[1:]))
