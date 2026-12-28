//! What Markdown turns into, and that the way the text arrives makes no difference.
const std = @import("std");
const core = @import("core");
const generate = @import("generate.zig");
const abi = core.abi;
const testing = std.testing;
const Row = abi.Row;

fn parse(text: []const u8, rows: *std.ArrayList(Row)) !void {
    var state: core.blocks.State = .{};
    try core.blocks.parse(testing.allocator, text, 0, &state, rows);
}

/// One line per row: kind, level, number, language and content.
fn expectBlocks(text: []const u8, want: []const u8) !void {
    var rows: std.ArrayList(Row) = .empty;
    defer rows.deinit(testing.allocator);
    try parse(text, &rows);
    var have: std.ArrayList(u8) = .empty;
    defer have.deinit(testing.allocator);
    for (rows.items) |row| {
        const kind = switch (row.kind) {
            abi.RowKind.text => "text",
            abi.RowKind.heading => "heading",
            abi.RowKind.bullet => "bullet",
            abi.RowKind.number => "number",
            abi.RowKind.code => if (row.flags & abi.Flag.open != 0) "open" else "code",
            abi.RowKind.quote => "quote",
            abi.RowKind.rule => "rule",
            abi.RowKind.table => "table",
            else => unreachable,
        };
        try have.print(testing.allocator, "{s} {d}", .{ kind, row.level });
        if (row.ordinal != 0) try have.print(testing.allocator, " #{d}", .{row.ordinal});
        if (row.aux_len != 0) try have.print(testing.allocator, " <{s}>", .{text[row.aux_off..][0..row.aux_len]});
        try have.print(testing.allocator, " [{s}]\n", .{text[row.off..][0..row.len]});
    }
    try testing.expectEqualStrings(want, have.items);
}

test "blocks: paragraphs and headings" {
    try expectBlocks("", "");
    try expectBlocks("\n \n\t\n", "");
    try expectBlocks("one\ntwo  \n\n  three\r\n", "text 0 [one\ntwo]\ntext 0 [three]\n");
    try expectBlocks("# One\n###### Six ##\n####### seven\n#no\n#", "heading 1 [One]\nheading 6 [Six]\ntext 0 [####### seven\n#no]\nheading 1 []\n");
    try expectBlocks("## C# and F#\n# #\n", "heading 2 [C# and F#]\nheading 1 []\n");
    try expectBlocks("text\n# cut\ntext", "text 0 [text]\nheading 1 [cut]\ntext 0 [text]\n");
    try expectBlocks("<b>html</b>\n<!-- # -->", "text 0 [<b>html</b>\n<!-- # -->]\n");
}

test "blocks: lists" {
    try expectBlocks("- a\n* b\n+ c", "bullet 0 [a]\nbullet 0 [b]\nbullet 0 [c]\n");
    try expectBlocks("- a\n  - b\n    - c\n  - d\n- e", "bullet 0 [a]\nbullet 1 [b]\nbullet 2 [c]\nbullet 1 [d]\nbullet 0 [e]\n");
    try expectBlocks("1. a\n1. b\n1) c", "number 0 #1 [a]\nnumber 0 #2 [b]\nnumber 0 #3 [c]\n");
    try expectBlocks("3. a\n\n4. b\n\ntext\n\n9. c", "number 0 #3 [a]\nnumber 0 #4 [b]\ntext 0 [text]\nnumber 0 #9 [c]\n");
    try expectBlocks("1. a\n  - b\n  - c\n2. d", "number 0 #1 [a]\nbullet 1 [b]\nbullet 1 [c]\nnumber 0 #2 [d]\n");
    try expectBlocks("- a\nlazy\n  more\n\n  inside\n\noutside", "bullet 0 [a\nlazy\n  more]\ntext 1 [inside]\ntext 0 [outside]\n");
    try expectBlocks("Built in\n1986. It was\n- cut", "text 0 [Built in\n1986. It was]\nbullet 0 [cut]\n");
    try expectBlocks("- [ ] todo\n- [x] done\n-\n-x", "bullet 0 [[ ] todo]\nbullet 0 [[x] done]\nbullet 0 [-x]\n");
    try expectBlocks("99999999. big", "number 0 #65535 [big]\n");
    try expectBlocks("- \n", "bullet 0 []\n");
}

test "blocks: a list deeper than the limit stays at the limit" {
    var text: std.ArrayList(u8) = .empty;
    defer text.deinit(testing.allocator);
    for (0..20) |depth| {
        try text.appendNTimes(testing.allocator, ' ', depth * 2);
        try text.appendSlice(testing.allocator, "- x\n");
    }
    var rows: std.ArrayList(Row) = .empty;
    defer rows.deinit(testing.allocator);
    try parse(text.items, &rows);
    try testing.expectEqual(20, rows.items.len);
    try testing.expectEqual(core.limits.list_depth_max - 1, rows.items[19].level);
}

