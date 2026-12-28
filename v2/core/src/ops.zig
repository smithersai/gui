//! Operations that this client asked for. One is sent again after every reconnect until the host
//! says that it is done. The id makes the host do the work once.
const std = @import("std");
const json = @import("json.zig");
const limits = @import("limits.zig");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

/// A part of `Op.frame`, still escaped.
pub const Part = struct { off: u32 = 0, len: u32 = 0 };

pub const Op = struct {
    number: u32,
    state: enum { waiting, done, failed } = .waiting,
    sent: bool = false,
    /// The caller does not want the result any more.
    forgotten: bool = false,
    /// A message to a person's conversation. The core draws it until the host's row arrives.
    say: bool = false,
    confirmed: bool = false,
    /// Slot of the row that stands in for the message, or 0.
    item: u32 = 0,
    scope: Part = .{},
    text: Part = .{},
    via: Part = .{},
    /// The whole `op` frame.
    frame: []u8 = &.{},
    /// The whole `done` frame.
    reply: []u8 = &.{},

    pub fn part(self: *const Op, range: Part) []const u8 {
        return self.frame[range.off..][0..range.len];
    }
};

pub const id_bytes = 32 + 1 + 10;

pub const Ops = struct {
    /// Sorted by number, which is the order they were asked for.
    list: std.ArrayList(Op) = .empty,
    next: u32 = 1,
    /// Every operation before this place has been sent on this connection.
    cursor: usize = 0,
    bytes: usize = 0,
    prefix: [33]u8,

    pub fn init(client: [16]u8) Ops {
        return .{ .prefix = (std.fmt.bytesToHex(client, .lower) ++ "-").* };
    }

    pub fn deinit(self: *Ops, gpa: Allocator) void {
        for (self.list.items) |op| {
            gpa.free(op.frame);
            gpa.free(op.reply);
        }
        self.list.deinit(gpa);
        self.* = undefined;
    }

    pub fn id(self: *const Ops, number: u32, buffer: *[id_bytes]u8) []const u8 {
        return std.fmt.bufPrint(buffer, "{s}{d}", .{ self.prefix, number }) catch unreachable;
    }

    /// The number in an id of this client, or null for the id of another one.
    pub fn numberOf(self: *const Ops, text: []const u8) ?u32 {
        if (text.len > id_bytes or !std.mem.startsWith(u8, text, &self.prefix)) return null;
        const number = std.fmt.parseInt(u32, text[self.prefix.len..], 10) catch return null;
        // "+7" and "07" parse as well, but no such id was ever given out.
        var buffer: [id_bytes]u8 = undefined;
        return if (std.mem.eql(u8, text, self.id(number, &buffer))) number else null;
    }

    pub fn find(self: *const Ops, number: u32) ?*Op {
        var low: usize = 0;
        var high = self.list.items.len;
        while (low < high) {
            const middle = low + (high - low) / 2;
            if (self.list.items[middle].number < number) low = middle + 1 else high = middle;
        }
        if (low == self.list.items.len or self.list.items[low].number != number) return null;
        return &self.list.items[low];
    }

    /// Starts the frame of operation `self.next`, up to the value of `args`.
    pub fn begin(self: *const Ops, gpa: Allocator, name: []const u8) Allocator.Error!std.ArrayList(u8) {
        var frame: std.ArrayList(u8) = .empty;
        errdefer frame.deinit(gpa);
        var buffer: [id_bytes]u8 = undefined;
        try frame.print(gpa, "{{\"t\":\"op\",\"id\":\"{s}\",\"name\":", .{self.id(self.next, &buffer)});
        try json.quote(gpa, &frame, name);
        try frame.appendSlice(gpa, ",\"args\":");
        return frame;
    }

    /// Takes `op.frame` over when it succeeds.
    pub fn add(self: *Ops, gpa: Allocator, op: Op) error{ OutOfMemory, Limit }!void {
        assert(op.number == self.next and op.state == .waiting);
        if (op.frame.len > limits.frame_bytes_max) return error.Limit;
        if (self.bytes + op.frame.len > limits.ops_bytes_max) return error.Limit;
        if (self.next == std.math.maxInt(u32)) return error.Limit;
        if (self.list.items.len == limits.ops_max and !self.evict(gpa)) return error.Limit;
        try self.list.append(gpa, op);
        self.bytes += op.frame.len;
        self.next += 1;
    }

    /// Makes room by dropping the oldest result that nobody asked about.
    fn evict(self: *Ops, gpa: Allocator) bool {
        for (self.list.items) |op| {
            if (op.state == .waiting or op.item != 0) continue;
            self.remove(gpa, op.number);
            return true;
        }
        return false;
    }

    pub fn remove(self: *Ops, gpa: Allocator, number: u32) void {
        const op = self.find(number).?;
        const place = op - self.list.items.ptr;
        self.freeFrame(gpa, op);
        gpa.free(op.reply);
        _ = self.list.orderedRemove(place);
        if (place < self.cursor) self.cursor -= 1;
    }

    pub fn freeFrame(self: *Ops, gpa: Allocator, op: *Op) void {
        self.bytes -= op.frame.len;
        gpa.free(op.frame);
        op.frame = &.{};
    }

    /// The oldest operation that this connection has not carried yet.
    pub fn unsent(self: *Ops) ?*Op {
        while (self.cursor < self.list.items.len) : (self.cursor += 1) {
            const op = &self.list.items[self.cursor];
            if (op.state == .waiting and !op.sent) return op;
        }
        return null;
    }

    pub fn disconnected(self: *Ops) void {
        for (self.list.items) |*op| op.sent = false;
        self.cursor = 0;
    }
};
