const std = @import("std");
const abi = @import("abi.zig");
const row = @import("row.zig");
const live = @import("liveview.zig");
const sqlite = @import("sqlite_window.zig");
const today = @import("today.zig");
const work = @import("workload.zig");
const c = abi.c;
const t = std.testing;
const gpa = t.allocator;

test {
    _ = row;
}

fn query(status: i32, first: u32, count: u32) abi.Query {
    return .{ .status = status, .first = first, .count = count, .reserved = 0, .since_revision = 0 };
}
fn countWake(ud: ?*anyopaque) callconv(.c) void {
    const n: *std.atomic.Value(u32) = @ptrCast(@alignCast(ud.?));
    _ = n.fetchAdd(1, .acq_rel);
}
fn read(core: *live.Core, q: abi.Query, b: *abi.Buffers) !void {
    try t.expectEqual(c.LV_OK, core.frame(q, &b.frame, b.rows, b.text));
}
fn tmpDb(dir: *std.testing.TmpDir, buf: []u8) ![:0]const u8 {
    var p: [std.fs.max_path_bytes]u8 = undefined;
    return std.fmt.bufPrintZ(buf, "{s}/runs.db", .{try dir.dir.realpath(".", &p)});
}

test "live view and SQLite window both match the oracle under random traffic" {
    var dir = t.tmpDir(.{});
    defer dir.cleanup();
    var path: [std.fs.max_path_bytes + 16]u8 = undefined;
    for (0..8) |seed| {
        var gen = work.Gen.init(gpa, seed);
        defer gen.deinit();
        var oracle = work.Oracle.init(gpa);
        defer oracle.deinit();
        const core = try live.Core.create(gpa, null, null);
        defer core.destroy();
        const store = try sqlite.Store.open(gpa, try tmpDb(&dir, &path));
        defer store.close();
        var b = try abi.Buffers.init(gpa, 64);
        defer b.deinit(gpa);
        // The database file is reused, so clear the previous seed's rows.
        const wipe = try gen.snapshot(400);
        for (wipe) |*d| d.* = abi.delete(abi.pkOf(d.*));
        _ = try store.apply(wipe);

        var population: usize = 60;
        try both(&oracle, core, store, try gen.snapshot(population));
        for (0..60) |step| {
            try both(&oracle, core, store, try gen.live(&population, 1 + step % 9));
            const status: i32 = @as(i32, @intCast(step % (abi.status_count + 1))) - 1;
            const q = query(status, @intCast((step * 7) % 70), @intCast(step % 40));
            try read(core, q, &b);
            try t.expect((try oracle.check(gpa, q, &b)).ok());
            try store.frame(q, &b.frame, b.rows, b.text);
            try t.expect((try oracle.check(gpa, q, &b)).ok());
        }
    }
}
fn both(o: *work.Oracle, l: *live.Core, s: *sqlite.Store, d: []const abi.Delta) !void {
    try o.apply(d);
    try t.expectEqual(@as(usize, 0), l.apply(d));
    try t.expectEqual(@as(usize, 0), try s.apply(d));
}

test "adverse rows: malformed keeps the old row, missing time sorts last" {
    const core = try live.Core.create(gpa, null, null);
    defer core.destroy();
    var b = try abi.Buffers.init(gpa, 8);
    defer b.deinit(gpa);
    const bad = [_]abi.Delta{
        abi.upsert("a", "{\"run_id\":\"a\",\"status\":\"running\",\"updated_at\":5,\"summary\":\"A\"}"),
        abi.upsert("a", "{\"run_id\":\"a\",\"status\":"),
        abi.upsert("b", "{\"run_id\":\"b\",\"status\":\"never-heard-of-it\"}"),
        abi.upsert("x", "[]"),
        abi.delete("absent"),
    };
    try t.expectEqual(@as(usize, 2), core.apply(&bad));
    try read(core, query(c.LV_ALL, 0, 8), &b);
    try t.expectEqual(@as(u32, 2), b.frame.row_count);
    try t.expectEqualStrings("A", b.title(0));
    try t.expectEqualStrings("b", b.id(1));
    try t.expectEqual(row.unknown_time, b.rows[1].updated_ms);
    try t.expectEqual(@as(u32, 1), b.frame.counts[c.LV_OTHER]);
}