test "blocks: fences" {
    try expectBlocks("```zig\nconst a = 1;\n\nb\n```\nafter", "code 0 <zig> [const a = 1;\n\nb]\ntext 0 [after]\n");
    try expectBlocks("~~~\n```\n~~~~", "code 0 [```]\n");
    try expectBlocks("````md\n```\nx\n```\n````", "code 0 <md> [```\nx\n```]\n");
    try expectBlocks("```", "open 0 []\n");
    try expectBlocks("```js title=x\n", "open 0 <js> []\n");
    try expectBlocks("```js\na\n", "open 0 <js> [a]\n");
    try expectBlocks("```\n```", "code 0 []\n");
    try expectBlocks("```\n\n\nx\n```", "code 0 [\n\nx]\n");
    try expectBlocks("```code``` in text", "text 0 [```code``` in text]\n");
    try expectBlocks("text\n```\n# not a heading\n- nor a list\n``` no\n```", "text 0 [text]\ncode 0 [# not a heading\n- nor a list\n``` no]\n");
    try expectBlocks("1. a\n   ```sh\n   ls\n   ```\n2. b", "number 0 #1 [a]\ncode 1 <sh> [   ls]\nnumber 0 #2 [b]\n");
    try expectBlocks("- ```sh\n  ls\n  ```\n- b", "bullet 0 []\ncode 1 <sh> [  ls]\nbullet 0 [b]\n");
    try expectBlocks("```\r\na\r\n```\r\n", "code 0 [a]\n");
}

test "blocks: quotes and rules" {
    try expectBlocks("> a\n> b\nlazy\n\nc", "quote 0 [a\n> b\nlazy]\ntext 0 [c]\n");
    try expectBlocks(">\n> a\n>\n> b\n>", "quote 0 [a\n>\n> b]\n");
    try expectBlocks("- a\n\n  > b", "bullet 0 [a]\nquote 1 [b]\n");
    try expectBlocks("---\n***\n_ _ _\n--\n- - -\n**bold**", "rule 0 []\nrule 0 []\nrule 0 []\ntext 0 [--]\nrule 0 []\ntext 0 [**bold**]\n");
    try expectBlocks("text\n---\nmore", "text 0 [text]\nrule 0 []\ntext 0 [more]\n");
}

test "blocks: tables" {
    const table = "| a | b |\n|---|:-:|\n| 1 | 2 |";
    try expectBlocks(table, "table 0 [" ++ table ++ "]\n");
    try expectBlocks("Look:\n" ++ table ++ "\n\nend", "text 0 [Look:]\ntable 0 [" ++ table ++ "]\ntext 0 [end]\n");
    try expectBlocks(table ++ "\nno pipe", "table 0 [" ++ table ++ "]\ntext 0 [no pipe]\n");
    try expectBlocks("a | b\n--- | ---\n1 | 2", "table 0 [a | b\n--- | ---\n1 | 2]\n");
    try expectBlocks("a | b\n---", "text 0 [a | b]\nrule 0 []\n");
    try expectBlocks("| a | b |\n|---|", "text 0 [| a | b |\n|---|]\n");
    try expectBlocks("| a \\| b |\n|---|", "table 0 [| a \\| b |\n|---|]\n");
    try expectBlocks("- item\n| a |\n|---|", "bullet 0 [item]\ntable 0 [| a |\n|---|]\n");
    try expectBlocks("- a | b\n  --|--", "bullet 0 []\ntable 1 [a | b\n  --|--]\n");
}

test "blocks: rows keep their place while text streams, and settled rows never change" {
    const text = "# T\n\nSee:\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- x\n- y\n\n```c\nint a;\n```\nend\n";
    var state: core.blocks.State = .{};
    var shown: std.ArrayList(Row) = .empty;
    defer shown.deinit(testing.allocator);
    for (1..text.len + 1) |len| {
        const settled = state.closed;
        var tail: std.ArrayList(Row) = .empty;
        defer tail.deinit(testing.allocator);
        try core.blocks.parse(testing.allocator, text[0..len], len - 1, &state, &tail);
        try testing.expect(state.closed >= settled);
        try shown.replaceRange(testing.allocator, settled, shown.items.len - settled, tail.items);
        var whole: std.ArrayList(Row) = .empty;
        defer whole.deinit(testing.allocator);
        try parse(text[0..len], &whole);
        try testing.expectEqual(whole.items.len, shown.items.len);
        for (whole.items, shown.items) |a, b| try testing.expect(a.same(b));
    }
}

