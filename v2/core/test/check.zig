//! Checks a core against everything that must always hold, the slow and simple way. The tests and
//! the fuzzer call it after every step.
const std = @import("std");
const core_module = @import("core");
const abi = core_module.abi;
const Core = core_module.Core;
const Flag = abi.Flag;

pub const Error = error{ Broken, OutOfMemory };

fn hold(ok: bool, comptime what: []const u8) Error!void {
    if (ok) return;
    std.debug.print("broken invariant: {s}\n", .{what});
    return error.Broken;
}

pub fn invariants(gpa: std.mem.Allocator, core: *const Core) Error!void {
    var bytes: usize = 0;
    var drawn: usize = 0;
    for (core.timelines.items) |*timeline| {
        if (timeline.use == .free) continue;
        bytes += timeline.scope.len;
        drawn += timeline.order.items.len;
        try order(core, timeline);
        try sums(timeline);
        for (timeline.order.items) |slot| try item(gpa, core, slot);
    }
    try index(core, drawn, &bytes);
    for (&core.tables) |*table| try rows(core, table, &bytes);
    try hold(bytes == core.blob.live(), "the blob counts its garbage");
    for (core.ops.list.items, 0..) |op, at| {
        if (at > 0) try hold(core.ops.list.items[at - 1].number < op.number, "operations are sorted");
        if (op.item != 0) try hold(core.items.rows.items(.op)[op.item] == op.number, "an operation knows its row");
    }
    for (core.needs.items) |handle| {
        const slot = core.items.slotOf(handle) orelse continue;
        try hold(core.items.rows.items(.flags)[slot].queued, "a queued item is marked");
    }
}

fn order(core: *const Core, timeline: *const core_module.Timeline) Error!void {
    const table = core.items.rows.slice();
    var next: u32 = 0;
    var last: ?u64 = null;
    for (timeline.order.items) |slot| {
        const n = table.items(.n)[slot];
        if (last) |before| try hold(before < n, "items are sorted by n");
        last = n;
        try hold(table.items(.first)[slot] == next, "an item knows its first row");
        try hold(&core.timelines.items[table.items(.timeline)[slot]] == timeline, "an item knows its timeline");
        next += table.items(.count)[slot];
    }
    try hold(next == timeline.rows.items.len, "every row belongs to an item");
}

fn sums(timeline: *const core_module.Timeline) Error!void {
    var total: f64 = 0;
    try hold(timeline.tree.count() == timeline.rows.items.len, "one sum per row");
    for (timeline.rows.items, 0..) |row, at| {
        const y = core_module.fenwick.points(timeline.tree.prefix(at));
        try hold(y == total, "a sum equals the naive sum");
        try hold(row.height >= 0 and row.height <= core_module.limits.height_max, "a height is in range");
        total += row.height;
    }
}

/// The rows of an item are what one parse of its whole text gives.
fn item(gpa: std.mem.Allocator, core: *const Core, slot: u32) Error!void {
    const it = core.items.rows.get(slot);
    const handle = core.items.handle(slot);
    try hold(it.flags.used and !it.flags.leaving and it.mark == 0, "no plan is left behind");
    try hold(core.items.slotOf(handle) == slot, "a handle finds its item");
    const have = core.timelines.items[it.timeline].rows.items[it.first..][0..it.count];
    var want: std.ArrayList(abi.Row) = .empty;
    defer want.deinit(gpa);
    var state: core_module.blocks.State = .{};
    if (it.kind.whole()) |kind| {
        try want.append(gpa, .{ .kind = kind, .len = @intCast(it.text.items.len) });
    } else {
        try core_module.blocks.parse(gpa, it.text.items, 0, &state, &want);
        if (want.items.len == 0 and it.flags.live) try want.append(gpa, .{ .kind = abi.RowKind.text });
        try hold(std.meta.eql(state, it.parse), "the parser stopped where a whole parse stops");
    }
    try hold(want.items.len == have.len, "a delta makes the rows of a whole parse");
    var flags: u16 = 0;
    if (it.flags.live) flags |= Flag.live;
    if (it.flags.local) flags |= if (it.flags.failed) Flag.failed else Flag.pending;
    for (want.items, have, 0..) |*row, shown, at| {
        row.flags = (row.flags & Flag.open) | flags;
        if (at == 0) row.flags |= Flag.first;
        if (at + 1 == have.len) row.flags |= Flag.last;
        try hold(row.same(shown), "a row equals the row of a whole parse");
        try hold(shown.key == core_module.items.keyOf(handle, @intCast(at)), "a key is the handle and the ordinal");
        try hold(shown.item == handle and shown.version != 0, "a row knows its item");
        try hold(@as(usize, shown.off) + shown.len <= it.text.items.len, "a row lies inside the text");
        try hold(@as(usize, shown.aux_off) + shown.aux_len <= it.text.items.len, "a language lies inside the text");
        if (shown.flags & Flag.measured == 0) {
            try hold(shown.height == core_module.estimate.height(shown.kind, shown.len), "an estimate depends on kind and length");
        }
    }
}

