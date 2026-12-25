const std = @import("std");
const st = @import("sync_term");
const vt = st.vt;
const sync = st.sync;
const testing = std.testing;
const a = testing.allocator;

fn expectRows(term: *const vt.Terminal, rows: []const []const u8) !void {
    var buf: [vt.max_cols * 4]u8 = undefined;
    for (rows, 0..) |want, r| try testing.expectEqualStrings(want, vt.rowText(term.screen.cells[r][0..term.screen.cols], &buf));
}

test "decoder: wrapping, scrolling into history, erasing" {
    var h = vt.History{ .allocator = a };
    defer h.deinit();
    var t = vt.Terminal.init(5, 3, &h);
    t.feed("abcdefg\r\n1\r\n2\r\n3");
    try expectRows(&t, &.{ "1", "2", "3" });
    try testing.expectEqual(2, h.total());
    try testing.expectEqualStrings("abcde", h.lines.items[0]);
    t.feed("\x1b[1;1H\x1b[J");
    try expectRows(&t, &.{ "", "", "" });
}

test "decoder: a glyph split across reads survives" {
    var t = vt.Terminal.init(10, 2, null);
    for ("é→漢") |b| t.feed(&.{b});
    try expectRows(&t, &.{"é→漢"});
    try testing.expectEqual(4, t.screen.col);
}

test "decoder: margins, insert/delete, alternate screen, colour" {
    var t = vt.Terminal.init(10, 4, null);
    t.feed("a\r\nb\r\nc\r\nd\x1b[2;3r\x1b[3;1H\n");
    try expectRows(&t, &.{ "a", "c", "", "d" });
    t.feed("\x1b[r\x1b[1;1H\x1b[L");
    try expectRows(&t, &.{ "", "a", "c", "" });
    t.feed("\x1b[?1049h\x1b[Hfull\x1b[?1049l");
    try expectRows(&t, &.{ "", "a", "c", "" });
    t.feed("\x1b[H\x1b[1;38;5;200mX\x1b[0m");
    try testing.expectEqual(vt.Attr.bold | 0x0100_00C8, t.screen.cells[0][0].fg);
}

fn randomScreen(r: std.Random) vt.Screen {
    var s = vt.Screen{ .cols = if (r.boolean()) 80 else 40, .rows = 24, .row = r.uintLessThan(u8, 24), .col = r.uintLessThan(u8, 40) };
    for (0..r.uintLessThan(usize, 40)) |_| {
        const row = r.uintLessThan(usize, 24);
        const col = r.uintLessThan(usize, s.cols);
        const cell = vt.Cell{ .cp = ([_]u32{ 'a', ' ', 0x6F22, 0x1F680, 0 })[r.uintLessThan(usize, 5)], .fg = r.int(u32) & 0x0100_0007, .bg = r.int(u32) & 0x0200_00FF };
        for (s.cells[row][col..@min(s.cols, col + r.uintLessThan(usize, 40))]) |*c| c.* = cell;
    }
    return s;
}

test "frames turn any screen into any other; damaged frames are refused" {
    var prng = std.Random.DefaultPrng.init(4236);
    const r = prng.random();
    for (0..400) |_| {
        const from = randomScreen(r);
        const to = randomScreen(r);
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(a);
        const h = sync.FrameHeader{ .num = 9, .base = 4, .input_ack = 7, .echo_ack = 5, .ts_echo = 1, .history_total = 2 };
        try sync.encodeFrame(a, &out, h, &from, &to);
        try testing.expectEqual(h, try sync.decodeHeader(out.items));
        var got = from;
        try sync.applyFrame(out.items, &got);
        try testing.expect(got.eql(&to));
        // Every truncation is an error, and noise never crashes.
        got = from;
        try testing.expectError(sync.Error.Malformed, sync.applyFrame(out.items[0..r.uintLessThan(usize, out.items.len)], &got));
        out.items[r.uintLessThan(usize, out.items.len)] ^= 1 + r.uintLessThan(u8, 255);
        sync.applyFrame(out.items, &got) catch {};
    }
}

