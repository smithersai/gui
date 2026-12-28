//! A hash index from an id to a row number. It stores no ids: the caller compares them.
//! Linear probing with backward shift on removal, so no tombstones build up over a long session.
const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

pub const Index = struct {
    entries: []Entry = &.{},
    count: u32 = 0,

    const Entry = extern struct { hash: u32 = 0, value: u32 = free };
    const free = std.math.maxInt(u32);
    const size_min = 16;

    pub fn deinit(self: *Index, gpa: Allocator) void {
        gpa.free(self.entries);
        self.* = undefined;
    }

    pub fn clear(self: *Index) void {
        @memset(self.entries, .{});
        self.count = 0;
    }

    /// `ids.idAt(value)` returns the id of a row.
    pub fn find(self: *const Index, hash: u32, id: []const u8, ids: anytype) ?u32 {
        if (self.count == 0) return null;
        const mask = self.entries.len - 1;
        var at = hash & mask;
        // The load limit keeps at least one entry free, so the walk ends.
        while (self.entries[at].value != free) : (at = (at + 1) & mask) {
            const entry = self.entries[at];
            if (entry.hash == hash and std.mem.eql(u8, ids.idAt(entry.value), id)) return entry.value;
        }
        return null;
    }

    pub fn reserve(self: *Index, gpa: Allocator, extra: usize) Allocator.Error!void {
        const need = self.count + extra;
        if (need * 4 <= self.entries.len * 3) return;
        const size = std.math.ceilPowerOfTwo(usize, @max(size_min, need * 2)) catch return error.OutOfMemory;
        const entries = try gpa.alloc(Entry, size);
        @memset(entries, .{});
        for (self.entries) |entry| if (entry.value != free) insert(entries, entry);
        gpa.free(self.entries);
        self.entries = entries;
        assert(need * 4 <= self.entries.len * 3);
    }

    /// The id is new, and `reserve` made room.
    pub fn put(self: *Index, hash: u32, value: u32) void {
        assert(value != free);
        assert((self.count + 1) * 4 <= self.entries.len * 3);
        insert(self.entries, .{ .hash = hash, .value = value });
        self.count += 1;
    }

    fn insert(entries: []Entry, entry: Entry) void {
        const mask = entries.len - 1;
        var at = entry.hash & mask;
        while (entries[at].value != free) at = (at + 1) & mask;
        entries[at] = entry;
    }

    pub fn remove(self: *Index, hash: u32, value: u32) void {
        assert(self.count > 0);
        const mask = self.entries.len - 1;
        var hole = hash & mask;
        while (self.entries[hole].value != value) : (hole = (hole + 1) & mask) {
            assert(self.entries[hole].value != free);
        }
        // Pull later entries of the run back, unless that would put one before its own place.
        var at = (hole + 1) & mask;
        while (self.entries[at].value != free) : (at = (at + 1) & mask) {
            const home = self.entries[at].hash & mask;
            if (((at -% home) & mask) < ((at -% hole) & mask)) continue;
            self.entries[hole] = self.entries[at];
            hole = at;
        }
        self.entries[hole] = .{};
        self.count -= 1;
    }
};
