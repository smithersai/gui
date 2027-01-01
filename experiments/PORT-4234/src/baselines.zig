//! Adapters over the repository's own code; nothing is reimplemented here.
const std = @import("std");
const cache = @import("production_cache");
const Row = @import("row.zig").Row;

// The PoC exports a C ABI and nothing `pub`, so link it the way Swift does.
comptime {
    _ = @import("sqlite_poc");
}
const Handle = opaque {};
extern fn sqpoc_open(path: [*:0]const u8) ?*Handle;
extern fn sqpoc_close(h: ?*Handle) void;
extern fn sqpoc_insert_row(h: ?*Handle, id: i64, text: [*:0]const u8) i32;
extern fn sqpoc_count_rows(h: ?*Handle) i64;
extern fn sqpoc_get_text(h: ?*Handle, id: i64, buf: [*]u8, buf_len: i32) i64;

/// poc/zig-sqlite-ios through its exported functions. The ABI has no list or
/// delete call, so a screen must fetch every row by id.
pub const Poc = struct {
    gpa: std.mem.Allocator,
    h: *Handle,

    pub fn open(gpa: std.mem.Allocator, dir: []const u8) !Poc {
        const path = try std.fmt.allocPrintSentinel(gpa, "{s}/poc.sqlite", .{dir}, 0);
        defer gpa.free(path);
        const h = sqpoc_open(path.ptr) orelse return error.Sqlite;
        return .{ .gpa = gpa, .h = h };
    }
    pub fn insert(p: *Poc, id: usize, json: []const u8) !void {
        const z = try p.gpa.dupeZ(u8, json);
        defer p.gpa.free(z);
        if (sqpoc_insert_row(p.h, @intCast(id), z.ptr) != 0) return error.Sqlite;
    }
    pub fn everything(p: *Poc) ![]u8 {
        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(p.gpa);
        try out.append(p.gpa, '[');
        var buf: [16384]u8 = undefined;
        const n = sqpoc_count_rows(p.h);
        var id: i64 = 0;
        while (id < n) : (id += 1) {
            const len = sqpoc_get_text(p.h, id, &buf, buf.len);
            if (len < 0 or len >= buf.len) return error.Sqlite;
            if (id > 0) try out.append(p.gpa, ',');
            try out.appendSlice(p.gpa, buf[0..@intCast(len)]);
        }
        try out.append(p.gpa, ']');
        return out.toOwnedSlice(p.gpa);
    }
    pub fn close(p: *Poc) void {
        sqpoc_close(p.h);
    }
};

/// libsmithers' production cache. `.memory` is what Session.create does today.
/// `.file` is the smallest possible fix: pass a path and enable the adapter.
pub const Production = struct {
    c: *cache.Cache,
    sub: i64,

    pub const Mode = enum { memory, file };

    pub fn open(gpa: std.mem.Allocator, dir: []const u8, mode: Mode) !Production {
        const c = switch (mode) {
            .memory => try cache.Cache.openInMemory(gpa),
            .file => blk: {
                const path = try std.fmt.allocPrint(gpa, "{s}/cache.sqlite", .{dir});
                defer gpa.free(path);
                break :blk try cache.Cache.openPath(gpa, path);
            },
        };
        return .{ .c = c, .sub = try c.registerSubscription("approvals", "{}") };
    }
    /// The same per-row calls Session.tick makes.
    pub fn apply(p: *Production, rows: []const Row) !void {
        for (rows) |r| if (r.json) |j|
            try p.c.upsertRow(.approvals, p.sub, r.pk, j)
        else
            try p.c.deleteRow(.approvals, r.pk);
    }
    /// The exact query ApprovalsStore.swift issues: limit 500, offset 0.
    pub fn appQuery(p: *Production) ![]u8 {
        return p.c.queryJson(.approvals, 500, 0);
    }
    pub fn everything(p: *Production) ![]u8 {
        return p.c.queryJson(.approvals, 0, 0);
    }
    pub fn close(p: *Production) void {
        p.c.close();
    }
};
