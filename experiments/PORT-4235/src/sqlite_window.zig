//! Best improvement on the current stack: keep SQLite, but store the sort and
//! filter columns, index them, keep exact counts by trigger, apply each network
//! batch in one transaction, and read only the visible window. In WAL mode the
//! UI reads through its own connection and never waits for ingest.
const std = @import("std");
const abi = @import("abi.zig");
const row = @import("row.zig");
const c = abi.c;
const s3 = @cImport({
    @cInclude("sqlite3.h");
});

const ddl =
    \\PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    \\CREATE TABLE IF NOT EXISTS runs(pk TEXT PRIMARY KEY, title TEXT NOT NULL,
    \\  status INTEGER NOT NULL, updated INTEGER NOT NULL, row_json TEXT NOT NULL) WITHOUT ROWID;
    \\CREATE INDEX IF NOT EXISTS runs_all ON runs(updated DESC, pk);
    \\CREATE INDEX IF NOT EXISTS runs_status ON runs(status, updated DESC, pk);
    \\CREATE TABLE IF NOT EXISTS counts(status INTEGER PRIMARY KEY, n INTEGER NOT NULL);
    \\INSERT OR IGNORE INTO counts VALUES (0,0),(1,0),(2,0),(3,0),(4,0),(5,0);
    \\CREATE TRIGGER IF NOT EXISTS runs_i AFTER INSERT ON runs BEGIN
    \\  UPDATE counts SET n=n+1 WHERE status=new.status; END;
    \\CREATE TRIGGER IF NOT EXISTS runs_d AFTER DELETE ON runs BEGIN
    \\  UPDATE counts SET n=n-1 WHERE status=old.status; END;
    \\CREATE TRIGGER IF NOT EXISTS runs_u AFTER UPDATE OF status ON runs WHEN old.status<>new.status BEGIN
    \\  UPDATE counts SET n=n-1 WHERE status=old.status;
    \\  UPDATE counts SET n=n+1 WHERE status=new.status; END;
;

