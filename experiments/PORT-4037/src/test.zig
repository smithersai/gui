//! Small hand-written histories for cases a random trace rarely hits.
const std = @import("std");
const hist = @import("history.zig");
const c = @cImport(@cInclude("sqlite3.h"));
const t = std.testing;

const Fixture = struct {
    tmp: std.testing.TmpDir,
    path: [:0]u8,
    w: hist.Db, // writable handle
    r: hist.Db,

    fn init() !Fixture {
        var tmp = t.tmpDir(.{});
        try tmp.dir.writeFile(.{ .sub_path = "s.db", .data = "" });
        const real = try tmp.dir.realpathAlloc(t.allocator, "s.db");
        defer t.allocator.free(real);
        const path = try t.allocator.dupeZ(u8, real);
        var h: ?*c.sqlite3 = null;
        if (c.sqlite3_open(path.ptr, &h) != c.SQLITE_OK) return error.OpenFailed;
        const w = hist.Db{ .h = @ptrCast(h.?) };
        try w.exec("CREATE TABLE _smithers_frames(run_id TEXT, frame_no INTEGER, created_at_ms INTEGER, xml_json TEXT, xml_hash TEXT, encoding TEXT, task_index_json TEXT, PRIMARY KEY(run_id,frame_no));" ++
            "CREATE TABLE _smithers_attempts(run_id TEXT, node_id TEXT, iteration INTEGER, attempt INTEGER, state TEXT, started_at_ms INTEGER, finished_at_ms INTEGER);");
        return .{ .tmp = tmp, .path = path, .w = w, .r = try hist.Db.open(path) };
    }
    fn deinit(self: *Fixture) void {
        self.r.close();
        self.w.close();
        t.allocator.free(self.path);
        self.tmp.cleanup();
    }
    fn frame(self: *Fixture, no: i64, enc: []const u8, body: []const u8) !void {
        const sql = try std.fmt.allocPrintSentinel(t.allocator, "INSERT OR REPLACE INTO _smithers_frames VALUES('r',{},{},'{s}','h{x}','{s}','[]')", .{ no, 1000 + no * 10, body, std.hash.Wyhash.hash(0, body), enc }, 0);
        defer t.allocator.free(sql);
        try self.w.exec(sql);
    }
    fn delta(self: *Fixture, no: i64, ops: []const u8) !void {
        const body = try std.fmt.allocPrint(t.allocator, "{{\"version\":1,\"ops\":[{s}]}}", .{ops});
        defer t.allocator.free(body);
        try self.frame(no, "delta", body);
    }
};

fn expectAsk(h: *hist.History, q: []const u8, want: []const u8) !void {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var out: std.Io.Writer.Allocating = .init(a);
    for (try h.ask(a, try hist.parseTerms(a, q))) |x| {
        try out.writer.print("{s}:", .{x.key});
        for (x.ranges) |r| try out.writer.print("{}-{} ", .{ h.frames.items[r.from].no, h.frames.items[r.to - 1].no });
    }
    try t.expectEqualStrings(want, out.written());
}
fn el(comptime tag: []const u8, comptime props: []const u8, comptime kids: []const u8) []const u8 {
    return "{\"kind\":\"element\",\"tag\":\"smithers:" ++ tag ++ "\",\"props\":{" ++ props ++ "},\"children\":[" ++ kids ++ "]}";
}
const a_task = el("task", "\"id\":\"a\",\"m\":\"x\"", "");
const b_task = el("task", "\"id\":\"b\"", "");
const key0 = el("parallel", "", a_task ++ "," ++ b_task);

test "removing a prop ends its history" {
    var f = try Fixture.init();
    defer f.deinit();
    try f.frame(0, "keyframe", key0);
    try f.delta(1, "{\"op\":\"remove\",\"path\":[\"children\",0,\"props\",\"m\"]}");
    try f.delta(2, "{\"op\":\"set\",\"path\":[\"children\",0,\"props\",\"m\"],\"value\":\"x\"}");
    var h = try hist.History.init(t.allocator, f.r, "r");
    defer h.deinit();
    _ = try h.catchUp(100);
    try expectAsk(&h, "m=x", "a:0-0 2-2 ");
}

