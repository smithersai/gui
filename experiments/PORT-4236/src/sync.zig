//! Screen-state synchronisation: the wire carries "make state B from state A",
//! never the byte history that led there. Pure encode/decode, no I/O.
//!
//! Server -> client message:  kind 'S' frame | kind 'H' history chunk
//! Client -> server message:  kind 'C' (ack + unacknowledged input + size)

const std = @import("std");
const vt = @import("vt.zig");
const Cell = vt.Cell;
const Screen = vt.Screen;

pub const Error = error{Malformed};
/// Chunks sent per history request.
pub const history_batch = 16;
pub const no_history: u32 = std.math.maxInt(u32);

pub const FrameHeader = struct {
    num: u32,
    base: u32,
    /// Input bytes the server has accepted (delivery).
    input_ack: u64,
    /// Input bytes whose echo, if any, is already contained in this state.
    echo_ack: u64,
    /// Client clock echoed back, for the client's RTT estimate.
    ts_echo: u32,
    history_total: u32,
};

pub const ClientMsg = struct {
    session: u64,
    ts: u32,
    ack: u32,
    input_offset: u64,
    cols: u8,
    rows: u8,
    history_from: u32 = no_history,
    input: []const u8 = "",
};

const Reader = struct {
    buf: []const u8,
    pos: usize = 0,
    fn take(self: *Reader, n: usize) Error![]const u8 {
        if (self.buf.len - self.pos < n) return Error.Malformed;
        defer self.pos += n;
        return self.buf[self.pos..][0..n];
    }
    fn int(self: *Reader, T: type) Error!T {
        return std.mem.readInt(T, (try self.take(@sizeOf(T)))[0..@sizeOf(T)], .big);
    }
    fn cp(self: *Reader) Error!u32 {
        const n = std.unicode.utf8ByteSequenceLength((try self.take(1))[0]) catch return Error.Malformed;
        self.pos -= 1;
        return std.unicode.utf8Decode(try self.take(n)) catch Error.Malformed;
    }
};

fn putInt(out: *std.ArrayList(u8), a: std.mem.Allocator, T: type, v: T) !void {
    var b: [@sizeOf(T)]u8 = undefined;
    std.mem.writeInt(T, &b, v, .big);
    try out.appendSlice(a, &b);
}
fn putCp(out: *std.ArrayList(u8), a: std.mem.Allocator, cp: u32) !void {
    var b: [4]u8 = undefined;
    const n = std.unicode.utf8Encode(@intCast(cp), &b) catch unreachable; // decoded or 0xFFFD on entry
    try out.appendSlice(a, b[0..n]);
}

pub fn encodeClient(a: std.mem.Allocator, out: *std.ArrayList(u8), m: ClientMsg) !void {
    try out.append(a, 'C');
    try putInt(out, a, u64, m.session);
    try putInt(out, a, u32, m.ts);
    try putInt(out, a, u32, m.ack);
    try putInt(out, a, u64, m.input_offset);
    try out.append(a, m.cols);
    try out.append(a, m.rows);
    try putInt(out, a, u32, m.history_from);
    try out.appendSlice(a, m.input);
}

pub fn decodeClient(buf: []const u8) Error!ClientMsg {
    var r = Reader{ .buf = buf };
    if (try r.int(u8) != 'C') return Error.Malformed;
    const m = ClientMsg{
        .session = try r.int(u64),
        .ts = try r.int(u32),
        .ack = try r.int(u32),
        .input_offset = try r.int(u64),
        .cols = try r.int(u8),
        .rows = try r.int(u8),
        .history_from = try r.int(u32),
        .input = buf[r.pos..],
    };
    if (m.cols == 0 or m.rows == 0 or m.cols > vt.max_cols or m.rows > vt.max_rows) return Error.Malformed;
    return m;
}

const blank_screen: Screen = .{};