pub const Store = struct {
    gpa: std.mem.Allocator,
    writer: *s3.sqlite3,
    reader: *s3.sqlite3,
    begin_w: *s3.sqlite3_stmt,
    commit_w: *s3.sqlite3_stmt,
    put: *s3.sqlite3_stmt,
    del: *s3.sqlite3_stmt,
    begin_r: *s3.sqlite3_stmt,
    commit_r: *s3.sqlite3_stmt,
    counts: *s3.sqlite3_stmt,
    win_all: *s3.sqlite3_stmt,
    win_status: *s3.sqlite3_stmt,
    /// Same contract as liveview: at most one wake per unread frame.
    armed: std.atomic.Value(bool) = .init(true),
    wake: c.lv_wake_fn = null,
    userdata: ?*anyopaque = null,

    pub fn open(gpa: std.mem.Allocator, path: [:0]const u8) !*Store {
        const w = try connect(path);
        if (s3.sqlite3_exec(w, ddl, null, null, null) != s3.SQLITE_OK) return error.Sqlite;
        const r = try connect(path);
        const self = try gpa.create(Store);
        self.* = .{
            .gpa = gpa,
            .writer = w,
            .reader = r,
            .begin_w = try prepare(w, "BEGIN IMMEDIATE"),
            .commit_w = try prepare(w, "COMMIT"),
            .put = try prepare(w, "INSERT INTO runs VALUES(?1,?2,?3,?4,?5) ON CONFLICT(pk) DO UPDATE SET " ++
                "title=excluded.title,status=excluded.status,updated=excluded.updated,row_json=excluded.row_json"),
            .del = try prepare(w, "DELETE FROM runs WHERE pk=?1"),
            .begin_r = try prepare(r, "BEGIN"),
            .commit_r = try prepare(r, "COMMIT"),
            .counts = try prepare(r, "SELECT status,n FROM counts"),
            // The inner query walks the covering index only; row lookups are
            // limited to the visible window even for a deep OFFSET.
            .win_all = try prepare(r, "SELECT r.pk,r.title,r.updated,r.status FROM (SELECT pk FROM runs " ++
                "ORDER BY updated DESC,pk LIMIT ?1 OFFSET ?2) w CROSS JOIN runs r ON r.pk=w.pk ORDER BY r.updated DESC,r.pk"),
            .win_status = try prepare(r, "SELECT r.pk,r.title,r.updated,r.status FROM (SELECT pk FROM runs " ++
                "WHERE status=?3 ORDER BY updated DESC,pk LIMIT ?1 OFFSET ?2) w CROSS JOIN runs r ON r.pk=w.pk ORDER BY r.updated DESC,r.pk"),
        };
        return self;
    }

    pub fn close(self: *Store) void {
        inline for (.{ "begin_w", "commit_w", "put", "del", "begin_r", "commit_r", "counts", "win_all", "win_status" }) |f| {
            _ = s3.sqlite3_finalize(@field(self, f));
        }
        _ = s3.sqlite3_close(self.reader);
        _ = s3.sqlite3_close(self.writer);
        self.gpa.destroy(self);
    }

    pub fn apply(self: *Store, deltas: []const abi.Delta) !usize {
        var arena = std.heap.ArenaAllocator.init(self.gpa);
        defer arena.deinit();
        var rejected: usize = 0;
        try run(self.begin_w);
        for (deltas) |d| {
            const pk = abi.pkOf(d);
            const json = abi.jsonOf(d) orelse {
                bindText(self.del, 1, pk);
                try run(self.del);
                continue;
            };
            _ = arena.reset(.retain_capacity);
            const r = row.decode(arena.allocator(), json) catch {
                rejected += 1;
                continue;
            };
            bindText(self.put, 1, pk);
            bindText(self.put, 2, r.title);
            _ = s3.sqlite3_bind_int64(self.put, 3, r.status);
            _ = s3.sqlite3_bind_int64(self.put, 4, r.updated_ms);
            bindText(self.put, 5, json);
            try run(self.put);
        }
        try run(self.commit_w);
        if (self.armed.swap(false, .acq_rel)) if (self.wake) |w| w(self.userdata);
        return rejected;
    }

    pub fn frame(self: *Store, q: abi.Query, out: *abi.Frame, rows: []abi.Row, text: []u8) !void {
        // Arm before the snapshot opens: a commit this frame misses must wake.
        self.armed.store(true, .release);
        try run(self.begin_r);
        defer run(self.commit_r) catch {};
        out.* = std.mem.zeroes(abi.Frame);
        while (try step(self.counts)) {
            const n: u32 = @intCast(s3.sqlite3_column_int64(self.counts, 1));
            const s: usize = @intCast(s3.sqlite3_column_int64(self.counts, 0));
            out.counts[s] = n;
            if (q.status == c.LV_ALL or q.status == s) out.total += n;
        }
        const st = if (q.status == c.LV_ALL) self.win_all else self.win_status;
        _ = s3.sqlite3_bind_int64(st, 1, q.count);
        _ = s3.sqlite3_bind_int64(st, 2, q.first);
        if (q.status != c.LV_ALL) _ = s3.sqlite3_bind_int64(st, 3, q.status);
        while (try step(st)) {
            const pk = columnText(st, 0);
            const title = columnText(st, 1);
            const at: usize = out.text_len;
            if (at + pk.len + title.len > text.len) {
                _ = s3.sqlite3_reset(st);
                return error.TooSmall;
            }
            @memcpy(text[at..][0..pk.len], pk);
            @memcpy(text[at + pk.len ..][0..title.len], title);
            rows[out.row_count] = .{
                .id_off = @intCast(at),
                .id_len = @intCast(pk.len),
                .title_off = @intCast(at + pk.len),
                .title_len = @intCast(title.len),
                .updated_ms = s3.sqlite3_column_int64(st, 2),
                .status = s3.sqlite3_column_int(st, 3),
                .reserved = 0,
            };
            out.row_count += 1;
            out.text_len = at + pk.len + title.len;
        }
    }
};

fn connect(path: [:0]const u8) !*s3.sqlite3 {
    var db: ?*s3.sqlite3 = null;
    if (s3.sqlite3_open(path.ptr, &db) != s3.SQLITE_OK) return error.Sqlite;
    _ = s3.sqlite3_busy_timeout(db, 5000);
    return db.?;
}
fn prepare(db: *s3.sqlite3, sql: [:0]const u8) !*s3.sqlite3_stmt {
    var st: ?*s3.sqlite3_stmt = null;
    if (s3.sqlite3_prepare_v2(db, sql.ptr, -1, &st, null) != s3.SQLITE_OK) {
        std.debug.print("sqlite: {s}\n", .{std.mem.span(s3.sqlite3_errmsg(db))});
        return error.Sqlite;
    }
    return st.?;
}
/// Steps once; resets the statement when it is exhausted.
fn step(st: *s3.sqlite3_stmt) !bool {
    switch (s3.sqlite3_step(st)) {
        s3.SQLITE_ROW => return true,
        s3.SQLITE_DONE => {
            _ = s3.sqlite3_reset(st);
            return false;
        },
        else => {
            _ = s3.sqlite3_reset(st);
            return error.Sqlite;
        },
    }
}
fn run(st: *s3.sqlite3_stmt) !void {
    while (try step(st)) {}
}
/// Null destructor == SQLITE_STATIC: the bytes outlive the step that uses them.
fn bindText(st: *s3.sqlite3_stmt, i: c_int, v: []const u8) void {
    _ = s3.sqlite3_bind_text(st, i, v.ptr, @intCast(v.len), null);
}
fn columnText(st: *s3.sqlite3_stmt, i: c_int) []const u8 {
    const p = s3.sqlite3_column_text(st, i) orelse return "";
    return p[0..@intCast(s3.sqlite3_column_bytes(st, i))];
}
