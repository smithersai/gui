//! The rows of one open conversation or step log, in one array that a view reads directly.
//! `order` lists the items by `n`, and every item knows its first row. A change moves only the
//! rows behind it, so an append at the end moves nothing.
const std = @import("std");
const abi = @import("abi.zig");
const estimate = @import("estimate.zig");
const fenwick = @import("fenwick.zig");
const Fenwick = fenwick.Fenwick;
const Items = @import("items.zig").Items;
const Range = @import("blob.zig").Range;
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const Row = abi.Row;

pub const Timeline = struct {
    scope: Range = .{},
    hash: u32 = 0,
    generation: u32 = 0,
    use: Use = .free,

    order: std.ArrayList(u32) = .empty,
    rows: std.ArrayList(Row) = .empty,
    tree: Fenwick = .{},

    /// The newest page: not asked for, asked for, or here. Rows count only after it is here.
    newest: Request = .idle,
    /// One page of the items before `before`: older ones, or held ones that may have changed.
    older: Request = .idle,
    before: u64 = 0,
    /// The host has items older than the ones held.
    more: bool = false,
    /// Every item from this `n` on is held or deleted. It is 0 when nothing older exists. The
    /// oldest row does not tell this, because that row may have been deleted.
    floor: u64 = 0,
    /// The items held are from a snapshot that the host has replaced.
    stale: bool = false,
    /// The newest item held when the connection closed. A page that starts behind it left a hole.
    edge: u64 = 0,

    /// `closing`: the host has not been told yet. `owed`: it has, and a page is still on its way.
    pub const Use = enum { free, open, closing, owed };
    pub const Request = enum { idle, due, sent, here };
    pub const Insert = struct { slot: u32, n: u64, rows: []const Row };

    pub fn deinit(self: *Timeline, gpa: Allocator) void {
        self.order.deinit(gpa);
        self.rows.deinit(gpa);
        self.tree.deinit(gpa);
        self.* = .{ .generation = self.generation };
    }

    /// The host answers every request with one page, in order, and the page does not say which
    /// request it answers. There is never more than one on its way.
    pub fn awaits(self: *const Timeline) bool {
        return self.newest == .sent or self.older == .sent;
    }

    /// A page went back to `low`, or had no item when `low` is null.
    pub fn reached(self: *Timeline, low: ?u64, more: bool) void {
        self.floor = if (more) low orelse 0 else 0;
        self.more = self.floor > 0;
    }

    pub fn reserve(self: *Timeline, gpa: Allocator, items: usize, rows: usize) error{ OutOfMemory, Limit }!void {
        if (self.rows.items.len + rows > std.math.maxInt(u32)) return error.Limit;
        try self.order.ensureUnusedCapacity(gpa, items);
        try self.rows.ensureUnusedCapacity(gpa, rows);
        try self.tree.reserve(gpa, rows);
    }

    /// The first place in `order` whose item is not before `n`.
    pub fn position(self: *const Timeline, items: *const Items, n: u64) usize {
        const numbers = items.rows.items(.n);
        var low: usize = 0;
        var high = self.order.items.len;
        while (low < high) {
            const middle = low + (high - low) / 2;
            if (numbers[self.order.items[middle]] < n) low = middle + 1 else high = middle;
        }
        return low;
    }

    /// Replaces one row and keeps the sums right.
    pub fn set(self: *Timeline, index: usize, row: Row) void {
        const old = self.rows.items[index].height;
        self.tree.add(index, fenwick.units(row.height) -% fenwick.units(old));
        self.rows.items[index] = row;
    }

    pub fn setHeight(self: *Timeline, index: usize, height: f32) void {
        const row = &self.rows.items[index];
        self.tree.add(index, fenwick.units(height) -% fenwick.units(row.height));
        row.height = height;
    }

    /// Computes the sums again from row `from` on. The nodes before it depend on earlier rows only.
    pub fn resum(self: *Timeline, from: usize) void {
        self.tree.truncate(@min(from, self.tree.count()));
        for (self.rows.items[self.tree.count()..]) |row| self.tree.append(fenwick.units(row.height));
        assert(self.tree.count() == self.rows.items.len);
    }

    pub fn forgetHeights(self: *Timeline) void {
        for (self.rows.items) |*row| {
            row.height = estimate.height(row.kind, row.len);
            row.flags &= ~abi.Flag.measured;
        }
        self.resum(0);
    }

    /// Adds an item that sorts behind all others. `reserve` made room.
    pub fn append(self: *Timeline, items: *Items, slot: u32, rows: []const Row) void {
        items.rows.items(.first)[slot] = @intCast(self.rows.items.len);
        items.rows.items(.count)[slot] = @intCast(rows.len);
        self.order.appendAssumeCapacity(slot);
        self.rows.appendSliceAssumeCapacity(rows);
        for (rows) |row| self.tree.append(fenwick.units(row.height));
    }

    /// Takes out every item marked as leaving, from place `from` on. Returns the first row that
    /// moved. The sums from that row on are wrong until `resum`.
    pub fn compact(self: *Timeline, items: *Items, from: usize) usize {
        if (from >= self.order.items.len) return self.rows.items.len;
        const table = items.rows.slice();
        const first = table.items(.first);
        const count = table.items(.count);
        const lowest = first[self.order.items[from]];
        var kept = from;
        var row = lowest;
        for (self.order.items[from..]) |slot| {
            if (table.items(.flags)[slot].leaving) continue;
            const len = count[slot];
            if (row != first[slot]) {
                @memmove(self.rows.items[row..][0..len], self.rows.items[first[slot]..][0..len]);
                first[slot] = row;
            }
            self.order.items[kept] = slot;
            kept += 1;
            row += len;
        }
        self.order.items.len = kept;
        self.rows.items.len = row;
        return lowest;
    }

    /// Inserts items that are sorted by `n`. It fills the arrays from the back, so every held row
    /// moves once at most. Returns the first row that moved or is new. `resum` has to follow.
    pub fn merge(self: *Timeline, items: *Items, inserts: []const Insert) usize {
        if (inserts.len == 0) return self.rows.items.len;
        const table = items.rows.slice();
        const first = table.items(.first);
        const count = table.items(.count);
        const numbers = table.items(.n);
        var added: usize = 0;
        for (inserts) |insert| added += insert.rows.len;
        var read = self.order.items.len;
        self.order.items.len += inserts.len;
        self.rows.items.len += added;
        var write = self.order.items.len;
        var row = self.rows.items.len;
        var left = inserts.len;
        while (left > 0) {
            const insert = inserts[left - 1];
            if (read > 0 and numbers[self.order.items[read - 1]] > insert.n) {
                read -= 1;
                const slot = self.order.items[read];
                const len = count[slot];
                row -= len;
                @memmove(self.rows.items[row..][0..len], self.rows.items[first[slot]..][0..len]);
                first[slot] = @intCast(row);
                write -= 1;
                self.order.items[write] = slot;
                continue;
            }
            left -= 1;
            row -= insert.rows.len;
            @memcpy(self.rows.items[row..][0..insert.rows.len], insert.rows);
            first[insert.slot] = @intCast(row);
            count[insert.slot] = @intCast(insert.rows.len);
            write -= 1;
            self.order.items[write] = insert.slot;
        }
        assert(write == read);
        return row;
    }

    /// Replaces the rows of one item from its row `keep` on. `reserve` made room.
    pub fn replaceTail(self: *Timeline, items: *Items, slot: u32, keep: u32, rows: []const Row) void {
        const first = items.rows.items(.first);
        const count = items.rows.items(.count);
        const start = first[slot] + keep;
        const old = count[slot] - keep;
        const both = @min(old, rows.len);
        for (rows[0..both], start..) |row, at| self.set(at, row);
        count[slot] = @intCast(keep + rows.len);
        if (old == rows.len) return;

        const seam = start + both;
        const last = self.order.items[self.order.items.len - 1] == slot;
        self.rows.replaceRangeAssumeCapacity(seam, old - both, rows[both..]);
        self.resum(seam);
        if (last) return;
        const place = self.position(items, items.rows.items(.n)[slot]);
        assert(self.order.items[place] == slot);
        var next = first[slot] + count[slot];
        for (self.order.items[place + 1 ..]) |later| {
            first[later] = next;
            next += count[later];
        }
    }
};
