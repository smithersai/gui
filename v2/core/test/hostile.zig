//! Frames that no honest host sends. The core may refuse one or live with it, but it must not
//! crash, leak, or apply half of it.
const std = @import("std");
const core_module = @import("core");
const check = @import("check.zig");
const generate = @import("generate.zig");
const Core = core_module.Core;
const Allocator = std.mem.Allocator;

const samples = [_][]const u8{
    "{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":1}",
    "{\"t\":\"rows\",\"cursor\":#,\"full\":true,\"put\":[[\"run\",\"r_1\",1,{\"at\":1}],[\"space\",\"s_1\",1,{\"at\":2}]]}",
    "{\"t\":\"rows\",\"cursor\":#,\"put\":[[\"run\",\"r_1\",3,{\"at\":7}],[\"view\",\"v_1\",1,{\"a\":[1,{\"b\":null}]}]],\"del\":[[\"space\",\"s_1\"],[\"item\",\"i_1\"]]}",
    "{\"t\":\"rows\",\"cursor\":#,\"put\":[[\"item\",\"i_1\",%,{\"scope\":\"s_1\",\"n\":%,\"kind\":\"say\",\"live\":true,\"len\":%}],[\"item\",\"i_2\",%,{\"scope\":\"s_1\",\"n\":%,\"kind\":\"tool\"}],[\"item\",\"i_3\",%,{\"scope\":\"s_1\",\"n\":%,\"kind\":\"say\"}]]}",
    "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_4\",%,{\"n\":%,\"kind\":\"say\"},\"# T\\n\\n- a\\n- b\\n\\n```c\\nx\\n```\"],[\"i_1\",%,{\"n\":%,\"kind\":\"you\",\"len\":%},\"note\"]],\"more\":true}",
    "{\"t\":\"text\",\"item\":\"i_1\",\"at\":%,\"s\":\"| a | b |\\n|---|---|\\n| 1 | 2 |\\n\\nmore\"}",
    "{\"t\":\"text\",\"item\":\"i_3\",\"at\":0,\"s\":\"1. x\\n   - y\\n\\u00e9 \\ud83c\\udf89 `z`\\n\"}",
    "{\"t\":\"text\",\"item\":\"i_4\",\"at\":%,\"s\":\"\u{e9}\u{1F389}\"}",
    "{\"t\":\"done\",\"id\":\"@%\",\"ok\":true}",
    "{\"t\":\"done\",\"id\":\"@%\",\"ok\":false,\"code\":\"stale\",\"text\":\"No.\"}",
    "{\"t\":\"rows\",\"cursor\":#,\"put\":[[\"item\",\"i_%\",1,{\"scope\":\"s_1\",\"n\":%,\"kind\":\"you\",\"len\":2,\"cid\":\"@%\"}]]}",
    "{\"t\":\"pong\",\"n\":7}",
};

/// Bytes that change the meaning of a frame when they land in the wrong place.
const spice = "{}[]\",:\\0123456789-.eEtfnu \n\x00\x7f\x80\xc3\xf0\xff";

/// `#` is the next cursor, `%` a small number and `@` the prefix of this client's ids.
fn fill(gpa: Allocator, random: std.Random, core: *Core, sample: []const u8, out: *std.ArrayList(u8)) !void {
    for (sample) |c| switch (c) {
        '#' => try out.print(gpa, "{d}", .{core.link.cursor +| 1}),
        '%' => try out.print(gpa, "{d}", .{random.uintLessThan(u8, 12)}),
        '@' => try out.appendSlice(gpa, &core.ops.prefix),
        else => try out.append(gpa, c),
    };
}

