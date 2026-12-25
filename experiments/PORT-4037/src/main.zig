//! history DB RUN find "state=failed model~mini"   when was this true?
//! history DB RUN at FRAME                         snapshot JSON for a frame
//! history DB RUN shipped FRAME|live               the same, from the shipped library
//! history DB RUN verify TRUTH.json                check all designs against the oracle
//! history DB RUN bench                            time all designs
const std = @import("std");
const hist = @import("history.zig");
const History = hist.History;
const Value = std.json.Value;
const Allocator = std.mem.Allocator;
// The shipped library, called exactly as the Swift app calls it.
const gui = @cImport(@cInclude("smithers.h"));
extern "c" fn setenv(name: [*:0]const u8, value: [*:0]const u8, overwrite: c_int) c_int;

var out_buf: [1 << 16]u8 = undefined;

pub fn main() !void {
    const gpa = std.heap.c_allocator;
    const args = try std.process.argsAlloc(gpa);
    if (args.len < 4) return usage();
    const db = try hist.Db.open(args[1]);
    defer db.close();
    var fw = std.fs.File.stdout().writerStreaming(&out_buf);
    const w = &fw.interface;
    defer w.flush() catch {};
    const cmd = args[3];
    if (std.mem.eql(u8, cmd, "verify") and args.len == 5) return verify(gpa, w, db, args[1], args[2], args[4]);
    if (std.mem.eql(u8, cmd, "bench")) return bench(gpa, w, db, args[1], args[2]);
    if (args.len != 5) return usage();
    if (std.mem.eql(u8, cmd, "shipped")) {
        const s = try Shipped.init(args[1], args[2]);
        defer s.deinit();
        const frame = if (std.mem.eql(u8, args[4], "live")) null else try std.fmt.parseInt(i64, args[4], 10);
        return w.print("{s}\n", .{try s.snapshot(gpa, frame)});
    }
    var h = try History.init(gpa, db, args[2]);
    defer h.deinit();
    if (try h.catchUp(std.math.maxInt(u32)) == 0) return error.RunNotFound;
    if (std.mem.eql(u8, cmd, "at")) {
        try h.snapshot(w, try std.fmt.parseInt(i64, args[4], 10));
        return w.writeByte('\n');
    }
    if (std.mem.eql(u8, cmd, "find")) return find(gpa, w, &h, args[4]);
    return usage();
}
fn usage() error{Usage} {
    std.debug.print("usage: history DB RUN find QUERY | at FRAME | shipped FRAME | verify TRUTH | bench\n", .{});
    return error.Usage;
}

const width = 72;
/// Plain text on purpose: it reads correctly in a terminal and a screen reader.
fn find(gpa: Allocator, w: *std.Io.Writer, h: *History, q: []const u8) !void {
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const hits = try h.ask(a, try hist.parseTerms(a, q));
    const n = h.frames.items.len;
    if (h.lost.items.len > 0) for (h.lost.items) |l| {
        try w.print("warning: frames {}-{} are unreadable in the database and are excluded\n", .{ h.frames.items[l.from].no, h.frames.items[l.to - 1].no });
    };
    if (hits.len == 0) return w.print("{s}: never true in {} frames\n", .{ q, n });
    var marks: [width]u8 = @splat('.');
    var frames: usize = 0;
    for (hits) |x| for (x.ranges) |r| {
        frames += r.to - r.from;
        for (r.from * width / n..(r.to - 1) * width / n + 1) |i| marks[i] = '#';
    };
    try w.print("{s}: {} element(s), {} element-frame(s) of {} frames\n[{s}]\n", .{ q, hits.len, frames, n, marks });
    for (hits[0..@min(hits.len, 12)]) |x| {
        try w.print("  {s}:", .{x.key});
        for (x.ranges[0..@min(x.ranges.len, 6)]) |r| try w.print(" {}-{}", .{ h.frames.items[r.from].no, h.frames.items[r.to - 1].no });
        if (x.ranges.len > 6) try w.print(" (+{} more)", .{x.ranges.len - 6});
        try w.writeByte('\n');
    }
    if (hits.len > 12) try w.print("  (+{} more elements)\n", .{hits.len - 12});
    const at = hits[0].ranges[0].from;
    try w.print("first true at frame {}. Changed in that frame:\n", .{h.frames.items[at].no});
    const ch = try h.changedAt(a, at);
    for (ch[0..@min(ch.len, 12)]) |x| try w.print("  {s}\n", .{x});
}

