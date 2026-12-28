//! Whether there is a connection, when to try again, and what the host said about itself.
const std = @import("std");
const abi = @import("abi.zig");
const limits = @import("limits.zig");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

pub const Link = struct {
    state: abi.Link = .closed,
    failures: u32 = 0,
    /// When the last wait ended. The core has no clock, so this is the only sign of when the
    /// connection after it began.
    due_ms: u64 = 0,

    token: std.ArrayList(u8) = .empty,
    hello_due: bool = false,

    epoch: std.ArrayList(u8) = .empty,
    /// The last `rows` frame that was applied.
    cursor: u64 = 0,
    /// The tables hold a whole snapshot, so a resume makes sense.
    snapshot: bool = false,
    /// No `rows` frame has arrived on this connection.
    first: bool = false,

    pub fn deinit(self: *Link, gpa: Allocator) void {
        self.token.deinit(gpa);
        self.epoch.deinit(gpa);
        self.* = undefined;
    }

    pub fn opened(self: *Link, gpa: Allocator, token: []const u8) error{ OutOfMemory, Order, Limit }!void {
        if (self.state != .closed) return error.Order;
        if (token.len > limits.token_bytes_max) return error.Limit;
        try self.token.ensureTotalCapacity(gpa, token.len);
        self.token.clearRetainingCapacity();
        self.token.appendSliceAssumeCapacity(token);
        self.state = .opening;
        self.hello_due = true;
        self.first = true;
    }

    /// Also counts an attempt that never opened.
    pub fn closed(self: *Link, now_ms: u64, random: u32) void {
        const stable = self.state == .live and now_ms -| self.due_ms >= limits.stable_ms;
        if (stable) self.failures = 0;
        // Zero says that nothing waits, so the first try after a cut at zero is at one.
        self.due_ms = @max(now_ms +| delay(self.failures, random), 1);
        self.failures +|= 1;
        self.state = .closed;
        self.hello_due = false;
        self.forgetToken();
        assert(self.due_ms > 0);
    }

    /// The token is a secret, so it does not stay in memory after the hello.
    pub fn forgetToken(self: *Link) void {
        std.crypto.secureZero(u8, self.token.allocatedSlice());
        self.token.clearRetainingCapacity();
    }

    pub fn retryAt(self: *const Link) u64 {
        return if (self.state == .closed) self.due_ms else 0;
    }
};

/// Nothing after the first cut, which most often is a short one. Then between half of the ceiling and
/// the ceiling, so that clients of a restarted host spread out.
pub fn delay(failures: u32, random: u32) u64 {
    if (failures == 0) return 0;
    const doublings: u6 = @intCast(@min(failures - 1, 16));
    const ceiling = @min(limits.backoff_ceiling_ms, limits.backoff_first_ms << doublings);
    const half = ceiling / 2;
    const span = ceiling - half + 1;
    const result = half + (@as(u64, random) * span >> 32);
    assert(result >= half and result <= ceiling);
    return result;
}