test "blocks: an item has at most 2^20 rows, and the last one takes the rest" {
    const gpa = testing.allocator;
    const lines = core.limits.blocks_max + 1000;
    var text: std.ArrayList(u8) = .empty;
    defer text.deinit(gpa);
    for (0..lines) |_| try text.appendSlice(gpa, "#\n");
    try text.appendSlice(gpa, "```\nend");
    var rows: std.ArrayList(Row) = .empty;
    defer rows.deinit(gpa);
    try parse(text.items, &rows);
    try testing.expectEqual(core.limits.blocks_max, rows.items.len);
    const last = rows.items[rows.items.len - 1];
    try testing.expectEqual(text.items.len, last.off + last.len);
    // The same in two parts, cut behind the limit.
    const cut = text.items.len - 100;
    var state: core.blocks.State = .{};
    var parts: std.ArrayList(Row) = .empty;
    defer parts.deinit(gpa);
    try core.blocks.parse(gpa, text.items[0..cut], 0, &state, &parts);
    parts.items.len = 0;
    try core.blocks.parse(gpa, text.items, cut, &state, &parts);
    try testing.expectEqual(1, parts.items.len);
    try testing.expect(parts.items[0].same(last));
}

/// Spans as text: `*` bold, `/` italic, `` ` `` code, `-` strike, `@url` link.
fn expectSpans(text: []const u8, want: []const u8) !void {
    var spans: [64]abi.Span = undefined;
    const count = core.spans.inlines(text, 0, @intCast(text.len), true, &spans);
    var have: std.ArrayList(u8) = .empty;
    defer have.deinit(testing.allocator);
    for (spans[0..count]) |span| {
        const style = span.style;
        try have.append(testing.allocator, '{');
        if (style & abi.Style.bold != 0) try have.append(testing.allocator, '*');
        if (style & abi.Style.italic != 0) try have.append(testing.allocator, '/');
        if (style & abi.Style.code != 0) try have.append(testing.allocator, '`');
        if (style & abi.Style.strike != 0) try have.append(testing.allocator, '-');
        if (style & abi.Style.link != 0) try have.print(testing.allocator, "@{s} ", .{text[span.url_off..][0..span.url_len]});
        try have.print(testing.allocator, "{s}}}", .{text[span.off..][0..span.len]});
    }
    try testing.expectEqualStrings(want, have.items);
}

test "spans: emphasis" {
    try expectSpans("a **b** *c* __d__ _e_ ~~f~~", "{a }{*b}{ }{/c}{ }{*d}{ }{/e}{ }{-f}");
    try expectSpans("***both*** **a *b* c** *a **b** c*", "{*/both}{ }{*a }{*/b}{* c}{ }{/a }{*/b}{/ c}");
    try expectSpans("**a *b***", "{*a }{*/b}");
    try expectSpans("2 * 3 * 4 snake_case_name a__init__py", "{2 * 3 * 4 snake_case_name a__init__py}");
    try expectSpans("**open *and ~~shut", "{**open *and ~~shut}");
    try expectSpans("** no ** *no * a*", "{** no ** }{/no * a}");
    try expectSpans("**한국어**입니다", "{*한국어}{입니다}");
    try expectSpans("****", "{****}");
    try expectSpans("**a****b**", "{*a}{*b}");
}

test "spans: code, escapes and line breaks" {
    try expectSpans("`a*b*` ``c`d`` ` e `", "{`a*b*}{ }{`c`d}{ }{`e}");
    try expectSpans("`open **b**", "{`open }{*b}");
    try expectSpans("**a `**` b**", "{*a }{*`**}{* b}");
    try expectSpans("\\*a\\* \\\\ \\q", "{*a}{* }{\\ \\q}");
    try expectSpans("a\n> b\n>\n>   c", "{a\n}{b\n}{\n}{c}");
    try expectSpans("a  \n   b", "{a  \n}{b}");
}

test "spans: a lone backtick further on does not undo the code before it" {
    try expectSpans("*a `b*c` d* e ` f", "{/a }{/`b*c}{/ d}{ e ` f}");
    try expectSpans("*x [`]`](u) y ` z", "{*x }{`@u ]}{ y ` z}");
}

