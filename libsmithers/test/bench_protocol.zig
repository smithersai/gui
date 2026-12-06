//! Microbenchmark suite for `libsmithers` JSON-RPC protocol framing and model aggregations.
//!
//! Measures warmup-stabilized latency percentiles (mean/p50/p95/p99 ns/op) and
//! ops/sec across:
//!   1. `protocol.parseRequest` (JSON-RPC request framing)
//!   2. `protocol.result` / `notification` / `error` encoding
//!   3. `aggregations.call("models.aggregateScores", ...)`
//!   4. `aggregations.call("models.deduplicateChatBlocks", ...)` (with ANSI/markdown overlap)
//!   5. `aggregations.call("models.sseFiltered", ...)`
//!
//! Run from `libsmithers/`:
//!   zig build bench -Doptimize=ReleaseFast
//!   zig build bench -Doptimize=ReleaseFast -- --smoke
const std = @import("std");
const protocol = @import("session_protocol");
const aggregations = @import("model_aggregations");

const BenchResult = struct {
    name: []const u8,
    total_ops: u64,
    mean_ns: f64,
    p50_ns: f64,
    p95_ns: f64,
    p99_ns: f64,
    ops_per_sec: f64,
};

const BenchConfig = struct {
    warmup_batches: usize,
    measure_batches: usize,
    ops_per_batch: usize,
};

const sample_request =
    "{\"jsonrpc\":\"2.0\",\"id\":\"req-42\",\"method\":\"session.create\"," ++
    "\"params\":{\"cwd\":\"/workspace/smithers\",\"cols\":140,\"rows\":44,\"shell\":\"/bin/zsh\"}}\n";

const sample_scores_json =
    "{\"scores\":[" ++
    "{\"scorerId\":\"accuracy\",\"scorerName\":\"Accuracy\",\"score\":0.92}," ++
    "{\"scorerId\":\"accuracy\",\"scorerName\":\"Accuracy\",\"score\":0.96}," ++
    "{\"scorerId\":\"accuracy\",\"scorerName\":\"Accuracy\",\"score\":0.89}," ++
    "{\"scorerId\":\"latency\",\"scorerName\":\"Latency\",\"score\":0.81}," ++
    "{\"scorerId\":\"latency\",\"scorerName\":\"Latency\",\"score\":0.87}," ++
    "{\"scorerId\":\"safety\",\"scorerName\":\"Safety\",\"score\":1.0}," ++
    "{\"scorerId\":\"safety\",\"scorerName\":\"Safety\",\"score\":0.98}" ++
    "]}";

const sample_chat_blocks_json =
    "{\"blocks\":[" ++
    "{\"id\":\"b1\",\"itemId\":\"it-1\",\"runId\":\"run-9\",\"nodeId\":\"n1\",\"attempt\":1," ++
    "\"role\":\"assistant\",\"content\":\"\\u001b[32mRunning tests\\u001b[0m: step 1\",\"timestampMs\":1000}," ++
    "{\"id\":\"b2\",\"itemId\":\"it-1\",\"runId\":\"run-9\",\"nodeId\":\"n1\",\"attempt\":1," ++
    "\"role\":\"assistant\",\"content\":\"step 1 complete, checking invariants\",\"timestampMs\":1015}," ++
    "{\"id\":\"b3\",\"itemId\":\"it-2\",\"runId\":\"run-9\",\"nodeId\":\"n2\",\"attempt\":1," ++
    "\"role\":\"tool\",\"content\":\"exit 0 (799 passed)\",\"timestampMs\":1030}" ++
    "]}";

const sample_sse_json =
    "{\"event\":\"delta\",\"expectedRunId\":\"run-9\",\"eventRunId\":\"run-9\"," ++
    "\"requireAttributedRunId\":true,\"data\":\"{\\\"runId\\\":\\\"run-9\\\",\\\"text\\\":\\\"ok\\\"}\"}";

fn percentile(sorted: []const f64, pct: f64) f64 {
    std.debug.assert(sorted.len > 0);
    std.debug.assert(pct >= 0.0 and pct <= 100.0);
    const max_idx: f64 = @floatFromInt(sorted.len - 1);
    const idx: usize = @intFromFloat(@round((pct / 100.0) * max_idx));
    return sorted[@min(idx, sorted.len - 1)];
}

fn runBench(
    allocator: std.mem.Allocator,
    name: []const u8,
    cfg: BenchConfig,
    comptime body: fn (std.mem.Allocator) anyerror!usize,
) !BenchResult {
    std.debug.assert(cfg.measure_batches > 0 and cfg.ops_per_batch > 0);
    var sink: usize = 0;

    for (0..cfg.warmup_batches) |_| {
        for (0..cfg.ops_per_batch) |_| {
            sink +%= try body(allocator);
        }
    }

    const samples = try allocator.alloc(f64, cfg.measure_batches);
    defer allocator.free(samples);

    var total_ns: u64 = 0;
    for (0..cfg.measure_batches) |batch| {
        var timer = try std.time.Timer.start();
        for (0..cfg.ops_per_batch) |_| {
            sink +%= try body(allocator);
        }
        const elapsed_ns = timer.read();
        total_ns += elapsed_ns;
        samples[batch] = @as(f64, @floatFromInt(elapsed_ns)) / @as(f64, @floatFromInt(cfg.ops_per_batch));
    }
    std.mem.doNotOptimizeAway(&sink);

    std.mem.sort(f64, samples, {}, std.sort.asc(f64));
    const total_ops: u64 = @as(u64, cfg.measure_batches) * @as(u64, cfg.ops_per_batch);
    const mean_ns = @as(f64, @floatFromInt(total_ns)) / @as(f64, @floatFromInt(total_ops));
    const ops_per_sec = if (mean_ns > 0.0) 1_000_000_000.0 / mean_ns else 0.0;

    return .{
        .name = name,
        .total_ops = total_ops,
        .mean_ns = mean_ns,
        .p50_ns = percentile(samples, 50.0),
        .p95_ns = percentile(samples, 95.0),
        .p99_ns = percentile(samples, 99.0),
        .ops_per_sec = ops_per_sec,
    };
}

