//! Splits Markdown into rows, one line at a time.
//!
//! `State` describes the text up to the start of its last line. Text only grows at the end, so an
//! append reads that last line again and whatever is new, never the block or the message before it.
//! What a line is depends on `State` and on a bounded prefix of the line. The rows are therefore a
//! function of the text alone, no matter how it was split on the way here.
//!
//! The dialect is what models write: paragraphs, ATX headings, nested lists, fences, quotes, rules
//! and pipe tables. Raw HTML, setext headings and indented code are ordinary text.
const std = @import("std");
const abi = @import("abi.zig");
const limits = @import("limits.zig");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const Row = abi.Row;
const Kind = abi.RowKind;

/// `full` is the last row that an item may have. It takes every line that follows.
const Open = enum(u8) { none, text, quote, table, code, full };

/// The open row as it was before the last line. 20 bytes instead of the 48 of a whole row.
const Tail = struct {
    off: u32 = 0,
    len: u32 = 0,
    aux_off: u32 = 0,
    aux_len: u16 = 0,
    ordinal: u16 = 0,
    kind: u8 = 0,
    level: u8 = 0,
    flags: u8 = 0,
};

pub const State = struct {
    /// Where the last line starts.
    line: u32 = 0,
    /// Rows that no later text can change.
    closed: u32 = 0,
    tail: Tail = .{},
    open: Open = .none,
    /// Start of the newest line of open text, which turns into a header when a table starts.
    head: u32 = 0,
    fence_len: u16 = 0,
    fence_char: u8 = 0,
    fence_column: u8 = 0,
    /// The open fence has no line of code yet.
    fence_empty: bool = false,
    /// Open list levels: the column of the marker, and the last number of an ordered list.
    depth: u8 = 0,
    columns: [limits.list_depth_max]u8 = @splat(0),
    numbers: [limits.list_depth_max]u16 = @splat(0),
};

/// Appends the rows from `state.closed` on to `out` and moves `state` to the last line of `text`.
/// `seen` is how much of `text` an earlier call has read. On an error both are rubbish.
pub fn parse(
    gpa: Allocator,
    text: []const u8,
    seen: usize,
    state: *State,
    out: *std.ArrayList(Row),
) Allocator.Error!void {
    assert(text.len <= limits.item_text_max);
    assert(state.line <= seen and seen <= text.len);
    var parser: Parser = .{ .gpa = gpa, .text = text, .state = state.*, .out = out, .base = out.items.len };
    parser.before = state.closed;
    if (state.open != .none) try out.append(gpa, thaw(state.tail));
    var scan = seen;
    while (std.mem.findScalarPos(u8, text, scan, '\n')) |stop| {
        try parser.line(parser.state.line, @intCast(stop));
        scan = stop + 1;
        parser.state.line = @intCast(scan);
    }
    parser.settle();
    state.* = parser.state;
    // The last line has no end yet. Draw it as if it had one, and forget that the next time.
    if (state.line < text.len) try parser.line(state.line, @intCast(text.len));
    assert(parser.before + (out.items.len - parser.base) <= limits.blocks_max);
}

fn thaw(tail: Tail) Row {
    return .{
        .off = tail.off,
        .len = tail.len,
        .aux_off = tail.aux_off,
        .aux_len = tail.aux_len,
        .ordinal = tail.ordinal,
        .kind = tail.kind,
        .level = tail.level,
        .flags = tail.flags,
    };
}

