#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = "==3.12.*"
# dependencies = [
#   "torch>=2.14",
#   "sentence-transformers>=6.1,<7",
#   "transformers>=5.18,<6",
#   "numpy>=2",
#   # The model's processor loads its image and video processors even for
#   # text-only use; they need torchvision and Pillow.
#   "torchvision",
# ]
#
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
#
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
# torchvision = { index = "pytorch-cpu" }
# ///
"""Semantic side of the session history index: embeds chunks with google/embeddinggemma-2.

    embed.py embed [--limit N]   embed chunks that have no vector yet (incremental)
    embed.py bench N             embed N indexed chunks without writing; print speed and memory
    embed.py rank                JSON on stdin {query, where, params, k}; prints the k
                                 chunks nearest the query (used by `muxboard search`)

`muxboard history embed|bench` runs this file with `uv run --script`.

Vectors go to the `embeddings` table of the index.py database (keyed by chunk
hash). `embed` holds embed.lock, so two runs never overlap; it commits every
COMMIT_EVERY batches, so a killed run resumes where it stopped, and waits while
MemAvailable is under MIN_AVAILABLE_GB. Run it under a memory cap: the
contrib/systemd unit, or

    systemd-run --user --scope -p MemoryMax=6G muxboard history embed
"""
import argparse
import fcntl
import json
import os
import resource
import sys
import time

os.environ.setdefault("RAYON_NUM_THREADS", "6")  # tokenizers
os.environ.setdefault("TOKENIZERS_PARALLELISM", "true")

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import index as ti  # noqa: E402

THREADS = 6
MAX_SEQ = 512
BATCH = 16
WINDOW = BATCH * 32       # chunks read and length-sorted together, to cut padding
COMMIT_EVERY = 20         # batches
PROGRESS_EVERY = 2000     # chunks
MIN_AVAILABLE_GB = 4.0
QUERY_PROMPT = "task: search result | query: "


def log(msg):
    print(f"{time.strftime('%H:%M:%S')} {msg}", flush=True)


def mem_available_gb():
    with open("/proc/meminfo") as f:
        for line in f:
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) / (1 << 20)
    return float("inf")


def wait_for_memory():
    avail = mem_available_gb()
    if avail >= MIN_AVAILABLE_GB:
        return
    log(f"waiting: MemAvailable {avail:.1f} GB is under {MIN_AVAILABLE_GB:.0f} GB")
    t0 = time.time()
    while mem_available_gb() < MIN_AVAILABLE_GB:
        time.sleep(15)
    log(f"resuming after {time.time() - t0:.0f}s")


def peak_rss_mb():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def load_model():
    import torch
    import transformers
    from sentence_transformers import SentenceTransformer
    transformers.utils.logging.disable_progress_bar()  # keeps the run log to progress lines
    torch.set_num_threads(THREADS)
    # Text-only (vision and audio encoders left out) and float32: the model
    # card warns float16 gives NaN or degraded vectors.
    model = SentenceTransformer(ti.EMBED_MODEL, device="cpu",
                                model_kwargs={"dtype": torch.float32},
                                config_kwargs={"vision_config": None, "audio_config": None})
    model.max_seq_length = MAX_SEQ
    return model


def encode(model, texts, batch=BATCH):
    import numpy as np
    v = model.encode(texts, batch_size=batch, convert_to_numpy=True, show_progress_bar=False)
    v = np.ascontiguousarray(v[:, :ti.EMBED_DIM], dtype=np.float32)
    v /= np.linalg.norm(v, axis=1, keepdims=True)
    return v


def doc_texts(db, ids):
    rows = db.execute(
        "SELECT c.id, c.hash, c.text, f.agent_id, f.agent_desc, f.custom_title, f.ai_title"
        f" FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id IN ({','.join('?' * len(ids))})", ids)
    return [(r["hash"], f"title: {ti.embed_title(r)} | text: {r['text']}") for r in rows]


def batches(db, todo):
    """(hashes, texts) batches of BATCH, length-sorted within windows of WINDOW chunks."""
    for i in range(0, len(todo), WINDOW):
        docs = doc_texts(db, [cid for cid, _ in todo[i:i + WINDOW]])
        docs.sort(key=lambda d: len(d[1]))
        for j in range(0, len(docs), BATCH):
            part = docs[j:j + BATCH]
            yield [h for h, _ in part], [t for _, t in part]


def open_db():
    db = ti.connect()  # creates the embeddings table on an older index
    db.execute("PRAGMA busy_timeout=60000")
    return db


