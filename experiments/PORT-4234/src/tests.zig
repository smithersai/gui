const std = @import("std");
const t = std.testing;
const fixture = @import("fixture.zig");
const client = @import("client.zig");
const baselines = @import("baselines.zig");
const Sqlite = @import("sqlite_store.zig").Store;
const Glance = @import("glance_store.zig").Store;
const Options = @import("glance_store.zig").Options;
const Row = @import("row.zig").Row;

const scope = "user/1";

fn openAny(comptime S: type, dir: []const u8, who: []const u8) !*S {
    return if (S == Glance) S.open(t.allocator, dir, who, .{}) else S.open(t.allocator, dir, who);
}
fn root(tmp: *std.testing.TmpDir) ![]u8 {
    return tmp.dir.realpathAlloc(t.allocator, ".");
}
fn expectState(s: anytype, rows: []const Row) !void {
    const want = try fixture.oraclePage(t.allocator, rows, 50);
    defer t.allocator.free(want);
    const got = try s.page(50);
    defer t.allocator.free(got);
    try t.expectEqualStrings(want, got);
    try t.expectEqual(try fixture.oracleDigest(t.allocator, rows), try s.digest());
}
/// Last write per key wins; deleted keys stay out.
fn fold(gpa: std.mem.Allocator, ops: []const Row) ![]Row {
    var m: std.StringArrayHashMapUnmanaged(Row) = .empty;
    defer m.deinit(gpa);
    for (ops) |r| try m.put(gpa, r.pk, r);
    var out: std.ArrayList(Row) = .empty;
    for (m.values()) |r| if (r.json != null) try out.append(gpa, r);
    return out.toOwnedSlice(gpa);
}

test "random upserts, status changes and deletes match the oracle across reopens" {
    inline for (.{ Sqlite, Glance }) |S| {
        var tmp = t.tmpDir(.{});
        const dir = try root(&tmp);
        defer t.allocator.free(dir);
        var a = std.heap.ArenaAllocator.init(t.allocator);
        defer a.deinit();
        var f = try fixture.Fixture.init(t.allocator, 6000);
        defer f.deinit();
        var prng = std.Random.DefaultPrng.init(9);
        var ops: std.ArrayList(Row) = .empty;
        var s = try openAny(S, dir, scope);
        for (0..60) |round| {
            const from = ops.items.len;
            for (0..200) |_| {
                const r = f.rows[prng.random().uintLessThan(usize, f.rows.len)];
                try ops.append(a.allocator(), switch (prng.random().uintLessThan(u8, 5)) {
                    0 => .{ .pk = r.pk, .json = null },
                    1 => .{ .pk = r.pk, .json = try std.fmt.allocPrint(a.allocator(), "{{\"approval_id\":\"{s}\",\"status\":\"PENDING\",\"reason\":\"reopened\",\"created_at\":{d}}}", .{ r.pk, round % 3 }) },
                    else => r,
                });
            }
            try s.apply(ops.items[from..], @intCast(round + 1));
            if (round % 7 == 0) {
                s.close();
                s = try openAny(S, dir, scope);
            }
            try expectState(s, try fold(a.allocator(), ops.items));
            try t.expectEqual(@as(i64, @intCast(round + 1)), try s.syncedMs());
        }
        s.close();
    }
}

test "a key changed twice in one tick keeps its last value" {
    const a = Row{ .pk = "k", .json = "{\"approval_id\":\"k\",\"status\":\"pending\",\"created_at\":1}" };
    const b = Row{ .pk = "k", .json = "{\"approval_id\":\"k\",\"status\":\"approved\",\"created_at\":1}" };
    inline for (.{ Sqlite, Glance }) |S| {
        var tmp = t.tmpDir(.{});
        const dir = try root(&tmp);
        defer t.allocator.free(dir);
        const s = try openAny(S, dir, scope);
        defer s.close();
        try s.apply(&.{a}, 1);
        try s.apply(&.{ b, a }, 2);
        try expectState(s, &.{a});
        try s.apply(&.{ .{ .pk = "k", .json = null }, a, .{ .pk = "k", .json = null } }, 3);
        try expectState(s, &.{});
    }
}

