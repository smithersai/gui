//! A guess at the height of a row that no view has measured. It depends on the kind and the
//! length only, so it is the same on every device and costs nothing.
const std = @import("std");
const abi = @import("abi.zig");
const fenwick = @import("fenwick.zig");
const limits = @import("limits.zig");
const Kind = abi.RowKind;

const line_points = 22;
const prose_bytes_per_line = 88;

pub fn height(kind: u16, len: u32) f32 {
    const points: f64 = switch (kind) {
        Kind.text, Kind.quote => 10 + lines(len, prose_bytes_per_line) * line_points,
        Kind.bullet, Kind.number => 4 + lines(len, prose_bytes_per_line - 6) * line_points,
        Kind.heading => 18 + lines(len, 60) * 28,
        Kind.code => 34 + lines(len, 32) * 18, // Lines of code are short.
        Kind.table => 12 + lines(len, 64) * 30,
        Kind.rule => 24,
        Kind.you => 32 + lines(len, 64) * line_points,
        Kind.run => 72,
        Kind.view => 160,
        Kind.ask => 140,
        Kind.note => 12 + lines(len, prose_bytes_per_line) * line_points,
        Kind.tool => 32,
        else => unreachable,
    };
    return fenwick.quantize(@min(points, limits.height_max));
}

fn lines(len: u32, bytes: u32) f64 {
    return @floatFromInt(@max(1, std.math.divCeil(u32, len, bytes) catch unreachable));
}