test "a too-small buffer reports its need and keeps the update pending" {
    var wakes: std.atomic.Value(u32) = .init(0);
    const core = try live.Core.create(gpa, countWake, &wakes);
    defer core.destroy();
    var gen = work.Gen.init(gpa, 1);
    defer gen.deinit();
    _ = core.apply(try gen.snapshot(10));
    var b = try abi.Buffers.init(gpa, 8);
    defer b.deinit(gpa);
    const q = query(c.LV_ALL, 0, 8);
    try t.expectEqual(c.LV_TOO_SMALL, core.frame(q, &b.frame, b.rows, b.text[0..10]));
    const need = b.frame.text_len;
    try t.expectEqual(c.LV_OK, core.frame(q, &b.frame, b.rows, b.text[0..need]));
    try t.expectEqual(c.LV_TOO_SMALL, core.frame(q, &b.frame, b.rows[0..4], b.text));
    try t.expectEqual(c.LV_INVALID, core.frame(query(99, 0, 1), &b.frame, b.rows, b.text));
}

test "one wake per unread frame, however long the host is suspended" {
    var wakes: std.atomic.Value(u32) = .init(0);
    const core = try live.Core.create(gpa, countWake, &wakes);
    defer core.destroy();
    var gen = work.Gen.init(gpa, 2);
    defer gen.deinit();
    var population: usize = 100;
    for (0..50) |_| _ = core.apply(try gen.live(&population, 200));
    try t.expectEqual(@as(u32, 1), wakes.load(.acquire));
    var b = try abi.Buffers.init(gpa, 8);
    defer b.deinit(gpa);
    var q = query(c.LV_ALL, 0, 8);
    try read(core, q, &b);
    q.since_revision = b.frame.revision;
    try t.expectEqual(c.LV_UNCHANGED, core.frame(q, &b.frame, b.rows, b.text));
    _ = core.apply(&.{try gen.run(1)});
    try t.expectEqual(@as(u32, 2), wakes.load(.acquire));
}

test "SQLite window: one wake while suspended, final state after a threaded run" {
    var dir = t.tmpDir(.{});
    defer dir.cleanup();
    var path: [std.fs.max_path_bytes + 16]u8 = undefined;
    const store = try sqlite.Store.open(gpa, try tmpDb(&dir, &path));
    defer store.close();
    var wakes: std.atomic.Value(u32) = .init(0);
    store.wake = countWake;
    store.userdata = &wakes;
    var gen = work.Gen.init(gpa, 6);
    defer gen.deinit();
    var oracle = work.Oracle.init(gpa);
    defer oracle.deinit();
    const deltas = try gen.snapshot(3000);
    try oracle.apply(deltas);
    for (0..10) |i| _ = try store.apply(deltas[i * 10 ..][0..10]);
    try t.expectEqual(@as(u32, 1), wakes.load(.acquire));

    const Producer = struct {
        fn go(s: *sqlite.Store, all: []const abi.Delta, done: *std.atomic.Value(bool)) void {
            var i: usize = 0;
            while (i < all.len) : (i += 10) _ = s.apply(all[i..@min(all.len, i + 10)]) catch unreachable;
            done.store(true, .release);
        }
    };
    var done: std.atomic.Value(bool) = .init(false);
    const thread = try std.Thread.spawn(.{}, Producer.go, .{ store, deltas[100..], &done });
    var b = try abi.Buffers.init(gpa, 40);
    defer b.deinit(gpa);
    const q = query(c.LV_ALL, 0, 40);
    var seen: u32 = 0;
    while (true) {
        const finished = done.load(.acquire);
        const n = wakes.load(.acquire);
        if (n != seen) {
            seen = n;
            try store.frame(q, &b.frame, b.rows, b.text);
        } else if (finished) break else std.Thread.yield() catch {};
    }
    thread.join();
    try t.expect((try oracle.check(gpa, q, &b)).ok());
}

