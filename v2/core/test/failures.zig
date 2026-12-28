//! Memory that runs out at every single allocation, in every kind of call.
const std = @import("std");
const core_module = @import("core");
const check = @import("check.zig");
const rig_file = @import("rig.zig");
const Core = core_module.Core;
const testing = std.testing;
const prefix = rig_file.id_prefix;

/// Feeds a frame. When memory runs out the core must be as it was, and the same frame must work
/// afterwards. The error then goes on to the test driver.
fn feed(core: *Core, frame: []const u8) !void {
    const before = check.digest(core);
    core.ingest(frame) catch |err| {
        try testing.expectEqual(before, check.digest(core));
        try check.invariants(std.heap.smp_allocator, core);
        return err;
    };
    try check.invariants(std.heap.smp_allocator, core);
}

fn drain(core: *Core) !void {
    while (try core.nextOut()) |_| {}
}

const session = [_][]const u8{
    "{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":1}",
    "{\"t\":\"rows\",\"cursor\":1,\"full\":true,\"put\":[[\"run\",\"r_1\",1,{\"at\":1}],[\"space\",\"\\u0073_1\",1,{\"at\":2}]]}",
    "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_2\",1,{\"n\":2,\"kind\":\"say\"},\"# T\\n\\n- a\\n- b\\n\\n```c\\nx\\n```\\n\"],[\"i_1\",1,{\"n\":1,\"kind\":\"note\",\"len\":9},\"note\"]],\"more\":true}",
    "{\"t\":\"rows\",\"cursor\":2,\"put\":[[\"run\",\"r_1\",2,{\"at\":9}],[\"view\",\"v\",1,{}],[\"item\",\"i_5\",1,{\"scope\":\"s_1\",\"n\":5,\"kind\":\"you\",\"len\":2,\"cid\":\"" ++ prefix ++ "1\"}],[\"item\",\"i_6\",1,{\"scope\":\"s_1\",\"n\":6,\"kind\":\"say\",\"live\":true}]],\"del\":[[\"space\",\"s_1\"],[\"item\",\"i_1\"]]}",
    "{\"t\":\"text\",\"item\":\"i_5\",\"at\":0,\"s\":\"hi!\"}",
    "{\"t\":\"text\",\"item\":\"i_6\",\"at\":0,\"s\":\"Look:\\n| a | b |\\n|---|---|\\n| 1 | 2 |\\n\\nmore\"}",
    "{\"t\":\"text\",\"item\":\"i_6\",\"at\":999,\"s\":\"gap\"}",
    "{\"t\":\"text\",\"item\":\"i_6\",\"at\":3,\"s\":\"k:\\n| a | b |\\n|---|---|\\n| 1 | 2 |\\n\\nmore and more\\n\\n1. x\"}",
    "{\"t\":\"done\",\"id\":\"" ++ prefix ++ "1\",\"ok\":true}",
    "{\"t\":\"done\",\"id\":\"" ++ prefix ++ "2\",\"ok\":false}",
};

fn runSession(gpa: std.mem.Allocator) !void {
    const core = try Core.create(gpa, rig_file.client);
    defer core.destroy();
    try core.opened("token");
    try drain(core);
    const timeline = try core.openTimeline("s_1");
    for (session, 0..) |frame, at| {
        if (at == 3) {
            _ = try core.say(timeline, "hi", "mac");
            _ = try core.op("x", "{\"a\":1}");
            _ = try core.say(timeline, "fails\n", "");
        }
        try feed(core, frame);
        try drain(core);
    }
    _ = core.moreTimeline(timeline);
    try drain(core);
    core.closed(5, 5);
    try core.opened("token");
    try drain(core);
    try feed(core, "{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":9}");
    try drain(core);
    try feed(core, "{\"t\":\"rows\",\"cursor\":9,\"full\":true,\"put\":[[\"ask\",\"a\",1,{}]]}");
    try feed(core, "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_6\",3,{\"n\":6,\"kind\":\"say\"},\"other\\n\\ntext\"]],\"more\":false}");
    core.closeTimeline(timeline);
    _ = try core.openTimeline("s_1");
    try drain(core);
}

test "every allocation of a session can fail without a leak or half a frame" {
    try testing.checkAllAllocationFailures(testing.allocator, runSession, .{});
}

test "a call that ran out of memory works when it is made again" {
    // Each round fails one allocation. The call that met it is made again with memory, and the
    // session goes on in the core that had the failure.
    var fail_at: usize = 0;
    while (true) : (fail_at += 1) {
        var failing: testing.FailingAllocator = .init(testing.allocator, .{ .fail_index = fail_at });
        const core = Core.create(failing.allocator(), rig_file.client) catch continue;
        defer core.destroy();
        core.opened("token") catch try core.opened(heal(&failing, "token"));
        drain(core) catch try drain(heal(&failing, core));
        const timeline = core.openTimeline("s_1") catch try core.openTimeline(heal(&failing, "s_1"));
        for (session, 0..) |frame, at| {
            if (at == 3) {
                _ = core.say(timeline, "hi", "mac") catch try core.say(timeline, heal(&failing, "hi"), "mac");
                _ = core.op("x", "{\"a\":1}") catch try core.op(heal(&failing, "x"), "{\"a\":1}");
                _ = core.say(timeline, "fails\n", "") catch try core.say(timeline, heal(&failing, "fails\n"), "");
            }
            feed(core, frame) catch |err| switch (err) {
                error.OutOfMemory => try feed(heal(&failing, core), frame),
                else => return err,
            };
            drain(core) catch try drain(heal(&failing, core));
        }
        const rows = core.timelineAt(timeline).?.rows.items;
        try testing.expect(rows.len >= 10);
        if (!failing.has_induced_failure) break;
    }
    try testing.expect(fail_at > 40);
}

/// Lets every later allocation succeed. Returns `value`, so that it fits into a retry.
fn heal(failing: *testing.FailingAllocator, value: anytype) @TypeOf(value) {
    failing.fail_index = std.math.maxInt(usize);
    return value;
}
