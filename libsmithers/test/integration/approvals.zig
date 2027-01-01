//! Drives listPendingApprovals / listRecentDecisions through the C ABI against
//! a real SQLite file, without the `mockResult` bypass used in client.zig.
const std = @import("std");
const lib = @import("libsmithers");
const h = @import("helpers.zig");

const sqlite3 = opaque {};
extern fn sqlite3_open(filename: [*:0]const u8, ppDb: *?*sqlite3) c_int;
extern fn sqlite3_close(db: ?*sqlite3) c_int;
extern fn sqlite3_exec(db: ?*sqlite3, sql: [*:0]const u8, callback: ?*const anyopaque, arg: ?*anyopaque, errmsg: ?*?[*:0]u8) c_int;

// Column subset of the smithers-orchestrator schema that the queries read.
const schema =
    \\PRAGMA journal_mode=WAL;
    \\CREATE TABLE _smithers_runs (run_id TEXT PRIMARY KEY, workflow_path TEXT, status TEXT NOT NULL);
    \\CREATE TABLE _smithers_nodes (run_id TEXT NOT NULL, node_id TEXT NOT NULL, iteration INTEGER NOT NULL,
    \\  state TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, label TEXT, PRIMARY KEY (run_id, node_id, iteration));
    \\CREATE TABLE _smithers_approvals (run_id TEXT NOT NULL, node_id TEXT NOT NULL, iteration INTEGER NOT NULL,
    \\  status TEXT NOT NULL, requested_at_ms INTEGER, decided_at_ms INTEGER, note TEXT, decided_by TEXT,
    \\  request_json TEXT, PRIMARY KEY (run_id, node_id, iteration));
;

const Fixture = struct {
    tmp: std.testing.TmpDir,
    db: ?*sqlite3 = null,
    app: *lib.App,
    client: *lib.client,

    fn init(sql: ?[:0]const u8) !Fixture {
        // An explicit database override would be read instead of the workspace.
        if (std.posix.getenv("SMITHERS_DB_PATH") != null or std.posix.getenv("SMITHERS_DB") != null) return error.SkipZigTest;
        var tmp = std.testing.tmpDir(.{});
        errdefer tmp.cleanup();
        const root = try h.tempPath(&tmp, ".");
        defer std.testing.allocator.free(root);

        var db: ?*sqlite3 = null;
        errdefer _ = sqlite3_close(db);
        if (sql) |statements| {
            const path = try std.fs.path.joinZ(std.testing.allocator, &.{ root, "smithers.db" });
            defer std.testing.allocator.free(path);
            try std.testing.expectEqual(@as(c_int, 0), sqlite3_open(path.ptr, &db));
            try std.testing.expectEqual(@as(c_int, 0), sqlite3_exec(db, schema, null, null, null));
            try std.testing.expectEqual(@as(c_int, 0), sqlite3_exec(db, statements.ptr, null, null, null));
        }

        const app = h.embedded.smithers_app_new(null).?;
        errdefer h.embedded.smithers_app_free(app);
        const root_z = try h.dupeZ(root);
        defer std.testing.allocator.free(root_z);
        _ = h.embedded.smithers_app_open_workspace(app, root_z.ptr).?;
        // The writer stays open so reads also cover an uncheckpointed WAL.
        return .{ .tmp = tmp, .db = db, .app = app, .client = h.embedded.smithers_client_new(app).? };
    }

    fn deinit(self: *Fixture) void {
        h.embedded.smithers_client_free(self.client);
        h.embedded.smithers_app_free(self.app);
        _ = sqlite3_close(self.db);
        self.tmp.cleanup();
    }

    fn expectCall(self: *Fixture, method: [:0]const u8, args: [:0]const u8, expected: []const u8) !void {
        var err: h.structs.Error = undefined;
        const result = h.embedded.smithers_client_call(self.client, method.ptr, args.ptr, &err);
        defer h.embedded.smithers_string_free(result);
        defer h.embedded.smithers_error_free(err);
        try h.expectSuccess(err);
        try std.testing.expectEqualStrings(expected, h.stringSlice(result));
    }
};

