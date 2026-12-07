#!/usr/bin/env python3
"""Behaviour test for history/index.py: what gets indexed, redaction,
incremental reads, a slimmed rewrite, the exclude list, the embedding queue,
hybrid rank fusion and the `embed.py serve` helper (with a stand-in for the model), per-call usage and file
facts, the schema 1 migration, and embed.py's orphan guard.

    python3 history/test_index.py
"""
import contextlib
import gc
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
tmp = os.path.realpath(tempfile.mkdtemp(prefix="muxboard-history-test-"))
projects = os.path.join(tmp, "claude", "projects")
os.environ["CLAUDE_CONFIG_DIR"] = os.path.join(tmp, "claude")
os.environ["XDG_DATA_HOME"] = os.path.join(tmp, "data")
os.environ["XDG_CONFIG_HOME"] = os.path.join(tmp, "config")
os.environ.pop("MUXBOARD_HISTORY_DIR", None)
os.environ["TZ"] = "UTC"  # usage_daily days are local dates
time.tzset()

sys.path.insert(0, HERE)
import index as ti  # noqa: E402

def dumps(o):
    return json.dumps(o, separators=(",", ":"))  # the compact form Claude Code writes


SID = "11111111-2222-3333-4444-555555555555"
n = 0


def rec(kind, content, **extra):
    global n
    n += 1
    r = {"parentUuid": None, "isSidechain": False, "type": kind, "uuid": f"u{n}",
         "timestamp": f"2026-11-01T10:{n:02d}:00Z", "cwd": "/work/demo", "sessionId": SID,
         "message": {"role": kind, "content": content}}
    r.update(extra)
    return dumps(r)