const Parser = struct {
    gpa: Allocator,
    text: []const u8,
    state: State,
    out: *std.ArrayList(Row),
    /// Rows of this parse start here in `out`. The first one is row `before` of the item.
    base: usize,
    before: u32 = 0,

    fn last(self: *Parser) *Row {
        assert(self.out.items.len > self.base);
        return &self.out.items[self.out.items.len - 1];
    }

    /// Records the open row, so that the next parse can start from here.
    fn settle(self: *Parser) void {
        const made: u32 = @intCast(self.out.items.len - self.base);
        if (self.state.open == .none) {
            self.state.closed = self.before + made;
            self.state.tail = .{};
            return;
        }
        assert(made > 0);
        const row = self.last().*;
        self.state.closed = self.before + made - 1;
        self.state.tail = .{
            .off = row.off,
            .len = row.len,
            .aux_off = row.aux_off,
            .aux_len = row.aux_len,
            .ordinal = row.ordinal,
            .kind = @intCast(row.kind),
            .level = @intCast(row.level),
            .flags = @intCast(row.flags),
        };
    }

    fn push(self: *Parser, open: Open, row: Row) Allocator.Error!void {
        if (self.state.open == .full) return self.extend(row.off + row.len);
        const count = self.before + (self.out.items.len - self.base);
        assert(count < limits.blocks_max);
        if (count == limits.blocks_max - 1) {
            try self.out.append(self.gpa, .{ .kind = Kind.text, .off = row.off, .len = row.len });
            self.state.open = .full;
            return;
        }
        try self.out.append(self.gpa, row);
        self.state.open = open;
    }

    fn extend(self: *Parser, end: u32) void {
        const row = self.last();
        if (end > row.off) row.len = end - row.off;
    }

    /// `end` is where the line break is, or the end of the text.
    fn line(self: *Parser, start: u32, end: u32) Allocator.Error!void {
        assert(start <= end and end <= self.text.len);
        const stop = if (end > start and self.text[end - 1] == '\r') end - 1 else end;
        if (self.state.open == .full) return self.extend(stop);
        if (self.state.open == .code) return self.codeLine(start, stop);
        const indent = measure(self.text[start..stop]);
        if (indent.blank) {
            self.state.open = .none;
            return;
        }
        const at = start + indent.bytes;
        const body = self.text[at..stop];
        if (Fence.read(body)) |fence| return self.openFence(fence, at, stop, indent.column);
        if (self.state.open == .text and self.startsTable(body)) return self.openTable(stop, indent.column);
        if (headingLevel(body)) |level| return self.heading(level, at, stop, indent.column);
        if (body[0] == '>') return self.quoteLine(at, stop, indent.column);
        if (isRule(body)) {
            _ = self.nest(indent.column);
            try self.push(.none, .{ .kind = Kind.rule, .off = at });
            return self.closeUnlessFull();
        }
        if (Marker.read(body)) |marker| {
            if (!self.interrupts(marker)) return self.textLine(at, stop, indent.column);
            return self.listItem(marker, at, stop, indent.column);
        }
        if (self.state.open == .table and hasPipe(body)) return self.extend(self.trimmed(at, stop));
        return self.textLine(at, stop, indent.column);
    }

    fn closeUnlessFull(self: *Parser) void {
        if (self.state.open != .full) self.state.open = .none;
    }

    /// Leaves every list level that does not contain a block at `column`. Returns the depth left.
    fn nest(self: *Parser, column: u8) u8 {
        const state = &self.state;
        while (state.depth > 0 and column < state.columns[state.depth - 1] + 2) state.depth -= 1;
        return state.depth;
    }

    /// Where the line ends without the blanks behind it. The scan is bounded, like all of them.
    fn trimmed(self: *const Parser, low: u32, end: u32) u32 {
        var at = end;
        const floor = @max(low, end -| limits.trim_max);
        while (at > floor and isBlank(self.text[at - 1])) at -= 1;
        return at;
    }

    fn textLine(self: *Parser, at: u32, stop: u32, column: u8) Allocator.Error!void {
        const end = self.trimmed(at, stop);
        switch (self.state.open) {
            .text => {
                const row = self.last();
                if (row.len == 0) row.off = at;
                self.extend(end);
            },
            // Markdown lets the last paragraph of a quote go on without its marker.
            .quote => {
                const row = self.last();
                if (row.len == 0) row.off = at;
                return self.extend(end);
            },
            .none, .table => {
                const level = self.nest(column);
                try self.push(.text, .{ .kind = Kind.text, .off = at, .len = end - at, .level = level });
            },
            .code, .full => unreachable,
        }
        self.state.head = at;
    }

    fn heading(self: *Parser, level: u8, at: u32, stop: u32, column: u8) Allocator.Error!void {
        _ = self.nest(column);
        const start = self.skipBlanks(at + level, stop);
        var end = self.trimmed(start, stop);
        // A closing run of # belongs to the marker when a blank comes before it.
        const floor = @max(start, end -| limits.trim_max);
        var close = end;
        while (close > floor and self.text[close - 1] == '#') close -= 1;
        if (close < end and (close == start or isBlank(self.text[close - 1]))) end = self.trimmed(start, close);
        try self.push(.none, .{ .kind = Kind.heading, .off = start, .len = end - start, .level = level });
        self.closeUnlessFull();
    }

    fn quoteLine(self: *Parser, at: u32, stop: u32, column: u8) Allocator.Error!void {
        const start = if (at + 1 < stop and isBlank(self.text[at + 1])) at + 2 else at + 1;
        const end = self.trimmed(start, stop);
        if (self.state.open != .quote) {
            const level = self.nest(column);
            return self.push(.quote, .{ .kind = Kind.quote, .off = start, .len = end - start, .level = level });
        }
        // An empty quote line counts only when more of the quote follows.
        if (end == start) return;
        const row = self.last();
        if (row.len == 0) row.off = start;
        self.extend(end);
    }

    /// Like Markdown, a number other than 1 or an empty marker cannot cut into a paragraph.
    /// "Built in\n1986. It was" is one sentence.
    fn interrupts(self: *Parser, marker: Marker) bool {
        if (self.state.open != .text or self.state.depth > 0) return true;
        assert(self.last().kind == Kind.text);
        if (marker.empty) return false;
        return !marker.ordered or marker.number == 1;
    }

    fn listItem(self: *Parser, marker: Marker, at: u32, stop: u32, column: u8) Allocator.Error!void {
        const state = &self.state;
        while (state.depth > 0 and column < state.columns[state.depth - 1]) state.depth -= 1;
        var number = marker.number;
        const beside = state.depth > 0 and column < state.columns[state.depth - 1] + 2;
        if (beside or state.depth == limits.list_depth_max) {
            if (beside) state.columns[state.depth - 1] = column;
            const before = state.numbers[state.depth - 1];
            if (before > 0) number = before +| 1;
        } else {
            state.columns[state.depth] = column;
            state.depth += 1;
        }
        state.numbers[state.depth - 1] = if (marker.ordered) number else 0;
        const start = at + marker.bytes;
        const fence = Fence.read(self.text[start..stop]);
        const end = if (fence == null) self.trimmed(start, stop) else start;
        try self.push(.text, .{
            .kind = if (marker.ordered) Kind.number else Kind.bullet,
            .off = start,
            .len = end - start,
            .level = state.depth - 1,
            .ordinal = if (marker.ordered) number else 0,
        });
        state.head = start;
        const inner: u8 = @intCast(@min(column_max, column + marker.bytes));
        if (fence) |found| try self.openFence(found, start, stop, inner);
    }

    fn openFence(self: *Parser, fence: Fence, at: u32, stop: u32, column: u8) Allocator.Error!void {
        const level = self.nest(column);
        try self.push(.code, .{
            .kind = Kind.code,
            .flags = abi.Flag.open,
            .level = level,
            .off = stop,
            .aux_off = at + fence.language_off,
            .aux_len = fence.language_len,
        });
        self.state.fence_len = fence.len;
        self.state.fence_char = fence.char;
        self.state.fence_column = column;
        self.state.fence_empty = true;
    }

    fn codeLine(self: *Parser, start: u32, stop: u32) void {
        const row = self.last();
        const state = &self.state;
        if (closesFence(self.text[start..stop], state)) {
            row.flags &= ~abi.Flag.open;
            state.open = .none;
            return;
        }
        if (state.fence_empty) row.off = start;
        state.fence_empty = false;
        row.len = stop - row.off;
    }

    /// True when `body` is a delimiter row for the line above it.
    fn startsTable(self: *Parser, body: []const u8) bool {
        const cells = delimiterCells(body) orelse return false;
        const start = self.state.head;
        const end = self.state.line - 1; // The line break before this line.
        if (end - start > limits.table_header_max) return false;
        return headerCells(self.text[start..end]) == cells;
    }

    /// The line above becomes the header. A paragraph of that one line turns into the table and
    /// keeps its key. Otherwise the table is a new row, and the text before it stays.
    fn openTable(self: *Parser, stop: u32, column: u8) Allocator.Error!void {
        const head = self.state.head;
        const row = self.last();
        const level = self.nest(column);
        const table: Row = .{ .kind = Kind.table, .off = head, .len = self.trimmed(head, stop) - head, .level = level };
        if (row.kind == Kind.text and row.off == head) {
            row.* = table;
            self.state.open = .table;
            return;
        }
        assert(row.off <= head);
        const before = if (head > row.off) std.mem.findScalarLast(u8, self.text[row.off..head], '\n') else null;
        row.len = if (before) |at| self.trimmed(row.off, row.off + @as(u32, @intCast(at))) - row.off else 0;
        try self.push(.table, table);
    }

    fn skipBlanks(self: *const Parser, start: u32, stop: u32) u32 {
        var at = start;
        const ceiling = @min(stop, start + limits.marker_line_max);
        while (at < ceiling and isBlank(self.text[at])) at += 1;
        return at;
    }
};