/// Producer on another thread; the host reads only when woken.
fn lastUpdateArrives(break_rearm: bool) !bool {
    var wakes: std.atomic.Value(u32) = .init(0);
    const core = try live.Core.create(gpa, countWake, &wakes);
    defer core.destroy();
    core.fault_no_rearm = break_rearm;
    var gen = work.Gen.init(gpa, 3);
    defer gen.deinit();
    var oracle = work.Oracle.init(gpa);
    defer oracle.deinit();
    const deltas = try gen.snapshot(3000);
    try oracle.apply(deltas);
    const Producer = struct {
        fn go(x: *live.Core, all: []const abi.Delta, flag: *std.atomic.Value(bool)) void {
            for (all) |d| _ = x.apply(&.{d});
            flag.store(true, .release);
        }
    };
    var done: std.atomic.Value(bool) = .init(false);
    const thread = try std.Thread.spawn(.{}, Producer.go, .{ core, deltas, &done });
    var b = try abi.Buffers.init(gpa, 40);
    defer b.deinit(gpa);
    const q = query(c.LV_ALL, 0, 40);
    var seen: u32 = 0;
    while (true) {
        const finished = done.load(.acquire);
        const n = wakes.load(.acquire);
        if (n != seen) {
            seen = n;
            try read(core, q, &b);
        } else if (finished) break else std.Thread.yield() catch {};
    }
    thread.join();
    return (try oracle.check(gpa, q, &b)).ok();
}
test "wake-driven host always ends on the final state" {
    for (0..20) |_| try t.expect(try lastUpdateArrives(false));
}
test "negative control: without re-arming, the same host is left stale" {
    try t.expect(!try lastUpdateArrives(true));
}

test "negative control: the oracle rejects a dropped delta and a flipped status" {
    var gen = work.Gen.init(gpa, 4);
    defer gen.deinit();
    var oracle = work.Oracle.init(gpa);
    defer oracle.deinit();
    const deltas = try gen.snapshot(100);
    try oracle.apply(deltas);
    const core = try live.Core.create(gpa, null, null);
    defer core.destroy();
    _ = core.apply(deltas[0..99]);
    var b = try abi.Buffers.init(gpa, 10);
    defer b.deinit(gpa);
    const q = query(c.LV_ALL, 0, 10);
    try read(core, q, &b);
    try t.expect(!(try oracle.check(gpa, q, &b)).ok());
    _ = core.apply(deltas[99..]);
    try read(core, q, &b);
    try t.expect((try oracle.check(gpa, q, &b)).ok());
    b.rows[3].status = @mod(b.rows[3].status + 1, abi.status_count);
    try t.expectEqual(@as(u32, 1), (try oracle.check(gpa, q, &b)).wrong_rows);
}

// --- Characterisation of the shipped core ----------------------------------

fn todayVerdict(rows: usize) !work.Oracle.Verdict {
    var gen = work.Gen.init(gpa, 5);
    defer gen.deinit();
    var oracle = work.Oracle.init(gpa);
    defer oracle.deinit();
    const host = try today.Host.open(gpa, .coalesced);
    defer host.close();
    var b = try abi.Buffers.init(gpa, 40);
    defer b.deinit(gpa);
    const all = try gen.snapshot(rows);
    try oracle.apply(all);
    // One pump per 100 rows, 2 ms apart: the cache orders by arrival millisecond.
    var i: usize = 0;
    while (i < all.len) : (i += 100) {
        try host.enqueue(all[i..@min(all.len, i + 100)]);
        try host.pump();
        std.Thread.sleep(2 * std.time.ns_per_ms);
    }
    const q = query(c.LV_ALL, 0, 40);
    host.frame(q, &b);
    return oracle.check(gpa, q, &b);
}
test "shipped core: correct at 500 rows, newest rows missing at 600" {
    try t.expect((try todayVerdict(500)).ok());
    const v = try todayVerdict(600);
    try t.expectEqual(@as(u32, 40), v.wrong_rows);
    try t.expect(!v.counts_ok);
}

test "shipped core: workflow_runs deltas raise an event but are never stored" {
    const host = try today.Host.open(gpa, .coalesced);
    defer host.close();
    _ = try host.session.subscribe("workflow_runs", "{}");
    try host.fake.enqueue(.{ .row_upsert = .{
        .shape = try gpa.dupe(u8, "workflow_runs"),
        .pk = try gpa.dupe(u8, "r1"),
        .row_json = try gpa.dupe(u8, "{\"run_id\":\"r1\",\"status\":\"running\"}"),
    } });
    try host.session.tick();
    const json = try host.session.queryCache("workflow_runs", 500, 0);
    defer gpa.free(json);
    try t.expectEqualStrings("[]", json);
}
