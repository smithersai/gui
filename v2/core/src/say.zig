//! Operations, and the one that is special: `say` draws its message before the host answers.
//! The operation is the truth. The row is made from it, also when a conversation opens again.
const std = @import("std");
const abi = @import("abi.zig");
const items_file = @import("items.zig");
const json = @import("json.zig");
const limits = @import("limits.zig");
const ops_file = @import("ops.zig");
const Core = @import("core.zig").Core;
const Error = @import("core.zig").Error;
const Op = ops_file.Op;
const Part = ops_file.Part;
const assert = std.debug.assert;

pub fn op(core: *Core, name: []const u8, args: []const u8) Error!u32 {
    if (name.len == 0 or !std.unicode.utf8ValidateSlice(name)) return error.Frame;
    if (name.len > limits.name_bytes_max or args.len > limits.frame_bytes_max) return error.Limit;
    const body = if (args.len == 0) "{}" else args;
    if (!json.isObject(body) or !std.unicode.utf8ValidateSlice(body)) return error.Frame;
    var frame = try core.ops.begin(core.gpa, name);
    errdefer frame.deinit(core.gpa);
    try frame.appendSlice(core.gpa, body);
    try frame.append(core.gpa, '}');
    return add(core, &frame, .{ .number = core.ops.next });
}

/// Takes the frame over when it succeeds.
fn add(core: *Core, frame: *std.ArrayList(u8), new: Op) Error!u32 {
    var filled = new;
    filled.frame = try frame.toOwnedSlice(core.gpa);
    errdefer core.gpa.free(filled.frame);
    try core.ops.add(core.gpa, filled);
    core.rev += 1;
    return new.number;
}

pub fn say(core: *Core, timeline: u32, text: []const u8, via: []const u8) Error!u32 {
    const slot = core.timelineSlot(timeline) orelse return error.Order;
    if (text.len == 0 or !std.unicode.utf8ValidateSlice(text)) return error.Frame;
    if (!std.unicode.utf8ValidateSlice(via)) return error.Frame;
    if (text.len > limits.frame_bytes_max or via.len > limits.id_bytes_max) return error.Limit;
    var new: Op = .{ .number = core.ops.next, .say = true };
    var frame = try core.ops.begin(core.gpa, "say");
    errdefer frame.deinit(core.gpa);
    const scope = core.blob.get(core.timelines.items[slot].scope);
    new.scope = try member(core, &frame, "{\"scope\":", scope);
    new.text = try member(core, &frame, ",\"text\":", text);
    if (via.len > 0) new.via = try member(core, &frame, ",\"via\":", via);
    try frame.appendSlice(core.gpa, "}}");
    const number = try add(core, &frame, new);
    errdefer core.ops.remove(core.gpa, number);
    try draw(core, slot, number);
    return number;
}

/// Appends a key and a string. Returns where the string is, without its quotes.
fn member(core: *Core, frame: *std.ArrayList(u8), key: []const u8, value: []const u8) Error!Part {
    try frame.appendSlice(core.gpa, key);
    const start = frame.items.len + 1;
    try json.quote(core.gpa, frame, value);
    return .{ .off = @intCast(start), .len = @intCast(frame.items.len - 1 - start) };
}

