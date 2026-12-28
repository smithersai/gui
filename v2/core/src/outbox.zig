//! Frames to the host. There is no queue: each frame is made from the state when the caller asks
//! for it, so nothing piles up while the socket is slow and nothing stale is sent.
const std = @import("std");
const json = @import("json.zig");
const limits = @import("limits.zig");
const Core = @import("core.zig").Core;
const Allocator = std.mem.Allocator;

/// The next frame, or null. It stays valid until the next call that changes the core.
/// When memory runs out nothing is marked as sent, and a later call tries again.
pub fn next(core: *Core) Allocator.Error!?[]const u8 {
    core.out.clearRetainingCapacity();
    if (core.link.hello_due) return try hello(core);
    if (core.link.state != .live) return null;
    // Scopes that closed go first, because one of them may have been opened again since.
    for (core.timelines.items) |*timeline| {
        if (timeline.use != .closing) continue;
        try scoped(core, "unwatch", core.blob.get(timeline.scope));
        try core.out.append(core.gpa, '}');
        if (timeline.awaits()) timeline.use = .owed else core.freeTimeline(timeline);
        return core.out.items;
    }
    // Operations go before the watches. The page is then newer than every answer, so a message that
    // the host accepted and the page does not show lies further back and is not still on its way.
    if (core.ops.unsent()) |op| {
        op.sent = true;
        return op.frame;
    }
    for (core.timelines.items) |*timeline| {
        if (timeline.use != .open) continue;
        if (timeline.newest == .due) {
            try watch(core, core.blob.get(timeline.scope), null);
            timeline.newest = .sent;
            return core.out.items;
        }
        if (timeline.older == .due) {
            try watch(core, core.blob.get(timeline.scope), timeline.before);
            timeline.older = .sent;
            return core.out.items;
        }
    }
    return need(core);
}

fn hello(core: *Core) Allocator.Error![]const u8 {
    const gpa = core.gpa;
    const link = &core.link;
    const hex = std.fmt.bytesToHex(core.client, .lower);
    try core.out.print(gpa, "{{\"t\":\"hello\",\"v\":1,\"client\":\"{s}-{s}-{s}-{s}-{s}\",\"token\":", .{
        hex[0..8], hex[8..12], hex[12..16], hex[16..20], hex[20..32],
    });
    try json.quote(gpa, &core.out, link.token.items);
    if (link.snapshot) {
        try core.out.appendSlice(gpa, ",\"resume\":{\"epoch\":");
        try json.quote(gpa, &core.out, link.epoch.items);
        try core.out.print(gpa, ",\"cursor\":{d}}}", .{link.cursor});
    }
    try core.out.append(gpa, '}');
    link.hello_due = false;
    link.forgetToken();
    return core.out.items;
}

fn scoped(core: *Core, name: []const u8, scope: []const u8) Allocator.Error!void {
    try core.out.print(core.gpa, "{{\"t\":\"{s}\",\"scope\":", .{name});
    try json.quote(core.gpa, &core.out, scope);
}

fn watch(core: *Core, scope: []const u8, before: ?u64) Allocator.Error!void {
    try scoped(core, "watch", scope);
    if (before) |n| try core.out.print(core.gpa, ",\"before\":{d}", .{n});
    try core.out.print(core.gpa, ",\"limit\":{d}}}", .{limits.page_items});
}

fn need(core: *Core) Allocator.Error!?[]const u8 {
    while (core.needs.items.len > 0) {
        const slot = core.items.slotOf(core.needs.items[core.needs.items.len - 1]) orelse {
            _ = core.needs.pop();
            continue;
        };
        const flags = &core.items.rows.items(.flags)[slot];
        if (flags.asked) {
            try core.out.appendSlice(core.gpa, "{\"t\":\"need\",\"item\":");
            try json.quote(core.gpa, &core.out, core.blob.get(core.items.rows.items(.id)[slot]));
            try core.out.print(core.gpa, ",\"at\":{d}}}", .{core.items.held(slot)});
        }
        flags.queued = false;
        _ = core.needs.pop();
        if (flags.asked) return core.out.items;
    }
    return null;
}