const column_max = 250;

fn isBlank(c: u8) bool {
    return c == ' ' or c == '\t';
}

const Indent = struct { bytes: u32, column: u8, blank: bool };

/// A line that starts with more blanks than any marker line has is text from there on.
fn measure(line: []const u8) Indent {
    var column: u32 = 0;
    var at: u32 = 0;
    while (at < line.len and at < limits.marker_line_max) : (at += 1) {
        switch (line[at]) {
            ' ' => column += 1,
            '\t' => column += 4 - column % 4,
            else => break,
        }
    }
    return .{ .bytes = at, .column = @intCast(@min(column, column_max)), .blank = at == line.len };
}

fn headingLevel(body: []const u8) ?u8 {
    var level: u8 = 0;
    while (level < body.len and body[level] == '#') level += if (level < 7) 1 else break;
    if (level == 0 or level > 6) return null;
    if (level < body.len and !isBlank(body[level])) return null;
    return level;
}

fn isRule(body: []const u8) bool {
    const mark = body[0];
    if (mark != '-' and mark != '*' and mark != '_') return false;
    if (body.len > limits.marker_line_max) return false;
    var marks: u32 = 0;
    for (body) |c| {
        if (c == mark) marks += 1 else if (!isBlank(c)) return false;
    }
    return marks >= 3;
}

