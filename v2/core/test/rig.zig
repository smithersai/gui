//! A core with a host that the test writes by hand.
const std = @import("std");
const core_module = @import("core");
const check = @import("check.zig");
const Core = core_module.Core;
const Allocator = std.mem.Allocator;

pub const client = [16]u8{ 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10 };
pub const id_prefix = "0123456789abcdeffedcba9876543210-";

pub const Rig = struct {
    gpa: Allocator,
    core: *Core,

    pub fn init(gpa: Allocator) !Rig {
        return .{ .gpa = gpa, .core = try .create(gpa, client) };
    }

    pub fn deinit(self: *Rig) void {
        self.core.destroy();
    }

    /// Connects, takes the snapshot and drops what the core has to say.
    pub fn connected(gpa: Allocator) !Rig {
        var self: Rig = try .init(gpa);
        errdefer self.deinit();
        try self.core.opened("secret");
        try self.drain();
        try self.feed("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":10,\"host\":{},\"ops\":[]}");
        try self.feed("{\"t\":\"rows\",\"cursor\":10,\"full\":true,\"put\":[],\"del\":[]}");
        try self.drain();
        return self;
    }

    /// `connected`, with an open and synchronized timeline `s_1`.
    pub fn watching(gpa: Allocator) !struct { Rig, u32 } {
        var self: Rig = try .connected(gpa);
        errdefer self.deinit();
        const timeline = try self.core.openTimeline("s_1");
        try self.drain();
        try self.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[],\"more\":false}");
        return .{ self, timeline };
    }

    pub fn feed(self: *Rig, frame: []const u8) !void {
        try self.core.ingest(frame);
        try check.invariants(std.heap.smp_allocator, self.core);
    }

    /// A frame that must be refused and must not leave a trace.
    pub fn refuse(self: *Rig, wanted: core_module.Error, frame: []const u8) !void {
        const before = check.digest(self.core);
        try std.testing.expectError(wanted, self.core.ingest(frame));
        try std.testing.expectEqual(before, check.digest(self.core));
        try check.invariants(std.heap.smp_allocator, self.core);
    }

    pub fn drain(self: *Rig) !void {
        while (try self.core.nextOut()) |_| {}
    }

    pub fn expectOut(self: *Rig, frame: []const u8) !void {
        try std.testing.expectEqualStrings(frame, (try self.core.nextOut()) orelse return error.NothingToSend);
    }

    pub fn expectSilence(self: *Rig) !void {
        if (try self.core.nextOut()) |frame| {
            std.debug.print("unexpected frame: {s}\n", .{frame});
            return error.UnexpectedFrame;
        }
    }

    /// Kind numbers and texts of all rows, like `10:Hello|14:code`.
    pub fn expectRows(self: *Rig, timeline: u32, want: []const u8) !void {
        var have: std.ArrayList(u8) = .empty;
        defer have.deinit(std.testing.allocator);
        for (self.core.timelineAt(timeline).?.rows.items, 0..) |row, at| {
            if (at > 0) try have.append(std.testing.allocator, '|');
            const slot = self.core.items.slotOf(row.item).?;
            const text = self.core.items.rows.items(.text)[slot].items[row.off..][0..row.len];
            try have.print(std.testing.allocator, "{d}:{s}", .{ row.kind, text });
        }
        try std.testing.expectEqualStrings(want, have.items);
    }
};
