//! Prefix sums over row heights. A lookup, a search and one change take O(log n).
//! Heights are whole units of 1/1024 point, so sums are exact and never drift.
const std = @import("std");
const limits = @import("limits.zig");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

const units_per_point = 1024;

/// The nearest height that is a whole number of units and also exact as a 32 bit float.
pub fn quantize(height: f64) f32 {
    assert(height >= 0 and height <= limits.height_max);
    const result: f32 = @floatCast(@round(height * units_per_point) / units_per_point);
    assert(@as(f64, @floatFromInt(units(result))) == @as(f64, result) * units_per_point);
    return result;
}

pub fn units(height: f32) u64 {
    assert(height >= 0 and height <= limits.height_max);
    return @intFromFloat(@as(f64, height) * units_per_point);
}

pub fn points(sum: u64) f64 {
    return @as(f64, @floatFromInt(sum)) / units_per_point;
}

pub const Fenwick = struct {
    /// nodes[i - 1] holds the sum of the (i & -i) values that end at value i, counted from 1.
    nodes: std.ArrayList(u64) = .empty,

    pub fn deinit(self: *Fenwick, gpa: Allocator) void {
        self.nodes.deinit(gpa);
        self.* = undefined;
    }

    pub fn reserve(self: *Fenwick, gpa: Allocator, extra: usize) Allocator.Error!void {
        try self.nodes.ensureUnusedCapacity(gpa, extra);
    }

    pub fn count(self: *const Fenwick) usize {
        return self.nodes.items.len;
    }

    /// Dropping values from the end leaves every remaining node right.
    pub fn truncate(self: *Fenwick, len: usize) void {
        assert(len <= self.count());
        self.nodes.items.len = len;
    }

    /// O(log n) at worst, O(1) on average over a run of appends.
    pub fn append(self: *Fenwick, value: u64) void {
        const place = self.count() + 1;
        const floor = place - lowest(place);
        var sum = value;
        var child = place - 1;
        while (child > floor) : (child -= lowest(child)) sum += self.nodes.items[child - 1];
        self.nodes.appendAssumeCapacity(sum);
    }

    /// Adds `change` to one value. A negative change is given in two's complement.
    pub fn add(self: *Fenwick, index: usize, change: u64) void {
        assert(index < self.count());
        if (change == 0) return;
        var place = index + 1;
        while (place <= self.count()) : (place += lowest(place)) {
            self.nodes.items[place - 1] +%= change;
        }
    }

    /// The sum of the first `len` values.
    pub fn prefix(self: *const Fenwick, len: usize) u64 {
        assert(len <= self.count());
        var sum: u64 = 0;
        var place = len;
        while (place > 0) : (place -= lowest(place)) sum += self.nodes.items[place - 1];
        return sum;
    }

    /// How many leading values fit in `target`: the largest n with prefix(n) <= target.
    pub fn find(self: *const Fenwick, target: u64) usize {
        const len = self.count();
        if (len == 0) return 0;
        var place: usize = 0;
        var rest = target;
        var step = std.math.floorPowerOfTwo(usize, len);
        while (step > 0) : (step >>= 1) {
            if (place + step > len) continue;
            const node = self.nodes.items[place + step - 1];
            if (node > rest) continue;
            place += step;
            rest -= node;
        }
        assert(place <= len);
        return place;
    }

    fn lowest(place: usize) usize {
        return place & (~place +% 1);
    }
};
