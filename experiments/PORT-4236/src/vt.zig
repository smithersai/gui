//! Small VT screen model: the authority on the server, and the byte-stream
//! decoder for the two WebSocket byte lanes. Deliberately a subset (see README).

const std = @import("std");

pub const max_cols = 132;
pub const max_rows = 50;

pub const Attr = struct {
    pub const bold: u32 = 1 << 26;
    pub const dim: u32 = 1 << 27;
    pub const italic: u32 = 1 << 28;
    pub const underline: u32 = 1 << 29;
    pub const inverse: u32 = 1 << 30;
    pub const strike: u32 = 1 << 31;
};

/// Colours: 0 default, 0x01_0000nn palette, 0x02_rrggbb direct. `fg` also
/// carries the attribute bits above.
pub const Cell = extern struct {
    cp: u32 = ' ', // 0 marks the right half of a wide glyph
    fg: u32 = 0,
    bg: u32 = 0,

    pub fn eql(a: Cell, b: Cell) bool {
        return a.cp == b.cp and a.fg == b.fg and a.bg == b.bg;
    }
    pub fn sameStyle(a: Cell, b: Cell) bool {
        return a.fg == b.fg and a.bg == b.bg;
    }
};

pub const Modes = packed struct(u8) {
    cursor_visible: bool = true,
    alt_screen: bool = false,
    app_cursor: bool = false,
    bracketed_paste: bool = false,
    autowrap: bool = true,
    _pad: u3 = 0,
};

/// Lines that scrolled off the top of the primary screen, as plain UTF-8.
pub const History = struct {
    allocator: std.mem.Allocator,
    lines: std.ArrayList([]u8) = .empty,
    /// Absolute index of lines.items[0].
    first: u32 = 0,
    limit: usize = 10_000,

    pub fn deinit(self: *History) void {
        self.clear();
        self.lines.deinit(self.allocator);
    }
    pub fn clear(self: *History) void {
        for (self.lines.items) |l| self.allocator.free(l);
        self.lines.clearRetainingCapacity();
        self.first = 0;
    }
    pub fn total(self: *const History) u32 {
        return self.first + @as(u32, @intCast(self.lines.items.len));
    }
    fn push(self: *History, row: []const Cell) void {
        var buf: [max_cols * 4]u8 = undefined;
        const text = rowText(row, &buf);
        const copy = self.allocator.dupe(u8, text) catch return;
        self.lines.append(self.allocator, copy) catch {
            self.allocator.free(copy);
            return;
        };
        // Trim in blocks so a flood stays linear.
        if (self.lines.items.len >= self.limit + 1024) {
            for (self.lines.items[0..1024]) |l| self.allocator.free(l);
            self.lines.replaceRangeAssumeCapacity(0, 1024, &.{});
            self.first += 1024;
        }
    }
};

/// UTF-8 text of a row with trailing blanks removed.
pub fn rowText(row: []const Cell, buf: []u8) []const u8 {
    var n: usize = 0;
    for (row) |c| {
        if (c.cp == 0) continue;
        n += std.unicode.utf8Encode(@intCast(c.cp), buf[n..]) catch continue;
    }
    return std.mem.trimRight(u8, buf[0..n], " ");
}

pub const Screen = struct {
    cols: u8 = 80,
    rows: u8 = 24,
    row: u8 = 0,
    col: u8 = 0,
    modes: Modes = .{},
    cells: [max_rows][max_cols]Cell = @splat(@splat(Cell{})),
    /// Bumped on every write so senders can skip unchanged screens cheaply.
    version: u64 = 0,

    pub fn eql(a: *const Screen, b: *const Screen) bool {
        if (a.cols != b.cols or a.rows != b.rows or a.row != b.row or a.col != b.col) return false;
        if (@as(u8, @bitCast(a.modes)) != @as(u8, @bitCast(b.modes))) return false;
        return a.cellsEql(b);
    }
    pub fn cellsEql(a: *const Screen, b: *const Screen) bool {
        for (0..a.rows) |r| for (0..a.cols) |c| {
            if (!a.cells[r][c].eql(b.cells[r][c])) return false;
        };
        return true;
    }
    pub fn contains(self: *const Screen, needle: []const u8) bool {
        var buf: [max_cols * 4]u8 = undefined;
        for (0..self.rows) |r| {
            if (std.mem.indexOf(u8, rowText(self.cells[r][0..self.cols], &buf), needle) != null) return true;
        }
        return false;
    }
    /// Number of non-overlapping occurrences across rows.
    pub fn count(self: *const Screen, needle: []const u8) usize {
        var buf: [max_cols * 4]u8 = undefined;
        var n: usize = 0;
        for (0..self.rows) |r| n += std.mem.count(u8, rowText(self.cells[r][0..self.cols], &buf), needle);
        return n;
    }
    pub fn dump(self: *const Screen, w: *std.Io.Writer) !void {
        var buf: [max_cols * 4]u8 = undefined;
        for (0..self.rows) |r| try w.print("{s}\n", .{rowText(self.cells[r][0..self.cols], &buf)});
    }
};

