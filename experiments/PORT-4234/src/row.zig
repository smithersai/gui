//! Shared input type and the two facts the inbox sorts and filters on.
const std = @import("std");

pub const Row = struct {
    pk: []const u8,
    /// null means the server deleted the row.
    json: ?[]const u8,
};

pub const Facts = struct { created_ms: i64, pending: bool };

/// Same rule as ApprovalsStore.swift: pending is a case-insensitive status
/// match, and a missing date sorts last. Only integer milliseconds are read;
/// an RFC3339 string is treated as missing (a limit of this experiment).
pub fn facts(gpa: std.mem.Allocator, json: []const u8) !Facts {
    const Shape = struct { status: []const u8, created_at: ?std.json.Value = null };
    const p = try std.json.parseFromSlice(Shape, gpa, json, .{ .ignore_unknown_fields = true });
    defer p.deinit();
    const created: i64 = if (p.value.created_at) |v| switch (v) {
        .integer => |n| n,
        else => std.math.minInt(i64),
    } else std.math.minInt(i64);
    return .{ .created_ms = created, .pending = std.ascii.eqlIgnoreCase(p.value.status, "pending") };
}

/// Inbox order: newest first, ties broken by key so results are repeatable.
pub fn before(a_ms: i64, a_pk: []const u8, b_ms: i64, b_pk: []const u8) bool {
    if (a_ms != b_ms) return a_ms > b_ms;
    return std.mem.lessThan(u8, a_pk, b_pk);
}

/// Order-dependent digest over (pk, json); callers feed rows sorted by pk.
pub const Digest = struct {
    h: std.hash.Wyhash = std.hash.Wyhash.init(42),
    pub fn add(d: *Digest, pk: []const u8, json: []const u8) void {
        var n: [16]u8 = undefined;
        std.mem.writeInt(u64, n[0..8], pk.len, .little);
        std.mem.writeInt(u64, n[8..16], json.len, .little);
        d.h.update(&n);
        d.h.update(pk);
        d.h.update(json);
    }
    pub fn final(d: *Digest) u64 {
        return d.h.final();
    }
};
