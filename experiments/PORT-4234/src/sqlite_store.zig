//! Best improvement on the current stack: system SQLite, one persistent file.
//!   - WAL + synchronous=NORMAL; each network tick is one transaction
//!   - sort/filter facts are columns with a partial index for the inbox
//!   - a full server snapshot replaces the set, so decided items cannot linger
//!   - the file is bound to a scope (engine + user) and wiped on mismatch
//!   - secure_delete, so sign-out leaves no row bytes in the file
const std = @import("std");
const row = @import("row.zig");
const Row = row.Row;

const Db = opaque {};
const Stmt = opaque {};
extern fn sqlite3_open(path: [*:0]const u8, db: *?*Db) c_int;
extern fn sqlite3_close(db: ?*Db) c_int;
extern fn sqlite3_busy_timeout(db: ?*Db, ms: c_int) c_int;
extern fn sqlite3_exec(db: ?*Db, sql: [*:0]const u8, cb: ?*const anyopaque, arg: ?*anyopaque, err: ?*?[*:0]u8) c_int;
extern fn sqlite3_prepare_v2(db: ?*Db, sql: [*]const u8, n: c_int, st: *?*Stmt, tail: ?*?[*]const u8) c_int;
extern fn sqlite3_step(st: ?*Stmt) c_int;
extern fn sqlite3_reset(st: ?*Stmt) c_int;
extern fn sqlite3_finalize(st: ?*Stmt) c_int;
extern fn sqlite3_bind_text(st: ?*Stmt, i: c_int, p: [*]const u8, n: c_int, d: ?*const anyopaque) c_int;
extern fn sqlite3_bind_int64(st: ?*Stmt, i: c_int, v: i64) c_int;
extern fn sqlite3_column_text(st: ?*Stmt, i: c_int) ?[*]const u8;
extern fn sqlite3_column_bytes(st: ?*Stmt, i: c_int) c_int;
extern fn sqlite3_column_int64(st: ?*Stmt, i: c_int) i64;

const upsert_sql =
    "INSERT INTO approval(pk,created_ms,pending,json) VALUES(?1,?2,?3,?4) " ++
    "ON CONFLICT(pk) DO UPDATE SET created_ms=excluded.created_ms,pending=excluded.pending,json=excluded.json " ++
    "WHERE json IS NOT excluded.json";

