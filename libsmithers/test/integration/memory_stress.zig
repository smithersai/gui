const std = @import("std");
const lib = @import("libsmithers");
const h = @import("helpers.zig");

const App = lib.App;
const Palette = lib.commands.palette.Palette;
const Session = lib.session;

fn runLoop(allocator: std.mem.Allocator, workspace_path: []const u8, passes: usize) !void {
    var app = try App.create(allocator, .{});
    defer app.destroy();
    _ = try app.openWorkspace(workspace_path);

    for (0..passes) |_| {
        const session = try Session.create(app, .{ .kind = .chat });
        var palette = try Palette.create(app);

        palette.setMode(.commands);
        palette.setQuery("terminal");
        const items = palette.itemsJson();
        h.ffi.stringFree(items);

        session.sendText("hello integration");
        const stream = session.events();
        const ev = stream.next();
        h.ffi.stringFree(ev.payload);
        try std.testing.expectEqual(h.structs.EventTag.json, ev.tag);
        stream.destroy();

        palette.destroy();
        session.destroy();
    }

    try std.testing.expectEqual(@as(usize, 0), app.sessions.items.len);
}

test "10k session palette text loop returns to steady memory" {
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    try tmp.dir.makeDir("workspace");
    const workspace_path = try h.tempPath(&tmp, "workspace");
    defer std.testing.allocator.free(workspace_path);

    // One pass with allocation traces, so a leak report names the allocation.
    try runLoop(std.testing.allocator, workspace_path, 1);

    // Recording a stack trace for every allocation and free took most of this
    // test's time. Leak, double free and size checks do not need the traces.
    var debug_allocator: std.heap.DebugAllocator(.{ .stack_trace_frames = 0 }) = .init;
    {
        errdefer _ = debug_allocator.deinit();
        try runLoop(debug_allocator.allocator(), workspace_path, 10_000);
    }
    try std.testing.expectEqual(std.heap.Check.ok, debug_allocator.deinit());
}
