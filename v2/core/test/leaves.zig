//! JSON, the height sums, the id index and the reconnect delay.
const std = @import("std");
const core = @import("core");
const json = core.json;
const Fenwick = core.fenwick.Fenwick;
const testing = std.testing;

fn valid(text: []const u8) bool {
    var scan: json.Scanner = .{ .text = text };
    _ = scan.value() catch return false;
    while (scan.at < text.len) : (scan.at += 1) if (!std.ascii.isWhitespace(text[scan.at])) return false;
    return true;
}

test "json: accepts and refuses what the standard parser does" {
    const cases = [_][]const u8{
        "{}",             "[]",               "[1,2]",       "{\"a\":1}",       "{\"a\":{\"b\":[null,true,false]}}",
        "-0.5e+3",        "0",                "01",          "1.",              ".5",
        "+1",             "1e",               "[1,]",        "{\"a\":1,}",      "{,}",
        "{\"a\"}",        "{\"a\":}",         "{a:1}",       "[1 2]",           "[",
        "]",              "{",                "\"\\u12\"",   "\"\\u12ab\"",     "\"\\x\"",
        "\"a\nb\"",       "\"unfinished",     "nul",         "nulll",           "tru",
        " [ 1 , 2 ] ",    "{ \"a\" : 1 } ",   "[[[[]]]]",    "[{}]",            "[}",
        "{]",             "[1}",              "{\"a\":1]",   "\"\\",            "\"\\u",
        "-",              "--1",              "1.5.5",       "\"\\\"\\\\\\/\"", "",
    };
    for (cases) |case| {
        const wanted = try std.json.validate(testing.allocator, case);
        testing.expectEqual(wanted, valid(case)) catch |err| {
            std.debug.print("case: {s}\n", .{case});
            return err;
        };
    }
}

test "json: random text gets the verdict of the standard parser" {
    var prng: std.Random.DefaultPrng = .init(7);
    const random = prng.random();
    const alphabet = "{}[]\",:\\u01-.eE+ tfn" ++ "truefalsenull";
    var buffer: [24]u8 = undefined;
    for (0..60_000) |_| {
        const text = buffer[0..random.uintAtMost(usize, buffer.len)];
        for (text) |*c| c.* = alphabet[random.uintLessThan(usize, alphabet.len)];
        const wanted = try std.json.validate(testing.allocator, text);
        testing.expectEqual(wanted, valid(text)) catch |err| {
            std.debug.print("case: {s}\n", .{text});
            return err;
        };
    }
}

test "json: depth is limited and does not use the stack" {
    const deep: [100_000]u8 = @splat('[');
    var scan: json.Scanner = .{ .text = &deep };
    try testing.expectError(error.Limit, scan.value());
    const opening: [65]u8 = @splat('[');
    const closing: [65]u8 = @splat(']');
    try testing.expect(valid(&(opening[0..64].* ++ closing[0..64].*)));
    try testing.expect(!valid(&(opening ++ closing)));
}

test "json: strings survive a round trip, and half surrogates become U+FFFD" {
    const texts = [_][]const u8{ "", "plain", "quote \" slash \\ line\n tab\t \x01\x1f", "naïve 日本語 🎉", "a long run of plain text that covers more than one word of the scanner\"" };
    for (texts) |text| {
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(testing.allocator);
        try json.quote(testing.allocator, &out, text);
        try testing.expect(try std.json.validate(testing.allocator, out.items));
        var buffer: [512]u8 = undefined;
        const len = json.decode(out.items[1 .. out.items.len - 1], &buffer);
        try testing.expectEqualStrings(text, buffer[0..len]);
    }
    const escapes = [_][2][]const u8{
        .{ "\\u0041\\u00e9\\u65e5", "Aé日" },
        .{ "\\ud83c\\udf89", "🎉" },
        .{ "\\ud83c!", "\u{FFFD}!" },
        .{ "\\udf89\\ud83c", "\u{FFFD}\u{FFFD}" },
        .{ "\\ud83c\\u0041", "\u{FFFD}A" },
        .{ "\\/\\b\\f\\n\\r\\t", "/\x08\x0c\n\r\t" },
    };
    for (escapes) |case| {
        var buffer: [64]u8 = undefined;
        try testing.expectEqualStrings(case[1], buffer[0..json.decode(case[0], &buffer)]);
    }
}

test "json: numbers" {
    const number = struct {
        fn of(raw: []const u8) json.Value {
            return .{ .kind = .number, .raw = raw };
        }
    }.of;
    try testing.expectEqual(18446744073709551615, number("18446744073709551615").unsigned());
    for ([_][]const u8{ "18446744073709551616", "-1", "1.0", "1e3" }) |raw| {
        try testing.expectError(error.Frame, number(raw).unsigned());
    }
    try testing.expectEqual(1700000000123, number("1700000000123.75").time());
    try testing.expectEqual(-5, number("-5").time());
    try testing.expectEqual(std.math.maxInt(i64), number("99999999999999999999999").time());
    try testing.expectEqual(0, (json.Value{ .kind = .string, .raw = "12" }).time());
}

