//! Conversation items, one row of numbers each. The text is the only part with its own buffer,
//! because it is the only part that grows.
const std = @import("std");
const abi = @import("abi.zig");
const blocks = @import("blocks.zig");
const limits = @import("limits.zig");
const Blob = @import("blob.zig").Blob;
const Range = @import("blob.zig").Range;
const Index = @import("index.zig").Index;
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

/// The kinds of rule 4 in the protocol. A kind this version does not know is drawn as a note.
pub const Kind = enum(u8) {
    you,
    say,
    run,
    view,
    ask,
    note,
    tool,

    pub fn read(name: []const u8) Kind {
        return std.meta.stringToEnum(Kind, name) orelse .note;
    }

    /// The row kind of an item that is one row, or null for Markdown.
    pub fn whole(self: Kind) ?u16 {
        return switch (self) {
            .you => abi.RowKind.you,
            .say => null,
            .run => abi.RowKind.run,
            .view => abi.RowKind.view,
            .ask => abi.RowKind.ask,
            .note => abi.RowKind.note,
            .tool => abi.RowKind.tool,
        };
    }
};

pub const Text = std.ArrayList(u8);

/// Local items sort behind every item of the host.
pub const local_order: u64 = 1 << 63;

pub const Item = struct {
    n: u64 = 0,
    rev: u64 = 0,
    /// The text length that the host announced.
    want: u64 = 0,
    timeline: u32 = 0,
    /// Rows of the timeline: `first` up to `first + count`.
    first: u32 = 0,
    count: u32 = 0,
    generation: u32 = 0,
    hash: u32 = 0,
    /// The operation behind a local message, or 0.
    op: u32 = 0,
    /// Position in the plan of the frame that is being read, plus one.
    mark: u32 = 0,
    kind: Kind = .note,
    flags: Flags = .{},
    id: Range = .{},
    json: Range = .{},
    text: Text = .empty,
    parse: blocks.State = .{},
};

pub const Flags = packed struct(u8) {
    used: bool = false,
    live: bool = false,
    /// Drawn before the host has answered. Its id is the operation's id.
    local: bool = false,
    failed: bool = false,
    /// The text is this client's own copy, and the host has not sent its version yet.
    borrowed: bool = false,
    /// The next bytes have been asked for and have not come yet.
    asked: bool = false,
    /// The handle is in the queue of `need` frames.
    queued: bool = false,
    /// Leaves its place in the timeline when the plan is carried out.
    leaving: bool = false,
};

pub const Items = struct {
    rows: std.MultiArrayList(Item) = .empty,
    /// By host id. Local items are in `locals` under the id of their operation.
    index: Index = .{},
    locals: Index = .{},
    /// First unused slot, linked through `first`.
    spare: u32 = 0,

    const slot_mask = (1 << limits.item_slot_bits) - 1;
    const generation_mask = (1 << (32 - limits.item_slot_bits)) - 1;

    const Ids = struct {
        blob: *const Blob,
        ranges: []const Range,
        pub fn idAt(self: Ids, slot: u32) []const u8 {
            return self.blob.get(self.ranges[slot]);
        }
    };

    pub fn deinit(self: *Items, gpa: Allocator) void {
        const rows = self.rows.slice();
        for (rows.items(.text), rows.items(.flags)) |*text, flags| if (flags.used) text.deinit(gpa);
        self.rows.deinit(gpa);
        self.index.deinit(gpa);
        self.locals.deinit(gpa);
        self.* = undefined;
    }

    pub fn find(self: *const Items, blob: *const Blob, hash: u32, id: []const u8) ?u32 {
        return self.index.find(hash, id, Ids{ .blob = blob, .ranges = self.rows.items(.id) });
    }

    pub fn findLocal(self: *const Items, blob: *const Blob, hash: u32, id: []const u8) ?u32 {
        return self.locals.find(hash, id, Ids{ .blob = blob, .ranges = self.rows.items(.id) });
    }

    pub fn handle(self: *const Items, slot: u32) u32 {
        assert(slot > 0);
        const generation = self.rows.items(.generation)[slot] & generation_mask;
        return generation << limits.item_slot_bits | slot;
    }

    /// The slot of a handle that a caller gave, or null when the item is gone.
    pub fn slotOf(self: *const Items, given: u32) ?u32 {
        const slot = given & slot_mask;
        if (slot == 0 or slot >= self.rows.len) return null;
        if (!self.rows.items(.flags)[slot].used or self.handle(slot) != given) return null;
        return slot;
    }

    /// Takes a slot for an item that is in no timeline yet. `release` undoes it.
    pub fn take(self: *Items, gpa: Allocator) error{ OutOfMemory, Limit }!u32 {
        if (self.rows.len == 0) try self.rows.append(gpa, .{}); // Slot 0 is never used.
        var slot = self.spare;
        if (slot != 0) {
            self.spare = self.rows.items(.first)[slot];
        } else {
            if (self.rows.len > limits.items_max) return error.Limit;
            slot = @intCast(try self.rows.addOne(gpa));
            self.rows.items(.generation)[slot] = 0;
        }
        self.rows.set(slot, .{
            .generation = self.rows.items(.generation)[slot],
            .flags = .{ .used = true },
        });
        return slot;
    }

    /// Frees the slot. The caller has taken the item out of its index and its timeline.
    pub fn release(self: *Items, gpa: Allocator, slot: u32) void {
        assert(self.rows.items(.flags)[slot].used);
        self.rows.items(.text)[slot].deinit(gpa);
        const generation = self.rows.items(.generation)[slot] +% 1;
        self.rows.set(slot, .{ .generation = generation, .first = self.spare });
        self.spare = slot;
    }

    /// Bytes that the host knows this client has.
    pub fn held(self: *const Items, slot: u32) u64 {
        if (self.rows.items(.flags)[slot].borrowed) return 0;
        return self.rows.items(.text)[slot].items.len;
    }
};

pub fn keyOf(handle: u32, ordinal: u32) u64 {
    assert(ordinal < limits.blocks_max);
    return @as(u64, handle) << limits.block_bits | ordinal;
}