test "spans: links" {
    try expectSpans("[a](b) [c *d*](<e f> \"t\") ![i](j)", "{@b a}{ }{@e f c }{/@e f d}{ }{@j i}");
    try expectSpans("*x [a_b_c](u_v_w) y*", "{/x }{/@u_v_w a_b_c}{/ y}");
    try expectSpans("[`a[0]`](x) [w](https://e.org/F_(b))", "{`@x a[0]}{ }{@https://e.org/F_(b) w}");
    try expectSpans("[a] (b) [a]() [a](b c) [ ] [x]", "{[a] (b) [a]() [a](b c) [ ] [x]}");
    try expectSpans("[*a](b) c*", "{@b *a}{ c*}");
    try expectSpans("*a [*b*](u)", "{*a }{/@u b}");
    try expectSpans("see https://a.b/c_d_(e). (http://x.y/z)", "{see }{@https://a.b/c_d_(e) https://a.b/c_d_(e)}{. (}{@http://x.y/z http://x.y/z}{)}");
    try expectSpans("**https://a.b/c** xhttps://no https://", "{*@https://a.b/c https://a.b/c}{ xhttps://no https://}");
    try expectSpans("<https://a.b> <b>x</b> <script>", "{@https://a.b https://a.b}{ <b>x</b> <script>}");
}

test "spans: a full buffer ends the list, and code loses the indentation of its fence" {
    var two: [2]abi.Span = undefined;
    try testing.expectEqual(2, core.spans.inlines("a *b* c", 0, 7, false, &two));
    try testing.expectEqual(0, core.spans.inlines("a", 0, 1, false, two[0..0]));
    var spans: [8]abi.Span = undefined;
    const text = "   a\n     b\n c";
    const count = core.spans.code(text, 0, text.len, 3, &spans);
    try testing.expectEqual(3, count);
    try testing.expectEqualStrings("a\n", text[spans[0].off..][0..spans[0].len]);
    try testing.expectEqualStrings("  b\n", text[spans[1].off..][0..spans[1].len]);
    try testing.expectEqualStrings("c", text[spans[2].off..][0..spans[2].len]);
    try testing.expectEqual(1, core.spans.code(text, 0, text.len, 0, &spans));
}

test "spans: a line break and a quote marker belong to the text of a person" {
    var spans: [8]abi.Span = undefined;
    const text = "a\n> b";
    try testing.expectEqual(1, core.spans.inlines(text, 0, text.len, false, &spans));
    try testing.expectEqual(text.len, spans[0].len);
}

/// Every span lies in the range, in order, and starts and ends at a character.
pub fn checkSpans(text: []const u8, off: u32, len: u32, spans: []const abi.Span) !void {
    var last = off;
    for (spans) |span| {
        try testing.expect(span.off >= last and span.len > 0);
        last = span.off + span.len;
        try testing.expect(last <= off + len);
        try testing.expect(@as(usize, span.url_off) + span.url_len <= text.len);
        try testing.expect(std.unicode.utf8ValidateSlice(text[span.off..][0..span.len]));
        try testing.expect((span.style & abi.Style.link != 0) == (span.url_len > 0));
    }
}

test "any split of a message gives the rows and spans of the whole" {
    var prng: std.Random.DefaultPrng = .init(21);
    for (0..1_500) |_| try generate.splits(testing.allocator, prng.random(), 400);
}

test "hostile text costs linear time" {
    // Each of these is quadratic in a reader that looks for a partner again and again. At this
    // size a quadratic reader needs minutes, and the test runner would notice.
    const size = 1 << 20;
    const seeds = [_][]const u8{
        "*a ",        "**a ",       "_a ",    "~~a ",     "[",         "[a](",  "`",      "[`a` ",      "`` ` ",
        "<https://a", "https://a ", "\\",     "***a ** ", "[](x",      "(",     "> ",     "*a_",        "[a](b \"",
        "https://a)", "![",         "*_~~`[", "a|",       "|-",        "- ",    "1. ",    "#",          "```",
        "\t",         " ",          "-",      "[*a](b)",  "*[*a*](b)", "``` a", "[a *b ", "<http://a*",
    };
    const gpa = testing.allocator;
    var text: std.ArrayList(u8) = .empty;
    defer text.deinit(gpa);
    const spans = try gpa.alloc(abi.Span, size);
    defer gpa.free(spans);
    for (seeds) |seed| {
        text.clearRetainingCapacity();
        while (text.items.len < size) try text.appendSlice(gpa, seed);
        const count = core.spans.inlines(text.items, 0, @intCast(text.items.len), true, spans);
        try checkSpans(text.items, 0, @intCast(text.items.len), spans[0..count]);
        // One long line in small pieces must not be read again from its start.
        var state: core.blocks.State = .{};
        var rows: std.ArrayList(Row) = .empty;
        defer rows.deinit(gpa);
        var len: usize = 0;
        while (len < text.items.len) {
            const next = @min(text.items.len, len + 16);
            rows.clearRetainingCapacity();
            try core.blocks.parse(gpa, text.items[0..next], len, &state, &rows);
            len = next;
        }
    }
}