test "fenwick: equals a naive prefix sum under random change" {
    var prng: std.Random.DefaultPrng = .init(11);
    const random = prng.random();
    var tree: Fenwick = .{};
    defer tree.deinit(testing.allocator);
    var naive: std.ArrayList(u64) = .empty;
    defer naive.deinit(testing.allocator);
    for (0..4_000) |_| {
        switch (random.uintLessThan(u8, 8)) {
            0...3 => {
                const value = random.uintAtMost(u64, 100);
                try tree.reserve(testing.allocator, 1);
                tree.append(value);
                try naive.append(testing.allocator, value);
            },
            4...5 => if (naive.items.len > 0) {
                const at = random.uintLessThan(usize, naive.items.len);
                const value = random.uintAtMost(u64, 100);
                tree.add(at, value -% naive.items[at]);
                naive.items[at] = value;
            },
            6 => {
                const len = naive.items.len - random.uintAtMost(usize, @min(naive.items.len, 5));
                tree.truncate(len);
                naive.items.len = len;
            },
            else => try compare(&tree, naive.items, random),
        }
    }
    try compare(&tree, naive.items, random);
}

fn compare(tree: *const Fenwick, naive: []const u64, random: std.Random) !void {
    var sum: u64 = 0;
    for (naive, 0..) |value, at| {
        try testing.expectEqual(sum, tree.prefix(at));
        sum += value;
    }
    try testing.expectEqual(sum, tree.prefix(naive.len));
    const target = random.uintAtMost(u64, sum + 10);
    var fits: usize = 0;
    var left = target;
    for (naive) |value| {
        if (value > left) break;
        left -= value;
        fits += 1;
    }
    try testing.expectEqual(fits, tree.find(target));
}

test "fenwick: heights are exact at both ends of the range" {
    const quantize = core.fenwick.quantize;
    try testing.expectEqual(0, quantize(0));
    try testing.expectEqual(22.5, quantize(22.5));
    try testing.expectEqual(core.limits.height_max, quantize(core.limits.height_max));
    var prng: std.Random.DefaultPrng = .init(3);
    for (0..20_000) |_| {
        const height = prng.random().float(f64) * core.limits.height_max;
        const value = quantize(height); // Asserts that the units are whole.
        try testing.expect(@abs(value - height) <= 1);
        try testing.expectEqual(value, quantize(value));
    }
}

test "index: equals a map under random puts and removals, without growing" {
    const Ids = struct {
        ids: []const [4]u8,
        pub fn idAt(self: @This(), value: u32) []const u8 {
            return &self.ids[value];
        }
    };
    var ids: [300][4]u8 = undefined;
    for (&ids, 0..) |*id, at| _ = std.fmt.bufPrint(id, "{d:0>4}", .{at}) catch unreachable;
    var held: [300]bool = @splat(false);
    var index: core.index.Index = .{};
    defer index.deinit(testing.allocator);
    var prng: std.Random.DefaultPrng = .init(5);
    var count: u32 = 0;
    for (0..60_000) |step| {
        const at = prng.random().uintLessThan(u32, ids.len);
        const hash = at % 37; // Long runs of equal and neighbouring hashes.
        if (held[at]) index.remove(hash, at) else {
            try index.reserve(testing.allocator, 1);
            index.put(hash, at);
        }
        held[at] = !held[at];
        count = if (held[at]) count + 1 else count - 1;
        try testing.expectEqual(count, index.count);
        if (step % 100 != 0) continue;
        for (held, 0..) |is_held, value| {
            const found = index.find(@intCast(value % 37), &ids[value], Ids{ .ids = &ids });
            try testing.expectEqual(if (is_held) @as(?u32, @intCast(value)) else null, found);
        }
    }
    try testing.expect(index.entries.len <= 1024);
}

test "link: the delay lies between half of the ceiling and the ceiling" {
    const delay = core.link.delay;
    try testing.expectEqual(125, delay(0, 0));
    try testing.expectEqual(250, delay(0, std.math.maxInt(u32)));
    try testing.expectEqual(250, delay(1, 0));
    try testing.expectEqual(16_000, delay(6, std.math.maxInt(u32)));
    try testing.expectEqual(15_000, delay(7, 0));
    try testing.expectEqual(30_000, delay(7, std.math.maxInt(u32)));
    try testing.expectEqual(30_000, delay(std.math.maxInt(u32), std.math.maxInt(u32)));
}
