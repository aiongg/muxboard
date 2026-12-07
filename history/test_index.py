#!/usr/bin/env python3
"""Behaviour test for history/index.py: what gets indexed, redaction,
incremental reads, a slimmed rewrite, the exclude list, the embedding queue
and hybrid rank fusion (with a stand-in for the model).

    python3 history/test_index.py
"""
import json
import os
import shutil
import sqlite3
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
    print("ok")
finally:
    shutil.rmtree(tmp)
