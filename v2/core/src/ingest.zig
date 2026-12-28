//! Frames from the host. Every handler checks the whole frame and reserves its memory first, and
//! only then changes the core.
const std = @import("std");
const abi = @import("abi.zig");
const blocks = @import("blocks.zig");
const items_file = @import("items.zig");
const json = @import("json.zig");
const limits = @import("limits.zig");
const say = @import("say.zig");
const Core = @import("core.zig").Core;
const Error = @import("core.zig").Error;
const Incoming = @import("plan.zig").Incoming;
const Plan = @import("plan.zig").Plan;
const Table = @import("tables.zig").Table;
const Timeline = @import("timeline.zig").Timeline;
const assert = std.debug.assert;

const Message = enum { welcome, rows, page, text, done, pong };

/// The members that any message uses. A member that is not in here is ignored.
const Key = enum { t, v, epoch, cursor, full, put, del, scope, items, more, item, at, s, id, ok };

const Fields = struct {
    seen: std.EnumSet(Key) = .empty,
    values: [@typeInfo(Key).@"enum".field_names.len]json.Value = undefined,

    fn read(frame: []const u8) Error!Fields {
        var fields: Fields = .{};
        var start: usize = 0;
        while (start < frame.len and (frame[start] == ' ' or frame[start] == '\n')) start += 1;
        var members: json.Members = try .init(frame[start..]);
        while (try members.next()) |member| {
            const key = std.meta.stringToEnum(Key, member.key) orelse continue;
            fields.seen.insert(key);
            fields.values[@backingInt(key)] = member.value;
        }
        try members.end();
        return fields;
    }

    fn get(self: *const Fields, key: Key) ?json.Value {
        return if (self.seen.contains(key)) self.values[@backingInt(key)] else null;
    }

    fn need(self: *const Fields, key: Key) Error!json.Value {
        return self.get(key) orelse error.Frame;
    }

    fn flag(self: *const Fields, key: Key) Error!bool {
        return if (self.get(key)) |value| value.boolean() else false;
    }
};

pub fn ingest(core: *Core, frame: []const u8) Error!void {
    if (core.link.state == .closed or core.link.hello_due) return error.Order;
    if (frame.len > limits.frame_bytes_max) return error.Limit;
    if (!std.unicode.utf8ValidateSlice(frame)) return error.Frame;
    const fields: Fields = try .read(frame);
    const name = try fields.need(.t);
    if (name.kind != .string) return error.Frame;
    const message = std.meta.stringToEnum(Message, name.raw);
    // Rule 1: the welcome comes first, and it comes once.
    if ((core.link.state == .opening) != (message == .welcome)) return error.Order;
    switch (message orelse return) { // A newer host may say more than this version knows.
        .welcome => try welcome(core, &fields, frame),
        .rows => try rows(core, &fields),
        .page => try page(core, &fields),
        .text => try text(core, &fields),
        .done => {
            const id = try idOf(core, try fields.need(.id));
            try say.answer(core, id, try (try fields.need(.ok)).boolean(), frame);
        },
        .pong => {},
    }
}

/// A checked id. An escaped one is decoded into memory of this frame.
fn idOf(core: *Core, value: json.Value) Error![]const u8 {
    if (value.kind != .string or value.raw.len == 0) return error.Frame;
    if (!value.escaped) {
        if (value.raw.len > limits.id_bytes_max) return error.Limit;
        return value.raw;
    }
    if (value.raw.len > limits.id_bytes_max * 6) return error.Limit;
    const buffer = try core.scratch().alloc(u8, value.raw.len);
    const id = buffer[0..json.decode(value.raw, buffer)];
    return if (id.len > limits.id_bytes_max) error.Limit else id;
}

fn welcome(core: *Core, fields: *const Fields, frame: []const u8) Error!void {
    if (try (try fields.need(.v)).unsigned() != abi.version) return error.Version;
    _ = try (try fields.need(.cursor)).unsigned();
    const epoch = try idOf(core, try fields.need(.epoch));
    const link = &core.link;
    try core.welcome.ensureTotalCapacity(core.gpa, frame.len);
    try link.epoch.ensureTotalCapacity(core.gpa, epoch.len);

    core.welcome.clearRetainingCapacity();
    core.welcome.appendSliceAssumeCapacity(frame);
    if (!std.mem.eql(u8, link.epoch.items, epoch)) {
        // Another history: ids, revisions and offsets start over. The tables stay on screen until
        // the snapshot replaces them. Messages that wait for an answer stay as well.
        link.epoch.clearRetainingCapacity();
        link.epoch.appendSliceAssumeCapacity(epoch);
        link.snapshot = false;
        for (core.timelines.items) |*timeline| {
            if (timeline.use != .open) continue;
            core.clearItems(timeline, .confirmed);
            timeline.edge = 0;
            timeline.reached(null, false);
            timeline.stale = false;
        }
    }
    link.state = .live;
    for (core.timelines.items) |*timeline| {
        if (timeline.use == .open) timeline.newest = .due;
    }
    core.rev += 1;
}

