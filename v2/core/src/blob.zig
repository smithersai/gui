//! One growing buffer for ids and row JSON. Rows hold ranges, so no row owns a heap object.
//! Replaced bytes count as garbage, and the core copies the live ranges out when they pile up.
const std = @import("std");
const limits = @import("limits.zig");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

pub const Range = extern struct {
    off: u32 = 0,
    len: u32 = 0,
};

pub const Blob = struct {
    bytes: std.ArrayList(u8) = .empty,
    garbage: usize = 0,

    pub fn deinit(self: *Blob, gpa: Allocator) void {
        self.bytes.deinit(gpa);
        self.* = undefined;
    }

    pub fn get(self: *const Blob, range: Range) []const u8 {
        return self.bytes.items[range.off..][0..range.len];
    }

    pub fn reserve(self: *Blob, gpa: Allocator, extra: usize) error{ OutOfMemory, Limit }!void {
        if (extra > limits.blob_bytes_max - self.bytes.items.len) return error.Limit;
        try self.bytes.ensureUnusedCapacity(gpa, extra);
    }

    pub fn put(self: *Blob, text: []const u8) Range {
        const range: Range = .{ .off = @intCast(self.bytes.items.len), .len = @intCast(text.len) };
        self.bytes.appendSliceAssumeCapacity(text);
        return range;
    }

    pub fn drop(self: *Blob, range: Range) void {
        self.garbage += range.len;
        assert(self.garbage <= self.bytes.items.len);
    }

    pub fn wasteful(self: *const Blob) bool {
        return self.garbage >= limits.compact_bytes_min and self.garbage > self.bytes.items.len / 2;
    }

    pub fn live(self: *const Blob) usize {
        return self.bytes.items.len - self.garbage;
    }
};
