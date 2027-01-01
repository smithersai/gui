//! CLI used by run.py. Each `cold` call is a new process, as after iOS has
//! killed the app; `seed` and `write` exit without closing, for the same reason.
const std = @import("std");
const fixture = @import("fixture.zig");
const client = @import("client.zig");
const baselines = @import("baselines.zig");
const sqlite = @import("sqlite_store.zig");
const glance = @import("glance_store.zig");
const Row = @import("row.zig").Row;

const gpa = std.heap.c_allocator;
const scope = "engine/default/user/1";
const tick = 100;
const Engine = enum { poc, today, oneline, sqlite, glance };

fn say(comptime fmt: []const u8, args: anytype) !void {
    var buf: [256]u8 = undefined;
    var w = std.fs.File.stdout().writer(&buf);
    try w.interface.print(fmt, args);
    try w.interface.flush();
}

fn load(e: Engine, dir: []const u8, rows: []const Row, acks: bool) !void {
    var p = if (e == .poc) try baselines.Poc.open(gpa, dir) else undefined;
    var c = if (e == .today or e == .oneline) try baselines.Production.open(gpa, dir, if (e == .today) .memory else .file) else undefined;
    const s = if (e == .sqlite) try sqlite.Store.open(gpa, dir, scope) else undefined;
    const g = if (e == .glance) try glance.Store.open(gpa, dir, scope, .{}) else undefined;
    var at: usize = 0;
    while (at < rows.len) : (at += tick) {
        const batch = rows[at..@min(at + tick, rows.len)];
        switch (e) {
            .poc => for (batch, at..) |r, i| try p.insert(i, r.json.?),
            .today, .oneline => try c.apply(batch),
            .sqlite => try s.apply(batch, 1),
            .glance => try g.apply(batch, 1),
        }
        if (acks) try say("{d}\n", .{at / tick + 1});
    }
}

fn cold(e: Engine, dir: []const u8) !void {
    var arena = std.heap.ArenaAllocator.init(gpa);
    var t = try std.time.Timer.start();
    const json = switch (e) {
        .poc => blk: {
            var p = try baselines.Poc.open(gpa, dir);
            break :blk try p.everything();
        },
        .today, .oneline => blk: {
            var c = try baselines.Production.open(gpa, dir, if (e == .today) .memory else .file);
            break :blk try c.appQuery();
        },
        .sqlite => try (try sqlite.Store.open(gpa, dir, scope)).page(client.page_size),
        .glance => try (try glance.Store.open(gpa, dir, scope, .{})).page(client.page_size),
    };
    const store_ns = t.read();
    const cards = try client.visible(arena.allocator(), json);
    const total_ns = t.read();
    try say("{{\"store_ns\":{d},\"total_ns\":{d},\"ids\":[", .{ store_ns, total_ns });
    for (cards, 0..) |c, i| try say("{s}\"{s}\"", .{ if (i > 0) "," else "", c.approval_id });
    try say("]}}\n", .{});
}

/// Bytes the kernel sent to storage for this process (Linux only).
fn written() u64 {
    var buf: [512]u8 = undefined;
    const f = std.fs.openFileAbsolute("/proc/self/io", .{}) catch return 0;
    defer f.close();
    const n = f.readAll(&buf) catch return 0;
    const key = "\nwrite_bytes: ";
    const i = (std.mem.indexOf(u8, buf[0..n], key) orelse return 0) + key.len;
    const end = std.mem.indexOfScalarPos(u8, buf[0..n], i, '\n') orelse n;
    return std.fmt.parseInt(u64, buf[i..end], 10) catch 0;
}

pub fn main() !void {
    const args = try std.process.argsAlloc(gpa);
    if (args.len < 3) return usage();
    const cmd = args[1];
    if (std.mem.eql(u8, cmd, "oracle")) {
        // oracle <n>: ids of the correct first page
        var f = try fixture.Fixture.init(gpa, try std.fmt.parseInt(usize, args[2], 10));
        const page = try fixture.oraclePage(gpa, f.rows, client.page_size);
        try say("[", .{});
        for (try client.visible(f.arena.allocator(), page), 0..) |c, i| try say("{s}\"{s}\"", .{ if (i > 0) "," else "", c.approval_id });
        return say("]\n", .{});
    }
    if (std.mem.eql(u8, cmd, "oracle-digests")) {
        // oracle-digests <n>: one digest per tick, starting with the empty store
        var f = try fixture.Fixture.init(gpa, try std.fmt.parseInt(usize, args[2], 10));
        var at: usize = 0;
        while (at <= f.rows.len) : (at += tick) try say("{d}\n", .{try fixture.oracleDigest(gpa, f.rows[0..at])});
        return;
    }
    if (args.len < 4) return usage();
    const e = std.meta.stringToEnum(Engine, args[2]) orelse return usage();
    const dir = args[3];
    if (std.mem.eql(u8, cmd, "cold")) return cold(e, dir);
    if (std.mem.eql(u8, cmd, "digest")) {
        const d = switch (e) {
            .sqlite => try (try sqlite.Store.open(gpa, dir, scope)).digest(),
            .glance => try (try glance.Store.open(gpa, dir, scope, .{})).digest(),
            else => return usage(),
        };
        return say("{d}\n", .{d});
    }
    if (std.mem.eql(u8, cmd, "count")) {
        const all = switch (e) {
            .poc => blk: {
                var p = try baselines.Poc.open(gpa, dir);
                break :blk try p.everything();
            },
            .today, .oneline => blk: {
                var c = try baselines.Production.open(gpa, dir, if (e == .today) .memory else .file);
                break :blk try c.everything();
            },
            else => return usage(),
        };
        const v = try std.json.parseFromSlice([]std.json.Value, gpa, all, .{});
        return say("{d}\n", .{v.value.len});
    }
    if (args.len < 5) return usage();
    const f = try fixture.Fixture.init(gpa, try std.fmt.parseInt(usize, args[4], 10));
    if (std.mem.eql(u8, cmd, "write")) return load(e, dir, f.rows, true);
    if (!std.mem.eql(u8, cmd, "seed")) return usage();
    const before = written();
    var t = try std.time.Timer.start();
    try load(e, dir, f.rows, false);
    const ns = t.read();
    var input: usize = 0;
    for (f.rows) |r| input += r.json.?.len;
    try say("{{\"seed_ns\":{d},\"written\":{d},\"input\":{d}}}\n", .{ ns, written() - before, input });
}

fn usage() error{Usage} {
    std.debug.print("port4234 oracle|oracle-digests <n>\nport4234 cold|digest|count <engine> <dir>\nport4234 seed|write <engine> <dir> <n>\nengines: poc today oneline sqlite glance\n", .{});
    return error.Usage;
}