const TablePut = struct { table: u32, put: Table.Put };
const TableDrop = struct { table: u32, hash: u32, id: []const u8 };

/// What a `rows` frame changes in the seven tables.
const Changes = struct {
    puts: std.ArrayList(TablePut) = .empty,
    drops: std.ArrayList(TableDrop) = .empty,

    /// `planned` is what the items of the same frame will write to the blob.
    fn reserve(self: *const Changes, core: *Core, full: bool, planned: usize) Error!void {
        var counts: [abi.table_count]usize = @splat(0);
        var bytes: usize = 0;
        for (self.puts.items) |one| {
            counts[one.table] += 1;
            bytes += one.put.id.len + one.put.json.len;
        }
        for (&core.tables, counts) |*table, count| try table.reserve(core.gpa, count, full);
        try core.blob.reserve(core.gpa, planned + bytes);
    }

    fn apply(self: *const Changes, core: *Core, full: bool) void {
        if (full) for (&core.tables) |*table| table.clear(&core.blob);
        for (self.puts.items) |one| core.tables[one.table].put(&core.blob, one.put);
        for (self.drops.items) |one| core.tables[one.table].delete(&core.blob, one.hash, one.id);
        var changed = false;
        for (&core.tables) |*table| changed = table.finish(&core.blob) or changed;
        core.rev += @intFromBool(changed);
    }
};

fn rows(core: *Core, fields: *const Fields) Error!void {
    const cursor = try (try fields.need(.cursor)).unsigned();
    const full = try fields.flag(.full);
    const link = &core.link;
    const opening = full and link.first; // The host refused the resume, or there was none.
    if (!opening) {
        if (!link.snapshot) return error.Order;
        if (cursor < link.cursor or (cursor == link.cursor and !full)) return; // Seen before.
        if (!full and cursor - link.cursor != 1) return error.Order; // Rule 6: a gap.
    }
    core.compact();
    var plan: Plan = .init(core, .rows);
    defer plan.deinit();
    var changes: Changes = .{};
    if (fields.get(.put)) |list| try readPuts(core, list, &plan, &changes);
    if (fields.get(.del)) |list| try readDrops(core, list, &plan, &changes);
    try plan.finish();
    try changes.reserve(core, full, plan.bytes);

    changes.apply(core, full);
    plan.commit();
    if (opening) for (core.timelines.items) |*timeline| {
        if (timeline.newest != .here) timeline.stale = true;
    };
    link.first = false;
    link.snapshot = true;
    link.cursor = cursor;
}

fn readPuts(core: *Core, list: json.Value, plan: *Plan, changes: *Changes) Error!void {
    var entries: json.Elements = try .init(list.raw);
    while (try entries.next()) |entry| {
        var parts: json.Elements = try .init(entry.raw);
        const table = try parts.need();
        const id = try idOf(core, try parts.need());
        const rev = try (try parts.need()).unsigned();
        const row = try parts.need();
        if (table.kind != .string or row.kind != .object) return error.Frame;
        if (std.meta.stringToEnum(abi.Table, table.raw)) |known| {
            try changes.puts.append(core.scratch(), .{ .table = @backingInt(known), .put = .{
                .id = id,
                .hash = core.hash(id),
                .rev = rev,
                .at = try timeOf(row),
                .json = row.raw,
            } });
        } else if (std.mem.eql(u8, table.raw, "item")) {
            const new = try readItem(core, id, rev, row);
            const slot = try watched(core, new) orelse continue;
            try plan.put(slot, new.item);
        }
    }
}

fn readDrops(core: *Core, list: json.Value, plan: *Plan, changes: *Changes) Error!void {
    var entries: json.Elements = try .init(list.raw);
    while (try entries.next()) |entry| {
        var parts: json.Elements = try .init(entry.raw);
        const table = try parts.need();
        const id = try idOf(core, try parts.need());
        if (table.kind != .string) return error.Frame;
        const hash = core.hash(id);
        if (std.meta.stringToEnum(abi.Table, table.raw)) |known| {
            const drop: TableDrop = .{ .table = @backingInt(known), .hash = hash, .id = id };
            try changes.drops.append(core.scratch(), drop);
        } else if (std.mem.eql(u8, table.raw, "item")) {
            if (core.items.find(&core.blob, hash, id)) |slot| try plan.drop(slot);
        }
    }
}

