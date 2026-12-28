//! `zig build bench`. Prints one table with the measured numbers next to their budgets.
//! Every timed part runs three times and the best run counts, because the machine is shared.
const std = @import("std");
const core_module = @import("core");
const Core = core_module.Core;
const Allocator = std.mem.Allocator;
const Io = std.Io;

const deltas = 1_000_000;
const lookups = 1_000_000;
const runs = 3;

/// Counts live bytes.
const Counter = struct {
    child: Allocator,
    live: usize = 0,

    fn allocator(self: *Counter) Allocator {
        return .{ .ptr = self, .vtable = &.{ .alloc = alloc, .resize = resize, .remap = remap, .free = free } };
    }
    fn alloc(ctx: *anyopaque, len: usize, alignment: std.mem.Alignment, address: usize) ?[*]u8 {
        const self: *Counter = @ptrCast(@alignCast(ctx));
        const result = self.child.rawAlloc(len, alignment, address) orelse return null;
        self.live += len;
        return result;
    }
    fn resize(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, len: usize, address: usize) bool {
        const self: *Counter = @ptrCast(@alignCast(ctx));
        if (!self.child.rawResize(memory, alignment, len, address)) return false;
        self.live = self.live - memory.len + len;
        return true;
    }
    fn remap(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, len: usize, address: usize) ?[*]u8 {
        const self: *Counter = @ptrCast(@alignCast(ctx));
        const result = self.child.rawRemap(memory, alignment, len, address) orelse return null;
        self.live = self.live - memory.len + len;
        return result;
    }
    fn free(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, address: usize) void {
        const self: *Counter = @ptrCast(@alignCast(ctx));
        self.child.rawFree(memory, alignment, address);
        self.live -= memory.len;
    }
};

const Bench = struct {
    io: Io,
    gpa: Allocator,
    arena: Allocator,

    fn now(self: Bench) i96 {
        return Io.Clock.awake.now(self.io).toNanoseconds();
    }

    fn start(self: Bench, gpa: Allocator) !*Core {
        _ = self;
        const core = try Core.create(gpa, @splat(3));
        try core.opened("");
        while (try core.nextOut()) |_| {}
        try core.ingest("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e\",\"cursor\":1}");
        try core.ingest("{\"t\":\"rows\",\"cursor\":1,\"full\":true,\"put\":[]}");
        return core;
    }
};

fn print(comptime format: []const u8, args: anytype) void {
    std.debug.print(format, args);
}

fn line(name: []const u8, value: f64, unit: []const u8, budget: ?f64) void {
    if (budget) |limit| {
        print("| {s: <52} | {d: >10.3} {s: <5} | {d: >8.0} {s: <5} | {s} |\n", .{ name, value, unit, limit, unit, if (value < limit) "yes" else "NO " });
    } else print("| {s: <52} | {d: >10.3} {s: <5} | {s: >8} {s: <5} |     |\n", .{ name, value, unit, "", "" });
}

const Shape = enum { markdown, paragraph, code };

/// The text of a long answer, five bytes per delta.
fn message(arena: Allocator, shape: Shape) ![]u8 {
    const text = try arena.alloc(u8, deltas * 5);
    const sample = switch (shape) {
        .markdown => "## Plan\n\nThe **core** parses `text` once and [links](https://a.b/c) stay.\n\n- first point\n- second point with *stress*\n\n" ++
            "```zig\nconst a = 1;\nconst b = a + 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n1. one\n2. two\n\n",
        .paragraph => "words of one endless paragraph ",
        .code => "    const value = compute(a, b);\n",
    };
    for (text, 0..) |*c, i| c.* = sample[i % sample.len];
    if (shape == .code) @memcpy(text[0..6], "```zig");
    if (shape == .code) text[6] = '\n';
    return text;
}