// --- the shipped implementation ------------------------------------------

const Shipped = struct {
    app: gui.smithers_app_t,
    client: gui.smithers_client_t,
    run: []const u8,

    fn init(db_path: [:0]const u8, run: []const u8) !Shipped {
        _ = setenv("SMITHERS_DB_PATH", db_path.ptr, 1);
        const app = gui.smithers_app_new(null) orelse return error.LibFailed;
        return .{ .app = app, .client = gui.smithers_client_new(app) orelse return error.LibFailed, .run = run };
    }
    fn deinit(self: Shipped) void {
        gui.smithers_client_free(self.client);
        gui.smithers_app_free(self.app);
    }
    fn snapshot(self: Shipped, a: Allocator, frame: ?i64) ![]const u8 {
        const req = try std.fmt.allocPrintSentinel(a, "{{\"runId\":{f},\"frameNo\":{f}}}", .{ std.json.fmt(self.run, .{}), std.json.fmt(frame, .{}) }, 0);
        var err: gui.smithers_error_s = undefined;
        const s = gui.smithers_client_call(self.client, "getDevToolsSnapshot", req.ptr, &err);
        defer gui.smithers_string_free(s);
        defer gui.smithers_error_free(err);
        if (err.code != 0) return error.ShippedCallFailed;
        return a.dupe(u8, s.ptr[0..s.len]);
    }
};

// --- verify ---------------------------------------------------------------

/// `tasks` = false ignores the per-task agent/label block, to separate a wrong
/// tree from stale task metadata.
fn same(x: Value, y: Value, tasks: bool) bool {
    if (std.meta.activeTag(x) != std.meta.activeTag(y)) return false;
    switch (x) {
        .object => |o| {
            if (o.count() != y.object.count()) return false;
            var it = o.iterator();
            while (it.next()) |e| {
                const v = y.object.get(e.key_ptr.*) orelse return false;
                if (!tasks and std.mem.eql(u8, e.key_ptr.*, "task")) continue;
                if (!same(e.value_ptr.*, v, tasks)) return false;
            }
            return true;
        },
        .array => |l| {
            if (l.items.len != y.array.items.len) return false;
            for (l.items, y.array.items) |p, q| if (!same(p, q, tasks)) return false;
            return true;
        },
        .string => |s| return std.mem.eql(u8, s, y.string),
        .integer => |i| return i == y.integer,
        .null => return true,
        .bool => |b| return b == y.bool,
        else => return false,
    }
}
fn rootMatches(a: Allocator, json: []const u8, want: Value, tasks: bool) bool {
    const got = std.json.parseFromSliceLeaky(Value, a, json, .{}) catch return false;
    return same(got.object.get("root") orelse return false, want, tasks);
}

/// Evaluate a query the only way the shipped API allows: fetch each frame, walk it.
fn walk(a: Allocator, n: Value, terms: []const hist.Term, at: u32, hits: *std.StringArrayHashMapUnmanaged(std.ArrayList(hist.Range))) !void {
    const p = n.object.get("props").?.object;
    const is_task = std.mem.eql(u8, n.object.get("type").?.string, "task");
    const ok = for (terms) |t| {
        // The snapshot payload carries no element tag, so `tag` is unanswerable.
        if (std.mem.eql(u8, t.key, "tag")) break false;
        if (std.mem.eql(u8, t.key, "state") and !is_task) break false;
        const v = p.get(t.key) orelse break false;
        if (!(if (t.contains) std.ascii.indexOfIgnoreCase(v.string, t.val) != null else std.mem.eql(u8, v.string, t.val))) break false;
    } else true;
    if (ok) {
        const id = if (p.get("id")) |v| v.string else "";
        const g = try hits.getOrPut(a, id);
        if (!g.found_existing) g.value_ptr.* = .empty;
        const l = g.value_ptr;
        if (l.items.len > 0 and l.items[l.items.len - 1].to >= at) {
            l.items[l.items.len - 1].to = at + 1;
        } else try l.append(a, .{ .from = at, .to = at + 1 });
    }
    for (n.object.get("children").?.array.items) |c| try walk(a, c, terms, at, hits);
}

