"""Synthetic one-shape cache replay. Python 3.10+, stdlib, no network."""
import json
import os
import sqlite3
from itertools import groupby
from pathlib import Path
from typing import NamedTuple


class Head(NamedTuple):
    active: int = 0
    staging: int = 1
    handle: str = ""
    offset: int = -1

    @property
    def target(self):
        return self.staging or self.active

    @property
    def request(self):
        # Local generation fence plus the outbound wire cursor.
        return [self.target, self.handle, self.offset]

    @property
    def status(self):
        if not self.active:
            return "loading"
        return "stale" if self.staging else "ready"


def compact(value):
    return json.dumps(value, separators=(",", ":"))


def decode(raw):
    page = json.loads(raw)
    changes, controls = [], []
    for row in page["messages"]:
        hdr = row["headers"]
        if "control" in hdr:
            controls.append(hdr["control"])
        else:
            op = hdr["operation"]
            if op not in ("insert", "update", "delete"):
                raise ValueError("unknown operation")
            changes.append((row["key"], None if op == "delete" else compact(row["value"])))
    return page, changes, controls


def plan(head, page, changes, controls):
    if page["request"] != head.request:
        raise ValueError("response for old request")
    if "must-refetch" in controls:
        if changes or controls != ["must-refetch"]:
            raise ValueError("reset must be a standalone fixture")
        return Head(head.active, head.target + 1)
    handle, offset = page["handle"], page["offset"]
    if not handle or (head.handle and handle != head.handle):
        raise ValueError("wrong handle")
    if offset < head.offset or (offset == head.offset and changes):
        raise ValueError("non-advancing data")
    if "up-to-date" in controls:
        return Head(head.target, 0, handle, offset)
    return head._replace(handle=handle, offset=offset)


def fault(wanted, point):
    if wanted == point:
        os._exit(73)


class Sqlite:
    """Two policies: PoC statement commits, or WAL with staged generations."""
    upsert = ("INSERT INTO item VALUES (?,?,?) "
              "ON CONFLICT(g,k) DO UPDATE SET v=excluded.v")
    delete = "DELETE FROM item WHERE g=? AND k=?"

    def __init__(self, root, legacy):
        root.mkdir(exist_ok=True)
        self.legacy = legacy
        self.db = sqlite3.connect(root / "cache.db", isolation_level=None)
        self.db.execute("PRAGMA journal_mode=" + ("DELETE" if legacy else "WAL"))
        self.db.execute("PRAGMA synchronous=FULL")
        layout = "" if legacy else " WITHOUT ROWID"
        self.db.executescript(
            "CREATE TABLE IF NOT EXISTS item(g INTEGER,k TEXT,v TEXT,PRIMARY KEY(g,k))"
            + layout + "; CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY,h TEXT);"
        )
        row = self.db.execute("SELECT h FROM meta WHERE id=1").fetchone()
        self.head = Head(*json.loads(row[0])) if row else Head()

    def persist_head(self, head):
        self.db.execute("INSERT OR REPLACE INTO meta VALUES(1,?)", (compact(head),))

    def apply(self, raw, stop=None):
        page, changes, controls = decode(raw)
        if self.legacy:
            # PoC: apply statements individually, acknowledge cursor last;
            # must-refetch deletes only the cursor. Fixtures have reset alone.
            if "must-refetch" in controls:
                self.db.execute("DELETE FROM meta")
                self.head = Head()
                return
            for k, v in changes:
                self.db.execute(self.delete if v is None else self.upsert,
                                (0, k) if v is None else (0, k, v))
                fault(stop, "before")
            self.head = Head(1, 0, page["handle"], page["offset"])
            self.persist_head(self.head)
        else:
            next_head = plan(self.head, page, changes, controls)
            g = self.head.target
            self.db.execute("BEGIN IMMEDIATE")
            try:
                for deleting, ops in groupby(changes, key=lambda pair: pair[1] is None):
                    self.db.executemany(self.delete if deleting else self.upsert,
                        ((g, k) if deleting else (g, k, v) for k, v in ops))
                self.persist_head(next_head)
                fault(stop, "before")
                self.db.execute("COMMIT")
            except Exception:
                if self.db.in_transaction:
                    self.db.execute("ROLLBACK")
                raise
            self.head = next_head
        fault(stop, "after")

    def view(self, keys=None):
        params = (0 if self.legacy else self.head.active,)
        query = "SELECT k,v FROM item WHERE g=?"
        if keys is not None:
            query += " AND k IN (" + ",".join("?" for _ in keys) + ")"
            params += tuple(keys)
        rows = dict(self.db.execute(query, params))
        return ("direct" if self.legacy else self.head.status), rows

    def close(self):
        self.db.close()


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Pages:
    """One immutable file per delivered response, RAM active + staging indexes."""

    def __init__(self, root):
        if not root.exists():
            root.mkdir()
            sync_dir(root.parent)
        self.root = root
        self.head = Head()
        self.maps = {}
        self.seq = 0
        for path in sorted(root.glob("*.page")):
            if path.name != f"{self.seq:012d}.page":
                raise ValueError("missing page")
            self.apply(path.read_bytes(), replay=True)

    def apply(self, raw, stop=None, replay=False):
        page, changes, controls = decode(raw)
        next_head = plan(self.head, page, changes, controls)
        if not replay:
            tmp = self.root / "pending"
            with tmp.open("wb") as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            fault(stop, "before")
            tmp.replace(self.root / f"{self.seq:012d}.page")
            sync_dir(self.root)
            fault(stop, "after")
        if changes:
            rows = self.maps.setdefault(self.head.target, {})
            for k, v in changes:
                if v is None:
                    rows.pop(k, None)
                else:
                    rows[k] = v
        self.head = next_head
        for g in tuple(self.maps):
            if g not in (next_head.active, next_head.staging):
                del self.maps[g]
        self.seq += 1

    def view(self, keys=None):
        rows = self.maps.get(self.head.active, {})
        return self.head.status, (dict(rows) if keys is None else
                                 {k: rows[k] for k in keys if k in rows})

    def close(self):
        pass


def open_cache(engine, root):
    return Pages(root) if engine == "pages" else Sqlite(root, engine == "poc")
