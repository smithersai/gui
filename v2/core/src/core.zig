//! The state of one client and everything a view asks of it. Reading frames is in ingest.zig,
//! writing them is in outbox.zig, and messages that wait for the host are in say.zig.
const std = @import("std");
const abi = @import("abi.zig");
const estimate = @import("estimate.zig");
const fenwick = @import("fenwick.zig");
const ingest_file = @import("ingest.zig");
const items_file = @import("items.zig");
const limits = @import("limits.zig");
const outbox = @import("outbox.zig");
const say_file = @import("say.zig");
const spans_file = @import("spans.zig");
const Blob = @import("blob.zig").Blob;
const Range = @import("blob.zig").Range;
const Items = items_file.Items;
const Link = @import("link.zig").Link;
const Ops = @import("ops.zig").Ops;
const Table = @import("tables.zig").Table;
const Timeline = @import("timeline.zig").Timeline;
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const Row = abi.Row;

pub const Error = error{ OutOfMemory, Frame, Order, Limit, Version };

pub const Core = struct {
    gpa: Allocator,
    client: [16]u8,
    rev: u64 = 0,
    version: u32 = 0,
    link: Link = .{},
    blob: Blob = .{},
    tables: [abi.table_count]Table = @splat(.{}),
    items: Items = .{},
    /// Slot 0 is never used, so handle 0 is never valid.
    timelines: std.ArrayList(Timeline) = .empty,
    ops: Ops,
    /// Handles of items whose text has a gap. An item is in here once at most.
    needs: std.ArrayList(u32) = .empty,
    /// The last welcome frame.
    welcome: std.ArrayList(u8) = .empty,
    /// The frame that `nextOut` returned.
    out: std.ArrayList(u8) = .empty,
    /// The rows of the item whose text is growing.
    tail: std.ArrayList(Row) = .empty,
    arena: std.heap.ArenaAllocator,
    arena_used: bool = false,

    pub fn create(gpa: Allocator, client: [16]u8) Allocator.Error!*Core {
        const core = try gpa.create(Core);
        core.* = .{ .gpa = gpa, .client = client, .ops = .init(client), .arena = .init(gpa) };
        return core;
    }

    pub fn destroy(self: *Core) void {
        const gpa = self.gpa;
        self.link.forgetToken();
        self.link.deinit(gpa);
        self.blob.deinit(gpa);
        for (&self.tables) |*table| table.deinit(gpa);
        self.items.deinit(gpa);
        for (self.timelines.items) |*timeline| timeline.deinit(gpa);
        self.timelines.deinit(gpa);
        self.ops.deinit(gpa);
        self.needs.deinit(gpa);
        self.welcome.deinit(gpa);
        self.out.deinit(gpa);
        self.tail.deinit(gpa);
        self.arena.deinit();
        gpa.destroy(self);
    }

    // Helpers for the other files.

    /// Memory that lives until the end of the frame.
    pub fn scratch(self: *Core) Allocator {
        self.arena_used = true;
        return self.arena.allocator();
    }

    pub fn clearScratch(self: *Core) void {
        if (!self.arena_used) return;
        _ = self.arena.reset(.{ .retain_with_limit = limits.scratch_keep_bytes });
        self.arena_used = false;
    }

    /// Seeded with the random client id, so a host cannot pick ids that collide.
    pub fn hash(self: *const Core, id: []const u8) u32 {
        const seed = std.mem.readInt(u64, self.client[0..8], .little);
        return @truncate(std.hash.Wyhash.hash(seed, id));
    }

    /// One counter for all rows. A key that is used again never repeats a version.
    pub fn nextVersion(self: *Core) u32 {
        self.version +%= 1;
        if (self.version == 0) self.version = 1;
        return self.version;
    }

    const Dress = struct {
        handle: u32,
        /// Ordinal of the first row.
        base: u32,
        flags: u16,
        /// The rows that are replaced, from the same ordinal on.
        old: []const Row,
        /// Set when the text was replaced and not appended to.
        old_text: ?[]const u8,
        text: []const u8,
    };

    /// Turns parsed blocks into rows: keys, flags, and the version and height that they keep.
    pub fn dress(self: *Core, rows: []Row, how: Dress) void {
        for (rows, 0..) |*row, i| {
            const ordinal = how.base + @as(u32, @intCast(i));
            row.key = items_file.keyOf(how.handle, ordinal);
            row.item = how.handle;
            row.flags = (row.flags & abi.Flag.open) | how.flags;
            if (ordinal == 0) row.flags |= abi.Flag.first;
            if (i + 1 == rows.len) row.flags |= abi.Flag.last;
            if (i < how.old.len) self.inherit(row, how.old[i], how) else {
                row.version = self.nextVersion();
                row.height = estimate.height(row.kind, row.len);
            }
        }
    }

    fn inherit(self: *Core, row: *Row, old: Row, how: Dress) void {
        const kept = old.flags & abi.Flag.measured;
        const same = row.same(old) and (how.old_text == null or
            (std.mem.eql(u8, how.old_text.?[old.off..][0..old.len], how.text[row.off..][0..row.len]) and
                std.mem.eql(u8, how.old_text.?[old.aux_off..][0..old.aux_len], how.text[row.aux_off..][0..row.aux_len])));
        if (same) {
            row.version = old.version;
            row.height = old.height;
            row.flags |= kept;
            return;
        }
        row.version = self.nextVersion();
        row.height = estimate.height(row.kind, row.len);
        if (kept == 0 or row.kind != old.kind) return;
        // A measured row that grew keeps its measurement and grows by the estimate.
        const grown = @as(f64, old.height) + row.height - estimate.height(old.kind, old.len);
        row.height = fenwick.quantize(std.math.clamp(grown, 0, limits.height_max));
        row.flags |= kept;
    }

    /// Notes that the host has text that is not here. `needs` has room, and rule 5 allows one ask.
    pub fn ask(self: *Core, slot: u32) void {
        const flags = &self.items.rows.items(.flags)[slot];
        if (flags.asked) return;
        flags.asked = true;
        if (flags.queued) return;
        flags.queued = true;
        self.needs.appendAssumeCapacity(self.items.handle(slot));
    }

    /// Makes room for `ask`. Items that are gone leave the queue here, so it never holds more
    /// than one entry per item, even when the caller sends nothing for a long time.
    pub fn reserveNeeds(self: *Core, extra: usize) Allocator.Error!void {
        if (self.needs.items.len > self.items.rows.len) {
            var kept: usize = 0;
            for (self.needs.items) |handle| {
                if (self.items.slotOf(handle) == null) continue;
                self.needs.items[kept] = handle;
                kept += 1;
            }
            self.needs.items.len = kept;
        }
        try self.needs.ensureUnusedCapacity(self.gpa, extra);
    }

    pub fn askMissing(self: *Core, slot: u32) void {
        const want = self.items.rows.items(.want)[slot];
        if (want <= self.items.held(slot)) return;
        // The copy that is on screen has the announced length, so nothing is missing.
        const own = self.items.rows.items(.flags)[slot].borrowed;
        if (own and want == self.items.rows.items(.text)[slot].items.len) return;
        self.ask(slot);
    }

    /// The host confirmed a local message under its own id. The slot and the row key stay.
    pub fn adopt(self: *Core, slot: u32, id: []const u8) void {
        const table = self.items.rows.slice();
        self.items.locals.remove(table.items(.hash)[slot], slot);
        self.blob.drop(table.items(.id)[slot]);
        table.items(.id)[slot] = self.blob.put(id);
        table.items(.hash)[slot] = self.hash(id);
        self.items.index.put(table.items(.hash)[slot], slot);
        table.items(.flags)[slot].local = false;
        table.items(.flags)[slot].failed = false;
        const source = self.ops.find(table.items(.op)[slot]) orelse return;
        source.confirmed = true;
        source.item = 0;
        if (source.state != .waiting) self.ops.freeFrame(self.gpa, source);
    }

    /// Frees an item that its timeline has let go of.
    pub fn discard(self: *Core, slot: u32) void {
        const item = self.items.rows.get(slot);
        if (item.flags.local) {
            self.items.locals.remove(item.hash, slot);
            if (self.ops.find(item.op)) |source| source.item = 0;
        } else self.items.index.remove(item.hash, slot);
        self.blob.drop(item.id);
        self.blob.drop(item.json);
        self.items.release(self.gpa, slot);
    }

    /// Copies the live ranges of the blob when most of it is garbage.
    pub fn compact(self: *Core) void {
        if (!self.blob.wasteful()) return;
        var fresh: Blob = .{};
        // Without memory for a copy the old buffer still works.
        fresh.bytes.ensureTotalCapacity(self.gpa, self.blob.live()) catch return;
        const move = struct {
            fn move(from: *const Blob, to: *Blob, range: *Range) void {
                range.* = to.put(from.get(range.*));
            }
        }.move;
        for (&self.tables) |*table| for (table.order.items) |row| {
            move(&self.blob, &fresh, &table.rows.items(.id)[row]);
            move(&self.blob, &fresh, &table.rows.items(.json)[row]);
        };
        const items = self.items.rows.slice();
        for (items.items(.flags), items.items(.id), items.items(.json)) |flags, *id, *text| {
            if (!flags.used) continue;
            move(&self.blob, &fresh, id);
            move(&self.blob, &fresh, text);
        }
        for (self.timelines.items) |*timeline| {
            if (timeline.use != .free) move(&self.blob, &fresh, &timeline.scope);
        }
        assert(fresh.bytes.items.len == self.blob.live());
        self.blob.deinit(self.gpa);
        self.blob = fresh;
    }

    // Connection.

    pub fn opened(self: *Core, token: []const u8) Error!void {
        if (!std.unicode.utf8ValidateSlice(token)) return error.Frame;
        try self.link.opened(self.gpa, token);
        self.rev += 1;
    }

    pub fn closed(self: *Core, now_ms: u64, random: u32) void {
        for (self.timelines.items) |*timeline| {
            if (timeline.use == .closing or timeline.use == .owed) self.freeTimeline(timeline);
            if (timeline.use != .open) continue;
            if (timeline.newest == .here) timeline.edge = self.newestOf(timeline);
            timeline.newest = .idle;
            timeline.older = .idle;
        }
        // An answer to a request of the old connection will not come any more.
        for (self.items.rows.items(.flags)) |*flags| {
            flags.asked = false;
            flags.queued = false;
        }
        self.needs.clearRetainingCapacity();
        self.ops.disconnected();
        self.link.closed(now_ms, random);
        self.rev += 1;
    }

    pub fn ingest(self: *Core, frame: []const u8) Error!void {
        defer self.clearScratch();
        return ingest_file.ingest(self, frame);
    }

    pub fn nextOut(self: *Core) Allocator.Error!?[]const u8 {
        return outbox.next(self);
    }

    // Operations.

    pub fn op(self: *Core, name: []const u8, args: []const u8) Error!u32 {
        return say_file.op(self, name, args);
    }

    pub fn say(self: *Core, timeline: u32, text: []const u8, via: []const u8) Error!u32 {
        return say_file.say(self, timeline, text, via);
    }

    pub fn forget(self: *Core, number: u32) void {
        say_file.forget(self, number);
    }

    // Tables.

    pub fn tableOf(self: *const Core, number: u32) ?*const Table {
        return if (number < self.tables.len) &self.tables[number] else null;
    }

    // Timelines.

    const timeline_mask = (1 << limits.timeline_slot_bits) - 1;

    pub fn timelineHandle(self: *const Core, slot: u32) u32 {
        return self.timelines.items[slot].generation << limits.timeline_slot_bits | slot;
    }

    pub fn timelineSlot(self: *const Core, handle: u32) ?u32 {
        const slot = handle & timeline_mask;
        if (slot == 0 or slot >= self.timelines.items.len) return null;
        if (self.timelines.items[slot].use != .open or self.timelineHandle(slot) != handle) return null;
        return slot;
    }

    pub fn timelineAt(self: *const Core, handle: u32) ?*Timeline {
        return &self.timelines.items[self.timelineSlot(handle) orelse return null];
    }

    pub fn findTimeline(self: *const Core, scope: []const u8) ?u32 {
        const wanted = self.hash(scope);
        for (self.timelines.items, 0..) |timeline, slot| {
            if (timeline.use != .open or timeline.hash != wanted) continue;
            if (std.mem.eql(u8, self.blob.get(timeline.scope), scope)) return @intCast(slot);
        }
        return null;
    }

    pub fn openTimeline(self: *Core, scope: []const u8) Error!u32 {
        if (scope.len == 0 or !std.unicode.utf8ValidateSlice(scope)) return error.Frame;
        if (scope.len > limits.id_bytes_max) return error.Limit;
        if (self.findTimeline(scope)) |slot| return self.timelineHandle(slot);
        var open: u32 = 0;
        for (self.timelines.items) |timeline| open += @intFromBool(timeline.use == .open);
        if (open == limits.watched_max) return error.Limit;
        try self.blob.reserve(self.gpa, scope.len);
        if (self.timelines.items.len == 0) try self.timelines.append(self.gpa, .{});
        const slot: u32 = for (self.timelines.items[1..], 1..) |timeline, slot| {
            if (timeline.use == .free) break @intCast(slot);
        } else slot: {
            if (self.timelines.items.len > limits.timelines_max) return error.Limit;
            try self.timelines.append(self.gpa, .{});
            break :slot @intCast(self.timelines.items.len - 1);
        };
        const timeline = &self.timelines.items[slot];
        timeline.use = .open;
        timeline.hash = self.hash(scope);
        timeline.scope = self.blob.put(scope);
        errdefer self.freeTimeline(timeline);
        try say_file.redraw(self, slot);
        if (self.link.state == .live) timeline.newest = .due;
        self.rev += 1;
        return self.timelineHandle(slot);
    }

    pub fn closeTimeline(self: *Core, handle: u32) void {
        const timeline = self.timelineAt(handle) orelse return;
        self.clearItems(timeline, .all);
        const told = timeline.newest == .sent or timeline.newest == .here;
        if (told) timeline.use = .closing else self.freeTimeline(timeline);
        self.rev += 1;
    }

    /// Takes the page of a timeline that has closed. It comes before every page of a timeline that
    /// was opened for the same scope later, and must not pass for one of those.
    pub fn takeOwed(self: *Core, scope: []const u8) bool {
        const wanted = self.hash(scope);
        for (self.timelines.items) |*timeline| {
            if (timeline.use != .closing and timeline.use != .owed) continue;
            if (!timeline.awaits() or timeline.hash != wanted) continue;
            if (!std.mem.eql(u8, self.blob.get(timeline.scope), scope)) continue;
            timeline.newest = .here;
            timeline.older = .idle;
            if (timeline.use == .owed) self.freeTimeline(timeline);
            return true;
        }
        return false;
    }

    /// Frees the slot. The generation makes the old handle invalid.
    pub fn freeTimeline(self: *Core, timeline: *Timeline) void {
        self.clearItems(timeline, .all);
        self.blob.drop(timeline.scope);
        timeline.deinit(self.gpa);
        timeline.generation = (timeline.generation + 1) & (std.math.maxInt(u32) >> limits.timeline_slot_bits);
    }

    pub fn clearItems(self: *Core, timeline: *Timeline, which: enum { all, confirmed }) void {
        const flags = self.items.rows.items(.flags);
        for (timeline.order.items) |slot| {
            flags[slot].leaving = which == .all or !flags[slot].local;
        }
        self.expel(timeline);
    }

    /// Takes every leaving item out of a timeline and frees it.
    pub fn expel(self: *Core, timeline: *Timeline) void {
        const flags = self.items.rows.items(.flags);
        const from = for (timeline.order.items, 0..) |slot, place| {
            if (flags[slot].leaving) break place;
        } else return;
        // `compact` drops the slots from the order, so find the rows first and free the items last.
        var place = from;
        var chain: u32 = 0;
        while (place < timeline.order.items.len) : (place += 1) {
            const slot = timeline.order.items[place];
            if (!flags[slot].leaving) continue;
            // `mark` is free between frames. It links the items that go.
            self.items.rows.items(.mark)[slot] = chain;
            chain = slot;
        }
        timeline.resum(timeline.compact(&self.items, from));
        while (chain != 0) {
            const slot = chain;
            chain = self.items.rows.items(.mark)[slot];
            self.discard(slot);
        }
    }

    /// `n` of the newest item of the host, or 0.
    fn newestOf(self: *const Core, timeline: *const Timeline) u64 {
        const place = timeline.position(&self.items, items_file.local_order);
        return if (place == 0) 0 else self.items.rows.items(.n)[timeline.order.items[place - 1]];
    }

    /// True when an older page is on its way.
    pub fn moreTimeline(self: *Core, handle: u32) bool {
        const timeline = self.timelineAt(handle) orelse return false;
        if (timeline.newest != .here or !timeline.more) return false;
        if (timeline.older == .idle) {
            timeline.older = .due;
            timeline.before = timeline.floor;
        }
        return true;
    }

    fn rowOf(self: *const Core, timeline: u32, key: u64) ?u32 {
        const slot = self.items.slotOf(std.math.cast(u32, key >> limits.block_bits) orelse return null) orelse return null;
        if (self.items.rows.items(.timeline)[slot] != timeline) return null;
        const ordinal: u32 = @intCast(key & (limits.blocks_max - 1));
        if (ordinal >= self.items.rows.items(.count)[slot]) return null;
        return self.items.rows.items(.first)[slot] + ordinal;
    }

    pub fn rowIndex(self: *const Core, handle: u32, key: u64) ?u32 {
        return self.rowOf(self.timelineSlot(handle) orelse return null, key);
    }

    pub fn measured(self: *Core, handle: u32, key: u64, height: f32) void {
        if (!(height >= 0)) return; // Also not a number.
        const slot = self.timelineSlot(handle) orelse return;
        const index = self.rowOf(slot, key) orelse return;
        const timeline = &self.timelines.items[slot];
        const row = &timeline.rows.items[index];
        const value = fenwick.quantize(@min(height, limits.height_max));
        row.flags |= abi.Flag.measured;
        if (row.height == value) return;
        timeline.setHeight(index, value);
        self.rev += 1;
    }

    pub fn widthChanged(self: *Core, handle: u32) void {
        const timeline = self.timelineAt(handle) orelse return;
        timeline.forgetHeights();
        self.rev += 1;
    }

    pub fn rowAtY(self: *const Core, handle: u32, y: f64) u32 {
        const timeline = self.timelineAt(handle) orelse return 0;
        const count = timeline.rows.items.len;
        if (count == 0 or !(y > 0)) return 0;
        const total = timeline.tree.prefix(count);
        if (y >= fenwick.points(total)) return @intCast(count - 1);
        const found = timeline.tree.find(@intFromFloat(y * 1024));
        return @intCast(@min(found, count - 1));
    }

    pub fn rowY(self: *const Core, handle: u32, row: u32) f64 {
        const timeline = self.timelineAt(handle) orelse return 0;
        return fenwick.points(timeline.tree.prefix(@min(row, timeline.tree.count())));
    }

    // Items.

    pub fn spans(self: *const Core, handle: u32, off: u32, len: u32, out: []abi.Span) u32 {
        const slot = self.items.slotOf(handle) orelse return 0;
        const text = self.items.rows.items(.text)[slot].items;
        if (off > text.len or out.len == 0) return 0;
        const inside: u32 = @intCast(@min(len, text.len - off));
        const quoted = self.items.rows.items(.kind)[slot] == .say;
        if (quoted) if (self.rowHolding(slot, off)) |row| if (row.kind == abi.RowKind.code) {
            return spans_file.code(text, off, inside, fenceColumn(text, row), out);
        };
        return spans_file.inlines(text, off, inside, quoted, out);
    }

    /// The last row of an item that starts at or before `off`.
    fn rowHolding(self: *const Core, slot: u32, off: u32) ?Row {
        const timeline = &self.timelines.items[self.items.rows.items(.timeline)[slot]];
        const first = self.items.rows.items(.first)[slot];
        const rows = timeline.rows.items[first..][0..self.items.rows.items(.count)[slot]];
        var low: usize = 0;
        var high = rows.len;
        while (low < high) {
            const middle = low + (high - low) / 2;
            if (rows[middle].off <= off) low = middle + 1 else high = middle;
        }
        return if (low == 0) null else rows[low - 1];
    }
};

/// How far the fence of a code row was indented. Found in the text, so no row has to carry it.
fn fenceColumn(text: []const u8, row: Row) u32 {
    // Walk back over the blanks before the language and the fence. All of it is one marker line.
    var at = row.aux_off;
    while (at > 0 and (text[at - 1] == ' ' or text[at - 1] == '\t')) at -= 1;
    while (at > 0 and (text[at - 1] == '`' or text[at - 1] == '~')) at -= 1;
    const fence = at;
    while (at > 0 and text[at - 1] != '\n') at -= 1;
    var column: u32 = 0;
    for (text[at..fence]) |c| column += if (c == '\t') 4 - column % 4 else 1;
    return column;
}
