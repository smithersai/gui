//! Side-by-side benchmark. Same bytes in, same frame out, every frame of
//! interest checked against the oracle. Usage: bench <scratch-dir> [quick]
const std = @import("std");
const abi = @import("abi.zig");
const live = @import("liveview.zig");
const sqlite = @import("sqlite_window.zig");
const today = @import("today.zig");
const work = @import("workload.zig");
const poc = @import("ffi_poc");
const c = abi.c;

const gpa = std.heap.c_allocator;
const screen = 40; // rows visible at once
var scratch: []const u8 = undefined;
var serial: usize = 0;

const Kind = enum { today, coalesced, sqlite, liveview };

const Engine = union(Kind) {
    today: *today.Host,
    coalesced: *today.Host,
    sqlite: *sqlite.Store,
    liveview: *live.Core,

    fn open(kind: Kind) !Engine {
        return switch (kind) {
            .today => .{ .today = try today.Host.open(gpa, .per_event) },
            .coalesced => .{ .coalesced = try today.Host.open(gpa, .coalesced) },
            .sqlite => .{ .sqlite = try sqlite.Store.open(gpa, try dbPath()) },
            .liveview => .{ .liveview = try live.Core.create(gpa, null, null) },
        };
    }
    fn close(self: Engine) void {
        switch (self) {
            .today, .coalesced => |h| h.close(),
            .sqlite => |s| s.close(),
            .liveview => |l| l.destroy(),
        }
    }
    fn prepare(self: Engine, d: []const abi.Delta) !void {
        switch (self) {
            .today, .coalesced => |h| try h.enqueue(d),
            else => {},
        }
    }
    /// Everything between "bytes arrived" and "host may draw".
    fn ingest(self: Engine, d: []const abi.Delta) !void {
        switch (self) {
            .today, .coalesced => |h| try h.pump(),
            .sqlite => |s| _ = try s.apply(d),
            .liveview => |l| _ = l.apply(d),
        }
    }
    fn frame(self: Engine, q: abi.Query, b: *abi.Buffers) !void {
        switch (self) {
            .today, .coalesced => |h| h.frame(q, b),
            .sqlite => |s| try s.frame(q, &b.frame, b.rows, b.text),
            .liveview => |l| if (l.frame(q, &b.frame, b.rows, b.text) != c.LV_OK) return error.Frame,
        }
    }
};

/// Fresh file per run; nothing is ever deleted.
fn dbPath() ![:0]const u8 {
    serial += 1;
    return std.fmt.allocPrintSentinel(gpa, "{s}/bench-{d}-{d}.db", .{ scratch, std.time.milliTimestamp(), serial }, 0);
}

fn query(first: u32) abi.Query {
    return .{ .status = c.LV_ALL, .first = first, .count = screen, .reserved = 0, .since_revision = 0 };
}

const Stats = struct {
    ns: []u64,
    fn at(s: Stats, permille: usize) f64 {
        std.mem.sort(u64, s.ns, {}, std.sort.asc(u64));
        return ms(s.ns[@min(s.ns.len - 1, s.ns.len * permille / 1000)]);
    }
};
fn ms(ns: u64) f64 {
    return @as(f64, @floatFromInt(ns)) / 1e6;
}
fn verdict(v: work.Oracle.Verdict, buf: []u8) []const u8 {
    if (v.ok()) return "correct";
    return std.fmt.bufPrint(buf, "WRONG {d}/{d} rows{s}", .{ v.wrong_rows, v.expected_rows, if (v.counts_ok) "" else ", counts" }) catch "WRONG";
}

