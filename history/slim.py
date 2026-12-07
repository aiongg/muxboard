#!/usr/bin/env python3
"""Shrink old Claude Code transcripts without losing the conversation.

Usage (as `muxboard history slim`):
  slim.py [--days 30] [--dry-run] [--verbose] [--limit N]
          [--backup-dir DIR] [FILE ...]

Per line of each *.jsonl transcript it:
  - drops records of type api-request, api-request-blob and api-request-shape;
  - removes the top-level "toolUseResult" key (a copy of the tool output that
    already sits in message.content);
  - replaces image blocks in message.content, including those inside a
    tool_result block, with a short text block.
Unparseable and unchanged lines are copied byte for byte.

Without FILE arguments it scans the transcripts folder (see index.py)
recursively for transcripts whose mtime is older than --days days, skipping
projects whose directory name matches a glob in the history exclude file. FILE
arguments replace discovery and ignore --days.

Before a file is replaced, the original is compressed with zstd to
<backup-dir>/<path relative to the transcripts folder>.zst (default
$XDG_DATA_HOME/muxboard/slim-backup), which nothing prunes. A file whose size
or mtime changed while it was processed (a live session appending) is skipped.
The file keeps its mode, atime and mtime. Each file is dropped from the page
cache after it is read or written, so a full run does not fill memory. Run full
passes under a memory cap: the contrib/systemd unit, or
`systemd-run --user --scope -p MemoryMax=4G muxboard history slim`.
--dry-run writes nothing. --limit N stops after N files have been scanned.
Exit status is 1 if any file errored.
"""
import argparse
import fnmatch
import json
import os
import shutil
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from index import EXCLUDE_FILE, PROJECTS, SLIM_BACKUP_DIR  # noqa: E402

DROP_TYPES = {"api-request", "api-request-blob", "api-request-shape"}
PLACEHOLDER = {"type": "text", "text": "[image removed by muxboard history slim]"}
# A line without any of these substrings cannot change, so it is not parsed.
MARKERS = (b'"api-request', b'"toolUseResult"', b'"image"')


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def strip_images(blocks):
    """Replace image blocks in place; return True if any changed."""
    changed = False
    for i, b in enumerate(blocks):
        if not isinstance(b, dict):
            continue
        if b.get("type") == "image":
            blocks[i] = dict(PLACEHOLDER)
            changed = True
        elif b.get("type") == "tool_result" and isinstance(b.get("content"), list):
            changed |= strip_images(b["content"])
    return changed


def slim_line(raw, stats):
    """Return the replacement bytes for one line (b'' to drop it)."""
    if not any(m in raw for m in MARKERS):
        return raw
    try:
        rec = json.loads(raw)
    except ValueError:
        return raw
    if not isinstance(rec, dict):
        return raw
    if rec.get("type") in DROP_TYPES:
        stats["api"] += len(raw)
        stats["dropped"] += 1
        return b""
    nl = b"\n" if raw.endswith(b"\n") else b""
    size = len(raw)
    changed = False
    if "toolUseResult" in rec:
        del rec["toolUseResult"]
        size_after = len(dumps(rec)) + len(nl)
        stats["tur"] += size - size_after
        size = size_after
        changed = True
    msg = rec.get("message")
    if isinstance(msg, dict) and isinstance(msg.get("content"), list):
        if strip_images(msg["content"]):
            out = dumps(rec) + nl
            stats["img"] += size - len(out)
            return out
    if not changed:
        return raw
    return dumps(rec) + nl


def new_stats():
    return {"api": 0, "tur": 0, "img": 0, "dropped": 0}


def backup_path(path, backup_dir):
    ap = os.path.realpath(path)
    if ap.startswith(PROJECTS + os.sep):
        rel = os.path.relpath(ap, PROJECTS)
    else:
        rel = ap.lstrip(os.sep)
    return os.path.join(backup_dir, rel + ".zst")


def mkdirs(path):
    missing = []
    while not os.path.isdir(path):
        missing.append(path)
        path = os.path.dirname(path)
    for p in reversed(missing):
        os.mkdir(p, 0o700)