test "siblings that move keep one line of history" {
    var f = try Fixture.init();
    defer f.deinit();
    try f.frame(0, "keyframe", key0);
    try f.delta(1, "{\"op\":\"remove\",\"path\":[\"children\",0]},{\"op\":\"insert\",\"path\":[\"children\",1],\"value\":" ++ a_task ++ "}");
    try f.frame(2, "keyframe", key0);
    var h = try hist.History.init(t.allocator, f.r, "r");
    defer h.deinit();
    _ = try h.catchUp(100);
    try expectAsk(&h, "m=x", "a:0-2 ");
    try expectAsk(&h, "tag~task", "a:0-2 b:0-2 ");
    var out: std.Io.Writer.Allocating = .init(t.allocator);
    defer out.deinit();
    try h.snapshot(&out.writer, 1);
    const b = std.mem.indexOf(u8, out.written(), "\"name\":\"b\"").?;
    try t.expect(b < std.mem.indexOf(u8, out.written(), "\"name\":\"a\"").?);
}

test "terms must hold for the same element at the same time" {
    var f = try Fixture.init();
    defer f.deinit();
    try f.frame(0, "keyframe", key0);
    try f.delta(1, "{\"op\":\"set\",\"path\":[\"children\",0,\"props\",\"m\"],\"value\":\"y\"}");
    try f.delta(2, "");
    try f.w.exec("INSERT INTO _smithers_attempts VALUES('r','a',0,1,'failed',1000,1010),('r','b',0,1,'finished',1000,1005)");
    var h = try hist.History.init(t.allocator, f.r, "r");
    defer h.deinit();
    _ = try h.catchUp(100);
    try expectAsk(&h, "state=running", "a:0-0 b:0-0 ");
    try expectAsk(&h, "state=failed m=x", ""); // each was true, never together
    try expectAsk(&h, "state=failed m=y", "a:1-2 ");
}

test "unreadable frames are refused, not guessed, until the next keyframe" {
    var f = try Fixture.init();
    defer f.deinit();
    try f.frame(0, "keyframe", key0);
    try f.frame(1, "delta", "{\"version\":1,\"ops\":[{\"op\"");
    try f.delta(2, "{\"op\":\"set\",\"path\":[\"children\",0,\"props\",\"m\"],\"value\":\"y\"}");
    try f.frame(3, "keyframe", key0);
    try f.delta(4, "{\"op\":\"remove\",\"path\":[\"children\",9]}");
    var h = try hist.History.init(t.allocator, f.r, "r");
    defer h.deinit();
    _ = try h.catchUp(100);
    try expectAsk(&h, "m=x", "a:0-0 3-3 ");
    var out: std.Io.Writer.Allocating = .init(t.allocator);
    defer out.deinit();
    for ([_]i64{ 1, 2, 4 }) |n| try t.expectError(error.FrameUnreadable, h.snapshot(&out.writer, n));
    try h.snapshot(&out.writer, 3);
}

test "a rewind discards the abandoned future" {
    var f = try Fixture.init();
    defer f.deinit();
    try f.frame(0, "keyframe", key0);
    try f.delta(1, "{\"op\":\"set\",\"path\":[\"children\",0,\"props\",\"m\"],\"value\":\"old\"}");
    try f.delta(2, "");
    var h = try hist.History.init(t.allocator, f.r, "r");
    defer h.deinit();
    try t.expectEqual(3, try h.catchUp(100));
    try t.expectEqual(0, try h.catchUp(100));
    try f.w.exec("DELETE FROM _smithers_frames WHERE frame_no>0");
    try f.delta(1, "{\"op\":\"set\",\"path\":[\"children\",0,\"props\",\"m\"],\"value\":\"new\"}");
    try t.expectEqual(2, try h.catchUp(100));
    try expectAsk(&h, "m=old", "");
    try expectAsk(&h, "m=new", "a:1-1 ");
}

test "malformed questions are errors" {
    try t.expectError(error.BadQuery, hist.parseTerms(t.allocator, "failed"));
    try t.expectError(error.BadQuery, hist.parseTerms(t.allocator, ""));
}
