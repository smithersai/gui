//! Item changes of one frame. `put` and `drop` collect them, `finish` does everything that can
//! fail, and `commit` cannot fail. A frame therefore applies as a whole or not at all.
const std = @import("std");
const abi = @import("abi.zig");
const blocks = @import("blocks.zig");
const json = @import("json.zig");
const limits = @import("limits.zig");
const Core = @import("core.zig").Core;
const Error = @import("core.zig").Error;
const Timeline = @import("timeline.zig").Timeline;
const items_file = @import("items.zig");
const Kind = items_file.Kind;
const Text = items_file.Text;
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const Row = abi.Row;

/// One item as a frame describes it.
pub const Incoming = struct {
    id: []const u8,
    rev: u64,
    n: u64,
    len: u64,
    kind: Kind,
    live: bool,
    cid: []const u8,
    json: []const u8,
    /// Pages carry the text.
    text: ?json.Value = null,
};

const Entry = struct {
    slot: u32,
    timeline: u32,
    n: u64,
    rev: u64,
    want: u64,
    kind: Kind,
    live: bool,
    /// Null keeps the JSON that is held.
    json: ?[]const u8 = null,
    /// The new text when it differs from the one held. The entry owns it until the commit.
    text: ?Text = null,
    /// The id from the host, for a local message that it confirmed.
    adopted: ?[]const u8 = null,
    borrowed: bool = false,
    fresh: bool = false,
    drop: bool = false,
    /// Results of `finish`.
    rows: []Row = &.{},
    parse: blocks.State = .{},
    redraw: bool = false,
    moves: bool = false,

    fn before(_: void, a: Entry, b: Entry) bool {
        if (a.timeline != b.timeline) return a.timeline < b.timeline;
        return a.n < b.n;
    }
};

const Group = struct { timeline: u32, entries: []Entry, inserts: []const Timeline.Insert };