fn cells(want: Value) usize {
    var n: usize = 0;
    var it = want.object.iterator();
    while (it.next()) |e| for (e.value_ptr.array.items) |r| {
        n += @intCast(r.array.items[1].integer - r.array.items[0].integer + 1);
    };
    return n;
}
fn overlap(want: Value, key: []const u8, ranges: []const hist.Range) usize {
    const w = want.object.get(key) orelse return 0;
    var n: usize = 0;
    for (ranges) |r| for (w.array.items) |x| {
        const lo = @max(r.from, @as(u32, @intCast(x.array.items[0].integer)));
        const hi = @min(r.to, @as(u32, @intCast(x.array.items[1].integer)) + 1);
        if (hi > lo) n += hi - lo;
    };
    return n;
}

fn verify(gpa: Allocator, w: *std.Io.Writer, db: hist.Db, path: [:0]const u8, run: []const u8, truth_path: []const u8) !void {
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const truth = (try std.json.parseFromSliceLeaky(Value, a, try std.fs.cwd().readFileAlloc(a, truth_path, 1 << 30), .{})).object;
    var h = try History.init(gpa, db, run);
    defer h.deinit();
    // Two uneven steps, so incremental ingestion is what gets verified.
    _ = try h.catchUp(37);
    while (try h.catchUp(701) > 0) {}
    var rep = try hist.Replayer.init(&h);
    defer rep.deinit();
    const shipped = try Shipped.init(path, run);
    defer shipped.deinit();

    var ok = [3]usize{ 0, 0, 0 }; // shipped, replay, index
    var refused = [3]usize{ 0, 0, 0 };
    var shipped_tree: usize = 0;
    const samples = truth.get("samples").?.array.items;
    for (samples) |s| {
        const f = s.object.get("f").?.integer;
        const want = s.object.get("root").?;
        if (shipped.snapshot(a, f)) |j| {
            ok[0] += @intFromBool(rootMatches(a, j, want, true));
            shipped_tree += @intFromBool(rootMatches(a, j, want, false));
        } else |_| refused[0] += 1;
        var b: std.Io.Writer.Allocating = .init(a);
        if (rep.snapshot(&b.writer, f)) ok[1] += @intFromBool(rootMatches(a, b.written(), want, true)) else |_| refused[1] += 1;
        var c: std.Io.Writer.Allocating = .init(a);
        if (h.snapshot(&c.writer, f)) ok[2] += @intFromBool(rootMatches(a, c.written(), want, true)) else |_| refused[2] += 1;
    }
    try w.print("snapshots (of {}): exact/wrong/refused\n", .{samples.len});
    for ([_][]const u8{ "shipped", "replay", "index" }, ok, refused) |n, o, r| try w.print("  {s:<8} {}/{}/{}\n", .{ n, o, samples.len - o - r, r });

    try w.print("  shipped, ignoring stale agent/label metadata: {} exact\n", .{shipped_tree});

    // One pass over every frame through the shipped API, for all queries.
    const queries = truth.get("queries").?.array.items;
    const maps = try a.alloc(std.StringArrayHashMapUnmanaged(std.ArrayList(hist.Range)), queries.len);
    for (maps) |*m| m.* = .empty;
    const terms = try a.alloc([]hist.Term, queries.len);
    for (terms, queries) |*t, q| t.* = try hist.parseTerms(a, q.object.get("q").?.string);
    var scratch = std.heap.ArenaAllocator.init(gpa);
    defer scratch.deinit();
    // Minutes of work on a long run, so only the shorter traces get this pass.
    const scan = h.frames.items.len <= 2000;
    if (scan) for (h.frames.items, 0..) |f, at| {
        _ = scratch.reset(.retain_capacity);
        const j = shipped.snapshot(scratch.allocator(), f.no) catch continue;
        const v = try std.json.parseFromSliceLeaky(Value, scratch.allocator(), j, .{ .allocate = .alloc_always });
        for (maps, terms) |*m, t| {
            const before = m.count();
            try walk(a, v.object.get("root").?, t, @intCast(at), m);
            for (m.keys()[before..]) |*k| k.* = try a.dupe(u8, k.*);
            if (m.count() > before) try m.reIndex(a);
        }
    };
    var all_ok = true;
    try w.writeAll("queries: truth cells; index missed/extra; per-frame scan of shipped API missed/extra\n");
    for (queries, terms, maps) |q, t, m| {
        const want = q.object.get("hits").?;
        const total = cells(want);
        var good: usize = 0;
        var got: usize = 0;
        for (try h.ask(a, t)) |x| {
            for (x.ranges) |r| got += r.to - r.from;
            good += overlap(want, x.key, x.ranges);
        }
        var sgood: usize = 0;
        var sgot: usize = 0;
        for (m.keys(), m.values()) |k, l| {
            for (l.items) |r| sgot += r.to - r.from;
            sgood += overlap(want, k, l.items);
        }
        var lost: usize = 0;
        for (h.lost.items) |l| lost += l.to - l.from;
        const tag = std.mem.startsWith(u8, q.object.get("q").?.string, "tag");
        try w.print("  {s:<38} {:>7}; {}/{}; ", .{ q.object.get("q").?.string, total, total - good, got - good });
        if (!scan) try w.writeAll("not run\n") else if (tag) try w.writeAll("not answerable\n") else try w.print("{}/{}\n", .{ total - sgood, sgot - sgood });
        // Missing hits are acceptable only inside frames reported unreadable.
        if (got != good or (total != good and lost == 0)) all_ok = false;
    }
    if (h.lost.items.len > 0) try w.print("unreadable frames reported: {any}\n", .{h.lost.items});
    if (ok[2] + refused[2] != samples.len or (refused[2] > 0 and h.lost.items.len == 0)) all_ok = false;
    try w.print("index verdict: {s}\n", .{if (all_ok) "PASS" else "FAIL"});
    if (!all_ok) {
        try w.flush();
        std.process.exit(1);
    }
}

