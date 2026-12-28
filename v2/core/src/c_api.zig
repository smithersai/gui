//! The C functions of include/smithers_core.h, and nothing else. The header has their meaning.
const std = @import("std");
const builtin = @import("builtin");
const abi = @import("abi.zig");
const fenwick = @import("fenwick.zig");
const say = @import("say.zig");
const core_file = @import("core.zig");
const Core = core_file.Core;
const Str = abi.Str;

const wasm = builtin.cpu.arch.isWasm();
const gpa = if (wasm) std.heap.wasm_allocator else std.heap.c_allocator;

/// A wasm trap has no text to show, so the message would be dead weight in the browser.
pub const panic = if (wasm) std.debug.no_panic else std.debug.simple_panic;

fn bytes(ptr: ?[*]const u8, len: usize) []const u8 {
    return if (ptr) |start| start[0..len] else "";
}

fn code(result: core_file.Error!void) i32 {
    result catch |err| return switch (err) {
        error.Frame => abi.Result.frame,
        error.Order => abi.Result.order,
        error.Limit => abi.Result.limit,
        error.OutOfMemory => abi.Result.memory,
        error.Version => abi.Result.version,
    };
    return abi.Result.ok;
}

export fn sm_abi() u32 {
    return abi.version;
}

export fn sm_new(client: *const [16]u8) ?*Core {
    return Core.create(gpa, client.*) catch null;
}

export fn sm_free(core: ?*Core) void {
    if (core) |it| it.destroy();
}

export fn sm_opened(core: *Core, token: ?[*]const u8, token_len: usize) i32 {
    return code(core.opened(bytes(token, token_len)));
}

export fn sm_closed(core: *Core, now_ms: u64, random: u32) void {
    core.closed(now_ms, random);
}

export fn sm_ingest(core: *Core, frame: ?[*]const u8, len: usize) i32 {
    return code(core.ingest(bytes(frame, len)));
}

export fn sm_next_out(core: *Core, frame: *?[*]const u8) usize {
    const out = (core.nextOut() catch null) orelse return 0;
    frame.* = out.ptr;
    return out.len;
}

export fn sm_retry_at(core: *const Core) u64 {
    return core.link.retryAt();
}

export fn sm_link(core: *const Core) u32 {
    return @backingInt(core.link.state);
}

export fn sm_op(core: *Core, name: ?[*]const u8, name_len: usize, args: ?[*]const u8, args_len: usize) u32 {
    return core.op(bytes(name, name_len), bytes(args, args_len)) catch 0;
}

export fn sm_say(core: *Core, timeline: u32, text: ?[*]const u8, len: usize, via: ?[*]const u8, via_len: usize) u32 {
    return core.say(timeline, bytes(text, len), bytes(via, via_len)) catch 0;
}

export fn sm_op_result(core: *const Core, op: u32, reply: ?*Str) i32 {
    var text: []const u8 = "";
    const result = say.result(core, op, &text);
    if (reply) |out| out.* = .of(text);
    return result;
}

export fn sm_op_forget(core: *Core, op: u32) void {
    core.forget(op);
}

export fn sm_rev(core: *const Core) u64 {
    return core.rev;
}

export fn sm_table_rev(core: *const Core, table: u32) u64 {
    return if (core.tableOf(table)) |it| it.rev else 0;
}

export fn sm_count(core: *const Core, table: u32) u32 {
    return if (core.tableOf(table)) |it| it.count() else 0;
}

export fn sm_row_at(core: *const Core, table: u32, index: u32, id: ?*Str, json: ?*Str, rev: ?*u64) i32 {
    const it = core.tableOf(table) orelse return 0;
    if (index >= it.count()) return 0;
    const row = it.order.items[index];
    if (id) |out| out.* = .of(core.blob.get(it.rows.items(.id)[row]));
    if (json) |out| out.* = .of(core.blob.get(it.rows.items(.json)[row]));
    if (rev) |out| out.* = it.rows.items(.rev)[row];
    return 1;
}

export fn sm_row_find(core: *const Core, table: u32, id: ?[*]const u8, id_len: usize, json: ?*Str, rev: ?*u64) i32 {
    const it = core.tableOf(table) orelse return 0;
    const wanted = bytes(id, id_len);
    const row = it.find(&core.blob, core.hash(wanted), wanted) orelse return 0;
    if (json) |out| out.* = .of(core.blob.get(it.rows.items(.json)[row]));
    if (rev) |out| out.* = it.rows.items(.rev)[row];
    return 1;
}

export fn sm_welcome(core: *const Core) Str {
    return .of(core.welcome.items);
}

export fn sm_timeline(core: *Core, scope: ?[*]const u8, len: usize) u32 {
    return core.openTimeline(bytes(scope, len)) catch 0;
}

export fn sm_timeline_close(core: *Core, timeline: u32) void {
    core.closeTimeline(timeline);
}

export fn sm_timeline_more(core: *Core, timeline: u32) i32 {
    return @intFromBool(core.moreTimeline(timeline));
}

export fn sm_rows(core: *const Core, timeline: u32, count: *u32) ?[*]const abi.Row {
    count.* = 0;
    const it = core.timelineAt(timeline) orelse return null;
    count.* = @intCast(it.rows.items.len);
    return it.rows.items.ptr;
}

export fn sm_measured(core: *Core, timeline: u32, key: u64, height: f32) void {
    core.measured(timeline, key, height);
}

export fn sm_width_changed(core: *Core, timeline: u32) void {
    core.widthChanged(timeline);
}

export fn sm_height(core: *const Core, timeline: u32) f64 {
    return core.rowY(timeline, std.math.maxInt(u32));
}

export fn sm_row_y(core: *const Core, timeline: u32, row: u32) f64 {
    return core.rowY(timeline, row);
}

export fn sm_row_at_y(core: *const Core, timeline: u32, y: f64) u32 {
    return core.rowAtY(timeline, y);
}

export fn sm_row_index(core: *const Core, timeline: u32, key: u64) i64 {
    return core.rowIndex(timeline, key) orelse -1;
}

export fn sm_item_text(core: *const Core, item: u32) Str {
    const slot = core.items.slotOf(item) orelse return .{};
    return .of(core.items.rows.items(.text)[slot].items);
}

export fn sm_item_json(core: *const Core, item: u32) Str {
    const slot = core.items.slotOf(item) orelse return .{};
    return .of(core.blob.get(core.items.rows.items(.json)[slot]));
}

export fn sm_spans(core: *const Core, item: u32, off: u32, len: u32, out: ?[*]abi.Span, cap: u32) u32 {
    return core.spans(item, off, len, if (out) |start| start[0..cap] else &.{});
}

/// Memory for the strings that JavaScript passes in. Zero bytes give null.
fn alloc(len: usize) callconv(.c) ?[*]u8 {
    if (len == 0) return null;
    return (gpa.alloc(u8, len) catch return null).ptr;
}

fn dealloc(ptr: ?[*]u8, len: usize) callconv(.c) void {
    if (ptr) |start| gpa.free(start[0..len]);
}

comptime {
    if (wasm) {
        @export(&alloc, .{ .name = "sm_alloc" });
        @export(&dealloc, .{ .name = "sm_dealloc" });
    }
}