pub const Plan = struct {
    core: *Core,
    /// Memory of this frame.
    arena: Allocator,
    source: Source,
    entries: std.ArrayList(Entry) = .empty,
    groups: std.ArrayList(Group) = .empty,
    /// Ids of new items go into the blob right away. A rollback cuts them off again.
    blob_mark: usize,
    /// Blob bytes that `commit` will write.
    bytes: usize = 0,
    done: bool = false,

    /// `snapshot` is a page that replaces what is held, whatever the revisions say.
    pub const Source = enum { rows, page, snapshot };

    pub fn init(core: *Core, source: Source) Plan {
        return .{
            .core = core,
            .arena = core.scratch(),
            .source = source,
            .blob_mark = core.blob.bytes.items.len,
        };
    }

    /// Undoes everything unless `commit` ran.
    pub fn deinit(self: *Plan) void {
        const core = self.core;
        if (self.done) return;
        for (self.entries.items) |*entry| {
            core.items.rows.items(.mark)[entry.slot] = 0;
            if (entry.text) |*text| text.deinit(core.gpa);
            if (!entry.fresh) continue;
            core.items.index.remove(core.items.rows.items(.hash)[entry.slot], entry.slot);
            core.items.release(core.gpa, entry.slot);
        }
        core.blob.bytes.items.len = self.blob_mark;
        self.done = true;
    }

    fn marked(self: *Plan, slot: u32) ?*Entry {
        const mark = self.core.items.rows.items(.mark)[slot];
        return if (mark == 0) null else &self.entries.items[mark - 1];
    }

    fn add(self: *Plan, entry: Entry) Error!*Entry {
        try self.entries.append(self.arena, entry);
        self.core.items.rows.items(.mark)[entry.slot] = @intCast(self.entries.items.len);
        return &self.entries.items[self.entries.items.len - 1];
    }

    /// An entry that changes nothing yet.
    fn current(self: *Plan, slot: u32) Error!*Entry {
        const item = self.core.items.rows.get(slot);
        return self.add(.{
            .slot = slot,
            .timeline = item.timeline,
            .n = item.n,
            .rev = item.rev,
            .want = item.want,
            .kind = item.kind,
            .live = item.flags.live,
            .borrowed = item.flags.borrowed,
        });
    }

    pub fn put(self: *Plan, timeline: u32, new: Incoming) Error!void {
        const core = self.core;
        const hash = core.hash(new.id);
        const slot = core.items.find(&core.blob, hash, new.id) orelse self.localOf(timeline, new.cid) orelse {
            return self.putFresh(timeline, hash, new);
        };
        if (core.items.rows.items(.timeline)[slot] != timeline) return error.Frame;
        if (self.marked(slot)) |entry| {
            if (self.source != .rows) return error.Frame; // A page lists an item once.
            if (new.rev > entry.rev) take(entry, new);
            return;
        }
        const local = core.items.rows.items(.flags)[slot].local;
        const entry = try self.current(slot);
        if (local) {
            try core.items.index.reserve(core.gpa, self.entries.items.len);
            entry.adopted = new.id;
            entry.borrowed = true;
        }
        if (local or self.source == .snapshot or new.rev > entry.rev) take(entry, new);
        if (new.text) |value| try self.replaceText(entry, value);
    }

    fn take(entry: *Entry, new: Incoming) void {
        entry.n = new.n;
        entry.rev = new.rev;
        entry.want = new.len;
        entry.kind = new.kind;
        entry.live = new.live;
        entry.json = new.json;
    }

    /// The message that this item replaces. A run that the words started has the same `cid` in
    /// another conversation, and that row is an item of its own.
    fn localOf(self: *Plan, timeline: u32, cid: []const u8) ?u32 {
        if (cid.len == 0) return null;
        const items = &self.core.items;
        const slot = items.findLocal(&self.core.blob, self.core.hash(cid), cid) orelse return null;
        return if (items.rows.items(.timeline)[slot] == timeline) slot else null;
    }

    fn putFresh(self: *Plan, timeline: u32, hash: u32, new: Incoming) Error!void {
        const core = self.core;
        try core.blob.reserve(core.gpa, new.id.len);
        try core.items.index.reserve(core.gpa, self.entries.items.len + 1);
        try self.entries.ensureUnusedCapacity(self.arena, 1);
        const slot = try core.items.take(core.gpa);
        core.items.rows.items(.id)[slot] = core.blob.put(new.id);
        core.items.rows.items(.hash)[slot] = hash;
        core.items.rows.items(.timeline)[slot] = timeline;
        core.items.index.put(hash, slot);
        const entry = self.add(.{
            .slot = slot,
            .timeline = timeline,
            .n = 0,
            .rev = 0,
            .want = 0,
            .kind = new.kind,
            .live = new.live,
            .fresh = true,
        }) catch unreachable; // There is room for it.
        take(entry, new);
        if (new.text) |value| try self.replaceText(entry, value);
    }

    /// A page holds the whole text, so it wins when it is longer. In a snapshot it always wins.
    pub fn replaceText(self: *Plan, entry: *Entry, value: json.Value) Error!void {
        const gpa = self.core.gpa;
        assert(value.kind == .string and entry.text == null);
        const held = self.core.items.rows.items(.text)[entry.slot].items;
        var text: Text = .empty;
        errdefer text.deinit(gpa);
        try text.ensureTotalCapacityPrecise(gpa, value.raw.len);
        text.items.len = json.decode(value.raw, text.allocatedSlice());
        if (text.items.len > limits.item_text_max) return error.Limit;
        const wins = entry.borrowed or self.source == .snapshot or text.items.len > held.len;
        if (wins) entry.borrowed = false;
        if (wins and !std.mem.eql(u8, held, text.items)) entry.text = text else text.deinit(gpa);
    }

    /// Text for a message whose own copy is on screen.
    pub fn confirmText(self: *Plan, slot: u32, value: json.Value) Error!void {
        const entry = try self.current(slot);
        assert(entry.borrowed);
        try self.replaceText(entry, value);
    }

    pub fn drop(self: *Plan, slot: u32) Error!void {
        const entry = self.marked(slot) orelse try self.current(slot);
        entry.drop = true;
    }

    pub fn holds(self: *Plan, slot: u32) bool {
        return self.marked(slot) != null;
    }

    /// Checks the order, computes every row and reserves all memory for `commit`.
    pub fn finish(self: *Plan) Error!void {
        const core = self.core;
        std.sort.pdq(Entry, self.entries.items, {}, Entry.before);
        for (self.entries.items, 1..) |entry, mark| core.items.rows.items(.mark)[entry.slot] = @intCast(mark);
        for (self.entries.items) |*entry| {
            if (entry.drop) continue;
            try self.draw(entry);
            if (entry.json) |text| self.bytes += text.len;
            if (entry.adopted) |id| self.bytes += id.len;
        }
        try core.blob.reserve(core.gpa, self.bytes);
        try core.reserveNeeds(self.entries.items.len);
        var from: usize = 0;
        while (from < self.entries.items.len) {
            var to = from + 1;
            const timeline = self.entries.items[from].timeline;
            while (to < self.entries.items.len and self.entries.items[to].timeline == timeline) to += 1;
            try self.group(timeline, self.entries.items[from..to]);
            from = to;
        }
    }

    fn group(self: *Plan, number: u32, entries: []Entry) Error!void {
        const core = self.core;
        const timeline = &core.timelines.items[number];
        var inserts: std.ArrayList(Timeline.Insert) = .empty;
        var rows: usize = 0;
        var last: ?u64 = null;
        for (entries) |entry| {
            if (entry.drop) continue;
            if (last == entry.n) return error.Frame; // Two items in one place.
            last = entry.n;
            if (!entry.moves) continue;
            const place = timeline.position(&core.items, entry.n);
            if (place < timeline.order.items.len) {
                const other = timeline.order.items[place];
                const taken = core.items.rows.items(.n)[other] == entry.n and self.marked(other) == null;
                if (taken) return error.Frame;
            }
            try inserts.append(self.arena, .{ .slot = entry.slot, .n = entry.n, .rows = entry.rows });
            rows += entry.rows.len;
        }
        try timeline.reserve(core.gpa, inserts.items.len, rows);
        try self.groups.append(self.arena, .{
            .timeline = number,
            .entries = entries,
            .inserts = inserts.items,
        });
    }

    /// Computes the rows of one entry, with the versions and heights of the rows they replace.
    fn draw(self: *Plan, entry: *Entry) Error!void {
        const core = self.core;
        const item = core.items.rows.get(entry.slot);
        const same_kind = !entry.fresh and entry.kind == item.kind;
        entry.moves = entry.fresh or entry.n != item.n;
        entry.redraw = entry.moves or !same_kind or entry.text != null or
            entry.live != item.flags.live or entry.adopted != null;
        entry.parse = item.parse;
        if (!entry.redraw) return;

        const old: []const Row = if (entry.fresh) &.{} else core.timelines.items[item.timeline].rows.items[item.first..][0..item.count];
        const text = if (entry.text) |text| text.items else item.text.items;
        var rows: std.ArrayList(Row) = .empty;
        if (entry.kind.whole()) |kind| {
            entry.parse = .{};
            try rows.append(self.arena, .{ .kind = kind, .len = @intCast(text.len) });
        } else {
            if (!same_kind or entry.text != null) entry.parse = .{};
            const seen = if (same_kind and entry.text == null) text.len else 0;
            try rows.appendSlice(self.arena, old[0..entry.parse.closed]);
            try blocks.parse(self.arena, text, seen, &entry.parse, &rows);
            if (rows.items.len == 0 and entry.live) try rows.append(self.arena, .{ .kind = abi.RowKind.text });
        }
        core.dress(rows.items, .{
            .handle = core.items.handle(entry.slot),
            .base = 0,
            .flags = if (entry.live) abi.Flag.live else 0,
            .old = old,
            .old_text = if (entry.text != null) item.text.items else null,
            .text = text,
        });
        entry.rows = rows.items;
        if (rows.items.len != old.len) entry.moves = true;
    }

    /// Carries the plan out. Nothing here allocates.
    pub fn commit(self: *Plan) void {
        assert(!self.done);
        self.done = true;
        var changed = false;
        for (self.entries.items) |entry| {
            changed = changed or entry.drop or entry.redraw or entry.json != null;
        }
        for (self.groups.items) |one| self.commitGroup(one);
        self.core.rev += @intFromBool(changed);
    }

    fn commitGroup(self: *Plan, one: Group) void {
        const core = self.core;
        const timeline = &core.timelines.items[one.timeline];
        const table = core.items.rows.slice();
        var from: usize = timeline.order.items.len;
        for (one.entries) |*entry| {
            const slot = entry.slot;
            if (!entry.fresh and (entry.moves or entry.drop)) {
                table.items(.flags)[slot].leaving = true;
                from = @min(from, timeline.position(&core.items, table.items(.n)[slot]));
            } else if (!entry.moves and entry.redraw) {
                for (entry.rows, table.items(.first)[slot]..) |row, at| timeline.set(at, row);
            } else if (!entry.moves and entry.json != null and table.items(.count)[slot] > 0) {
                timeline.rows.items[table.items(.first)[slot]].version = core.nextVersion();
            }
        }
        var lowest = timeline.compact(&core.items, from);
        for (one.entries) |*entry| self.settle(entry);
        lowest = @min(lowest, timeline.merge(&core.items, one.inserts));
        timeline.resum(lowest);
    }

    /// Writes the numbers and the text of one entry.
    fn settle(self: *Plan, entry: *Entry) void {
        const core = self.core;
        const slot = entry.slot;
        const table = core.items.rows.slice();
        table.items(.mark)[slot] = 0;
        if (entry.drop) {
            if (entry.text) |*text| text.deinit(core.gpa);
            return core.discard(slot);
        }
        const flags = &table.items(.flags)[slot];
        if (entry.adopted) |id| core.adopt(slot, id);
        if (entry.json) |text| {
            core.blob.drop(table.items(.json)[slot]);
            table.items(.json)[slot] = core.blob.put(text);
        }
        if (entry.text) |text| {
            table.items(.text)[slot].deinit(core.gpa);
            table.items(.text)[slot] = text;
            flags.asked = false;
        }
        table.items(.n)[slot] = entry.n;
        table.items(.rev)[slot] = entry.rev;
        table.items(.want)[slot] = entry.want;
        table.items(.kind)[slot] = entry.kind;
        table.items(.parse)[slot] = entry.parse;
        flags.live = entry.live;
        flags.borrowed = entry.borrowed;
        flags.leaving = false;
        // Text of a live item is still on its way, unless a page has just told where it stands.
        if (self.source != .rows or !entry.live) core.askMissing(slot);
    }
};
