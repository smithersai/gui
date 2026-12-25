//! Types shared by every contender. Layout mirrors include/liveview.h.
const std = @import("std");

pub const c = @cImport({
    @cInclude("liveview.h");
});

pub const Delta = c.lv_delta_t;
pub const Query = c.lv_query_t;
pub const Row = c.lv_row_t;
pub const Frame = c.lv_frame_t;
pub const status_count = c.LV_STATUS_COUNT;

/// Caller-owned output buffers plus the last frame read into them.
pub const Buffers = struct {
    rows: []Row,
    text: []u8,
    frame: Frame = std.mem.zeroes(Frame),

    pub fn init(a: std.mem.Allocator, row_cap: usize) !Buffers {
        return .{ .rows = try a.alloc(Row, row_cap), .text = try a.alloc(u8, row_cap * 512) };
    }
    pub fn deinit(self: *Buffers, a: std.mem.Allocator) void {
        a.free(self.rows);
        a.free(self.text);
    }
    pub fn id(self: *const Buffers, i: usize) []const u8 {
        const r = self.rows[i];
        return self.text[r.id_off..][0..r.id_len];
    }
    pub fn title(self: *const Buffers, i: usize) []const u8 {
        const r = self.rows[i];
        return self.text[r.title_off..][0..r.title_len];
    }
};

pub fn upsert(pk: []const u8, json: []const u8) Delta {
    return .{ .pk = pk.ptr, .pk_len = pk.len, .json = json.ptr, .json_len = json.len };
}
pub fn delete(pk: []const u8) Delta {
    return .{ .pk = pk.ptr, .pk_len = pk.len, .json = null, .json_len = 0 };
}
pub fn pkOf(d: Delta) []const u8 {
    return d.pk[0..d.pk_len];
}
pub fn jsonOf(d: Delta) ?[]const u8 {
    if (d.json == null) return null;
    return d.json[0..d.json_len];
}