fn benchDeltas(bench: Bench, shape: Shape) !void {
    const text = try message(bench.arena, shape);
    const frames = try bench.arena.alloc([]const u8, deltas);
    for (frames, 0..) |*frame, i| {
        const quoted = try std.json.Stringify.valueAlloc(bench.arena, text[i * 5 ..][0..5], .{});
        frame.* = try std.fmt.allocPrint(bench.arena, "{{\"t\":\"text\",\"item\":\"i_1\",\"at\":{d},\"s\":{s}}}", .{ i * 5, quoted });
    }
    const times = try bench.arena.alloc(u32, deltas);
    var mean: f64 = std.math.inf(f64);
    var p99: u32 = std.math.maxInt(u32);
    var worst: u32 = std.math.maxInt(u32);
    for (0..runs) |_| {
        const core = try bench.start(bench.gpa);
        defer core.destroy();
        _ = try core.openTimeline("s_1");
        while (try core.nextOut()) |_| {}
        try core.ingest("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_1\",1,{\"n\":1,\"kind\":\"say\",\"live\":true},\"\"]],\"more\":false}");
        const begin = bench.now();
        var last = begin;
        for (frames, times) |frame, *time| {
            try core.ingest(frame);
            const at = bench.now();
            time.* = @intCast(@min(at - last, std.math.maxInt(u32)));
            last = at;
        }
        mean = @min(mean, @as(f64, @floatFromInt(last - begin)) / deltas / 1000);
        std.mem.sort(u32, times, {}, std.sort.asc(u32));
        p99 = @min(p99, times[deltas * 99 / 100]);
        worst = @min(worst, times[deltas - 1]);
    }
    const name = @tagName(shape);
    var buffer: [64]u8 = undefined;
    line(try std.fmt.bufPrint(&buffer, "one delta, 1M into 5 MB of {s}, mean", .{name}), mean, "us", 2);
    line(try std.fmt.bufPrint(&buffer, "one delta, 1M into 5 MB of {s}, p99", .{name}), @as(f64, @floatFromInt(p99)) / 1000, "us", 20);
    line(try std.fmt.bufPrint(&buffer, "one delta, 1M into 5 MB of {s}, max", .{name}), @as(f64, @floatFromInt(worst)) / 1000, "us", null);
    if (shape != .markdown) return;
    var best: i96 = std.math.maxInt(i96);
    var rows: std.ArrayList(core_module.abi.Row) = .empty;
    for (0..runs) |_| {
        rows.clearRetainingCapacity();
        var state: core_module.blocks.State = .{};
        const begin = bench.now();
        try core_module.blocks.parse(bench.arena, text, 0, &state, &rows);
        best = @min(best, bench.now() - begin);
    }
    line("for comparison: parse all 5 MB again for one delta", @as(f64, @floatFromInt(best)) / 1000, "us", null);
}

/// Pages of `per_page` items, newest first, the way a client asks for them.
fn pages(arena: Allocator, items: usize, per_page: usize, text: []const u8) ![]const []const u8 {
    const quoted = try std.json.Stringify.valueAlloc(arena, text, .{});
    const count = items / per_page;
    const result = try arena.alloc([]const u8, count);
    for (result, 0..) |*frame, page| {
        const first = items - (page + 1) * per_page;
        var out: std.ArrayList(u8) = .empty;
        try out.appendSlice(arena, "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[");
        for (first..first + per_page) |n| {
            if (n > first) try out.append(arena, ',');
            try out.print(arena, "[\"i_{d}\",1,{{\"scope\":\"s_1\",\"n\":{d},\"kind\":\"say\",\"len\":{d},\"live\":false}},{s}]", .{ n, n, text.len, quoted });
        }
        try out.print(arena, "],\"more\":{}}}", .{page + 1 < count});
        frame.* = out.items;
    }
    return result;
}

fn load(bench: Bench, core: *Core, frames: []const []const u8) !u32 {
    _ = bench;
    const timeline = try core.openTimeline("s_1");
    for (frames) |frame| {
        while (try core.nextOut()) |_| {}
        try core.ingest(frame);
        _ = core.moreTimeline(timeline);
    }
    return timeline;
}

fn benchConversation(bench: Bench) !void {
    // Eight rows and about 300 bytes per message, 12,500 messages.
    const text = "## Result\n\nThe change is in `core.zig` and it **works**. Every test passes on both machines.\n\n" ++
        "- first point of the list\n- second point of the list\n\n```sh\nzig build test\n```\n\nOne more paragraph with a [link](https://a.b/c).\n\n> A quote.\n\nThe end.";
    const frames = try pages(bench.arena, 12_600, 200, text);
    var bytes: usize = 0;
    for (frames) |frame| bytes += frame.len;
    var best: i96 = std.math.maxInt(i96);
    var rows: usize = 0;
    for (0..runs) |_| {
        const core = try bench.start(bench.gpa);
        defer core.destroy();
        const begin = bench.now();
        const timeline = try load(bench, core, frames);
        best = @min(best, bench.now() - begin);
        rows = core.timelineAt(timeline).?.rows.items.len;
    }
    const ms = @as(f64, @floatFromInt(best)) / 1e6;
    var buffer: [64]u8 = undefined;
    line(try std.fmt.bufPrint(&buffer, "ingest a conversation of {d} rows, {d} pages", .{ rows, frames.len }), ms, "ms", null);
    line("  per row", ms * 1e6 / @as(f64, @floatFromInt(rows)), "ns", null);
    line("  throughput", @as(f64, @floatFromInt(bytes)) / 1e6 / (ms / 1000), "MB/s", null);
}