fn timeOf(row: json.Value) Error!i64 {
    var members: json.Members = try .init(row.raw);
    var at: i64 = 0;
    while (try members.next()) |member| {
        if (std.mem.eql(u8, member.key, "at")) at = member.value.time();
    }
    return at;
}

const Scoped = struct { scope: ?[]const u8, item: Incoming };

fn readItem(core: *Core, id: []const u8, rev: u64, row: json.Value) Error!Scoped {
    var members: json.Members = try .init(row.raw);
    var scope: ?[]const u8 = null;
    var n: ?u64 = null;
    var item: Incoming = .{
        .id = id,
        .rev = rev,
        .n = 0,
        .len = 0,
        .kind = .note,
        .live = false,
        .cid = "",
        .json = row.raw,
    };
    while (try members.next()) |member| {
        const Field = enum { scope, n, len, kind, live, cid };
        const value = member.value;
        if (value.kind == .null) continue;
        switch (std.meta.stringToEnum(Field, member.key) orelse continue) {
            .scope => scope = try idOf(core, value),
            .n => n = try value.unsigned(),
            .len => item.len = try value.unsigned(),
            .kind => {
                if (value.kind != .string) return error.Frame;
                item.kind = .read(value.raw);
            },
            .live => item.live = try value.boolean(),
            .cid => {
                if (value.kind != .string) return error.Frame;
                if (value.raw.len > 0) item.cid = try idOf(core, value);
            },
        }
    }
    item.n = n orelse return error.Frame;
    if (item.n >= items_file.local_order) return error.Frame;
    return .{ .scope = scope, .item = item };
}

/// The timeline that an item of a `rows` frame belongs to, or null when nobody looks at it.
fn watched(core: *Core, new: Scoped) Error!?u32 {
    const slot = core.findTimeline(new.scope orelse return error.Frame) orelse return null;
    const timeline = &core.timelines.items[slot];
    if (core.items.find(&core.blob, core.hash(new.item.id), new.item.id) != null) return slot;
    // Rule 3: the page comes first. It will have this item.
    if (timeline.newest != .here) return null;
    // An item from further back would hide that there are others in between.
    return if (new.item.n < timeline.floor) null else slot;
}

fn page(core: *Core, fields: *const Fields) Error!void {
    const scope = try idOf(core, try fields.need(.scope));
    const more = try fields.flag(.more);
    if (core.takeOwed(scope)) return; // Closed since it was asked for.
    const slot = core.findTimeline(scope) orelse return;
    const timeline = &core.timelines.items[slot];
    const newest = timeline.newest == .sent;
    if (!newest and timeline.newest != .here) return;
    core.compact();
    var plan: Plan = .init(core, if (newest and timeline.stale) .snapshot else .page);
    defer plan.deinit();
    var low: u64 = items_file.local_order;
    var entries: json.Elements = try .init((try fields.need(.items)).raw);
    while (try entries.next()) |entry| {
        var parts: json.Elements = try .init(entry.raw);
        const id = try idOf(core, try parts.need());
        const rev = try (try parts.need()).unsigned();
        const row = try parts.need();
        const body = try parts.need();
        if (row.kind != .object or body.kind != .string) return error.Frame;
        var new = (try readItem(core, id, rev, row)).item;
        new.text = body;
        low = @min(low, new.n);
        try plan.put(slot, new);
    }
    // What is held from before the page stays when the page reaches back to it.
    const joined = !timeline.stale and more and low <= timeline.edge;
    if (newest) try dropMissing(core, timeline, &plan, low, joined);
    const reaches = low <= timeline.floor;
    const reached: ?u64 = if (low == items_file.local_order) null else low;
    try plan.finish();
    try core.reserveNeeds(plan.entries.items.len + timeline.order.items.len);

    plan.commit();
    if (newest) {
        if (!joined or reaches) timeline.reached(reached, more);
        timeline.newest = .here;
        timeline.stale = false;
        askOlder(core, timeline, low);
    } else if (timeline.older == .sent) {
        timeline.older = .idle;
        const end = reached == null and timeline.before == timeline.floor;
        if (reaches or end) timeline.reached(reached, more);
        // A page that did not get further back must not be asked for again and again.
        if (low < timeline.before) askOlder(core, timeline, low);
    } else if (reaches) timeline.reached(reached, more);
    core.rev += 1;
}

/// The newest page tells which items exist from its first one on. It also has every message that
/// the host has accepted, so one that is missing lies further back.
fn dropMissing(core: *Core, timeline: *const Timeline, plan: *Plan, low: u64, joined: bool) Error!void {
    for (timeline.order.items) |slot| {
        if (plan.holds(slot)) continue;
        const gone = if (core.items.rows.items(.flags)[slot].local)
            say.acknowledged(core, slot)
        else
            !joined or core.items.rows.items(.n)[slot] >= low;
        if (gone) try plan.drop(slot);
    }
}