fn mutate(gpa: Allocator, random: std.Random, frame: *std.ArrayList(u8)) !void {
    for (0..1 + random.uintLessThan(usize, 3)) |_| {
        const len = frame.items.len;
        if (len < 4) return;
        const at = random.uintLessThan(usize, len);
        const count = @min(len - at, 1 + random.uintLessThan(usize, 12));
        switch (random.uintLessThan(u8, 7)) {
            0 => frame.items[at] = spice[random.uintLessThan(usize, spice.len)],
            1 => frame.items[at] ^= @as(u8, 1) << random.int(u3),
            2 => frame.items.len = at,
            3 => try frame.replaceRange(gpa, at, count, ""),
            4 => try frame.insert(gpa, at, spice[random.uintLessThan(usize, spice.len)]),
            5 => {
                var copy: [12]u8 = undefined;
                @memcpy(copy[0..count], frame.items[at..][0..count]);
                try frame.insertSlice(gpa, random.uintAtMost(usize, len), copy[0..count]);
            },
            else => {
                const digits = [_][]const u8{ "18446744073709551615", "9223372036854775807", "4294967296", "-1", "1e9", "null", "[]" };
                const from = std.mem.findAnyPos(u8, frame.items, at, "0123456789") orelse continue;
                try frame.replaceRange(gpa, from, 1, digits[random.uintLessThan(usize, digits.len)]);
            },
        }
    }
}

pub fn run(gpa: Allocator, seed: u64, frames: usize) !void {
    var prng: std.Random.DefaultPrng = .init(seed);
    const random = prng.random();
    const core = try Core.create(gpa, random.array(u8, 16));
    defer core.destroy();
    var frame: std.ArrayList(u8) = .empty;
    defer frame.deinit(gpa);
    _ = try core.openTimeline("s_1");
    for (0..frames) |step| {
        if (core.link.state == .closed) {
            try core.opened("t");
            while (try core.nextOut()) |_| {}
        }
        frame.clearRetainingCapacity();
        // Valid frames keep the state rich enough for the others to do damage.
        const pick = if (core.link.state == .opening) 0 else if (!core.link.snapshot) 1 else random.uintLessThan(usize, samples.len);
        try fill(gpa, random, core, samples[pick], &frame);
        const kind = random.uintLessThan(u8, 10);
        if (kind == 0) {
            try frame.resize(gpa, random.uintLessThan(usize, 60));
            random.bytes(frame.items);
        } else if (kind < 7) try mutate(gpa, random, &frame);

        const before = check.digest(core);
        if (core.ingest(frame.items)) |_| {} else |_| {
            if (before != check.digest(core)) {
                std.debug.print("half applied: {f}\n", .{std.zig.fmtString(frame.items)});
                return error.HalfApplied;
            }
        }
        check.invariants(gpa, core) catch |err| {
            std.debug.print("after: {f}\n", .{std.zig.fmtString(frame.items)});
            return err;
        };
        if (random.boolean()) while (try core.nextOut()) |out| {
            if (!core_module.json.isObject(out)) return error.BadOut;
        };
        if (step % 16 == 0) {
            const timeline = core.openTimeline("s_1") catch unreachable;
            _ = core.say(timeline, "hello", "") catch {};
            _ = core.moreTimeline(timeline);
        }
        if (random.uintLessThan(u8, 60) == 0) core.closed(step, random.int(u32));
    }
}

/// Random text through the whole path: frame, item, rows and spans.
pub fn texts(gpa: Allocator, random: std.Random) !void {
    var text: std.ArrayList(u8) = .empty;
    defer text.deinit(gpa);
    try generate.text(gpa, random, 300, &text);
    for (0..random.uintLessThan(usize, 4)) |_| {
        if (text.items.len > 0) text.items[random.uintLessThan(usize, text.items.len)] = random.int(u7);
    }
    var spans: [64]core_module.abi.Span = undefined;
    const count = core_module.spans.inlines(text.items, 0, @intCast(text.items.len), random.boolean(), spans[0..random.uintAtMost(usize, spans.len)]);
    var last: u32 = 0;
    for (spans[0..count]) |span| {
        if (span.off < last or span.len == 0 or span.off + span.len > text.items.len) return error.SpanOutside;
        last = span.off + span.len;
    }
}
