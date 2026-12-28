//! The types and numbers of include/smithers_core.h. test/abi.c checks both sides against each other.
const std = @import("std");

pub const version: u32 = 1;

pub const Str = extern struct {
    ptr: ?[*]const u8 = null,
    len: usize = 0,

    pub fn of(bytes: []const u8) Str {
        return .{ .ptr = bytes.ptr, .len = bytes.len };
    }

    pub fn slice(self: Str) []const u8 {
        const ptr = self.ptr orelse return "";
        return ptr[0..self.len];
    }
};

pub const Result = struct {
    pub const ok: i32 = 0;
    pub const frame: i32 = -1;
    pub const order: i32 = -2;
    pub const limit: i32 = -3;
    pub const memory: i32 = -4;
    pub const version: i32 = -5;
};

pub const Link = enum(u32) { closed = 0, opening = 1, live = 2 };

pub const Table = enum(u32) { space, run, view, ask, agent, route, plugin };
pub const table_count = 7;

pub const RowKind = struct {
    pub const you: u16 = 1;
    pub const text: u16 = 10;
    pub const heading: u16 = 11;
    pub const bullet: u16 = 12;
    pub const number: u16 = 13;
    pub const code: u16 = 14;
    pub const quote: u16 = 15;
    pub const rule: u16 = 16;
    pub const table: u16 = 17;
    pub const run: u16 = 30;
    pub const view: u16 = 31;
    pub const ask: u16 = 32;
    pub const note: u16 = 33;
    pub const tool: u16 = 34;
};

pub const Flag = struct {
    pub const live: u16 = 1;
    pub const pending: u16 = 2;
    pub const failed: u16 = 4;
    pub const first: u16 = 8;
    pub const last: u16 = 16;
    pub const open: u16 = 32;
    pub const measured: u16 = 64;
};

pub const Row = extern struct {
    key: u64 = 0,
    item: u32 = 0,
    off: u32 = 0,
    len: u32 = 0,
    aux_off: u32 = 0,
    version: u32 = 0,
    height: f32 = 0,
    aux_len: u16 = 0,
    kind: u16 = 0,
    flags: u16 = 0,
    level: u16 = 0,
    ordinal: u16 = 0,
    reserved: [3]u16 = @splat(0),

    /// The same drawing, apart from height and version.
    pub fn same(a: Row, b: Row) bool {
        const seen = ~Flag.measured;
        return a.off == b.off and a.len == b.len and a.aux_off == b.aux_off and
            a.aux_len == b.aux_len and a.kind == b.kind and a.level == b.level and
            a.ordinal == b.ordinal and (a.flags & seen) == (b.flags & seen);
    }
};

pub const Style = struct {
    pub const plain: u32 = 0;
    pub const bold: u32 = 1;
    pub const italic: u32 = 2;
    pub const code: u32 = 4;
    pub const link: u32 = 8;
    pub const strike: u32 = 16;
};

pub const Span = extern struct {
    off: u32 = 0,
    len: u32 = 0,
    url_off: u32 = 0,
    url_len: u32 = 0,
    style: u32 = 0,
};

comptime {
    std.debug.assert(@sizeOf(Row) == 48);
    std.debug.assert(@alignOf(Row) == 8);
    std.debug.assert(@sizeOf(Span) == 20);
    std.debug.assert(@typeInfo(Table).@"enum".field_names.len == table_count);
}