fn benchParseRequest(allocator: std.mem.Allocator) !usize {
    var req = try protocol.parseRequest(allocator, sample_request);
    defer req.deinit();
    std.debug.assert(std.mem.eql(u8, req.method, "session.create"));
    return req.id_json.len + req.method.len;
}

fn benchFormatFrames(allocator: std.mem.Allocator) !usize {
    const res = try protocol.result(allocator, "\"req-42\"", .{ .ok = true, .version = protocol.version });
    defer allocator.free(res);
    const notif = try protocol.notification(allocator, protocol.foreground_changed_method, protocol.ForegroundChangedParams{
        .session_id = "sess-42",
        .pid = 1337,
        .comm = "zig",
        .argv = &.{ "zig", "build", "test" },
    });
    defer allocator.free(notif);
    const err_frame = try protocol.@"error"(allocator, "\"req-42\"", protocol.ErrorCode.invalid_params, "bad field");
    defer allocator.free(err_frame);
    std.debug.assert(res.len > 0 and notif.len > 0 and err_frame.len > 0);
    return res.len + notif.len + err_frame.len;
}

fn benchAggregateScores(allocator: std.mem.Allocator) !usize {
    var parsed = try std.json.parseFromSlice(std.json.Value, allocator, sample_scores_json, .{});
    defer parsed.deinit();
    const out = (try aggregations.call(allocator, "models.aggregateScores", parsed.value)) orelse return error.MissingHandler;
    defer allocator.free(out);
    std.debug.assert(out.len > 2);
    return out.len;
}

fn benchDedupChatBlocks(allocator: std.mem.Allocator) !usize {
    var parsed = try std.json.parseFromSlice(std.json.Value, allocator, sample_chat_blocks_json, .{});
    defer parsed.deinit();
    const out = (try aggregations.call(allocator, "models.deduplicateChatBlocks", parsed.value)) orelse return error.MissingHandler;
    defer allocator.free(out);
    std.debug.assert(out.len > 2);
    return out.len;
}

fn benchSseFiltered(allocator: std.mem.Allocator) !usize {
    var parsed = try std.json.parseFromSlice(std.json.Value, allocator, sample_sse_json, .{});
    defer parsed.deinit();
    const out = (try aggregations.call(allocator, "models.sseFiltered", parsed.value)) orelse return error.MissingHandler;
    defer allocator.free(out);
    std.debug.assert(!std.mem.eql(u8, out, "null"));
    return out.len;
}

pub fn main() !void {
    var gpa: std.heap.GeneralPurposeAllocator(.{}) = .{};
    defer {
        const leak = gpa.deinit();
        std.debug.assert(leak == .ok);
    }
    const allocator = gpa.allocator();

    var smoke = false;
    var arg_it = try std.process.argsWithAllocator(allocator);
    defer arg_it.deinit();
    _ = arg_it.next();
    while (arg_it.next()) |arg| {
        if (std.mem.eql(u8, arg, "--smoke")) smoke = true;
    }

    const proto_cfg: BenchConfig = if (smoke)
        .{ .warmup_batches = 2, .measure_batches = 10, .ops_per_batch = 50 }
    else
        .{ .warmup_batches = 5, .measure_batches = 40, .ops_per_batch = 250 };

    const agg_cfg: BenchConfig = if (smoke)
        .{ .warmup_batches = 2, .measure_batches = 10, .ops_per_batch = 25 }
    else
        .{ .warmup_batches = 5, .measure_batches = 40, .ops_per_batch = 100 };

    const results = [_]BenchResult{
        try runBench(allocator, "jsonrpc_parse_request", proto_cfg, benchParseRequest),
        try runBench(allocator, "jsonrpc_format_frames", proto_cfg, benchFormatFrames),
        try runBench(allocator, "models_aggregate_scores", agg_cfg, benchAggregateScores),
        try runBench(allocator, "models_dedup_chat_blocks", agg_cfg, benchDedupChatBlocks),
        try runBench(allocator, "models_sse_filtered", agg_cfg, benchSseFiltered),
    };

    var buf: [4096]u8 = undefined;
    var stdout_w = std.fs.File.stdout().writer(&buf);
    const out = &stdout_w.interface;
    try out.print(
        "libsmithers protocol & aggregations benchmarks (mode={s})\n" ++
            "--------------------------------------------------------------------------------------------\n" ++
            "{s:<28} {s:>10} {s:>12} {s:>12} {s:>12} {s:>12} {s:>14}\n" ++
            "--------------------------------------------------------------------------------------------\n",
        .{ if (smoke) "smoke" else "full", "benchmark", "ops", "mean ns/op", "p50 ns/op", "p95 ns/op", "p99 ns/op", "ops/sec" },
    );
    for (results) |r| {
        try out.print(
            "{s:<28} {d:>10} {d:>12.1} {d:>12.1} {d:>12.1} {d:>12.1} {d:>14.0}\n",
            .{ r.name, r.total_ops, r.mean_ns, r.p50_ns, r.p95_ns, r.p99_ns, r.ops_per_sec },
        );
    }
    try out.flush();
}