/// Reconnect: N rows land in chunks of 1000; time until the screen is right.
fn reconnect(kind: Kind, n: usize, out: *std.Io.Writer) !void {
    var times: [5]u64 = undefined;
    const reps: usize = if (kind == .today and n > 500) 1 else 5;
    var text: [64]u8 = undefined;
    var word: []const u8 = "";
    for (times[0..reps]) |*slot| {
        var gen = work.Gen.init(gpa, 42);
        defer gen.deinit();
        const rows = try gen.snapshot(n);
        const e = try Engine.open(kind);
        defer e.close();
        var b = try abi.Buffers.init(gpa, screen);
        defer b.deinit(gpa);
        var total: u64 = 0;
        var i: usize = 0;
        while (i < n) : (i += 1000) {
            const part = rows[i..@min(n, i + 1000)];
            try e.prepare(part);
            var t = try std.time.Timer.start();
            try e.ingest(part);
            try e.frame(query(0), &b);
            total += t.read();
        }
        slot.* = total;
        var oracle = work.Oracle.init(gpa);
        defer oracle.deinit();
        try oracle.apply(rows);
        word = verdict(try oracle.check(gpa, query(0), &b), &text);
    }
    const s = Stats{ .ns = times[0..reps] };
    try out.print("| {d} | {s} | {d:.2} | {d:.2} | {s} |\n", .{ n, @tagName(kind), s.at(500), s.at(1000), word });
    try out.flush();
}

/// Live traffic: `burst` deltas between two display frames.
fn steady(kind: Kind, n: usize, burst: usize, frames: usize, out: *std.Io.Writer) !void {
    var gen = work.Gen.init(gpa, 7);
    defer gen.deinit();
    var oracle = work.Oracle.init(gpa);
    defer oracle.deinit();
    const e = try Engine.open(kind);
    defer e.close();
    var b = try abi.Buffers.init(gpa, screen);
    defer b.deinit(gpa);
    const seed = try gen.snapshot(n);
    try oracle.apply(seed);
    if (kind == .today) { // load without paying the per-event reload
        e.today.mode = .coalesced;
        try e.prepare(seed);
        try e.ingest(seed);
        e.today.mode = .per_event;
    } else {
        try e.prepare(seed);
        try e.ingest(seed);
    }
    var population = n;
    const fresh = try gpa.alloc(u64, frames);
    defer gpa.free(fresh);
    const ui = try gpa.alloc(u64, frames);
    defer gpa.free(ui);
    var wrong: usize = 0;
    var checked: usize = 0;
    for (0..frames) |f| {
        const d = try gen.live(&population, burst);
        try oracle.apply(d);
        try e.prepare(d);
        // Real batches arrive milliseconds apart; the shipped cache orders by that.
        std.Thread.sleep(std.time.ns_per_ms);
        var t = try std.time.Timer.start();
        try e.ingest(d);
        const mid = t.read();
        try e.frame(query(0), &b);
        fresh[f] = t.read();
        ui[f] = fresh[f] - mid;
        if (f % @max(1, frames / 20) == 0) {
            checked += 1;
            if (!(try oracle.check(gpa, query(0), &b)).ok()) wrong += 1;
        }
    }
    const a = Stats{ .ns = fresh };
    const u = Stats{ .ns = ui };
    try out.print("| {d} | {d} | {s} | {d:.3} | {d:.3} | {d:.3} | {d:.3} | {d}/{d} |\n", .{
        n, burst, @tagName(kind), a.at(500), a.at(990), u.at(500), u.at(990), checked - wrong, checked,
    });
    try out.flush();
}

/// Jump to any scroll position in a large list.
fn scroll(kind: Kind, n: usize, out: *std.Io.Writer) !void {
    var gen = work.Gen.init(gpa, 9);
    defer gen.deinit();
    var oracle = work.Oracle.init(gpa);
    defer oracle.deinit();
    const rows = try gen.snapshot(n);
    try oracle.apply(rows);
    const e = try Engine.open(kind);
    defer e.close();
    var b = try abi.Buffers.init(gpa, screen);
    defer b.deinit(gpa);
    try e.ingest(rows);
    for ([_]usize{ 0, 50, 99 }) |pct| {
        const q = query(@intCast(n * pct / 100));
        var times: [200]u64 = undefined;
        for (&times) |*x| {
            var t = try std.time.Timer.start();
            try e.frame(q, &b);
            x.* = t.read();
        }
        var text: [64]u8 = undefined;
        const s = Stats{ .ns = &times };
        try out.print("| {d} | {d}% | {s} | {d:.4} | {d:.4} | {s} |\n", .{
            n, pct, @tagName(kind), s.at(500), s.at(990), verdict(try oracle.check(gpa, q, &b), &text),
        });
    }
    try out.flush();
}