fn benchLookups(bench: Bench) !void {
    var text: std.ArrayList(u8) = .empty;
    for (0..50) |_| try text.appendSlice(bench.arena, "- a point of the list\n");
    const frames = try pages(bench.arena, 20_000, 200, text.items);
    var counter: Counter = .{ .child = bench.gpa };
    const core = try bench.start(counter.allocator());
    defer core.destroy();
    const timeline = try load(bench, core, frames);
    const lines = core.timelineAt(timeline).?;
    const rows = lines.rows.items;
    std.debug.assert(rows.len == 1_000_000);

    var prng: std.Random.DefaultPrng = .init(9);
    const random = prng.random();
    const height = core.rowY(timeline, std.math.maxInt(u32));
    const places = try bench.arena.alloc(f64, lookups);
    for (places) |*y| y.* = random.float(f64) * height;
    const keys = try bench.arena.alloc(u64, lookups);
    for (keys) |*key| key.* = rows[random.uintLessThan(usize, rows.len)].key;

    var find: i96 = std.math.maxInt(i96);
    var measure: i96 = std.math.maxInt(i96);
    var place: i96 = std.math.maxInt(i96);
    var sum: f64 = 0;
    for (0..runs) |run| {
        var begin = bench.now();
        for (places) |y| sum += @floatFromInt(core.rowAtY(timeline, y));
        find = @min(find, bench.now() - begin);
        begin = bench.now();
        for (keys, 0..) |key, i| core.measured(timeline, key, @floatFromInt(20 + (i + run) % 90));
        measure = @min(measure, bench.now() - begin);
        begin = bench.now();
        for (keys) |key| sum += core.rowY(timeline, @truncate(key % 1_000_000));
        place = @min(place, bench.now() - begin);
    }
    std.mem.doNotOptimizeAway(sum);
    const each = 1000 * lookups;
    line("sm_row_at_y at 1M rows, random", @as(f64, @floatFromInt(find)) / each, "us", 1);
    line("sm_measured at 1M rows, random", @as(f64, @floatFromInt(measure)) / each, "us", 1);
    line("sm_row_y at 1M rows, random", @as(f64, @floatFromInt(place)) / each, "us", 1);
    const all: f64 = @floatFromInt(counter.live);
    const texts: f64 = @floatFromInt(text.items.len * 20_000);
    line("bytes per row without the text, spare room included", (all - texts) / 1e6, "B", null);
    line("bytes per row with the text", all / 1e6, "B", null);
}

pub fn main(init: std.process.Init) !void {
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    var arena: std.heap.ArenaAllocator = .init(std.heap.c_allocator);
    defer arena.deinit();
    const bench: Bench = .{ .io = init.io, .gpa = std.heap.c_allocator, .arena = arena.allocator() };
    print("Mode {t}, best of {d} runs\n\n", .{ @import("builtin").mode, runs });
    print("| {s: <52} | {s: >16} | {s: >14} | met |\n", .{ "What", "Measured", "Budget" });
    print("|{s:-<54}|{s:->18}|{s:->16}|-----|\n", .{ "", "", "" });
    for ([_]Shape{ .markdown, .paragraph, .code }) |shape| {
        try benchDeltas(bench, shape);
        _ = arena.reset(.retain_capacity);
    }
    try benchConversation(bench);
    _ = arena.reset(.retain_capacity);
    try benchLookups(bench);
    if (args.len > 1) {
        const stat = try Io.Dir.cwd().statFile(init.io, args[1], .{});
        line("smithers_core.wasm", @as(f64, @floatFromInt(stat.size)) / 1000, "KB", 250);
    }
}
