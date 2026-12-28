//! Random text and random splits, shared by the unit tests and the fuzzer.
const std = @import("std");
const core = @import("core");
const abi = core.abi;
const Allocator = std.mem.Allocator;
const Row = abi.Row;

/// Pieces that mean something to the parser, plus plain words and wide characters.
const pieces = [_][]const u8{
    "\n",           "\n",           "\n\n",  "\n",             " ",                                   "  ",                   "   ",  "\t",  "\r\n",
    "# ",           "## ",          "#",     "- ",             "* ",                                  "+ ",                   "1. ",  "2) ", "10. ",
    "```",          "```zig",       "~~~",   "````",           "`",                                   "``",                   "> ",   ">",   "---",
    "***",          "| ",           " | ",   "|",              "|---|---|",                           "|---|\n",              ":-:|", "**",  "*",
    "_",            "__",           "~~",    "[",              "](",                                  ")",                    "![",   "<",   ">",
    "http://a.b/c", "https://x.y",  "\\",    "\\*",            "word",                                "two words",            "a",
    "é",
    "日本",
    "🎉",
    "<b>",          "\"",           "&amp;", "\n- a\n  - b\n", "\n| a | b |\n|---|---|\n| 1 | 2 |\n", "\n```js\ncode\n```\n", "  \n", "-",   "=",
    "\x01",         "\n> q\n> r\n",
};

pub fn text(gpa: Allocator, random: std.Random, max: usize, out: *std.ArrayList(u8)) !void {
    const len = random.uintAtMost(usize, max);
    while (out.items.len < len) {
        try out.appendSlice(gpa, pieces[random.uintLessThan(usize, pieces.len)]);
    }
}

/// The next offset at or after `at` where a character starts.
pub fn boundary(bytes: []const u8, at: usize) usize {
    var end = @min(at, bytes.len);
    while (end < bytes.len and bytes[end] & 0xC0 == 0x80) end += 1;
    return end;
}

/// Parses one random text whole and in random pieces, and compares after every piece.
pub fn splits(gpa: Allocator, random: std.Random, max: usize) !void {
    var whole_text: std.ArrayList(u8) = .empty;
    defer whole_text.deinit(gpa);
    try text(gpa, random, max, &whole_text);
    const bytes = whole_text.items;
    var state: core.blocks.State = .{};
    var shown: std.ArrayList(Row) = .empty;
    defer shown.deinit(gpa);
    var whole: std.ArrayList(Row) = .empty;
    defer whole.deinit(gpa);
    const step_max = 1 + random.uintLessThan(usize, 40);
    var len: usize = 0;
    while (len < bytes.len) {
        const next = boundary(bytes, len + 1 + random.uintLessThan(usize, step_max));
        shown.items.len = state.closed;
        try core.blocks.parse(gpa, bytes[0..next], len, &state, &shown);
        len = next;

        whole.clearRetainingCapacity();
        var fresh: core.blocks.State = .{};
        try core.blocks.parse(gpa, bytes[0..len], 0, &fresh, &whole);
        const same = std.meta.eql(fresh, state) and equal(whole.items, shown.items);
        if (!same) {
            std.debug.print("a split changes the rows of: {f}\n", .{std.zig.fmtString(bytes[0..len])});
            return error.SplitMatters;
        }
        for (shown.items) |row| try spansInside(bytes[0..len], row);
    }
}

fn equal(a: []const Row, b: []const Row) bool {
    if (a.len != b.len) return false;
    for (a, b) |x, y| if (!x.same(y)) return false;
    return true;
}

fn spansInside(bytes: []const u8, row: Row) !void {
    var spans: [32]abi.Span = undefined;
    const count = core.spans.inlines(bytes, row.off, row.len, true, &spans);
    var last = row.off;
    for (spans[0..count]) |span| {
        const end = span.off + span.len;
        const inside = span.off >= last and end <= row.off + row.len and span.len > 0;
        const whole = std.unicode.utf8ValidateSlice(bytes[span.off..end]);
        if (!inside or !whole) {
            std.debug.print("a span is out of place in: {f}\n", .{std.zig.fmtString(bytes)});
            return error.SpanOutside;
        }
        last = end;
    }
}