/// Looks at the held items before a page. The rows of a resume have no items, so one that was live
/// may have ended since, and only its page tells. An item that has ended never changes, so going
/// back to the oldest live one is enough. The length of an ended item shows whether text is missing.
fn askOlder(core: *Core, timeline: *Timeline, low: u64) void {
    const table = core.items.rows.slice();
    for (timeline.order.items) |slot| {
        if (table.items(.n)[slot] >= low) return;
        if (!table.items(.flags)[slot].live) {
            core.askMissing(slot);
        } else if (timeline.older == .idle) {
            timeline.older = .due;
            timeline.before = low;
        }
    }
}

/// The hot path. It reads the last line of the item again and nothing before it.
fn text(core: *Core, fields: *const Fields) Error!void {
    const id = try idOf(core, try fields.need(.item));
    const at = try (try fields.need(.at)).unsigned();
    const value = try fields.need(.s);
    if (value.kind != .string) return error.Frame;
    const slot = core.items.find(&core.blob, core.hash(id), id) orelse return;
    const held = core.items.held(slot);
    if (at > held) { // Rule 5: a gap.
        try core.reserveNeeds(1);
        return core.ask(slot);
    }
    if (core.items.rows.items(.flags)[slot].borrowed) return confirm(core, slot, value);

    const buffer = &core.items.rows.items(.text)[slot];
    if (held + value.raw.len > limits.item_text_max) return error.Limit;
    try buffer.ensureUnusedCapacity(core.gpa, value.raw.len);
    const room = buffer.unusedCapacitySlice();
    const len = json.decode(value.raw, room);
    const known = held - at;
    if (known >= len) return;
    // Rule 8: an offset never lies inside a character.
    if (room[@intCast(known)] & 0xC0 == 0x80) return error.Frame;
    const fresh = len - @as(usize, @intCast(known));
    if (known > 0) @memmove(room[0..fresh], room[@intCast(known)..len]);
    try grow(core, slot, buffer.items.ptr[0 .. buffer.items.len + fresh]);
}

/// Draws an item again after its text grew to `longer`, which its buffer already holds.
fn grow(core: *Core, slot: u32, longer: []const u8) Error!void {
    const table = core.items.rows.slice();
    const item_text = &table.items(.text)[slot];
    const flags = &table.items(.flags)[slot];
    const timeline = &core.timelines.items[table.items(.timeline)[slot]];
    var state = table.items(.parse)[slot];
    var keep: u32 = 0;
    core.tail.clearRetainingCapacity();
    if (table.items(.kind)[slot].whole()) |kind| {
        try core.tail.append(core.gpa, .{ .kind = kind, .len = @intCast(longer.len) });
    } else {
        keep = state.closed;
        try blocks.parse(core.gpa, longer, item_text.items.len, &state, &core.tail);
        const empty = keep + core.tail.items.len == 0;
        if (empty and flags.live) try core.tail.append(core.gpa, .{ .kind = abi.RowKind.text });
    }
    try timeline.reserve(core.gpa, 0, core.tail.items.len);

    const first = table.items(.first)[slot];
    const count = table.items(.count)[slot];
    assert(keep <= count);
    core.dress(core.tail.items, .{
        .handle = core.items.handle(slot),
        .base = keep,
        .flags = if (flags.live) abi.Flag.live else 0,
        .old = timeline.rows.items[first + keep ..][0 .. count - keep],
        .old_text = null,
        .text = longer,
    });
    item_text.items.len = longer.len;
    table.items(.parse)[slot] = state;
    flags.asked = false;
    timeline.replaceTail(&core.items, slot, keep, core.tail.items);
    if (keep > 0) markLast(core, &timeline.rows.items[first + keep - 1], core.tail.items.len == 0);
    core.rev += 1;
}

/// A settled row stops being the last one when another row follows it.
fn markLast(core: *Core, row: *abi.Row, last: bool) void {
    const flags = if (last) row.flags | abi.Flag.last else row.flags & ~abi.Flag.last;
    if (flags == row.flags) return;
    row.flags = flags;
    row.version = core.nextVersion();
}

/// The host's text of a message that is already on screen.
fn confirm(core: *Core, slot: u32, value: json.Value) Error!void {
    if (value.raw.len == 0) return;
    var plan: Plan = .init(core, .rows);
    defer plan.deinit();
    try plan.confirmText(slot, value);
    try plan.finish();
    plan.commit();
}