fn hasPipe(body: []const u8) bool {
    return std.mem.findScalar(u8, body[0..@min(body.len, limits.marker_line_max)], '|') != null;
}

const Fence = struct {
    len: u16,
    char: u8,
    language_off: u32,
    language_len: u16,

    fn read(body: []const u8) ?Fence {
        if (body.len < 3 or (body[0] != '`' and body[0] != '~')) return null;
        if (body.len > limits.marker_line_max) return null;
        var at: u32 = 0;
        while (at < body.len and body[at] == body[0]) at += 1;
        if (at < 3) return null;
        const len = at;
        // "```code```" is a code span in a paragraph.
        if (body[0] == '`' and std.mem.findScalar(u8, body[at..], '`') != null) return null;
        while (at < body.len and isBlank(body[at])) at += 1;
        const language = at;
        while (at < body.len and !isBlank(body[at])) at += 1;
        return .{
            .len = @intCast(len),
            .char = body[0],
            .language_off = language,
            .language_len = @intCast(at - language),
        };
    }
};

fn closesFence(line: []const u8, state: *const State) bool {
    if (line.len > limits.marker_line_max) return false;
    const indent = measure(line);
    if (indent.blank or indent.column > state.fence_column + 3) return false;
    var at: usize = indent.bytes;
    while (at < line.len and line[at] == state.fence_char) at += 1;
    if (at - indent.bytes < state.fence_len) return false;
    for (line[at..]) |c| if (!isBlank(c)) return false;
    return true;
}

const Marker = struct {
    ordered: bool,
    number: u16,
    /// From the marker to the content.
    bytes: u32,
    empty: bool,

    fn read(body: []const u8) ?Marker {
        var at: u32 = 0;
        var number: u64 = 0;
        const ordered = std.ascii.isDigit(body[0]);
        if (ordered) {
            while (at < body.len and at < 9 and std.ascii.isDigit(body[at])) : (at += 1) {
                number = number * 10 + (body[at] - '0');
            }
            if (at == body.len or (body[at] != '.' and body[at] != ')')) return null;
        } else if (body[0] != '-' and body[0] != '*' and body[0] != '+') return null;
        at += 1;
        if (at < body.len and !isBlank(body[at])) return null;
        while (at < body.len and at < limits.marker_line_max and isBlank(body[at])) at += 1;
        return .{
            .ordered = ordered,
            .number = std.math.lossyCast(u16, number),
            .bytes = at,
            .empty = at == body.len,
        };
    }
};

/// The number of cells in a delimiter row like `| --- | :-: |`, or null for any other line.
fn delimiterCells(body: []const u8) ?u32 {
    switch (body[0]) {
        '|', ':', '-' => {},
        else => return null,
    }
    if (body.len > limits.marker_line_max) return null;
    const row = std.mem.trimEnd(u8, body, " \t");
    if (std.mem.findScalar(u8, row, '|') == null) return null;
    var cells: u32 = 0;
    var parts = std.mem.splitScalar(u8, unwrap(row), '|');
    while (parts.next()) |part| {
        const cell = std.mem.trim(u8, part, " \t");
        const dashes = std.mem.trim(u8, cell, ":");
        if (dashes.len == 0 or cell.len - dashes.len > 2) return null;
        for (dashes) |c| if (c != '-') return null;
        cells += 1;
    }
    return cells;
}

fn headerCells(line: []const u8) ?u32 {
    const row = std.mem.trim(u8, line, " \t\r");
    if (std.mem.findScalar(u8, row, '|') == null) return null;
    const inner = unwrap(row);
    var cells: u32 = 1;
    for (inner, 0..) |c, at| {
        if (c == '|' and (at == 0 or inner[at - 1] != '\\')) cells += 1;
    }
    return cells;
}

/// Without the outer pipes.
fn unwrap(row: []const u8) []const u8 {
    const start: usize = @intFromBool(row.len > 0 and row[0] == '|');
    const pipe = row.len > start + 1 and row[row.len - 1] == '|' and row[row.len - 2] != '\\';
    return row[start .. row.len - @intFromBool(pipe)];
}