noise = dumps({"type": "api-request", "sessionId": SID, "params": {"x": "y" * 5000}})
long_reply = " ".join(f"Sentence {i} about the zebrafish pipeline." for i in range(200))
lines = [
    noise,
    rec("user", "How do we rotate the walrus credentials?\n<system-reminder>secret plumbing</system-reminder>",
        origin={"kind": "human"}),
    rec("assistant", [{"type": "thinking", "thinking": "private musing about narwhals"},
                      {"type": "text", "text": "Use the broker wrapper. token=abcDEF1234567890ghijKLMN"},
                      {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls octopus"}}]),
    rec("user", [{"type": "tool_result", "tool_use_id": "t1", "content": "octopus-output"}]),
    rec("user", "Base directory for this skill: platypus", isMeta=True),
    rec("assistant", [{"type": "text", "text": long_reply}]),
    rec("user", "<task-notification><summary>badger done</summary></task-notification>",
        origin={"kind": "task-notification"}),
    dumps({"type": "ai-title", "aiTitle": "Walrus credential rotation", "sessionId": SID}),
]


def write(path, ls):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write("".join(x + "\n" for x in ls))


class Args:
    reindex = False
    verbose = False


def chunks():
    db = sqlite3.connect(ti.DB_PATH)
    return db.execute("SELECT f.agent_id, c.seq, c.text, c.hash FROM chunks c JOIN files f ON f.id=c.file_id"
                      " ORDER BY f.path, c.seq").fetchall()


main = os.path.join(projects, "-work-demo", SID + ".jsonl")
sub = os.path.join(projects, "-work-demo", SID, "subagents", "agent-abc123def.jsonl")
hidden = os.path.join(projects, "-work-hidden", SID + ".jsonl")
write(main, lines[:3])
write(sub, [rec("user", "Brief: survey the quokka module", isSidechain=True),
            rec("assistant", [{"type": "text", "text": "Quokka survey done."}], isSidechain=True)])
with open(sub[:-6] + ".meta.json", "w") as f:
    json.dump({"agentType": "Explore", "description": "Quokka survey"}, f)
write(hidden, [rec("user", "hidden mongoose topic")])
os.makedirs(os.path.dirname(ti.EXCLUDE_FILE))
with open(ti.EXCLUDE_FILE, "w") as f:
    f.write("# comment\n*hidden*\n")
with open(os.path.join(ti.CONFIG_DIR, "config.json"), "w") as f:
    json.dump({"roots": ["/work"]}, f)

try:
    ti.cmd_update(Args())
    # Append the rest (incremental read from the stored offset), with a partial last line.
    with open(main, "a") as f:
        f.write("".join(x + "\n" for x in lines[3:]) + lines[1][:20])
    ti.cmd_update(Args())
    first = chunks()
    text = "\n".join(c[2] for c in first)
    assert "walrus credentials" in text and "Owner: How do we rotate" in text
    assert "secret plumbing" not in text, "system reminder kept"
    assert "narwhals" not in text and "octopus" not in text and "platypus" not in text and "badger" not in text
    assert "abcDEF1234567890ghijKLMN" not in text and "token=[REDACTED]" in text
    assert "zebrafish" in text and "Brief: Brief: survey the quokka" in text
    assert "mongoose" not in text, "excluded project indexed"
    main_chunks = [c for c in first if c[0] is None]
    assert len(main_chunks) >= 3, "long reply not split"
    assert all(len(c[2]) <= ti.MAX + 200 for c in main_chunks)

    # One update over the whole file gives the same chunks as two partial reads.
    ti.cmd_update(type("A", (), {"reindex": True, "verbose": False}))
    assert chunks() == first, "incremental and full reads differ"

    # A slimmed rewrite (new inode, smaller, api-request lines gone) keeps chunk text and hashes.
    write(main + ".new", lines[1:])
    os.replace(main + ".new", main)
    ti.cmd_update(Args())
    assert chunks() == first, "rewritten file changed or duplicated chunks"

    db = ti.connect(readonly=True)
    hits, _ = ti.search(db, "walrus rotate")
    assert hits and hits[0]["title"] == "Walrus credential rotation" and hits[0]["ref"] == SID + ":0"
    assert hits[0]["project"] == "demo", "configured root not stripped from the project"
    assert ti.DB_PATH == os.path.join(tmp, "data", "muxboard", "history", "index.db")
    assert os.stat(ti.DATA_DIR).st_mode & 0o777 == 0o700 and os.stat(ti.DB_PATH).st_mode & 0o777 == 0o600
    hits, _ = ti.search(db, "quokka", main_only=True)
    assert not hits
    hits, _ = ti.search(db, "quokka")
    assert hits[0]["ref"].startswith("abc123def:") and "Explore" in hits[0]["title"]

    # Embedding queue: a session's open last chunk waits until its file has been quiet an hour.
    now = time.time()
    open_ids = {r[0] for r in db.execute("SELECT id FROM chunks WHERE open=1")}
    todo = [cid for cid, _ in ti.embed_todo(db, now)]
    assert open_ids and todo and not open_ids & set(todo)
    assert open_ids <= {cid for cid, _ in ti.embed_todo(db, now + 2 * ti.OPEN_EMBED_AGE)}
    db.execute("INSERT INTO embeddings VALUES (?,?,?,?)",
               (ti.embed_todo(db, now)[0][1], ti.EMBED_MODEL, ti.EMBED_DIM, b"\0" * 4 * ti.EMBED_DIM))
    assert len(ti.embed_todo(db, now)) == len(todo) - 1

    # Hybrid: reciprocal rank fusion of the keyword and vector rankings.
    assert [c for c, _ in ti.rrf([1, 2, 3], [3, 4])] == [3, 1, 2, 4]
    quokka = db.execute("SELECT c.id FROM chunks c JOIN files f ON f.id=c.file_id"
                        " WHERE f.agent_id IS NOT NULL").fetchone()[0]
    hits, _ = ti.search(db, "walrus rotate", mode="hybrid", rank_vec=lambda *a: [(quokka, 0.9)])
    assert [h["ref"].split(":")[0] for h in hits] == [SID, "abc123def"]

    db.rollback()  # the queue check above left a write open

    # Usage: one row per API request, from records that repeat its requestId.
    SID2 = "66666666-7777-8888-9999-000000000000"

    def call(rid, model, out, blocks, ts, ws=0, **extra):
        r = {"parentUuid": None, "isSidechain": False, "type": "assistant", "uuid": f"c-{rid}-{out}",
             "timestamp": ts, "cwd": "/work/usage", "sessionId": SID2, "requestId": rid, "gitBranch": "feat-y",
             "message": {"model": model, "id": "msg_" + rid, "role": "assistant", "content": blocks,
                         "usage": {"input_tokens": 3, "output_tokens": out, "cache_read_input_tokens": 100,
                                   "cache_creation_input_tokens": 50,
                                   "cache_creation": {"ephemeral_5m_input_tokens": 0,
                                                      "ephemeral_1h_input_tokens": 50},
                                   "server_tool_use": {"web_search_requests": ws}}}}
        r.update(extra)
        if rid.startswith("no-request-id"):
            del r["requestId"]
        return dumps(r)

    def tool(name):
        return [{"type": "tool_use", "id": "t", "name": name, "input": {}}]

    def owner(acct):
        return dumps({"type": "session-owner", "accountUuid": acct, "sessionId": SID2})

    pr = {"type": "pr-link", "sessionId": SID2, "prNumber": 7, "prUrl": "https://example.com/o/r/pull/7",
          "prRepository": "o/r"}
    ulines = [
        owner("acct-a"),
        rec("user", "Plan the heron migration", cwd="/work/usage", sessionId=SID2, gitBranch="feat-x"),
        call("r1", "model-one", 5, [{"type": "text", "text": "Heron plan follows."}], "2026-11-02T09:00:00Z"),
        call("r1", "model-one", 7, tool("Bash"), "2026-11-02T09:00:01Z"),
        call("r1", "model-one", 8, tool("Bash"), "2026-11-02T09:00:02Z"),
        # The second read starts here, in the middle of request r1.
        call("r1", "model-one", 9, tool("Read"), "2026-11-02T09:00:03Z"),
        owner("acct-b"),
        dumps(pr), dumps(pr), dumps(dict(pr, prNumber=8, prUrl="https://example.com/o/r/pull/8")),
        dumps({"type": "derived-from", "v": 1, "sessionId": SID2,
               "sessions": [{"type": "claude_code_session", "id": "old-session", "via": "clear"}]}),
        dumps({"parentUuid": None, "type": "system", "subtype": "compact_boundary",
               "timestamp": "2026-11-02T10:00:00Z", "compactMetadata": {"trigger": "auto", "preTokens": 150000}}),
        dumps({"parentUuid": None, "type": "system", "subtype": "turn_duration", "durationMs": 5}),
        call("r2", "model-two", 4, [{"type": "text", "text": "sidechain egret notes"}], "2026-11-02T10:01:00Z",
             isSidechain=True),
        call("r3", "<synthetic>", 0, [{"type": "text", "text": "API error"}], "2026-11-02T10:02:00Z"),
        call("no-request-id", "model-three", 6, tool("WebSearch"), "2026-11-03T08:00:00Z", ws=2),
        rec("user", "Second heron question", cwd="/work/usage", sessionId=SID2),
    ]
    umain = os.path.join(projects, "-work-usage", SID2 + ".jsonl")
    usub = os.path.join(projects, "-work-usage", SID2, "subagents", "agent-sub999.jsonl")
    write(umain, ulines[:5])
    write(usub, [call("s1", "model-two", 2, tool("Grep"), "2026-11-02T09:30:00Z", isSidechain=True)])
    ti.cmd_update(Args())
    with open(umain, "a") as f:
        f.write("".join(x + "\n" for x in ulines[5:]))
    ti.cmd_update(Args())

    db = sqlite3.connect(ti.DB_PATH)
    db.row_factory = sqlite3.Row
    fm = db.execute("SELECT * FROM files WHERE path=?", (umain,)).fetchone()
    assert (fm["account_uuid"], fm["git_branch"], fm["turns"], fm["model"]) == ("acct-b", "feat-y", 2, "model-three")
    assert json.loads(fm["prs"]) == [{"n": 7, "url": "https://example.com/o/r/pull/7", "repo": "o/r"},
                                     {"n": 8, "url": "https://example.com/o/r/pull/8", "repo": "o/r"}]
    assert json.loads(fm["derived_from"]) == [{"id": "old-session", "via": "clear"}]
    assert json.loads(fm["compactions"]) == [{"ts": "2026-11-02T10:00:00Z", "pre_tokens": 150000}]
    calls = {r["request_id"]: r for r in db.execute("SELECT * FROM calls WHERE file_id=?", (fm["id"],))}
    assert set(calls) == {"r1", "r2", "msg_no-request-id"}, "repeats not merged or synthetic counted"
    r1 = calls["r1"]
    assert (r1["output"], r1["input"], r1["cache_read"], r1["cache_write_5m"], r1["cache_write_1h"]) == (9, 3, 100, 0, 50)
    assert r1["account_uuid"] == "acct-a" and r1["ts"] == "2026-11-02T09:00:03Z"
    assert json.loads(r1["tools"]) == {"Bash": 2, "Read": 1}, "tool counts lost across two reads"
    assert calls["r2"]["account_uuid"] == "acct-b" and calls["msg_no-request-id"]["web_search"] == 2
    assert "egret" not in "\n".join(c[2] for c in chunks()), "sidechain text indexed in a main file"
    daily = [tuple(r) for r in db.execute("SELECT day, model, account_uuid, calls, output FROM usage_daily"
                                          " WHERE file_id=? ORDER BY day, model", (fm["id"],))]
    assert daily == [("2026-11-02", "model-one", "acct-a", 1, 9), ("2026-11-02", "model-two", "acct-b", 1, 4),
                     ("2026-11-03", "model-three", "acct-b", 1, 6)], daily
    fs = db.execute("SELECT * FROM files WHERE path=?", (usub,)).fetchone()
    assert fs["agent_id"] == "sub999" and fs["account_uuid"] is None and fs["turns"] == 0
    assert [tuple(r) for r in db.execute("SELECT request_id, account_uuid, tools FROM calls WHERE file_id=?",
                                         (fs["id"],))] == [("s1", None, '{"Grep": 1}')]

    def usage():
        return db.execute("SELECT f.path, c.request_id, c.ts, c.model, c.account_uuid, c.input, c.output,"
                          " c.cache_read, c.cache_write_5m, c.cache_write_1h, c.web_search, c.tools"
                          " FROM calls c JOIN files f ON f.id=c.file_id ORDER BY 1, 2").fetchall()
    before = usage()
    ti.cmd_update(type("A", (), {"reindex": True, "verbose": False}))
    assert usage() == before, "incremental and full reads give different calls"

    # Haiku 5.5 is priced by prompt size: calls over 100,000 tokens sum under their own model id,
    # for new reads and, once, for rows indexed before the split.
    fid = fm["id"]
    for rid, inp, cr in (("h1", 60000, 30000), ("h2", 70000, 40000), ("h3", 10, 5)):
        db.execute("INSERT INTO calls(file_id, request_id, ts, model, input, cache_read) VALUES (?,?,?,?,?,?)",
                   (fid, rid, "2026-11-04T09:00:00Z", "claude-haiku-5-5", inp, cr))
    def tiers():
        return [tuple(r) for r in db.execute("SELECT model, calls, input FROM usage_daily WHERE file_id=? AND day='2026-11-04'"
                                             " ORDER BY model", (fid,))]
    ti.rebuild_usage_daily(db, fid)
    want = [("claude-haiku-5-5", 2, 60010), ("claude-haiku-5-5 (>100k)", 1, 70000)]
    assert tiers() == want, tiers()
    db.execute("DELETE FROM usage_daily WHERE file_id=? AND day='2026-11-04'", (fid,))
    db.execute("INSERT INTO usage_daily VALUES ('2026-11-04', ?, 'claude-haiku-5-5', '', 3, 130010, 0, 75005, 0, 0, '', '')", (fid,))
    db.execute("DELETE FROM meta WHERE key='usage_tiers'")
    ti.split_usage_tiers(db)
    assert tiers() == want, tiers()
    db.execute("DELETE FROM calls WHERE request_id IN ('h1','h2','h3')")
    db.execute("DELETE FROM usage_daily WHERE file_id=? AND day='2026-11-04'", (fid,))
    db.commit()

    # Exact cwd filter for search.
    rdb = ti.connect(readonly=True)
    assert ti.search(rdb, "heron", cwds=["/work/usage"])[0]
    assert not ti.search(rdb, "heron", cwds=["/work/demo"])[0]
    assert not ti.search(rdb, "heron", cwds=[])[0]
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        ti.cmd_stats(None)
    assert "4 API requests, 2 accounts" in out.getvalue(), out.getvalue()

    # `embed.py serve`: JSON lines in and out with a stand-in model, similar
    # chunks from stored vectors, idle exit, exit when stdin closes and when the
    # parent process is gone.
    import numpy as np  # noqa: E402
    standin = os.path.join(tmp, "standin.py")
    with open(standin, "w") as f:
        f.write(
            "import re, sys, zlib\nimport numpy as np\nsys.path.insert(0, %r)\nimport embed, index as ti\n"
            "def vec(text):\n    v = np.zeros(ti.EMBED_DIM, dtype=np.float32)\n"
            "    for w in re.findall(r'\\w+', text.lower()):\n        v[zlib.crc32(w.encode()) %% ti.EMBED_DIM] += 1\n"
            "    return v / (np.linalg.norm(v) or 1)\n"
            "def encode(model, texts, batch=1):\n    return np.stack([vec(t) for t in texts])\n"
            "def run():\n    embed.MIN_AVAILABLE_GB = 0\n    embed.load_model = lambda: object()\n"
            "    embed.encode = encode\n    sys.exit(embed.main(['serve']))\n" % HERE)
    sys.path.insert(0, tmp)
    import standin  # noqa: E402
    for cid, h, text in db.execute("SELECT id, hash, text FROM chunks").fetchall():
        db.execute("INSERT OR REPLACE INTO embeddings VALUES (?,?,?,?)",
                   (h, ti.EMBED_MODEL, ti.EMBED_DIM, standin.vec(text).tobytes()))
    db.commit()
    serve_cmd = [sys.executable, "-c", "import sys; sys.path.insert(0, %r); import standin; standin.run()" % tmp]

    def spawn(**env):
        return subprocess.Popen(serve_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, env={**os.environ, **env})

    def ask(p, **req):
        p.stdin.write(json.dumps(req) + "\n")
        p.stdin.flush()
        return json.loads(p.stdout.readline())

    def gone(pid, wait=8):
        for _ in range(wait * 10):
            try:
                with open(f"/proc/{pid}/stat") as f:
                    if f.read().rsplit(")", 1)[1].split()[0] == "Z":
                        return True
            except (FileNotFoundError, ProcessLookupError):
                return True
            time.sleep(0.1)
        return False

    p = spawn()
    try:
        assert ask(p, id=1, op="ping") == {"id": 1, "pid": p.pid, "loaded": False}
        r = ask(p, id=2, op="search", query="quokka", mode="hybrid", limit=5)
        assert r["id"] == 2 and r["mode"] == "hybrid" and r["hits"][0]["ref"].startswith("abc123def:"), r
        assert ask(p, id=3, op="ping")["loaded"] is True
        assert ask(p, id=4, op="search", query="quokka", main_only=True, mode="hybrid")["hits"][0]["agent_id"] is None
        assert ask(p, id=5, op="search", query="quokka", cwds=[])["hits"] == []
        assert "error" in ask(p, id=6, op="search", query='"unterminated', mode="hybrid")
        assert "error" in ask(p, id=7, op="nope")
        sim = ask(p, id=8, op="similar", ref=SID + ":0", limit=5)
        assert sim["hits"] and all(h["session_id"] != SID for h in sim["hits"]), sim
        assert "error" in ask(p, id=9, op="similar", ref=SID + ":999")
        p.stdin.close()
        assert p.wait(timeout=8) == 0, "helper must exit when stdin closes"
    finally:
        p.kill()
    p = spawn(MUXBOARD_SEARCH_IDLE="1")
    try:
        ask(p, id=1, op="ping")
        assert gone(p.pid, 6), "helper must exit when idle"
    finally:
        p.kill()
    # The parent dies while the test still holds the helper's stdin open, so only the parent check can end it.
    fifo = os.path.join(tmp, "helper-stdin")
    os.mkfifo(fifo)
    hold = os.open(fifo, os.O_RDWR)
    try:
        os.write(hold, b'{"id":1,"op":"ping"}\n')
        mid = subprocess.run(
            [sys.executable, "-c",
             "import os, subprocess, sys\np = subprocess.Popen(sys.argv[2:], stdin=open(sys.argv[1], 'rb'), stdout=subprocess.PIPE)\n"
             "p.stdout.readline()\nprint(p.pid, flush=True)\nos._exit(0)", fifo, *serve_cmd],
            capture_output=True, text=True, env={**os.environ, "MUXBOARD_SEARCH_IDLE": "600"},
            timeout=30)
        pid = int(mid.stdout.split()[0])
        assert gone(pid), "helper must exit when its parent dies"
    finally:
        os.close(hold)
    db.execute("DELETE FROM embeddings")
    db.commit()

    # A schema 1 index after the parser bump: columns and tables added, every
    # file re-read, chunk text unchanged, vectors kept.
    snap = chunks()
    vec_hash = snap[0][3]
    db.execute("INSERT OR REPLACE INTO embeddings VALUES (?,?,?,?)",
               (vec_hash, ti.EMBED_MODEL, ti.EMBED_DIM, b"\1" * 4 * ti.EMBED_DIM))
    for name, _ in ti.FILES_V2_COLUMNS:
        db.execute(f"ALTER TABLE files DROP COLUMN {name}")
    db.execute("DROP TABLE calls")
    db.execute("DROP TABLE usage_daily")
    db.execute("UPDATE meta SET value='2' WHERE key='parser_version'")
    db.commit()
    ti.cmd_update(Args())
    assert chunks() == snap and usage() == before
    assert db.execute("SELECT count(*) FROM embeddings WHERE hash=?", (vec_hash,)).fetchone()[0] == 1

    # An interrupted full re-read leaves reindex_in_progress set until a pass completes.
    real_index_file = ti.index_file

    def failing(*a):
        raise KeyboardInterrupt
    ti.index_file = failing
    try:
        ti.cmd_update(type("A", (), {"reindex": True, "verbose": False}))
    except KeyboardInterrupt:
        pass
    ti.index_file = real_index_file
    gc.collect()  # closes the interrupted run's connection and update.lock
    assert ti.meta_get(db, "reindex_in_progress") is not None

    # embed.py keeps vectors whose chunks are missing while the flag is set.
    import embed
    edb = ti.connect()
    edb.execute("INSERT INTO embeddings VALUES ('orphan', ?, ?, ?)", (ti.EMBED_MODEL, ti.EMBED_DIM, b"\0" * 4))
    edb.commit()
    embed.delete_orphans(edb)
    assert edb.execute("SELECT count(*) FROM embeddings WHERE hash IN ('orphan', ?)", (vec_hash,)).fetchone()[0] == 2
    ti.cmd_update(Args())
    assert ti.meta_get(db, "reindex_in_progress") is None and chunks() == snap
    embed.delete_orphans(edb)
    assert "orphan" not in [r[0] for r in edb.execute("SELECT hash FROM embeddings")]
    assert edb.execute("SELECT count(*) FROM embeddings WHERE hash=?", (vec_hash,)).fetchone()[0] == 1

    # A transcript gone from disk keeps its chunks, calls and vector through a parser bump.
    gone = os.path.join(projects, "-work-usage", "77777777-0000-0000-0000-000000000000.jsonl")
    write(gone, [rec("user", "Ibis archive question", cwd="/work/usage"),
                 call("g1", "model-one", 3, [{"type": "text", "text": "Ibis archive answer."}],
                      "2026-11-04T08:00:00Z")])
    ti.cmd_update(Args())
    os.remove(gone)
    ti.cmd_update(Args())
    gid, ghash = db.execute("SELECT f.id, c.hash FROM files f JOIN chunks c ON c.file_id=f.id"
                            " WHERE f.path=? AND f.missing=1", (gone,)).fetchone()
    edb.execute("INSERT INTO embeddings VALUES (?,?,?,?)", (ghash, ti.EMBED_MODEL, ti.EMBED_DIM, b"\2" * 4))
    edb.commit()
    db.execute("UPDATE meta SET value='2' WHERE key='parser_version'")
    db.commit()
    ti.cmd_update(Args())
    embed.delete_orphans(edb)
    assert db.execute("SELECT count(*) FROM chunks WHERE file_id=? AND hash=?", (gid, ghash)).fetchone()[0] == 1
    assert [r[0] for r in db.execute("SELECT request_id FROM calls WHERE file_id=?", (gid,))] == ["g1"]
    assert db.execute("SELECT count(*) FROM usage_daily WHERE file_id=?", (gid,)).fetchone()[0] == 1
    assert edb.execute("SELECT count(*) FROM embeddings WHERE hash=?", (ghash,)).fetchone()[0] == 1
    print("ok")
finally:
    shutil.rmtree(tmp)
