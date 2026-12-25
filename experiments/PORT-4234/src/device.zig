//! C entry points for the on-device benchmark (device/InboxColdStartTests.swift).
//! Seed in one app launch, terminate, then measure in the next launch.
const std = @import("std");
const fixture = @import("fixture.zig");
const client = @import("client.zig");
const sqlite = @import("sqlite_store.zig");
const glance = @import("glance_store.zig");

const gpa = std.heap.c_allocator;
const scope = "device-benchmark";

/// engine 0 = tuned SQLite, 1 = snapshot + log. Returns 0 on success.
export fn port4234_seed(engine: i32, dir: [*:0]const u8, rows: u32) callconv(.c) i32 {
    seed(engine, std.mem.span(dir), rows) catch return 1;
    return 0;
}

/// Opens the store, reads and decodes the first page. Returns elapsed
/// nanoseconds, or a negative value if the page differs from the oracle.
export fn port4234_first_page_ns(engine: i32, dir: [*:0]const u8, rows: u32) callconv(.c) i64 {
    return firstPage(engine, std.mem.span(dir), rows) catch -1;
}

fn seed(engine: i32, dir: []const u8, rows: u32) !void {
    var f = try fixture.Fixture.init(gpa, rows);
    defer f.deinit();
    const s = if (engine == 0) try sqlite.Store.open(gpa, dir, scope) else null;
    defer if (s) |x| x.close();
    const g = if (engine == 1) try glance.Store.open(gpa, dir, scope, .{}) else null;
    defer if (g) |x| x.close();
    var at: usize = 0;
    while (at < f.rows.len) : (at += 100) {
        const batch = f.rows[at..@min(at + 100, f.rows.len)];
        if (s) |x| try x.apply(batch, 1);
        if (g) |x| try x.apply(batch, 1);
    }
}

fn firstPage(engine: i32, dir: []const u8, rows: u32) !i64 {
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    var t = try std.time.Timer.start();
    const s = if (engine == 0) try sqlite.Store.open(gpa, dir, scope) else null;
    defer if (s) |x| x.close();
    const g = if (engine == 1) try glance.Store.open(gpa, dir, scope, .{}) else null;
    defer if (g) |x| x.close();
    const page = if (s) |x| try x.page(client.page_size) else if (g) |x| try x.page(client.page_size) else return -3;
    defer gpa.free(page);
    _ = try client.visible(arena.allocator(), page);
    const ns: i64 = @intCast(t.read());
    var f = try fixture.Fixture.init(gpa, rows);
    defer f.deinit();
    const want = try fixture.oraclePage(gpa, f.rows, client.page_size);
    defer gpa.free(want);
    return if (std.mem.eql(u8, want, page)) ns else -2;
}
