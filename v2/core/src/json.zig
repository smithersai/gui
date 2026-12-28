//! A JSON reader that checks and splits a frame in place. It allocates nothing and never recurses.
//! Values are slices of the frame. Reading a container twice costs a second pass and no memory.
const std = @import("std");
const limits = @import("limits.zig");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

pub const Error = error{ Frame, Limit };

pub const Kind = enum { string, number, object, array, true, false, null };

/// `raw` is the JSON of the value. For a string it is the part between the quotes.
pub const Value = struct {
    kind: Kind,
    raw: []const u8,
    escaped: bool = false,

    pub fn unsigned(self: Value) Error!u64 {
        if (self.kind != .number) return error.Frame;
        return std.fmt.parseInt(u64, self.raw, 10) catch error.Frame;
    }

    pub fn boolean(self: Value) Error!bool {
        return switch (self.kind) {
            .true => true,
            .false => false,
            else => error.Frame,
        };
    }

    /// A time for sorting. Fractions are cut off, and a number out of range sticks to the end.
    pub fn time(self: Value) i64 {
        if (self.kind != .number) return 0;
        const negative = self.raw[0] == '-';
        var total: i64 = 0;
        for (self.raw[@intFromBool(negative)..]) |c| {
            if (c < '0' or c > '9') break;
            total = total *| 10 +| (c - '0');
        }
        return if (negative) -total else total;
    }
};

pub const Member = struct { key: []const u8, value: Value };

pub const Scanner = struct {
    text: []const u8,
    at: usize = 0,

    fn space(self: *Scanner) void {
        while (self.at < self.text.len) : (self.at += 1) {
            switch (self.text[self.at]) {
                ' ', '\t', '\n', '\r' => {},
                else => return,
            }
        }
    }

    fn peek(self: *const Scanner) Error!u8 {
        if (self.at >= self.text.len) return error.Frame;
        return self.text[self.at];
    }

    /// Checks one value and moves past it.
    pub fn value(self: *Scanner) Error!Value {
        self.space();
        const start = self.at;
        const first = try self.peek();
        if (first == '{' or first == '[') {
            try self.container();
            const kind: Kind = if (first == '{') .object else .array;
            return .{ .kind = kind, .raw = self.text[start..self.at] };
        }
        return self.scalar();
    }

    fn scalar(self: *Scanner) Error!Value {
        return switch (try self.peek()) {
            '"' => self.string(),
            't' => self.word("true", .true),
            'f' => self.word("false", .false),
            'n' => self.word("null", .null),
            else => self.number(),
        };
    }

    fn word(self: *Scanner, comptime text: []const u8, kind: Kind) Error!Value {
        if (!std.mem.startsWith(u8, self.text[self.at..], text)) return error.Frame;
        self.at += text.len;
        return .{ .kind = kind, .raw = self.text[self.at - text.len .. self.at] };
    }

    fn digits(self: *Scanner) Error!void {
        const start = self.at;
        while (self.at < self.text.len and std.ascii.isDigit(self.text[self.at])) self.at += 1;
        if (self.at == start) return error.Frame;
    }

    fn number(self: *Scanner) Error!Value {
        const start = self.at;
        if (self.text[self.at] == '-') self.at += 1;
        if ((try self.peek()) == '0') self.at += 1 else try self.digits();
        if (self.at < self.text.len and self.text[self.at] == '.') {
            self.at += 1;
            try self.digits();
        }
        if (self.at < self.text.len and (self.text[self.at] | 0x20) == 'e') {
            self.at += 1;
            const sign = try self.peek();
            if (sign == '+' or sign == '-') self.at += 1;
            try self.digits();
        }
        return .{ .kind = .number, .raw = self.text[start..self.at] };
    }

    fn string(self: *Scanner) Error!Value {
        if ((try self.peek()) != '"') return error.Frame;
        self.at += 1;
        const start = self.at;
        var escaped = false;
        while (true) {
            self.at = plainEnd(self.text, self.at);
            switch (try self.peek()) {
                '"' => break,
                '\\' => {
                    escaped = true;
                    try self.escape();
                },
                else => return error.Frame, // A raw control character.
            }
        }
        const raw = self.text[start..self.at];
        self.at += 1;
        return .{ .kind = .string, .raw = raw, .escaped = escaped };
    }

    fn escape(self: *Scanner) Error!void {
        assert(self.text[self.at] == '\\');
        self.at += 1;
        const code = try self.peek();
        self.at += 1;
        switch (code) {
            '"', '\\', '/', 'b', 'f', 'n', 'r', 't' => {},
            'u' => {
                if (self.text.len - self.at < 4) return error.Frame;
                for (self.text[self.at..][0..4]) |c| if (!std.ascii.isHex(c)) return error.Frame;
                self.at += 4;
            },
            else => return error.Frame,
        }
    }

    fn key(self: *Scanner) Error![]const u8 {
        self.space();
        const name = try self.string();
        self.space();
        if ((try self.peek()) != ':') return error.Frame;
        self.at += 1;
        return name.raw;
    }

    /// Moves past a container. One bit per open container tells an object from an array.
    fn container(self: *Scanner) Error!void {
        var objects: u64 = 0;
        var depth: u32 = 0;
        comptime assert(limits.json_depth_max <= 64);
        open: while (true) {
            self.space();
            const c = try self.peek();
            if (c == '{' or c == '[') {
                if (depth == limits.json_depth_max) return error.Limit;
                depth += 1;
                objects = objects << 1 | @intFromBool(c == '{');
                self.at += 1;
                self.space();
                const empty = (try self.peek()) == c + 2; // '{' + 2 is '}', '[' + 2 is ']'.
                if (!empty) {
                    if (c == '{') _ = try self.key();
                    continue :open;
                }
                self.at += 1;
                objects >>= 1;
                depth -= 1;
            } else {
                _ = try self.scalar();
            }
            // One value just ended. Close containers until another value has to follow.
            while (depth > 0) {
                self.space();
                const object = objects & 1 == 1;
                const next = try self.peek();
                self.at += 1;
                if (next == ',') {
                    if (object) _ = try self.key();
                    continue :open;
                }
                if (next != @as(u8, if (object) '}' else ']')) return error.Frame;
                objects >>= 1;
                depth -= 1;
            }
            return;
        }
    }
};