/// Adds the row of a message that the host has not confirmed.
fn draw(core: *Core, timeline: u32, number: u32) Error!void {
    const gpa = core.gpa;
    const source = core.ops.find(number).?;
    assert(source.say and source.item == 0 and !source.confirmed);
    var id_buffer: [ops_file.id_bytes]u8 = undefined;
    const id = core.ops.id(number, &id_buffer);
    const raw = source.part(source.text);
    var text: items_file.Text = .empty;
    errdefer text.deinit(gpa);
    try text.ensureTotalCapacityPrecise(gpa, raw.len);
    text.items.len = json.decode(raw, text.allocatedSlice());

    var row_json: std.ArrayList(u8) = .empty;
    defer row_json.deinit(gpa);
    try row_json.print(gpa, "{{\"scope\":\"{s}\",\"kind\":\"you\",\"cid\":\"{s}\",\"via\":\"{s}\",\"op\":{d}}}", .{
        source.part(source.scope), id, source.part(source.via), number,
    });
    try core.blob.reserve(gpa, id.len + row_json.items.len);
    try core.items.locals.reserve(gpa, 1);
    try core.timelines.items[timeline].reserve(gpa, 1, 1);
    const slot = try core.items.take(gpa);

    const table = core.items.rows.slice();
    table.items(.n)[slot] = items_file.local_order + number;
    table.items(.timeline)[slot] = timeline;
    table.items(.op)[slot] = number;
    table.items(.kind)[slot] = .you;
    table.items(.hash)[slot] = core.hash(id);
    table.items(.id)[slot] = core.blob.put(id);
    table.items(.json)[slot] = core.blob.put(row_json.items);
    table.items(.text)[slot] = text;
    table.items(.flags)[slot].local = true;
    table.items(.flags)[slot].failed = source.state == .failed;
    core.items.locals.put(core.hash(id), slot);
    source.item = slot;
    var rows: [1]abi.Row = .{.{ .kind = abi.RowKind.you, .len = @intCast(text.items.len) }};
    core.dress(&rows, .{
        .handle = core.items.handle(slot),
        .base = 0,
        .flags = if (source.state == .failed) abi.Flag.failed else abi.Flag.pending,
        .old = &.{},
        .old_text = null,
        .text = text.items,
    });
    core.timelines.items[timeline].append(&core.items, slot, &rows);
}

/// Draws the messages of a conversation that were not confirmed when it was closed.
pub fn redraw(core: *Core, timeline: u32) Error!void {
    var quoted: std.ArrayList(u8) = .empty;
    defer quoted.deinit(core.gpa);
    try json.quote(core.gpa, &quoted, core.blob.get(core.timelines.items[timeline].scope));
    const scope = quoted.items[1 .. quoted.items.len - 1];
    for (core.ops.list.items) |one| {
        if (!one.say or one.confirmed or one.item != 0) continue;
        if (std.mem.eql(u8, one.part(one.scope), scope)) try draw(core, timeline, one.number);
    }
}

/// A `done` frame. An unknown id belongs to an operation that was answered before.
pub fn answer(core: *Core, id: []const u8, ok: bool, frame: []const u8) Error!void {
    const number = core.ops.numberOf(id) orelse return;
    const one = core.ops.find(number) orelse return;
    if (one.state != .waiting) return;
    one.reply = try core.gpa.dupe(u8, frame);
    one.state = if (ok) .done else .failed;
    core.rev += 1;
    if (one.say and !ok) {
        // The text of a failed message is worth more than the wish to forget it.
        one.forgotten = false;
        if (one.item != 0) markFailed(core, one.item);
        return;
    }
    if (one.forgotten) return core.ops.remove(core.gpa, number);
    if (!one.say or one.confirmed) core.ops.freeFrame(core.gpa, one);
}

fn markFailed(core: *Core, slot: u32) void {
    const table = core.items.rows.slice();
    assert(table.items(.flags)[slot].local and table.items(.count)[slot] == 1);
    table.items(.flags)[slot].failed = true;
    const timeline = &core.timelines.items[table.items(.timeline)[slot]];
    const row = &timeline.rows.items[table.items(.first)[slot]];
    row.flags = (row.flags & ~abi.Flag.pending) | abi.Flag.failed;
    row.version = core.nextVersion();
}

/// The host has done the operation, so its item exists even if no frame has shown it.
pub fn acknowledged(core: *Core, slot: u32) bool {
    const item = core.items.rows.get(slot);
    assert(item.flags.local);
    if (item.flags.failed) return false;
    const one = core.ops.find(item.op) orelse return true;
    return one.state == .done;
}

pub fn forget(core: *Core, number: u32) void {
    const one = core.ops.find(number) orelse return;
    if (one.state == .waiting) {
        one.forgotten = true;
        return;
    }
    if (one.state == .failed and one.item != 0) {
        const slot = one.item;
        core.items.rows.items(.flags)[slot].leaving = true;
        core.expel(&core.timelines.items[core.items.rows.items(.timeline)[slot]]);
    }
    core.ops.remove(core.gpa, number);
    core.rev += 1;
}

/// 1: done, 0: waiting, -1: unknown.
pub fn result(core: *const Core, number: u32, reply: *[]const u8) i32 {
    const one = core.ops.find(number) orelse return -1;
    if (one.forgotten) return -1;
    if (one.state == .waiting) return 0;
    reply.* = one.reply;
    return 1;
}