/// Encode `to` relative to `from`. Different dimensions diff against blank.
pub fn encodeFrame(a: std.mem.Allocator, out: *std.ArrayList(u8), h: FrameHeader, from: *const Screen, to: *const Screen) !void {
    try out.append(a, 'S');
    inline for (.{ h.num, h.base, h.input_ack, h.echo_ack, h.ts_echo, h.history_total }) |v| try putInt(out, a, @TypeOf(v), v);
    try out.appendSlice(a, &.{ to.cols, to.rows, to.row, to.col, @bitCast(to.modes) });
    const base = if (from.cols == to.cols and from.rows == to.rows) from else &blank_screen;

    var style = Cell{};
    for (0..to.rows) |r| {
        const want = to.cells[r][0..to.cols];
        const have = base.cells[r][0..to.cols];
        var c: usize = 0;
        while (c < want.len) {
            if (want[c].eql(have[c])) {
                c += 1;
                continue;
            }
            // Extend over same-styled cells, bridging short unchanged gaps.
            var end = c + 1;
            var probe = end;
            while (probe < want.len and want[probe].sameStyle(want[c]) and probe - end <= 5) : (probe += 1) {
                if (!want[probe].eql(have[probe])) end = probe + 1;
            }
            const run = want[c..end];
            var repeated = run.len > 5;
            for (run) |cell| repeated = repeated and cell.cp == run[0].cp;
            const restyle = !run[0].sameStyle(style);
            const flags: u8 = 1 | @as(u8, if (repeated) 2 else 0) | @as(u8, if (restyle) 4 else 0);
            try out.appendSlice(a, &.{ flags, @intCast(r), @intCast(c), @intCast(run.len) });
            if (restyle) {
                style = run[0];
                try putInt(out, a, u32, style.fg);
                try putInt(out, a, u32, style.bg);
            }
            if (repeated) try putCp(out, a, run[0].cp) else for (run) |cell| try putCp(out, a, cell.cp);
            c = end;
        }
    }
    try out.append(a, 0);
}

pub fn decodeHeader(buf: []const u8) Error!FrameHeader {
    var r = Reader{ .buf = buf };
    return readHeader(&r);
}
fn readHeader(r: *Reader) Error!FrameHeader {
    if (try r.int(u8) != 'S') return Error.Malformed;
    return .{
        .num = try r.int(u32),
        .base = try r.int(u32),
        .input_ack = try r.int(u64),
        .echo_ack = try r.int(u64),
        .ts_echo = try r.int(u32),
        .history_total = try r.int(u32),
    };
}

/// Apply a frame to `screen`, which must hold state `header.base`. On error the
/// screen is unspecified, so callers apply to a copy.
pub fn applyFrame(buf: []const u8, screen: *Screen) Error!void {
    var r = Reader{ .buf = buf };
    _ = try readHeader(&r);
    const cols = try r.int(u8);
    const rows = try r.int(u8);
    if (cols == 0 or rows == 0 or cols > vt.max_cols or rows > vt.max_rows) return Error.Malformed;
    if (cols != screen.cols or rows != screen.rows) screen.* = .{ .cols = cols, .rows = rows };
    screen.row = try r.int(u8);
    screen.col = try r.int(u8);
    if (screen.row >= rows or screen.col >= cols) return Error.Malformed;
    screen.modes = @bitCast(try r.int(u8));
    var style = Cell{};
    while (true) {
        const flags = try r.int(u8);
        if (flags == 0) break;
        if (flags & 1 == 0 or flags > 7) return Error.Malformed;
        const row = try r.int(u8);
        const col: usize = try r.int(u8);
        const len: usize = try r.int(u8);
        if (row >= rows or len == 0 or col + len > cols) return Error.Malformed;
        if (flags & 4 != 0) {
            style.fg = try r.int(u32);
            style.bg = try r.int(u32);
        }
        var cp: u32 = 0;
        for (screen.cells[row][col..][0..len], 0..) |*cell, i| {
            if (i == 0 or flags & 2 == 0) cp = try r.cp();
            cell.* = .{ .cp = cp, .fg = style.fg, .bg = style.bg };
        }
    }
    if (r.pos != buf.len) return Error.Malformed;
}

/// One datagram-sized slice of history starting at `from`. Returns the index
/// after the last line encoded.
pub fn encodeHistory(a: std.mem.Allocator, out: *std.ArrayList(u8), h: *const vt.History, from: u32, budget: usize) !u32 {
    const start = @max(from, h.first);
    try out.append(a, 'H');
    try putInt(out, a, u32, start);
    var i = start;
    while (i < h.total()) : (i += 1) {
        const line = h.lines.items[i - h.first];
        if (out.items.len + line.len + 2 > budget and i > start) break;
        try putInt(out, a, u16, @intCast(line.len));
        try out.appendSlice(a, line);
    }
    return i;
}

pub const HistoryChunk = struct {
    from: u32,
    r: Reader,
    pub fn next(self: *HistoryChunk) Error!?[]const u8 {
        if (self.r.pos == self.r.buf.len) return null;
        return try self.r.take(try self.r.int(u16));
    }
};
pub fn decodeHistory(buf: []const u8) Error!HistoryChunk {
    var r = Reader{ .buf = buf };
    if (try r.int(u8) != 'H') return Error.Malformed;
    return .{ .from = try r.int(u32), .r = r };
}