fn width(cp: u21) u2 {
    // Zero-width marks are dropped (documented limit of this prototype).
    if ((cp >= 0x300 and cp <= 0x36F) or cp == 0x200B or cp == 0x200D or (cp >= 0xFE00 and cp <= 0xFE0F)) return 0;
    if ((cp >= 0x1100 and cp <= 0x115F) or (cp >= 0x2E80 and cp <= 0xA4CF) or
        (cp >= 0xAC00 and cp <= 0xD7A3) or (cp >= 0xF900 and cp <= 0xFAFF) or
        (cp >= 0xFE30 and cp <= 0xFE6F) or (cp >= 0xFF00 and cp <= 0xFF60) or
        (cp >= 0x1F300 and cp <= 0x1F64F) or (cp >= 0x1F900 and cp <= 0x1F9FF)) return 2;
    return 1;
}

pub const Terminal = struct {
    screen: Screen = .{},
    history: ?*History = null,

    pen: Cell = .{},
    top: u8 = 0,
    bottom: u8 = 23,
    wrap_pending: bool = false,
    saved: Saved = .{},
    /// Primary screen while the alternate one is active.
    primary: Screen = .{},

    state: State = .ground,
    params: [16]u16 = @splat(0),
    nparams: usize = 0,
    private: u8 = 0,
    utf8: [4]u8 = undefined,
    utf8_len: u3 = 0,
    utf8_need: u3 = 0,

    const Saved = struct { row: u8 = 0, col: u8 = 0, pen: Cell = .{} };
    const State = enum { ground, esc, esc_skip, csi, osc, osc_esc };

    pub fn init(cols: u8, rows: u8, history: ?*History) Terminal {
        std.debug.assert(cols > 0 and rows > 0 and cols <= max_cols and rows <= max_rows);
        return .{ .screen = .{ .cols = cols, .rows = rows }, .bottom = rows - 1, .history = history };
    }

    pub fn resize(self: *Terminal, cols: u8, rows: u8) void {
        const s = &self.screen;
        if (cols == s.cols and rows == s.rows) return;
        // Keep the cursor row on screen when the height shrinks.
        while (s.row >= rows) {
            self.top = 0;
            self.bottom = s.rows - 1;
            self.scrollUp(1);
            s.row -= 1;
        }
        for (0..max_rows) |r| for (0..max_cols) |c| {
            if (r >= rows or c >= cols) s.cells[r][c] = .{};
        };
        s.cols = cols;
        s.rows = rows;
        s.col = @min(s.col, cols - 1);
        self.top = 0;
        self.bottom = rows - 1;
        self.wrap_pending = false;
        s.version += 1;
    }

    pub fn feed(self: *Terminal, bytes: []const u8) void {
        if (bytes.len > 0) self.screen.version += 1;
        for (bytes) |b| self.byte(b);
    }

    fn byte(self: *Terminal, b: u8) void {
        switch (self.state) {
            .osc => return switch (b) {
                0x07, 0x18, 0x1A => self.state = .ground,
                0x1B => self.state = .osc_esc,
                else => {},
            },
            .osc_esc => {
                self.state = .ground;
                if (b != '\\') self.byte(b);
                return;
            },
            else => {},
        }
        if (b < 0x20 or b == 0x7F) return self.control(b);
        switch (self.state) {
            .ground => self.text(b),
            .esc => self.escape(b),
            .esc_skip => self.state = .ground,
            .csi => self.csiByte(b),
            else => unreachable,
        }
    }

    fn control(self: *Terminal, b: u8) void {
        const s = &self.screen;
        self.utf8_need = 0;
        switch (b) {
            0x08 => {
                if (s.col > 0) s.col -= 1;
                self.wrap_pending = false;
            },
            0x09 => {
                s.col = @min(s.cols - 1, (s.col | 7) + 1);
                self.wrap_pending = false;
            },
            0x0A, 0x0B, 0x0C => self.lineFeed(),
            0x0D => {
                s.col = 0;
                self.wrap_pending = false;
            },
            0x18, 0x1A => self.state = .ground,
            0x1B => self.state = .esc,
            else => {},
        }
    }

    fn text(self: *Terminal, b: u8) void {
        if (b < 0x80) {
            if (self.utf8_need > 0) {
                self.utf8_need = 0;
                self.put(0xFFFD);
            }
            return self.put(b);
        }
        if (self.utf8_need == 0) {
            const n = std.unicode.utf8ByteSequenceLength(b) catch return self.put(0xFFFD);
            self.utf8[0] = b;
            self.utf8_len = 1;
            self.utf8_need = n;
            return;
        }
        self.utf8[self.utf8_len] = b;
        self.utf8_len += 1;
        if (self.utf8_len == self.utf8_need) {
            const cp = std.unicode.utf8Decode(self.utf8[0..self.utf8_len]) catch 0xFFFD;
            self.utf8_need = 0;
            self.put(cp);
        }
    }

    fn put(self: *Terminal, cp: u21) void {
        const s = &self.screen;
        const w = width(cp);
        if (w == 0) return;
        if (self.wrap_pending or s.col + w > s.cols) {
            if (s.modes.autowrap) {
                s.col = 0;
                self.lineFeed();
            } else s.col = s.cols - w;
            self.wrap_pending = false;
        }
        const line = &s.cells[s.row];
        // Overwriting half of a wide glyph blanks the other half.
        if (line[s.col].cp == 0 and s.col > 0) line[s.col - 1].cp = ' ';
        const after = s.col + w;
        if (after < s.cols and line[after].cp == 0) line[after].cp = ' ';
        line[s.col] = .{ .cp = cp, .fg = self.pen.fg, .bg = self.pen.bg };
        if (w == 2) line[s.col + 1] = .{ .cp = 0, .fg = self.pen.fg, .bg = self.pen.bg };
        if (after >= s.cols) {
            s.col = s.cols - 1;
            self.wrap_pending = true;
        } else s.col = after;
    }

    fn lineFeed(self: *Terminal) void {
        const s = &self.screen;
        self.wrap_pending = false;
        if (s.row == self.bottom) self.scrollUp(1) else if (s.row + 1 < s.rows) s.row += 1;
    }

    fn blank(self: *const Terminal) Cell {
        return .{ .bg = self.pen.bg };
    }

    fn scrollUp(self: *Terminal, n: usize) void {
        const s = &self.screen;
        for (0..@min(n, max_rows)) |_| {
            if (self.top == 0 and !s.modes.alt_screen) {
                if (self.history) |h| h.push(s.cells[0][0..s.cols]);
            }
            var r: usize = self.top;
            while (r < self.bottom) : (r += 1) s.cells[r] = s.cells[r + 1];
            @memset(s.cells[self.bottom][0..s.cols], self.blank());
        }
    }

    fn scrollDown(self: *Terminal, n: usize) void {
        const s = &self.screen;
        for (0..@min(n, max_rows)) |_| {
            var r: usize = self.bottom;
            while (r > self.top) : (r -= 1) s.cells[r] = s.cells[r - 1];
            @memset(s.cells[self.top][0..s.cols], self.blank());
        }
    }

    fn escape(self: *Terminal, b: u8) void {
        self.state = .ground;
        const s = &self.screen;
        switch (b) {
            '[' => {
                self.state = .csi;
                self.params = @splat(0);
                self.nparams = 0;
                self.private = 0;
            },
            ']', 'P', '_', '^', 'X' => self.state = .osc,
            '(', ')', '*', '+', '#', '%', ' ' => self.state = .esc_skip,
            '7' => self.save(),
            '8' => self.restore(),
            'D' => self.lineFeed(),
            'E' => {
                s.col = 0;
                self.lineFeed();
            },
            'M' => if (s.row == self.top) self.scrollDown(1) else if (s.row > 0) {
                s.row -= 1;
            },
            'c' => {
                const h = self.history;
                const v = s.version;
                self.* = init(s.cols, s.rows, h);
                self.screen.version = v + 1;
            },
            else => {},
        }
    }

    fn save(self: *Terminal) void {
        self.saved = .{ .row = self.screen.row, .col = self.screen.col, .pen = self.pen };
    }
    fn restore(self: *Terminal) void {
        self.screen.row = @min(self.saved.row, self.screen.rows - 1);
        self.screen.col = @min(self.saved.col, self.screen.cols - 1);
        self.pen = self.saved.pen;
        self.wrap_pending = false;
    }

    fn csiByte(self: *Terminal, b: u8) void {
        switch (b) {
            '0'...'9' => {
                if (self.nparams == 0) self.nparams = 1;
                const p = &self.params[self.nparams - 1];
                p.* = p.* *| 10 +| (b - '0');
            },
            ';', ':' => {
                if (self.nparams == 0) self.nparams = 1;
                if (self.nparams < self.params.len) self.nparams += 1;
            },
            '<', '=', '>', '?' => self.private = b,
            0x20...0x2F => self.private = b,
            0x40...0x7E => {
                self.state = .ground;
                self.csi(b);
            },
            else => self.state = .ground,
        }
    }

    fn arg(self: *const Terminal, i: usize, default: u16) u16 {
        return if (i < self.nparams and self.params[i] != 0) self.params[i] else default;
    }

    fn csi(self: *Terminal, final: u8) void {
        const s = &self.screen;
        if (self.private == '?') {
            if (final == 'h' or final == 'l') {
                for (self.params[0..self.nparams]) |p| self.mode(p, final == 'h');
            }
            return;
        }
        if (self.private != 0) return;
        const n = self.arg(0, 1);
        const n8: u8 = @intCast(@min(n, 200));
        if (final != 'm') self.wrap_pending = false;
        switch (final) {
            'A' => s.row = @max(if (s.row >= self.top) self.top else 0, s.row -| n8),
            'B', 'e' => s.row = @min(if (s.row <= self.bottom) self.bottom else s.rows - 1, s.row +| n8),
            'C', 'a' => s.col = @min(s.cols - 1, s.col +| n8),
            'D' => s.col -|= n8,
            'E' => {
                s.col = 0;
                s.row = @min(s.rows - 1, s.row +| n8);
            },
            'F' => {
                s.col = 0;
                s.row -|= n8;
            },
            'G', '`' => s.col = @min(s.cols, n8) - 1,
            'd' => s.row = @min(s.rows, n8) - 1,
            'H', 'f' => {
                s.row = @min(s.rows, n8) - 1;
                s.col = @as(u8, @intCast(@min(s.cols, self.arg(1, 1)))) - 1;
            },
            'J' => switch (self.arg(0, 0)) {
                0 => {
                    @memset(s.cells[s.row][s.col..s.cols], self.blank());
                    for (s.row + 1..s.rows) |r| @memset(s.cells[r][0..s.cols], self.blank());
                },
                1 => {
                    for (0..s.row) |r| @memset(s.cells[r][0..s.cols], self.blank());
                    @memset(s.cells[s.row][0 .. s.col + 1], self.blank());
                },
                2 => for (0..s.rows) |r| @memset(s.cells[r][0..s.cols], self.blank()),
                else => {},
            },
            'K' => switch (self.arg(0, 0)) {
                0 => @memset(s.cells[s.row][s.col..s.cols], self.blank()),
                1 => @memset(s.cells[s.row][0 .. s.col + 1], self.blank()),
                2 => @memset(s.cells[s.row][0..s.cols], self.blank()),
                else => {},
            },
            'X' => @memset(s.cells[s.row][s.col..@min(s.cols, s.col +| n8)], self.blank()),
            'P', '@' => {
                const line = s.cells[s.row][s.col..s.cols];
                const k = @min(n, line.len);
                if (final == 'P') {
                    std.mem.copyForwards(Cell, line[0 .. line.len - k], line[k..]);
                    @memset(line[line.len - k ..], self.blank());
                } else {
                    std.mem.copyBackwards(Cell, line[k..], line[0 .. line.len - k]);
                    @memset(line[0..k], self.blank());
                }
            },
            'L', 'M' => if (s.row >= self.top and s.row <= self.bottom) {
                const old = self.top;
                self.top = s.row;
                // Deleted lines are not history, so detach it meanwhile.
                const h = self.history;
                self.history = null;
                if (final == 'L') self.scrollDown(n) else self.scrollUp(n);
                self.history = h;
                self.top = old;
                s.col = 0;
            },
            'S' => self.scrollUp(n),
            'T' => self.scrollDown(n),
            'r' => {
                const top = self.arg(0, 1);
                const bottom = @min(self.arg(1, s.rows), s.rows);
                if (top < bottom) {
                    self.top = @intCast(top - 1);
                    self.bottom = @intCast(bottom - 1);
                    s.row = 0;
                    s.col = 0;
                }
            },
            's' => self.save(),
            'u' => self.restore(),
            'm' => self.sgr(),
            else => {},
        }
    }

    fn mode(self: *Terminal, p: u16, on: bool) void {
        const s = &self.screen;
        switch (p) {
            1 => s.modes.app_cursor = on,
            7 => s.modes.autowrap = on,
            25 => s.modes.cursor_visible = on,
            2004 => s.modes.bracketed_paste = on,
            47, 1047, 1049 => {
                if (on == s.modes.alt_screen) return;
                if (on) {
                    if (p == 1049) self.save();
                    self.primary = s.*;
                    for (0..s.rows) |r| @memset(s.cells[r][0..s.cols], .{});
                    s.modes.alt_screen = true;
                } else {
                    s.cells = self.primary.cells;
                    s.modes.alt_screen = false;
                    if (p == 1049) self.restore();
                }
                self.top = 0;
                self.bottom = s.rows - 1;
            },
            else => {},
        }
    }

    fn sgr(self: *Terminal) void {
        if (self.nparams == 0) self.nparams = 1;
        const color_mask: u32 = 0x03FF_FFFF;
        var i: usize = 0;
        while (i < self.nparams) : (i += 1) {
            const p = self.params[i];
            const pen = &self.pen;
            switch (p) {
                0 => pen.* = .{},
                1 => pen.fg |= Attr.bold,
                2 => pen.fg |= Attr.dim,
                3 => pen.fg |= Attr.italic,
                4 => pen.fg |= Attr.underline,
                7 => pen.fg |= Attr.inverse,
                9 => pen.fg |= Attr.strike,
                22 => pen.fg &= ~(Attr.bold | Attr.dim),
                23 => pen.fg &= ~Attr.italic,
                24 => pen.fg &= ~Attr.underline,
                27 => pen.fg &= ~Attr.inverse,
                29 => pen.fg &= ~Attr.strike,
                30...37, 90...97, 39 => {
                    const c: u32 = if (p == 39) 0 else 0x0100_0000 | @as(u32, if (p >= 90) p - 82 else p - 30);
                    pen.fg = (pen.fg & ~color_mask) | c;
                },
                40...47 => pen.bg = 0x0100_0000 | @as(u32, p - 40),
                100...107 => pen.bg = 0x0100_0000 | @as(u32, p - 92),
                49 => pen.bg = 0,
                38, 48 => {
                    var c: u32 = 0;
                    if (i + 2 < self.nparams and self.params[i + 1] == 5) {
                        c = 0x0100_0000 | @as(u32, self.params[i + 2] & 0xFF);
                        i += 2;
                    } else if (i + 4 < self.nparams and self.params[i + 1] == 2) {
                        c = 0x0200_0000 | @as(u32, self.params[i + 2] & 0xFF) << 16 |
                            @as(u32, self.params[i + 3] & 0xFF) << 8 | (self.params[i + 4] & 0xFF);
                        i += 4;
                    } else return;
                    if (p == 38) pen.fg = (pen.fg & ~color_mask) | c else pen.bg = c;
                },
                else => {},
            }
        }
    }
};