pub const Store = struct {
    gpa: std.mem.Allocator,
    db: ?*Db,

    pub fn open(gpa: std.mem.Allocator, dir: []const u8, scope: []const u8) !*Store {
        const path = try std.fmt.allocPrintSentinel(gpa, "{s}/inbox.sqlite", .{dir}, 0);
        defer gpa.free(path);
        const s = try gpa.create(Store);
        errdefer gpa.destroy(s);
        s.* = .{ .gpa = gpa, .db = null };
        errdefer _ = sqlite3_close(s.db);
        if (sqlite3_open(path.ptr, &s.db) != 0) return error.Sqlite;
        _ = sqlite3_busy_timeout(s.db, 5000);
        try s.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;");
        if (try s.scalar("PRAGMA user_version") != 1) try s.exec(
            \\BEGIN IMMEDIATE;
            \\CREATE TABLE IF NOT EXISTS approval(pk TEXT PRIMARY KEY, created_ms INTEGER NOT NULL, pending INTEGER NOT NULL, json TEXT NOT NULL);
            \\CREATE INDEX IF NOT EXISTS approval_inbox ON approval(created_ms DESC, pk) WHERE pending=1;
            \\CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, synced_ms INTEGER NOT NULL);
            \\PRAGMA user_version=1;
            \\COMMIT;
        );
        if (!try s.scopeMatches(scope)) {
            try s.wipe();
            const st = try s.prepare("INSERT INTO meta(id,scope,synced_ms) VALUES(1,?1,0)");
            defer _ = sqlite3_finalize(st);
            text(st, 1, scope);
            try done(st);
        }
        return s;
    }

    pub fn close(s: *Store) void {
        _ = sqlite3_close(s.db);
        s.gpa.destroy(s);
    }

    /// Apply one tick atomically.
    pub fn apply(s: *Store, rows: []const Row, now_ms: i64) !void {
        try s.exec("BEGIN IMMEDIATE");
        errdefer s.exec("ROLLBACK") catch {};
        const up = try s.prepare(upsert_sql);
        defer _ = sqlite3_finalize(up);
        const del = try s.prepare("DELETE FROM approval WHERE pk=?1");
        defer _ = sqlite3_finalize(del);
        for (rows) |r| if (r.json) |j| try s.upsert(up, r.pk, j) else {
            text(del, 1, r.pk);
            try done(del);
        };
        try s.stamp(now_ms);
        try s.exec("COMMIT");
    }

    /// Replace everything with a complete server snapshot, atomically.
    pub fn replaceAll(s: *Store, rows: []const Row, now_ms: i64) !void {
        try s.exec("CREATE TEMP TABLE IF NOT EXISTS seen(pk TEXT PRIMARY KEY) WITHOUT ROWID");
        try s.exec("BEGIN IMMEDIATE");
        errdefer s.exec("ROLLBACK") catch {};
        try s.exec("DELETE FROM seen");
        const up = try s.prepare(upsert_sql);
        defer _ = sqlite3_finalize(up);
        const see = try s.prepare("INSERT OR IGNORE INTO seen VALUES(?1)");
        defer _ = sqlite3_finalize(see);
        for (rows) |r| {
            try s.upsert(up, r.pk, r.json orelse continue);
            text(see, 1, r.pk);
            try done(see);
        }
        try s.exec("DELETE FROM approval WHERE pk NOT IN (SELECT pk FROM seen)");
        try s.stamp(now_ms);
        try s.exec("COMMIT");
    }

    pub fn page(s: *Store, limit: usize) ![]u8 {
        const st = try s.prepare("SELECT json FROM approval WHERE pending=1 ORDER BY created_ms DESC, pk LIMIT ?1");
        defer _ = sqlite3_finalize(st);
        _ = sqlite3_bind_int64(st, 1, @intCast(limit));
        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(s.gpa);
        try out.append(s.gpa, '[');
        while (try next(st)) {
            if (out.items.len > 1) try out.append(s.gpa, ',');
            try out.appendSlice(s.gpa, column(st, 0));
        }
        try out.append(s.gpa, ']');
        return out.toOwnedSlice(s.gpa);
    }

    pub fn count(s: *Store) !u64 {
        return @intCast(try s.scalar("SELECT count(*) FROM approval"));
    }

    /// When the server last confirmed this data; 0 means never.
    pub fn syncedMs(s: *Store) !i64 {
        return s.scalar("SELECT synced_ms FROM meta");
    }

    pub fn digest(s: *Store) !u64 {
        const st = try s.prepare("SELECT pk,json FROM approval ORDER BY pk");
        defer _ = sqlite3_finalize(st);
        var d: row.Digest = .{};
        while (try next(st)) d.add(column(st, 0), column(st, 1));
        return d.final();
    }

    pub fn wipe(s: *Store) !void {
        try s.exec("BEGIN IMMEDIATE; DELETE FROM approval; DELETE FROM meta; COMMIT; PRAGMA wal_checkpoint(TRUNCATE);");
    }

    fn upsert(s: *Store, st: *Stmt, pk: []const u8, json: []const u8) !void {
        const f = try row.facts(s.gpa, json);
        text(st, 1, pk);
        _ = sqlite3_bind_int64(st, 2, f.created_ms);
        _ = sqlite3_bind_int64(st, 3, @intFromBool(f.pending));
        text(st, 4, json);
        try done(st);
    }

    fn stamp(s: *Store, now_ms: i64) !void {
        const st = try s.prepare("UPDATE meta SET synced_ms=?1");
        defer _ = sqlite3_finalize(st);
        _ = sqlite3_bind_int64(st, 1, now_ms);
        try done(st);
    }

    fn scopeMatches(s: *Store, scope: []const u8) !bool {
        const st = try s.prepare("SELECT scope FROM meta");
        defer _ = sqlite3_finalize(st);
        return try next(st) and std.mem.eql(u8, column(st, 0), scope);
    }

    fn exec(s: *Store, sql: [:0]const u8) !void {
        if (sqlite3_exec(s.db, sql.ptr, null, null, null) != 0) return error.Sqlite;
    }

    fn prepare(s: *Store, sql: []const u8) !*Stmt {
        var st: ?*Stmt = null;
        if (sqlite3_prepare_v2(s.db, sql.ptr, @intCast(sql.len), &st, null) != 0) return error.Sqlite;
        return st.?;
    }

    fn scalar(s: *Store, sql: []const u8) !i64 {
        const st = try s.prepare(sql);
        defer _ = sqlite3_finalize(st);
        return if (try next(st)) sqlite3_column_int64(st, 0) else 0;
    }
};

fn text(st: *Stmt, i: c_int, v: []const u8) void {
    // Static binding: every caller steps the statement while `v` is alive.
    _ = sqlite3_bind_text(st, i, v.ptr, @intCast(v.len), null);
}
fn next(st: *Stmt) !bool {
    return switch (sqlite3_step(st)) {
        100 => true,
        101 => false,
        else => error.Sqlite,
    };
}
fn done(st: *Stmt) !void {
    const more = next(st);
    _ = sqlite3_reset(st);
    if (try more) return error.Sqlite;
}
fn column(st: *Stmt, i: c_int) []const u8 {
    const p = sqlite3_column_text(st, i) orelse return "";
    return p[0..@intCast(sqlite3_column_bytes(st, i))];
}