fn index(core: *const Core, drawn: usize, bytes: *usize) Error!void {
    const table = core.items.rows.slice();
    var used: usize = 0;
    var local: usize = 0;
    for (0..table.len) |slot| {
        if (!table.items(.flags)[slot].used) continue;
        used += 1;
        const id = core.blob.get(table.items(.id)[slot]);
        bytes.* += id.len + table.items(.json)[slot].len;
        const is_local = table.items(.flags)[slot].local;
        local += @intFromBool(is_local);
        const found = if (is_local) core.items.findLocal(&core.blob, core.hash(id), id) else core.items.find(&core.blob, core.hash(id), id);
        try hold(found == @as(u32, @intCast(slot)), "an item is found by its id");
    }
    try hold(used == drawn, "every item is in a timeline");
    try hold(core.items.locals.count == local, "local items are indexed once");
    try hold(core.items.index.count == used - local, "items are indexed once");
}

fn rows(core: *const Core, table: anytype, bytes: *usize) Error!void {
    var last: ?struct { at: i64, id: []const u8 } = null;
    for (table.order.items) |row| {
        const at = table.rows.items(.at)[row];
        const id = core.blob.get(table.rows.items(.id)[row]);
        bytes.* += id.len + table.rows.items(.json)[row].len;
        if (last) |before| {
            const right = before.at > at or (before.at == at and std.mem.order(u8, before.id, id) == .lt);
            try hold(right, "a table is sorted by time and id");
        }
        last = .{ .at = at, .id = id };
        try hold(table.find(&core.blob, core.hash(id), id) == row, "a table row is found by its id");
    }
    try hold(table.index.count == table.order.items.len, "table rows are indexed once");
}

/// A hash of all state that a frame can change. Row numbers and memory are not part of it.
pub fn digest(core: *const Core) u64 {
    var hash: std.hash.Wyhash = .init(0);
    const add = struct {
        fn number(h: *std.hash.Wyhash, value: u64) void {
            h.update(std.mem.asBytes(&value));
        }
    }.number;
    add(&hash, core.rev);
    add(&hash, core.link.cursor);
    add(&hash, @intFromEnum(core.link.state));
    add(&hash, @intFromBool(core.link.snapshot));
    add(&hash, @intFromBool(core.link.first));
    hash.update(core.link.epoch.items);
    hash.update(core.welcome.items);
    for (&core.tables) |*table| {
        add(&hash, table.rev);
        for (table.order.items) |row| {
            add(&hash, table.rows.items(.rev)[row]);
            hash.update(core.blob.get(table.rows.items(.id)[row]));
            hash.update(core.blob.get(table.rows.items(.json)[row]));
        }
    }
    const items = core.items.rows.slice();
    for (core.timelines.items) |*timeline| {
        add(&hash, @intFromEnum(timeline.newest));
        add(&hash, @intFromEnum(timeline.older));
        add(&hash, @intFromBool(timeline.more));
        add(&hash, @intFromBool(timeline.stale));
        hash.update(std.mem.sliceAsBytes(timeline.rows.items));
        for (timeline.order.items) |slot| {
            add(&hash, items.items(.n)[slot]);
            add(&hash, items.items(.rev)[slot]);
            add(&hash, items.items(.want)[slot]);
            add(&hash, @as(u8, @bitCast(items.items(.flags)[slot])));
            hash.update(items.items(.text)[slot].items);
            hash.update(core.blob.get(items.items(.id)[slot]));
            hash.update(core.blob.get(items.items(.json)[slot]));
        }
    }
    for (core.ops.list.items) |op| {
        add(&hash, op.number);
        add(&hash, @intFromEnum(op.state));
        hash.update(op.reply);
    }
    add(&hash, core.needs.items.len);
    return hash.final();
}