test "an unchanged screen costs only a header" {
    const s = vt.Screen{};
    var out: std.ArrayList(u8) = .empty;
    defer out.deinit(a);
    try sync.encodeFrame(a, &out, .{ .num = 1, .base = 0, .input_ack = 0, .echo_ack = 0, .ts_echo = 0, .history_total = 0 }, &s, &s);
    try testing.expect(out.items.len < 48);
}

test "history chunks round-trip and stay inside the budget" {
    var h = vt.History{ .allocator = a };
    defer h.deinit();
    var t = vt.Terminal.init(40, 2, &h);
    for (0..200) |i| {
        var b: [32]u8 = undefined;
        t.feed(try std.fmt.bufPrint(&b, "line {d}\r\n", .{i}));
    }
    var next: u32 = 0;
    var seen: u32 = 0;
    while (next < h.total()) {
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(a);
        next = try sync.encodeHistory(a, &out, &h, next, 300);
        try testing.expect(out.items.len <= 300);
        var c = try sync.decodeHistory(out.items);
        try testing.expectEqual(seen, c.from);
        while (try c.next()) |line| : (seen += 1) try testing.expectEqualStrings(h.lines.items[seen], line);
    }
    try testing.expectEqual(h.total(), seen);
}

test "predictor: shows guesses only after proof, never for silent prompts" {
    var s = vt.Screen{};
    var p = st.Predictor{};
    p.onInput("a", 1, &s);
    try testing.expectEqual(' ', p.visible(&s, 0, 0)); // unproven
    s.cells[0][0].cp = 'a';
    s.col = 1;
    p.onScreen(&s, 1, 1);
    p.onInput("b", 2, &s);
    p.onInput("c", 3, &s);
    try testing.expectEqual('b', p.visible(&s, 0, 1));
    try testing.expectEqual('c', p.visible(&s, 0, 2));
    // Enter leads to a password prompt, which swallows the next keys.
    p.onInput("\r", 4, &s);
    try testing.expectEqual(' ', p.visible(&s, 0, 1));
    s.row = 1;
    s.col = 0;
    p.onScreen(&s, 4, 4);
    for ("s3 cret", 5..) |c, end| {
        p.onInput(&.{c}, end, &s);
        for (0..80) |col| try testing.expectEqual(s.cells[1][col].cp, p.visible(&s, 1, col));
        if (end % 2 == 0) p.onScreen(&s, end - 1, end);
    }
    try testing.expectEqual(0, p.shown_wrong);
}

test "end to end: resize and roaming keep one shell and one screen" {
    const shell = [_:null]?[*:0]const u8{ "/bin/bash", "--norc", "--noprofile", "-i" };
    inline for (.{ st.client.Lane.sync_ws, st.client.Lane.sync_udp }) |lane| {
        const srv = try st.server.Server.start(std.heap.c_allocator, .sync, lane.carrier(), 7, &shell, "/tmp", 80, 24);
        defer srv.stop();
        const net = try st.link.Link.start(std.heap.c_allocator, .{ .name = "t", .delay_ms = 5, .loss = 0.05 }, lane == .sync_udp, srv.port, 3);
        defer net.stop();
        const c = try a.create(st.client.Client);
        defer a.destroy(c);
        try c.init(std.heap.c_allocator, lane, net.port, 7, 80, 24);
        defer c.deinit();
        try waitFor(c, "$");
        c.cols = 60;
        c.rows = 10;
        c.need_ack = true;
        net.down.store(true, .release);
        for (0..200) |_| try step(c);
        net.down.store(false, .release);
        while (!c.online()) try step(c);
        c.need_ack = true;
        for (0..300) |_| try step(c);
        for ("stty size\r") |b| try testing.expect(try c.typeBytes(&.{b}));
        try waitFor(c, "10 60");
        try testing.expectEqual(60, c.term.screen.cols);
        try testing.expectEqual(1, srv.shells);
        // A bad clock echo pins this at 5000 and breaks offline detection.
        try testing.expect(c.srtt < 500);
    }
}

fn step(c: *st.client.Client) !void {
    try c.pump();
    std.Thread.sleep(std.time.ns_per_ms);
}
fn waitFor(c: *st.client.Client, text: []const u8) !void {
    for (0..10_000) |_| {
        try step(c);
        if (c.term.screen.contains(text)) return;
    }
    return error.TestTimedOut;
}