def make_backup(path, backup_dir):
    dest = backup_path(path, backup_dir)
    mkdirs(os.path.dirname(dest))
    tmp = dest + ".tmp"
    try:
        subprocess.run(["zstd", "-q", "-f", "-T1", "-o", tmp, path], check=True)
        os.chmod(tmp, 0o600)
        os.replace(tmp, dest)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def drop_cache(f):
    try:
        os.posix_fadvise(f.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
    except (OSError, AttributeError):
        pass


def process(path, dry, backup_dir):
    """Return (status, before, after, stats); status is 'changed', 'same' or 'skipped'."""
    st = os.stat(path)
    stats = new_stats()
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".slim.tmp")
    out = None
    after = 0
    try:
        if not dry:
            out = open(tmp, "wb")
        with open(path, "rb") as f:
            for raw in f:
                new = slim_line(raw, stats)
                after += len(new)
                if out is not None:
                    out.write(new)
            drop_cache(f)
        if out is not None:
            out.flush()
            os.fsync(out.fileno())
            drop_cache(out)
            out.close()
            out = None
        if stats["api"] + stats["tur"] + stats["img"] == 0:
            return "same", st.st_size, st.st_size, stats
        if dry:
            return "changed", st.st_size, after, stats
        st2 = os.stat(path)
        if (st2.st_size, st2.st_mtime_ns) != (st.st_size, st.st_mtime_ns):
            return "skipped", st.st_size, st.st_size, stats
        make_backup(path, backup_dir)
        with open(path, "rb") as f:
            drop_cache(f)
        os.chmod(tmp, st.st_mode & 0o7777)
        os.utime(tmp, ns=(st.st_atime_ns, st.st_mtime_ns))
        st3 = os.stat(path)
        if (st3.st_size, st3.st_mtime_ns) != (st.st_size, st.st_mtime_ns):
            return "skipped", st.st_size, st.st_size, stats
        os.replace(tmp, path)
        return "changed", st.st_size, after, stats
    finally:
        if out is not None:
            out.close()
        if not dry and os.path.exists(tmp):
            os.unlink(tmp)


def load_excludes():
    pats = []
    try:
        with open(EXCLUDE_FILE) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#"):
                    pats.append(line)
    except OSError:
        pass
    return pats


def discover(days):
    cutoff = time.time() - days * 86400
    pats = load_excludes()
    try:
        projects = sorted(os.listdir(PROJECTS))
    except OSError:
        return
    for proj in projects:
        if any(fnmatch.fnmatchcase(proj, p) for p in pats):
            continue
        for root, _dirs, files in os.walk(os.path.join(PROJECTS, proj)):
            for name in files:
                if not name.endswith(".jsonl"):
                    continue
                p = os.path.join(root, name)
                try:
                    if os.stat(p).st_mtime < cutoff:
                        yield p
                except OSError:
                    pass


def human(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n} B" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024


def main():
    ap = argparse.ArgumentParser(prog="muxboard history slim", description="Shrink old Claude Code transcripts.")
    ap.add_argument("--days", type=float, default=30)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--backup-dir", default=SLIM_BACKUP_DIR)
    ap.add_argument("files", nargs="*", metavar="FILE")
    a = ap.parse_args()
    if not a.dry_run and not shutil.which("zstd"):
        sys.exit("muxboard history slim: zstd not found on PATH (it compresses the backups)")

    paths = iter(a.files) if a.files else discover(a.days)
    total = new_stats()
    scanned = changed = skipped = errors = 0
    before = after = 0
    for p in paths:
        if a.limit is not None and scanned >= a.limit:
            break
        scanned += 1
        try:
            status, b, af, s = process(p, a.dry_run, a.backup_dir)
        except Exception as e:  # keep going; reported at the end
            errors += 1
            print(f"error: {p}: {e}", file=sys.stderr)
            continue
        before += b
        after += af
        if status == "skipped":
            skipped += 1
            print(f"skipped (changed while processing): {p}", file=sys.stderr)
        elif status == "changed":
            changed += 1
            for k in total:
                total[k] += s[k]
            if a.verbose:
                print(f"{p}: {human(b)} -> {human(af)}")
    verb = "would be slimmed" if a.dry_run else "slimmed"
    print(f"files scanned: {scanned}")
    print(f"files {verb}: {changed}" + (f" (skipped: {skipped})" if skipped else ""))
    print(f"bytes: {human(before)} -> {human(after)} ({before} -> {after})")
    print(f"removed: api-request records {human(total['api'])} ({total['dropped']} records), "
          f"toolUseResult {human(total['tur'])}, images {human(total['img'])}")
    if errors:
        print(f"errors: {errors}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