def delete_orphans(db):
    # A full `index.py update` (--reindex or a new PARSER_VERSION) empties the
    # chunks of files on disk and refills them file by file; deleting orphans meanwhile, or
    # after such a run was interrupted, would drop vectors it is about to reuse.
    lock = open(os.path.join(ti.DATA_DIR, "update.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log("index update running; orphan vectors left for the next run")
        return
    try:
        if ti.meta_get(db, "reindex_in_progress") is not None:
            log("index re-read not finished; orphan vectors left for the next run")
            return
        n = db.execute("DELETE FROM embeddings WHERE hash NOT IN (SELECT hash FROM chunks)"
                       " OR model != ? OR dim != ?", (ti.EMBED_MODEL, ti.EMBED_DIM)).rowcount
        db.commit()
        if n:
            log(f"deleted {n} vectors of chunks no longer in the index")
    finally:
        lock.close()


def fmt_secs(s):
    s = int(s)
    return f"{s // 3600}h{s % 3600 // 60:02d}m" if s >= 3600 else f"{s // 60}m{s % 60:02d}s"


def cmd_embed(args):
    os.umask(0o077)
    os.makedirs(ti.DATA_DIR, mode=0o700, exist_ok=True)
    lock = open(os.path.join(ti.DATA_DIR, "embed.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("muxboard history embed: another embed run is in progress", file=sys.stderr)
        return 0
    db = open_db()
    todo = ti.embed_todo(db)
    if args.limit:
        todo = todo[:args.limit]
    total = len(todo)
    if not total:
        delete_orphans(db)
        log("nothing to embed")
        return 0
    log(f"{total} chunks to embed; loading {ti.EMBED_MODEL}")
    wait_for_memory()
    t_load = time.time()
    model = load_model()
    log(f"model loaded in {time.time() - t_load:.0f}s; peak RSS {peak_rss_mb():.0f} MB")
    t0 = time.time()
    done = since_commit = 0
    next_report = PROGRESS_EVERY
    pending = []

    def flush():
        # Rows are buffered and written in one short transaction: a write
        # transaction left open across batches locks out `index.py update`.
        db.executemany("INSERT OR REPLACE INTO embeddings(hash, model, dim, vec) VALUES (?,?,?,?)", pending)
        db.commit()
        pending.clear()

    for hashes, texts in batches(db, todo):
        wait_for_memory()
        vecs = encode(model, texts)
        pending.extend((h, ti.EMBED_MODEL, ti.EMBED_DIM, v.tobytes()) for h, v in zip(hashes, vecs))
        done += len(hashes)
        since_commit += 1
        if since_commit >= COMMIT_EVERY:
            flush()
            since_commit = 0
        if done >= next_report:
            rate = done / (time.time() - t0)
            log(f"{done}/{total} chunks, {rate:.1f}/s, ETA {fmt_secs((total - done) / rate)},"
                f" peak RSS {peak_rss_mb():.0f} MB")
            next_report += PROGRESS_EVERY
    flush()
    delete_orphans(db)
    el = time.time() - t0
    log(f"done: {done} chunks in {fmt_secs(el)} ({done / el:.1f}/s), peak RSS {peak_rss_mb():.0f} MB")
    return 0


def cmd_bench(args):
    db = open_db()
    total = db.execute("SELECT count(DISTINCT hash) FROM chunks").fetchone()[0]
    ids = [r[0] for r in db.execute("SELECT id FROM chunks WHERE open = 0 ORDER BY random() LIMIT ?", (args.n,))]
    wait_for_memory()
    t_load = time.time()
    model = load_model()
    load = time.time() - t_load
    rss_loaded = peak_rss_mb()
    work = [texts for _, texts in batches(db, [(i, None) for i in ids])]
    n = sum(len(ts) for ts in work)
    chars = sum(len(t) for ts in work for t in ts)
    t0 = time.time()
    for ts in work:
        encode(model, ts)
    el = time.time() - t0
    rate = n / el
    print(f"model load       {load:.1f}s (peak RSS after load {rss_loaded:.0f} MB)")
    print(f"embedded         {n} chunks, {chars / n:.0f} chars mean, in {el:.1f}s: {rate:.2f} chunks/s")
    print(f"peak RSS         {peak_rss_mb():.0f} MB")
    print(f"projected        {total} distinct chunks in {fmt_secs(total / rate)}")
    return 0


def cmd_rank(_args):
    """Brute-force cosine over the stored vectors that pass the search filters."""
    import numpy as np
    req = json.load(sys.stdin)
    db = ti.connect(readonly=True)
    rows = db.execute(
        "SELECT c.id, e.vec FROM chunks c JOIN files f ON f.id = c.file_id"
        f" JOIN embeddings e ON e.hash = c.hash AND e.model = ? AND e.dim = ? WHERE 1{req['where']}",
        [ti.EMBED_MODEL, ti.EMBED_DIM, *req["params"]]).fetchall()
    if not rows:
        print(json.dumps({"hits": []}))
        return 0
    ids = np.fromiter((r[0] for r in rows), dtype=np.int64, count=len(rows))
    mat = np.frombuffer(b"".join(r[1] for r in rows), dtype=np.float32).reshape(len(rows), ti.EMBED_DIM)
    del rows
    # Every query loads the model (~2 GB); one at a time, and none while memory is short.
    lock = open(os.path.join(ti.DATA_DIR, "query.lock"), "w")
    fcntl.flock(lock, fcntl.LOCK_EX)
    if mem_available_gb() < MIN_AVAILABLE_GB:
        print(f"MemAvailable under {MIN_AVAILABLE_GB:.0f} GB", file=sys.stderr)
        return 1
    model = load_model()
    q = encode(model, [QUERY_PROMPT + req["query"]], batch=1)[0]
    sims = mat @ q
    k = min(int(req["k"]), len(sims))
    top = np.argpartition(-sims, k - 1)[:k]
    top = top[np.argsort(-sims[top])]
    print(json.dumps({"hits": [[int(ids[i]), round(float(sims[i]), 4)] for i in top]}))
    return 0


def main(argv):
    ap = argparse.ArgumentParser(prog="muxboard history", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("embed", help="embed chunks that have no vector yet")
    e.add_argument("--limit", type=int, help="embed at most N chunks (newest first)")
    b = sub.add_parser("bench", help="embed N random indexed chunks without writing")
    b.add_argument("n", type=int)
    sub.add_parser("rank", help="nearest chunks to a query (JSON in, JSON out)")
    args = ap.parse_args(argv)
    return {"embed": cmd_embed, "bench": cmd_bench, "rank": cmd_rank}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