/// UI-thread stall while a whole snapshot is ingested on another thread.
fn contention(kind: Kind, n: usize, out: *std.Io.Writer) !void {
    var gen = work.Gen.init(gpa, 11);
    defer gen.deinit();
    const rows = try gen.snapshot(n);
    const e = try Engine.open(kind);
    defer e.close();
    var b = try abi.Buffers.init(gpa, screen);
    defer b.deinit(gpa);
    const Producer = struct {
        done: std.atomic.Value(bool) = .init(false),
        ns: u64 = 0,
        fn go(self: *@This(), engine: Engine, all: []const abi.Delta) void {
            var t = std.time.Timer.start() catch unreachable;
            engine.ingest(all) catch unreachable;
            self.ns = t.read();
            self.done.store(true, .release);
        }
    };
    var p: Producer = .{};
    const thread = try std.Thread.spawn(.{}, Producer.go, .{ &p, e, rows });
    var times: std.ArrayList(u64) = .empty;
    defer times.deinit(gpa);
    var first_rows: u64 = 0;
    var since = try std.time.Timer.start();
    while (!p.done.load(.acquire)) {
        var t = try std.time.Timer.start();
        try e.frame(query(0), &b);
        try times.append(gpa, t.read());
        if (first_rows == 0 and b.frame.row_count > 0) first_rows = since.read();
        std.Thread.sleep(std.time.ns_per_ms);
    }
    thread.join();
    if (first_rows == 0) first_rows = p.ns;
    const s = Stats{ .ns = times.items };
    try out.print("| {d} | {s} | {d:.1} | {d:.1} | {d:.3} | {d:.3} | {d} |\n", .{
        n, @tagName(kind), ms(p.ns), ms(first_rows), s.at(990), s.at(1000), times.items.len,
    });
    try out.flush();
}

/// Relaunch with no network: how soon does the last-known list appear?
fn relaunch(n: usize, out: *std.Io.Writer) !void {
    var gen = work.Gen.init(gpa, 13);
    defer gen.deinit();
    const rows = try gen.snapshot(n);
    var oracle = work.Oracle.init(gpa);
    defer oracle.deinit();
    try oracle.apply(rows);
    const path = try dbPath();
    {
        const s = try sqlite.Store.open(gpa, path);
        _ = try s.apply(rows);
        s.close();
    }
    var b = try abi.Buffers.init(gpa, screen);
    defer b.deinit(gpa);
    var times: [20]u64 = undefined;
    for (&times) |*x| {
        var t = try std.time.Timer.start();
        const s = try sqlite.Store.open(gpa, path);
        try s.frame(query(0), &b.frame, b.rows, b.text);
        x.* = t.read();
        s.close();
    }
    var text: [64]u8 = undefined;
    var st = Stats{ .ns = &times };
    try out.print("| {d} | sqlite | {d:.2} | {d:.2} | {s} |\n", .{ n, st.at(500), st.at(1000), verdict(try oracle.check(gpa, query(0), &b), &text) });
    var again: [5]u64 = undefined;
    for (&again) |*x| {
        const l = try live.Core.create(gpa, null, null);
        defer l.destroy();
        var t = try std.time.Timer.start();
        _ = l.apply(rows); // optimistic: file read not charged
        _ = l.frame(query(0), &b.frame, b.rows, b.text);
        x.* = t.read();
    }
    st = .{ .ns = &again };
    try out.print("| {d} | liveview | {d:.2} | {d:.2} | {s} |\n", .{ n, st.at(500), st.at(1000), verdict(try oracle.check(gpa, query(0), &b), &text) });
    try out.flush();
}