test "listPendingApprovals returns open gates of live runs, oldest first" {
    var fixture = try Fixture.init(
        \\INSERT INTO _smithers_runs VALUES ('live','wf.tsx','waiting-approval'), ('done','wf.tsx','cancelled');
        \\INSERT INTO _smithers_nodes VALUES
        \\  ('live','deploy',2,'waiting-approval',5,'Deploy label'),
        \\  ('live','broken',0,'waiting-approval',5,'Broken label'),
        \\  ('live','rowless',0,'waiting-approval',30,NULL),
        \\  ('live','decided',0,'waiting-approval',5,NULL);
        \\INSERT INTO _smithers_approvals VALUES
        \\  ('live','deploy',2,'requested',20,NULL,NULL,NULL,'{"title":"Ship \"it\"?"}'),
        \\  ('live','broken',0,'requested',10,NULL,NULL,NULL,'{not json'),
        \\  ('live','decided',0,'approved',1,2,NULL,NULL,NULL),
        \\  ('done','deploy',0,'requested',1,NULL,NULL,NULL,NULL);
    );
    defer fixture.deinit();
    try fixture.expectCall("listPendingApprovals", "{}", "[" ++
        \\{"id":"live:broken:0","runId":"live","nodeId":"broken","iteration":0,"workflowPath":"wf.tsx","gate":"Broken label","status":"pending","payload":"{not json","requestedAt":10,"source":"sqlite"},
    ++
        \\{"id":"live:deploy:2","runId":"live","nodeId":"deploy","iteration":2,"workflowPath":"wf.tsx","gate":"Ship \"it\"?","status":"pending","payload":"{\"title\":\"Ship \\\"it\\\"?\"}","requestedAt":20,"source":"sqlite"},
    ++
        \\{"id":"live:rowless:0","runId":"live","nodeId":"rowless","iteration":0,"workflowPath":"wf.tsx","gate":null,"status":"pending","payload":null,"requestedAt":30,"source":"sqlite"}
    ++ "]");
}

test "listRecentDecisions returns newest decisions first and honours limit" {
    var fixture = try Fixture.init(
        \\INSERT INTO _smithers_runs VALUES ('r','wf.tsx','finished');
        \\INSERT INTO _smithers_approvals VALUES
        \\  ('r','old',0,'approved',1,10,'lgtm','sam',NULL),
        \\  ('r','new',0,'denied',2,20,'too risky',NULL,'{"title":"Migrate"}'),
        \\  ('r','open',0,'requested',3,NULL,NULL,NULL,NULL);
    );
    defer fixture.deinit();
    const newest =
        \\{"id":"r:new:0","runId":"r","nodeId":"new","iteration":0,"action":"denied","note":null,"reason":"too risky","resolvedAt":20,"resolvedBy":null,"workflowPath":"wf.tsx","gate":"Migrate","payload":"{\"title\":\"Migrate\"}","requestedAt":2,"source":"sqlite"}
    ;
    const oldest =
        \\{"id":"r:old:0","runId":"r","nodeId":"old","iteration":0,"action":"approved","note":"lgtm","reason":null,"resolvedAt":10,"resolvedBy":"sam","workflowPath":"wf.tsx","gate":null,"payload":null,"requestedAt":1,"source":"sqlite"}
    ;
    try fixture.expectCall("listRecentDecisions", "{}", "[" ++ newest ++ "," ++ oldest ++ "]");
    try fixture.expectCall("listRecentDecisions", "{\"limit\":1}", "[" ++ newest ++ "]");
    try fixture.expectCall("listRecentDecisions", "{\"limit\":-1}", "[]");
}

test "approval lists are empty for a store with no gates" {
    var fixture = try Fixture.init("");
    defer fixture.deinit();
    try fixture.expectCall("listPendingApprovals", "{}", "[]");
    try fixture.expectCall("listRecentDecisions", "{}", "[]");
}

test "listPendingApprovals reports a missing database instead of an empty inbox" {
    var fixture = try Fixture.init(null);
    defer fixture.deinit();
    var err: h.structs.Error = undefined;
    const result = h.embedded.smithers_client_call(fixture.client, "listPendingApprovals", "{}", &err);
    defer h.embedded.smithers_string_free(result);
    defer h.embedded.smithers_error_free(err);
    try std.testing.expect(err.code != 0);
    try std.testing.expect(std.mem.indexOf(u8, h.errorMessageSlice(err), "SmithersDbNotFound") != null);
}