test "a full snapshot removes approvals decided while the phone was offline" {
    var f = try fixture.Fixture.init(t.allocator, 1000);
    defer f.deinit();
    const survivors = f.rows[0..900];
    inline for (.{ Sqlite, Glance }) |S| {
        var tmp = t.tmpDir(.{});
        const dir = try root(&tmp);
        defer t.allocator.free(dir);
        var s = try openAny(S, dir, scope);
        defer s.close();
        try s.apply(f.rows, 1);
        try s.replaceAll(survivors, 2);
        try expectState(s, survivors);
    }
}

test "baseline control: a path alone leaves ghosts and hides the newest approvals" {
    var f = try fixture.Fixture.init(t.allocator, 1000);
    defer f.deinit();
    var tmp = t.tmpDir(.{});
    const dir = try root(&tmp);
    defer t.allocator.free(dir);
    {
        var c = try baselines.Production.open(t.allocator, dir, .file);
        defer c.close();
        try c.apply(f.rows);
    }
    var c = try baselines.Production.open(t.allocator, dir, .file);
    defer c.close();
    try c.apply(f.rows[0..900]); // relaunch refetches from offset -1
    const all = try c.everything();
    defer t.allocator.free(all);
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const cards = try std.json.parseFromSliceLeaky([]client.Card, arena.allocator(), all, .{ .ignore_unknown_fields = true });
    try t.expectEqual(@as(usize, 1000), cards.len); // 100 no longer exist on the server
    const some = try c.appQuery();
    defer t.allocator.free(some);
    const page = try client.visible(arena.allocator(), some);
    const want = try fixture.oraclePage(t.allocator, f.rows, 50);
    defer t.allocator.free(want);
    const right = try client.visible(arena.allocator(), want);
    try t.expect(page.len < right.len or !std.mem.eql(u8, page[0].approval_id, right[0].approval_id));
}

test "baseline control: today's in-memory cache is empty after a relaunch" {
    var f = try fixture.Fixture.init(t.allocator, 100);
    defer f.deinit();
    {
        var c = try baselines.Production.open(t.allocator, "", .memory);
        defer c.close();
        try c.apply(f.rows);
    }
    var c = try baselines.Production.open(t.allocator, "", .memory);
    defer c.close();
    const got = try c.appQuery();
    defer t.allocator.free(got);
    try t.expectEqualStrings("[]", got);
}

test "another user never sees cached rows, and sign-out leaves no row bytes" {
    const secret = [_]Row{.{ .pk = "ap_x", .json = "{\"approval_id\":\"ap_x\",\"status\":\"pending\",\"reason\":\"MARKER-7f3a\",\"created_at\":5}" }};
    inline for (.{ Sqlite, Glance }) |S| {
        var tmp = t.tmpDir(.{});
        const dir = try root(&tmp);
        defer t.allocator.free(dir);
        var s = try openAny(S, dir, scope);
        try s.apply(&secret, 1);
        try t.expect(try holdsMarker(tmp.dir)); // control: the search does find it
        s.close();
        s = try openAny(S, dir, "user/2");
        try expectState(s, &.{});
        try t.expect(!try holdsMarker(tmp.dir));
        try s.apply(&secret, 1);
        try s.wipe();
        try expectState(s, &.{});
        try t.expect(!try holdsMarker(tmp.dir));
        s.close();
    }
}

fn holdsMarker(dir: std.fs.Dir) !bool {
    var d = try dir.openDir(".", .{ .iterate = true });
    defer d.close();
    var it = d.iterate();
    while (try it.next()) |e| {
        if (e.kind != .file) continue;
        const b = try d.readFileAlloc(t.allocator, e.name, 1 << 26);
        defer t.allocator.free(b);
        if (std.mem.indexOf(u8, b, "MARKER-7f3a") != null) return true;
    }
    return false;
}

