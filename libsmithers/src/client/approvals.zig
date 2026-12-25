//! Approval inbox reads, served directly from the workspace's smithers.db.
//!
//! `smithers ps` names the node of each open gate but not its iteration,
//! title or request time, and no CLI command lists past decisions. The pending
//! query mirrors the orchestrator's `listAllPendingApprovals`. Writes still go
//! through `smithers approve` and `smithers deny`.
const std = @import("std");

const SQLITE_OK = 0;
const SQLITE_ROW = 100;
const SQLITE_OPEN_READONLY: c_int = 0x00000001;

const sqlite3 = opaque {};
const sqlite3_stmt = opaque {};

extern fn sqlite3_open_v2(filename: [*:0]const u8, ppDb: *?*sqlite3, flags: c_int, zVfs: ?[*:0]const u8) c_int;
extern fn sqlite3_close(db: ?*sqlite3) c_int;
extern fn sqlite3_prepare_v2(db: ?*sqlite3, sql: [*:0]const u8, nByte: c_int, ppStmt: *?*sqlite3_stmt, pzTail: ?*?[*:0]const u8) c_int;
extern fn sqlite3_step(stmt: ?*sqlite3_stmt) c_int;
extern fn sqlite3_finalize(stmt: ?*sqlite3_stmt) c_int;
extern fn sqlite3_bind_int64(stmt: ?*sqlite3_stmt, idx: c_int, value: i64) c_int;
extern fn sqlite3_column_text(stmt: ?*sqlite3_stmt, iCol: c_int) ?[*:0]const u8;
extern fn sqlite3_column_bytes(stmt: ?*sqlite3_stmt, iCol: c_int) c_int;
extern fn sqlite3_busy_timeout(db: ?*sqlite3, ms: c_int) c_int;

const default_decision_limit = 20;

// The gate title lives in request_json. A row with malformed JSON must still
// be listed, so json_extract only runs on text that json_valid accepts.
const gate_sql =
    "COALESCE(CASE WHEN json_valid(a.request_json) THEN json_extract(a.request_json, '$.title') END, n.label)";

// The orchestrator stores an open gate as 'requested'; clients call it
// 'pending'. A waiting node without an approval row is also an open gate.
const pending_sql =
    "SELECT json_group_array(json_object(" ++
    "'id', run_id || ':' || node_id || ':' || iteration," ++
    "'runId', run_id, 'nodeId', node_id, 'iteration', iteration," ++
    "'workflowPath', workflow_path, 'gate', gate, 'status', 'pending'," ++
    "'payload', payload, 'requestedAt', requested_at_ms, 'source', 'sqlite'))" ++
    " FROM (" ++
    "SELECT a.run_id, a.node_id, a.iteration, r.workflow_path, " ++ gate_sql ++ " AS gate," ++
    " a.request_json AS payload, a.requested_at_ms" ++
    " FROM _smithers_approvals a" ++
    " JOIN _smithers_runs r ON r.run_id = a.run_id" ++
    " LEFT JOIN _smithers_nodes n" ++
    " ON n.run_id = a.run_id AND n.node_id = a.node_id AND n.iteration = a.iteration" ++
    " WHERE a.status = 'requested'" ++
    " AND r.status NOT IN ('finished', 'failed', 'cancelled', 'canceled', 'continued')" ++
    " UNION ALL " ++
    "SELECT n.run_id, n.node_id, n.iteration, r.workflow_path, n.label, NULL, n.updated_at_ms" ++
    " FROM _smithers_nodes n" ++
    " JOIN _smithers_runs r ON r.run_id = n.run_id" ++
    " WHERE n.state = 'waiting-approval' AND r.status = 'waiting-approval'" ++
    " AND NOT EXISTS (SELECT 1 FROM _smithers_approvals a" ++
    " WHERE a.run_id = n.run_id AND a.node_id = n.node_id AND a.iteration = n.iteration)" ++
    " ORDER BY 7, 1, 2, 3);";

// `smithers deny` records its reason in the shared note column.
const decisions_sql =
    "SELECT json_group_array(json_object(" ++
    "'id', run_id || ':' || node_id || ':' || iteration," ++
    "'runId', run_id, 'nodeId', node_id, 'iteration', iteration," ++
    "'action', status," ++
    "'note', CASE WHEN status = 'approved' THEN note END," ++
    "'reason', CASE WHEN status = 'denied' THEN note END," ++
    "'resolvedAt', decided_at_ms, 'resolvedBy', decided_by," ++
    "'workflowPath', workflow_path, 'gate', gate, 'payload', payload," ++
    "'requestedAt', requested_at_ms, 'source', 'sqlite'))" ++
    " FROM (" ++
    "SELECT a.run_id, a.node_id, a.iteration, a.status, a.note, a.decided_at_ms, a.decided_by," ++
    " r.workflow_path, " ++ gate_sql ++ " AS gate, a.request_json AS payload, a.requested_at_ms" ++
    " FROM _smithers_approvals a" ++
    " LEFT JOIN _smithers_runs r ON r.run_id = a.run_id" ++
    " LEFT JOIN _smithers_nodes n" ++
    " ON n.run_id = a.run_id AND n.node_id = a.node_id AND n.iteration = a.iteration" ++
    " WHERE a.status IN ('approved', 'denied')" ++
    " ORDER BY a.decided_at_ms DESC, a.run_id, a.node_id, a.iteration LIMIT ?);";

/// JSON array of open approval gates across all live runs, oldest first.
pub fn pendingJson(allocator: std.mem.Allocator, db_path: []const u8) ![]u8 {
    return queryJson(allocator, db_path, pending_sql, null);
}

/// JSON array of approved and denied gates, most recent first.
pub fn recentDecisionsJson(allocator: std.mem.Allocator, db_path: []const u8, limit: ?i64) ![]u8 {
    // SQLite reads a negative LIMIT as "no limit".
    return queryJson(allocator, db_path, decisions_sql, @max(0, limit orelse default_decision_limit));
}

fn queryJson(allocator: std.mem.Allocator, db_path: []const u8, sql: [:0]const u8, limit: ?i64) ![]u8 {
    const path_z = try allocator.dupeZ(u8, db_path);
    defer allocator.free(path_z);

    var db: ?*sqlite3 = null;
    defer _ = sqlite3_close(db);
    if (sqlite3_open_v2(path_z.ptr, &db, SQLITE_OPEN_READONLY, null) != SQLITE_OK) return error.DbOpenFailed;
    _ = sqlite3_busy_timeout(db, 5000);

    var stmt: ?*sqlite3_stmt = null;
    if (sqlite3_prepare_v2(db, sql.ptr, -1, &stmt, null) != SQLITE_OK) return error.PrepareFailed;
    defer _ = sqlite3_finalize(stmt);
    if (limit) |value| {
        if (sqlite3_bind_int64(stmt, 1, value) != SQLITE_OK) return error.BindFailed;
    }
    if (sqlite3_step(stmt) != SQLITE_ROW) return error.StepFailed;
    const text = sqlite3_column_text(stmt, 0) orelse return error.StepFailed;
    return allocator.dupe(u8, text[0..@intCast(sqlite3_column_bytes(stmt, 0))]);
}
