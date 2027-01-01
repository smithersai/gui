//! Decoding of the opaque `row_json` a run shape carries. Every contender and
//! the oracle use this one decoder, so none wins by parsing less.
const std = @import("std");
const abi = @import("abi.zig");

/// Same fields the Swift `WorkflowRunRow` decodes.
pub const Wire = struct {
    run_id: []const u8,
    engine_id: ?[]const u8 = null,
    workspace_id: ?[]const u8 = null,
    workflow_slug: ?[]const u8 = null,
    status: []const u8,
    created_at: ?std.json.Value = null,
    updated_at: ?std.json.Value = null,
    started_at: ?std.json.Value = null,
    finished_at: ?std.json.Value = null,
    summary: ?[]const u8 = null,
};

pub const Run = struct { title: []const u8, status: u8, updated_ms: i64 };

pub const options: std.json.ParseOptions = .{ .ignore_unknown_fields = true };

pub fn decode(arena: std.mem.Allocator, json: []const u8) !Run {
    return project(try std.json.parseFromSliceLeaky(Wire, arena, json, options));
}

pub fn project(w: Wire) Run {
    return .{
        .title = w.summary orelse w.workflow_slug orelse "",
        .status = statusOf(w.status),
        .updated_ms = millis(w.updated_at),
    };
}

pub fn statusOf(s: []const u8) u8 {
    const map = std.StaticStringMap(u8).initComptime(.{
        .{ "waiting-approval", abi.c.LV_WAITING }, .{ "failed", abi.c.LV_FAILED },
        .{ "running", abi.c.LV_RUNNING },          .{ "queued", abi.c.LV_QUEUED },
        .{ "finished", abi.c.LV_FINISHED },
    });
    return map.get(s) orelse abi.c.LV_OTHER;
}

pub const unknown_time = std.math.minInt(i64);

pub fn millis(v: ?std.json.Value) i64 {
    return switch (v orelse return unknown_time) {
        .integer => |n| n,
        .float => |f| if (@abs(f) < 9e15) @intFromFloat(f) else unknown_time,
        .string => |s| parseTimestamp(s) orelse unknown_time,
        else => unknown_time,
    };
}

/// RFC 3339 with 'T' or a space, optional fraction, and Z or a numeric offset.
pub fn parseTimestamp(s: []const u8) ?i64 {
    if (s.len < 20) return null;
    if (s[4] != '-' or s[7] != '-' or (s[10] != 'T' and s[10] != ' ') or s[13] != ':' or s[16] != ':') return null;
    const y = std.fmt.parseInt(i64, s[0..4], 10) catch return null;
    const mo = std.fmt.parseInt(i64, s[5..7], 10) catch return null;
    const d = std.fmt.parseInt(i64, s[8..10], 10) catch return null;
    const h = std.fmt.parseInt(i64, s[11..13], 10) catch return null;
    const mi = std.fmt.parseInt(i64, s[14..16], 10) catch return null;
    const se = std.fmt.parseInt(i64, s[17..19], 10) catch return null;
    if (mo < 1 or mo > 12 or d < 1 or d > 31 or h > 23 or mi > 59 or se > 60) return null;
    var i: usize = 19;
    var ms: i64 = 0;
    if (s[i] == '.') {
        i += 1;
        var scale: i64 = 100;
        while (i < s.len and std.ascii.isDigit(s[i])) : (i += 1) {
            ms += (s[i] - '0') * scale;
            scale = @divTrunc(scale, 10);
        }
    }
    if (i >= s.len) return null;
    var offset_min: i64 = 0;
    if (s[i] == '+' or s[i] == '-') {
        const rest = s[i + 1 ..];
        if (rest.len < 2) return null;
        offset_min = 60 * (std.fmt.parseInt(i64, rest[0..2], 10) catch return null);
        const tail = std.mem.trimLeft(u8, rest[2..], ":");
        if (tail.len >= 2) offset_min += std.fmt.parseInt(i64, tail[0..2], 10) catch return null;
        if (s[i] == '-') offset_min = -offset_min;
    } else if (s[i] != 'Z') return null;
    // Days since 1970-01-01 in the proleptic Gregorian calendar, March-based.
    const yy = if (mo <= 2) y - 1 else y;
    const mm = if (mo <= 2) mo + 9 else mo - 3;
    const days = 365 * yy + @divFloor(yy, 4) - @divFloor(yy, 100) + @divFloor(yy, 400) +
        @divFloor(153 * mm + 2, 5) + d - 1 - 719468;
    return ((days * 24 + h) * 60 + mi - offset_min) * 60_000 + se * 1000 + ms;
}

test "timestamps: millis, RFC 3339 and Postgres text agree" {
    const t = std.testing;
    try t.expectEqual(@as(?i64, 0), parseTimestamp("1970-01-01T00:00:00Z"));
    try t.expectEqual(@as(?i64, 1_709_210_096_789), parseTimestamp("2024-02-29T12:34:56.789Z"));
    try t.expectEqual(@as(?i64, 1_709_210_096_789), parseTimestamp("2024-02-29 14:34:56.789+02"));
    try t.expectEqual(@as(?i64, 1_709_210_096_000), parseTimestamp("2024-02-29T07:04:56-05:30"));
    try t.expectEqual(@as(?i64, null), parseTimestamp("yesterday"));
    try t.expectEqual(@as(?i64, null), parseTimestamp("2024-02-29T12:34:56"));
}