/// The correct digest and first page after 0, 1, ... ticks of 10 rows.
const Prefixes = struct {
    digests: [11]u64,
    pages: [11][]u8,

    fn init(rows: []const Row) !Prefixes {
        var p: Prefixes = undefined;
        for (&p.digests, &p.pages, 0..) |*d, *page, i| {
            d.* = try fixture.oracleDigest(t.allocator, rows[0 .. i * 10]);
            page.* = try fixture.oraclePage(t.allocator, rows[0 .. i * 10], 50);
        }
        return p;
    }
    fn deinit(p: Prefixes) void {
        for (p.pages) |x| t.allocator.free(x);
    }
    fn hasPage(p: Prefixes, page: []const u8) bool {
        for (p.pages) |x| if (std.mem.eql(u8, x, page)) return true;
        return false;
    }
    /// Digest and first page must describe the same whole prefix; null if not.
    fn match(p: Prefixes, s: anytype) !?usize {
        const n = std.mem.indexOfScalar(u64, &p.digests, try s.digest()) orelse return null;
        const page = try s.page(50);
        defer t.allocator.free(page);
        return if (std.mem.eql(u8, p.pages[n], page)) n else null;
    }
};

test "log or WAL cut at any point reopens at a whole tick, monotonically" {
    var f = try fixture.Fixture.init(t.allocator, 100);
    defer f.deinit();
    const p = try Prefixes.init(f.rows);
    defer p.deinit();
    inline for (.{ Sqlite, Glance }) |S| {
        const name = if (S == Glance) "glance.log" else "inbox.sqlite-wal";
        const base = if (S == Glance) "glance.snap" else "inbox.sqlite";
        var src = t.tmpDir(.{});
        const dir = try root(&src);
        defer t.allocator.free(dir);
        var s = try openAny(S, dir, scope);
        for (0..10) |i| try s.apply(f.rows[i * 10 ..][0..10], 1);
        const log = try src.dir.readFileAlloc(t.allocator, name, 1 << 24);
        defer t.allocator.free(log);
        const snap = try src.dir.readFileAlloc(t.allocator, base, 1 << 24);
        defer t.allocator.free(snap);
        s.close();
        var cuts: usize = 0;
        var last: usize = 0;
        var cut: usize = 0;
        var tmp = t.tmpDir(.{});
        const d2 = try root(&tmp);
        defer t.allocator.free(d2);
        while (cut <= log.len) : (cut += if (S == Glance) 13 else 211) {
            try tmp.dir.writeFile(.{ .sub_path = base, .data = snap });
            try tmp.dir.writeFile(.{ .sub_path = name, .data = log[0..cut] });
            var r = try openAny(S, d2, scope);
            const n = (try p.match(r)) orelse return error.TornState;
            try t.expect(n >= last);
            last = n;
            cuts += 1;
            r.close();
        }
        try t.expect(cuts > 500);
        try t.expect(last >= 9);
    }
}

fn flipped(verify: bool) !usize {
    var f = try fixture.Fixture.init(t.allocator, 100);
    defer f.deinit();
    const p = try Prefixes.init(f.rows);
    defer p.deinit();
    var src = t.tmpDir(.{});
    const dir = try root(&src);
    defer t.allocator.free(dir);
    var s = try Glance.open(t.allocator, dir, scope, .{});
    try s.replaceAll(f.rows[0..50], 1);
    for (5..10) |i| try s.apply(f.rows[i * 10 ..][0..10], 1);
    s.close();
    const good = .{
        .{ "glance.snap", try src.dir.readFileAlloc(t.allocator, "glance.snap", 1 << 24) },
        .{ "glance.log", try src.dir.readFileAlloc(t.allocator, "glance.log", 1 << 24) },
    };
    defer inline for (good) |g| t.allocator.free(g[1]);
    var tmp = t.tmpDir(.{});
    const d2 = try root(&tmp);
    defer t.allocator.free(d2);
    var wrong: usize = 0;
    inline for (good) |target| {
        var i: usize = 0;
        while (i < target[1].len) : (i += 29) {
            inline for (good) |g| {
                const copy = try t.allocator.dupe(u8, g[1]);
                defer t.allocator.free(copy);
                if (comptime std.mem.eql(u8, g[0], target[0])) copy[i] ^= 0x20;
                try tmp.dir.writeFile(.{ .sub_path = g[0], .data = copy });
            }
            var r = Glance.open(t.allocator, d2, scope, .{ .verify = verify }) catch continue; // refused
            defer r.close();
            const page = r.page(50) catch continue; // refused
            defer t.allocator.free(page);
            wrong += @intFromBool(!p.hasPage(page));
        }
    }
    return wrong;
}

test "flipped bytes are never shown; without hashes they are" {
    try t.expectEqual(@as(usize, 0), try flipped(true));
    try t.expect(try flipped(false) > 0); // negative control
}
