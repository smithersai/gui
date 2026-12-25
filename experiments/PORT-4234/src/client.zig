//! What the app does with a store's JSON: decode, keep pending, newest first,
//! first 50. Mirrors ApprovalsStore.reloadFromCache; every engine pays for it.
const std = @import("std");
const row = @import("row.zig");

pub const page_size = 50;

pub const Card = struct { approval_id: []const u8, status: []const u8, created_at: i64, reason: []const u8 };

pub fn visible(arena: std.mem.Allocator, json: []const u8) ![]Card {
    const all = try std.json.parseFromSliceLeaky([]Card, arena, json, .{ .ignore_unknown_fields = true });
    var kept: std.ArrayList(Card) = .empty;
    for (all) |c| if (std.ascii.eqlIgnoreCase(c.status, "pending")) try kept.append(arena, c);
    std.mem.sort(Card, kept.items, {}, struct {
        fn lt(_: void, a: Card, b: Card) bool {
            return row.before(a.created_at, a.approval_id, b.created_at, b.approval_id);
        }
    }.lt);
    return kept.items[0..@min(page_size, kept.items.len)];
}