/// The PoC's own contract: one callback per tick, with an unbounded queue.
const Hop = struct {
    var gate: std.Thread.ResetEvent = .{};
    var calls: std.atomic.Value(u64) = .init(0);
    var last: std.atomic.Value(u64) = .init(0);
    fn onTick(value: u64, _: ?*anyopaque) callconv(.c) void {
        gate.wait();
        last.store(value, .release);
        _ = calls.fetchAdd(1, .release);
    }
    fn onWake(_: ?*anyopaque) callconv(.c) void {
        _ = wakes.fetchAdd(1, .release);
    }
    var wakes: std.atomic.Value(u64) = .init(0);
};
fn suspended(n: usize, out: *std.Io.Writer) !void {
    const s = try poc.Session.create(gpa);
    _ = try s.subscribe(&Hop.onTick, null);
    for (0..n) |_| _ = s.tick();
    Hop.gate.set();
    while (Hop.last.load(.acquire) != n) std.Thread.yield() catch {};
    s.destroy();
    try out.print("| zig-swift-ffi PoC | {d} | {d} |\n", .{ n, Hop.calls.load(.acquire) });

    var gen = work.Gen.init(gpa, 17);
    defer gen.deinit();
    const l = try live.Core.create(gpa, Hop.onWake, null);
    defer l.destroy();
    for (0..n) |i| _ = l.apply(&.{try gen.run(i % 1000)});
    try out.print("| liveview | {d} | {d} |\n", .{ n, Hop.wakes.swap(0, .acq_rel) });
    const db = try sqlite.Store.open(gpa, try dbPath());
    defer db.close();
    db.wake = Hop.onWake;
    var i: usize = 0;
    while (i < n) : (i += 1000) _ = try db.apply(try gen.snapshot(1000));
    try out.print("| sqlite | {d} | {d} |\n", .{ n, Hop.wakes.load(.acquire) });
    try out.flush();
}

pub fn main() !void {
    const args = try std.process.argsAlloc(gpa);
    if (args.len < 2) return error.PassAScratchDirectory;
    scratch = args[1];
    const quick = args.len > 2;
    var buf: [4096]u8 = undefined;
    var file = std.fs.File.stdout().writer(&buf);
    const out = &file.interface;
    const all = [_]Kind{ .today, .coalesced, .sqlite, .liveview };
    const big: usize = if (quick) 5_000 else 100_000;

    try out.writeAll("## Reconnect: ms from first bytes to a settled screen\n| runs | engine | p50 | max | screen |\n|---|---|---|---|---|\n");
    for ([_]usize{ 100, 500, 1000, 5000 }) |n| for (all) |k| {
        if (quick and k == .today and n > 1000) continue;
        try reconnect(k, n, out);
    };
    for (all[1..]) |k| try reconnect(k, big, out);

    try out.writeAll("\n## Live traffic: ms per frame\n| runs | deltas/frame | engine | fresh p50 | fresh p99 | ui p50 | ui p99 | correct |\n|---|---|---|---|---|---|---|---|\n");
    for ([_]usize{ 250, 5000 }) |n| for ([_]usize{ 1, 50 }) |burst| for (all) |k| {
        try steady(k, n, burst, if (k == .today and burst > 1) 20 else 200, out);
    };
    for ([_]usize{ 1, 50, 1000 }) |burst| for (all[1..]) |k| try steady(k, big, burst, 200, out);

    try out.writeAll("\n## Jump to a scroll position: UI-thread ms\n| runs | position | engine | p50 | p99 | rows |\n|---|---|---|---|---|---|\n");
    for ([_]usize{ 5000, big }) |n| for (all[2..]) |k| try scroll(k, n, out);

    try out.writeAll("\n## UI thread during one uninterrupted ingest: ms\n| runs | engine | ingest | first rows | frame p99 | frame max | frames |\n|---|---|---|---|---|---|---|\n");
    for ([_]usize{ 5000, big }) |n| for (all[2..]) |k| try contention(k, n, out);

    try out.writeAll("\n## Offline relaunch: ms to the last-known screen\n| runs | engine | p50 | max | screen |\n|---|---|---|---|---|\n");
    for ([_]usize{ 5000, big }) |n| try relaunch(n, out);

    try out.writeAll("\n## Host suspended while updates arrive\n| contract | updates | callbacks owed on resume |\n|---|---|---|\n");
    try suspended(if (quick) 10_000 else 1_000_000, out);
}
