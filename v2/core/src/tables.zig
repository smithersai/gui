//! The seven small tables. Each row is an id, its JSON and the two numbers that order it.
const std = @import("std");
const limits = @import("limits.zig");
const Blob = @import("blob.zig").Blob;
const Range = @import("blob.zig").Range;
const Index = @import("index.zig").Index;
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

pub const Table = struct {
    rows: std.MultiArrayList(Row) = .empty,
    /// Row numbers, sorted by `at` descending and then by id.
    order: std.ArrayList(u32) = .empty,
    index: Index = .{},
    /// First unused row, linked through `id.off`.
    spare: u32 = none,
    rev: u64 = 0,
    /// Work that `finish` has to do.
    misplaced: u32 = 0,
    dead: u32 = 0,
    changed: bool = false,

    const none = std.math.maxInt(u32);
    const Row = struct { id: Range, json: Range, rev: u64, at: i64, hash: u32, alive: bool };

    pub const Put = struct { id: []const u8, hash: u32, rev: u64, at: i64, json: []const u8 };

    const Ids = struct {
        blob: *const Blob,
        ranges: []const Range,
        pub fn idAt(self: Ids, row: u32) []const u8 {
            return self.blob.get(self.ranges[row]);
        }
    };

    pub fn deinit(self: *Table, gpa: Allocator) void {
        self.rows.deinit(gpa);
        self.order.deinit(gpa);
        self.index.deinit(gpa);
        self.* = undefined;
    }

    pub fn count(self: *const Table) u32 {
        return @intCast(self.order.items.len);
    }

    pub fn find(self: *const Table, blob: *const Blob, hash: u32, id: []const u8) ?u32 {
        return self.index.find(hash, id, Ids{ .blob = blob, .ranges = self.rows.items(.id) });
    }

    /// Makes room for `extra` new rows, so that `put` cannot fail.
    pub fn reserve(self: *Table, gpa: Allocator, extra: usize, fresh: bool) error{ OutOfMemory, Limit }!void {
        const held: usize = if (fresh) 0 else self.count();
        if (held + extra > limits.table_rows_max) return error.Limit;
        try self.rows.ensureUnusedCapacity(gpa, extra);
        try self.order.ensureUnusedCapacity(gpa, extra);
        try self.index.reserve(gpa, extra);
    }

    pub fn clear(self: *Table, blob: *Blob) void {
        const rows = self.rows.slice();
        for (self.order.items) |row| {
            blob.drop(rows.items(.id)[row]);
            blob.drop(rows.items(.json)[row]);
        }
        self.rows.clearRetainingCapacity();
        self.order.clearRetainingCapacity();
        self.index.clear();
        self.spare = none;
        self.changed = true;
    }

    /// Rule 4: a row applies when its revision is higher than the one held.
    pub fn put(self: *Table, blob: *Blob, new: Put) void {
        if (self.find(blob, new.hash, new.id)) |row| {
            const rows = self.rows.slice();
            if (new.rev <= rows.items(.rev)[row]) return;
            if (rows.items(.at)[row] != new.at) self.misplaced += 1;
            blob.drop(rows.items(.json)[row]);
            rows.items(.json)[row] = blob.put(new.json);
            rows.items(.rev)[row] = new.rev;
            rows.items(.at)[row] = new.at;
        } else {
            const row = self.take();
            self.rows.set(row, .{
                .id = blob.put(new.id),
                .json = blob.put(new.json),
                .rev = new.rev,
                .at = new.at,
                .hash = new.hash,
                .alive = true,
            });
            self.index.put(new.hash, row);
            self.order.appendAssumeCapacity(row);
            self.misplaced += 1;
        }
        self.changed = true;
    }

    fn take(self: *Table) u32 {
        const row = self.spare;
        if (row == none) return @intCast(self.rows.addOneAssumeCapacity());
        self.spare = self.rows.items(.id)[row].off;
        return row;
    }

    pub fn delete(self: *Table, blob: *Blob, hash: u32, id: []const u8) void {
        const row = self.find(blob, hash, id) orelse return;
        const rows = self.rows.slice();
        self.index.remove(hash, row);
        blob.drop(rows.items(.id)[row]);
        blob.drop(rows.items(.json)[row]);
        rows.items(.alive)[row] = false;
        self.dead += 1;
        self.changed = true;
    }

    /// Restores the order after a batch. Returns whether anything a view can see changed.
    pub fn finish(self: *Table, blob: *const Blob) bool {
        if (self.dead > 0) self.sweep();
        if (self.misplaced > 0) {
            const context: Sorting = .{ .blob = blob, .rows = self.rows.slice() };
            // A frame moves a row or two. The rest is in order, which insertion sort walks once.
            const few = 4;
            if (self.misplaced <= few) {
                std.sort.insertion(u32, self.order.items, context, Sorting.before);
            } else std.sort.pdq(u32, self.order.items, context, Sorting.before);
        }
        const changed = self.changed;
        self.rev += @intFromBool(changed);
        self.misplaced = 0;
        self.changed = false;
        assert(self.index.count == self.order.items.len);
        return changed;
    }

    fn sweep(self: *Table) void {
        const rows = self.rows.slice();
        var kept: usize = 0;
        for (self.order.items) |row| {
            if (rows.items(.alive)[row]) {
                self.order.items[kept] = row;
                kept += 1;
            } else {
                rows.items(.id)[row] = .{ .off = self.spare, .len = 0 };
                self.spare = row;
            }
        }
        assert(self.order.items.len - kept == self.dead);
        self.order.items.len = kept;
        self.dead = 0;
    }

    const Sorting = struct {
        blob: *const Blob,
        rows: std.MultiArrayList(Row).Slice,

        fn before(self: Sorting, a: u32, b: u32) bool {
            const at = self.rows.items(.at);
            if (at[a] != at[b]) return at[a] > at[b];
            const id = self.rows.items(.id);
            return std.mem.order(u8, self.blob.get(id[a]), self.blob.get(id[b])) == .lt;
        }
    };
};
