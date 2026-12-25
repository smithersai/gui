//! Deterministic synthetic approvals. Every engine receives these exact bytes.
const std = @import("std");
const row = @import("row.zig");
const Row = row.Row;

pub const Fixture = struct {
    arena: std.heap.ArenaAllocator,
    rows: []Row,

    /// `n` rows in shuffled arrival order. 1 in 20 is pending, 1 in 100 has a
    /// ~4 KB reason, and reasons contain quotes, escapes and non-ASCII text.
    pub fn init(gpa: std.mem.Allocator, n: usize) !Fixture {
        var arena = std.heap.ArenaAllocator.init(gpa);
        errdefer arena.deinit();
        const a = arena.allocator();
        var prng = std.Random.DefaultPrng.init(4234);
        const r = prng.random();
        const rows = try a.alloc(Row, n);
        for (rows, 0..) |*out, i| {
            const pending = i % 20 == 7;
            const reason_len: usize = if (i % 100 == 7) 4000 else r.intRangeAtMost(usize, 80, 320);
            var reason: std.ArrayList(u8) = .empty;
            const words = [_][]const u8{ "deploy ", "touches \\\"prod\\\" ", "ünïcode ", "資料庫 ", "line\\n", "schema ", "rollback ", "review " };
            while (reason.items.len < reason_len) try reason.appendSlice(a, words[r.uintLessThan(usize, words.len)]);
            out.* = .{
                .pk = try std.fmt.allocPrint(a, "ap_{d:0>8}", .{i}),
                .json = try std.fmt.allocPrint(
                    a,
                    "{{\"approval_id\":\"ap_{d:0>8}\",\"run_id\":\"run_{d}\",\"node_id\":\"node_{d}\",\"iteration\":{d},\"status\":\"{s}\",\"reason\":\"{s}\",\"created_at\":{d}}}",
                    .{ i, i / 7, i % 13, i % 4, if (pending) "pending" else "approved", reason.items, 1_760_000_000_000 + @as(i64, @intCast(i)) * 1000 },
                ),
            };
        }
        r.shuffle(Row, rows);
        return .{ .arena = arena, .rows = rows };
    }

    pub fn deinit(f: *Fixture) void {
        f.arena.deinit();
    }
};

const Item = struct { ms: i64, pk: []const u8, json: []const u8 };

/// Straight in-memory answer, used as the oracle. Rows must have unique keys.
pub fn oraclePage(gpa: std.mem.Allocator, rows: []const Row, limit: usize) ![]u8 {
    var items: std.ArrayList(Item) = .empty;
    defer items.deinit(gpa);
    for (rows) |r| {
        const j = r.json orelse continue;
        const f = try row.facts(gpa, j);
        if (f.pending) try items.append(gpa, .{ .ms = f.created_ms, .pk = r.pk, .json = j });
    }
    std.mem.sort(Item, items.items, {}, struct {
        fn lt(_: void, a: Item, b: Item) bool {
            return row.before(a.ms, a.pk, b.ms, b.pk);
        }
    }.lt);
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(gpa);
    try out.append(gpa, '[');
    for (items.items[0..@min(limit, items.items.len)], 0..) |it, i| {
        if (i > 0) try out.append(gpa, ',');
        try out.appendSlice(gpa, it.json);
    }
    try out.append(gpa, ']');
    return out.toOwnedSlice(gpa);
}

pub fn oracleDigest(gpa: std.mem.Allocator, rows: []const Row) !u64 {
    const copy = try gpa.dupe(Row, rows);
    defer gpa.free(copy);
    std.mem.sort(Row, copy, {}, struct {
        fn lt(_: void, a: Row, b: Row) bool {
            return std.mem.lessThan(u8, a.pk, b.pk);
        }
    }.lt);
    var d: row.Digest = .{};
    for (copy) |r| if (r.json) |j| d.add(r.pk, j);
    return d.final();
}