// --- bench ----------------------------------------------------------------

fn ms(ns: u64) f64 {
    return @as(f64, @floatFromInt(ns)) / 1e6;
}
fn report(w: *std.Io.Writer, name: []const u8, t: []u64) !void {
    std.sort.pdq(u64, t, {}, std.sort.asc(u64));
    try w.print("  {s:<34} p50 {d:>9.3}  p95 {d:>9.3}  max {d:>9.3} ms  (n={})\n", .{ name, ms(t[t.len / 2]), ms(t[t.len * 95 / 100]), ms(t[t.len - 1]), t.len });
}

fn bench(gpa: Allocator, w: *std.Io.Writer, db: hist.Db, path: [:0]const u8, run: []const u8) !void {
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var clock = try std.time.Timer.start();

    // Floor for any design that re-reads the run per question: rows + JSON only.
    var floor: [5]u64 = undefined;
    for (&floor) |*t| {
        clock.reset();
        const st = try db.prepare("SELECT xml_json FROM _smithers_frames WHERE run_id=?1 ORDER BY frame_no", run, &.{});
        defer st.deinit();
        var s = std.heap.ArenaAllocator.init(gpa);
        defer s.deinit();
        while (try st.step()) {
            _ = s.reset(.retain_capacity);
            std.mem.doNotOptimizeAway(std.json.parseFromSliceLeaky(Value, s.allocator(), st.text(0), .{}) catch .null);
        }
        t.* = clock.read();
    }
    var builds: [5]u64 = undefined;
    for (&builds) |*t| {
        clock.reset();
        var x = try History.init(gpa, db, run);
        defer x.deinit();
        _ = try x.catchUp(std.math.maxInt(u32));
        t.* = clock.read();
    }
    // Live append: everything but the last 200 frames, then one at a time.
    var h = try History.init(gpa, db, run);
    defer h.deinit();
    const max = blk: {
        const st = try db.prepare("SELECT count(*) FROM _smithers_frames WHERE run_id=?1", run, &.{});
        defer st.deinit();
        _ = try st.step();
        break :blk @as(usize, @intCast(st.int(0)));
    };
    if (max < 100) return error.RunTooShort;
    const tail = @min(200, max / 4);
    _ = try h.catchUp(max - tail);
    const appends = try a.alloc(u64, tail);
    for (appends) |*t| {
        clock.reset();
        _ = try h.catchUp(1);
        t.* = clock.read();
    }

    var prng = std.Random.DefaultPrng.init(42);
    const r = prng.random();
    const jumps = try a.alloc(i64, 200);
    for (jumps) |*j| j.* = @intCast(r.uintLessThan(usize, max - 1));
    const start: i64 = @intCast(max / 2);

    const shipped = try Shipped.init(path, run);
    defer shipped.deinit();
    var rep = try hist.Replayer.init(&h);
    defer rep.deinit();
    const t = try a.alloc(u64, 200);
    var buf: std.Io.Writer.Allocating = .init(gpa);
    defer buf.deinit();
    var s = std.heap.ArenaAllocator.init(gpa);
    defer s.deinit();

    try w.print("frames {}, attempts index {} tasks, resident index {d:.1} MiB\n", .{ max, h.spans.count(), @as(f64, @floatFromInt(h.bytes())) / 1048576 });
    try w.writeAll("snapshot at a random frame\n");
    for (jumps, t) |j, *x| {
        _ = s.reset(.retain_capacity);
        clock.reset();
        std.mem.doNotOptimizeAway(try shipped.snapshot(s.allocator(), j));
        x.* = clock.read();
    }
    try report(w, "A shipped getDevToolsSnapshot", t);
    var sum: u64 = 0;
    for (t) |x| sum += x;
    const mean_shipped = sum / t.len;
    for (jumps, t) |j, *x| {
        buf.clearRetainingCapacity();
        clock.reset();
        try rep.snapshot(&buf.writer, j);
        x.* = clock.read();
    }
    try report(w, "B cached native replay", t);
    for (jumps, t) |j, *x| {
        buf.clearRetainingCapacity();
        clock.reset();
        try h.snapshot(&buf.writer, j);
        x.* = clock.read();
    }
    try report(w, "C temporal index", t);
    try w.writeAll("snapshot while stepping backwards one frame at a time\n");
    for (t, 0..) |*x, i| {
        _ = s.reset(.retain_capacity);
        clock.reset();
        std.mem.doNotOptimizeAway(try shipped.snapshot(s.allocator(), @max(0, start - @as(i64, @intCast(i)))));
        x.* = clock.read();
    }
    try report(w, "A shipped getDevToolsSnapshot", t);
    for (t, 0..) |*x, i| {
        buf.clearRetainingCapacity();
        clock.reset();
        try rep.snapshot(&buf.writer, @max(0, start - @as(i64, @intCast(i))));
        x.* = clock.read();
    }
    try report(w, "B cached native replay", t);
    for (t, 0..) |*x, i| {
        buf.clearRetainingCapacity();
        clock.reset();
        try h.snapshot(&buf.writer, @max(0, start - @as(i64, @intCast(i))));
        x.* = clock.read();
    }
    try report(w, "C temporal index", t);

    try w.writeAll("whole-run question\n");
    if (max <= 2000) {
        clock.reset();
        for (h.frames.items) |f| {
            _ = s.reset(.retain_capacity);
            std.mem.doNotOptimizeAway(try shipped.snapshot(s.allocator(), f.no));
        }
        try w.print("  A shipped API, one call per frame: {d:.0} ms (measured, n=1, before any matching)\n", .{ms(clock.read())});
    } else try w.print("  A shipped API, one call per frame: {d:.0} ms (EXTRAPOLATED: mean call x {} frames)\n", .{ ms(mean_shipped * max), max });
    var sql: [50]u64 = undefined;
    for (&sql) |*x| {
        clock.reset();
        const st = try db.prepare("SELECT node_id, started_at_ms, finished_at_ms FROM _smithers_attempts WHERE run_id=?1 AND state='failed'", run, &.{});
        defer st.deinit();
        while (try st.step()) std.mem.doNotOptimizeAway(st.int(1));
        x.* = clock.read();
    }
    try report(w, "B SQL over attempts (state only)", &sql);
    try report(w, "B floor: read + parse rows", &floor);
    try report(w, "B rebuild index per question", &builds);
    for ([_][]const u8{ "state=failed", "model=fallback-mini", "state=failed model~mini", "text~ratelimit", "text~e", "state=running", "model=never-used" }) |q| {
        const qt = try a.alloc(u64, 50);
        var hits: usize = 0;
        for (qt) |*x| {
            _ = s.reset(.retain_capacity);
            clock.reset();
            hits = (try h.ask(s.allocator(), try hist.parseTerms(s.allocator(), q))).len;
            x.* = clock.read();
        }
        try report(w, try std.fmt.allocPrint(a, "C {s} [{}]", .{ q, hits }), qt);
    }
    try w.writeAll("keeping the index current\n");
    try report(w, "C append one live frame", appends);
}