/// Walks one container. The first error or the end stops the walk.
fn Walk(comptime opening: u8) type {
    return struct {
        scan: Scanner,
        started: bool = false,

        const Self = @This();

        /// `text` starts with the opening bracket. What follows the container is left alone.
        pub fn init(text: []const u8) Error!Self {
            if (text.len == 0 or text[0] != opening) return error.Frame;
            return .{ .scan = .{ .text = text, .at = 1 } };
        }

        fn more(self: *Self) Error!bool {
            self.scan.space();
            const c = try self.scan.peek();
            const first = !self.started;
            self.started = true;
            if (c == opening + 2) {
                self.scan.at += 1;
                return false;
            }
            if (first) return true;
            if (c != ',') return error.Frame;
            self.scan.at += 1;
            return true;
        }

        pub fn next(self: *Self) Error!?(if (opening == '{') Member else Value) {
            if (!try self.more()) return null;
            if (opening == '[') return try self.scan.value();
            const name = try self.scan.key();
            return .{ .key = name, .value = try self.scan.value() };
        }

        /// The next element, which has to be there.
        pub fn need(self: *Self) Error!Value {
            comptime assert(opening == '[');
            return (try self.next()) orelse error.Frame;
        }

        /// Call after `next` returned null. Only white space may follow.
        pub fn end(self: *Self) Error!void {
            self.scan.space();
            if (self.scan.at != self.scan.text.len) return error.Frame;
        }
    };
}

pub const Members = Walk('{');
pub const Elements = Walk('[');

