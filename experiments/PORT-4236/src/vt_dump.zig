//! stdin: a recorded byte stream. stdout: the resulting 80x24 screen, then
//! "cursor <row> <col>". Used to compare the decoder with independent ones.
const std = @import("std");
const vt = @import("vt.zig");

pub fn main() !void {
    const a = std.heap.page_allocator;
    const input = try std.fs.File.stdin().readToEndAlloc(a, 256 << 20);
    var term = vt.Terminal.init(80, 24, null);
    var timer = try std.time.Timer.start();
    term.feed(input);
    const s = @as(f64, @floatFromInt(timer.read())) / 1e9;
    var buf: [16384]u8 = undefined;
    var w = std.fs.File.stdout().writer(&buf);
    try term.screen.dump(&w.interface);
    try w.interface.print("cursor {d} {d}\n", .{ term.screen.row, term.screen.col });
    try w.interface.flush();
    std.debug.print("{d:.1} MB/s\n", .{@as(f64, @floatFromInt(input.len)) / 1e6 / s});
}