/// True when `text` is exactly one JSON object.
pub fn isObject(text: []const u8) bool {
    var scan: Scanner = .{ .text = text };
    const value = scan.value() catch return false;
    scan.space();
    return value.kind == .object and scan.at == text.len;
}

/// The index of the first quote, backslash or control character at or after `start`.
/// It reads eight bytes at a time, because most of a frame is plain text.
fn plainEnd(text: []const u8, start: usize) usize {
    const low: u64 = 0x0101010101010101;
    const high: u64 = 0x8080808080808080;
    var at = start;
    while (at + 8 <= text.len) : (at += 8) {
        const word = std.mem.readInt(u64, text[at..][0..8], .little);
        const mark = (word ^ (low * '"')) -% low;
        const slash = (word ^ (low * '\\')) -% low;
        const control = word -% low * 0x20;
        const hit = (mark | slash | control) & ~word & high;
        if (hit != 0) return at + @ctz(hit) / 8;
    }
    while (at < text.len) : (at += 1) {
        const c = text[at];
        if (c == '"' or c == '\\' or c < 0x20) break;
    }
    return at;
}

fn hex4(raw: []const u8) u16 {
    return std.fmt.parseInt(u16, raw[0..4], 16) catch unreachable; // Checked by `escape`.
}

/// Decodes a checked string. `out` holds at least `raw.len` bytes, because no escape grows.
/// Half of a surrogate pair becomes U+FFFD, which has the length that every UTF-8 encoder counts.
pub fn decode(raw: []const u8, out: []u8) usize {
    assert(out.len >= raw.len);
    var at: usize = 0;
    var len: usize = 0;
    while (at < raw.len) {
        const stop = plainEnd(raw, at);
        @memcpy(out[len..][0 .. stop - at], raw[at..stop]);
        len += stop - at;
        at = stop;
        if (at == raw.len) break;
        assert(raw[at] == '\\');
        const code = raw[at + 1];
        at += 2;
        if (code != 'u') {
            out[len] = switch (code) {
                'b' => 8,
                'f' => 12,
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                else => code,
            };
            len += 1;
            continue;
        }
        var point: u21 = hex4(raw[at..]);
        at += 4;
        if (point >= 0xD800 and point < 0xE000) {
            const pair = point < 0xDC00 and raw.len - at >= 6 and raw[at] == '\\' and raw[at + 1] == 'u';
            const tail: u21 = if (pair) hex4(raw[at + 2 ..]) else 0;
            if (tail >= 0xDC00 and tail < 0xE000) {
                point = 0x10000 + ((point - 0xD800) << 10) + (tail - 0xDC00);
                at += 6;
            } else point = 0xFFFD;
        }
        len += std.unicode.utf8Encode(point, out[len..]) catch unreachable;
    }
    assert(len <= raw.len);
    return len;
}

/// Appends `text` as a JSON string with its quotes.
pub fn quote(gpa: Allocator, out: *std.ArrayList(u8), text: []const u8) Allocator.Error!void {
    try out.ensureUnusedCapacity(gpa, text.len + 2);
    out.appendAssumeCapacity('"');
    var at: usize = 0;
    while (at < text.len) {
        const stop = plainEnd(text, at);
        try out.appendSlice(gpa, text[at..stop]);
        at = stop;
        if (at == text.len) break;
        const c = text[at];
        at += 1;
        switch (c) {
            '"' => try out.appendSlice(gpa, "\\\""),
            '\\' => try out.appendSlice(gpa, "\\\\"),
            '\n' => try out.appendSlice(gpa, "\\n"),
            '\r' => try out.appendSlice(gpa, "\\r"),
            '\t' => try out.appendSlice(gpa, "\\t"),
            else => {
                const digits = "0123456789abcdef";
                try out.appendSlice(gpa, &.{ '\\', 'u', '0', '0', digits[c >> 4], digits[c & 15] });
            },
        }
    }
    try out.append(gpa, '"');
}
