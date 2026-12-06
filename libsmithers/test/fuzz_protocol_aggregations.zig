//! Adversarial deterministic fuzzer for `libsmithers` (`zig build fuzz`).
//!
//! Fuzzes `src/session/protocol.zig` and `src/models/aggregations.zig` across
//! arbitrary UTF-8, invalid UTF-8, ANSI escape sequences, truncated JSON, and
//! adversarial structured JSON frames under `GeneralPurposeAllocator` leak
//! detection. Verifies:
//!   - Zero crashes, panics, or memory leaks on arbitrary input bytes.
//!   - Every emitted JSON-RPC frame (`result`, `notification`, `error`) parses
//!     cleanly as valid newline-terminated JSON, and `notification` round-trips
//!     its `method` through `protocol.parseRequest`.
//!   - Every `aggregations.call` result is valid JSON.
//!   - `models.sseFiltered` NEVER leaks cross-run events when `eventRunId` and
//!     payload `runId` disagree.
const std = @import("std");
const protocol = @import("session_protocol");
const aggregations = @import("model_aggregations");

const default_iterations: usize = 2500;

fn fillAdversarialUtf8(rand: std.Random, buf: []u8, max_len: usize) []const u8 {
    std.debug.assert(max_len <= buf.len);
    const len = rand.uintAtMost(usize, max_len);
    const specials = [_][]const u8{
        "\x1b[38;2;255;0;128m",
        "\x1b[0m",
        "\x1b]0;title\x07",
        "{\"jsonrpc\":\"2.0\",\"method\":",
        "\"\\u001b[1m\"",
        "\r\n",
        "\x00",
        "\xff\xfe",
        "🚀",
    };
    var pos: usize = 0;
    while (pos < len) {
        if (rand.uintLessThan(u8, 4) == 0) {
            const sp = specials[rand.uintLessThan(usize, specials.len)];
            const take = @min(sp.len, len - pos);
            @memcpy(buf[pos .. pos + take], sp[0..take]);
            pos += take;
        } else {
            buf[pos] = rand.int(u8);
            pos += 1;
        }
    }
    return buf[0..len];
}

fn fillValidAsciiString(rand: std.Random, buf: []u8, max_len: usize) []const u8 {
    std.debug.assert(max_len <= buf.len);
    const len = rand.uintAtMost(usize, max_len);
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_./:\x1b[] ;\"\\";
    for (buf[0..len]) |*b| {
        b.* = alphabet[rand.uintLessThan(usize, alphabet.len)];
    }
    return buf[0..len];
}

fn fuzzProtocolFrames(allocator: std.mem.Allocator, rand: std.Random, iters: usize) !void {
    std.debug.assert(iters > 0);
    var raw_buf: [512]u8 = undefined;
    var str_buf: [96]u8 = undefined;
    var msg_buf: [128]u8 = undefined;

    for (0..iters) |i| {
        // 1. Feed raw adversarial UTF-8 / binary / ANSI bytes to parseRequest.
        const raw = fillAdversarialUtf8(rand, &raw_buf, 384);
        if (protocol.parseRequest(allocator, raw)) |req_val| {
            var req = req_val;
            defer req.deinit();
            std.debug.assert(req.id_json.len > 0);
        } else |_| {}

        // 2. Round-trip fuzz notification / result / error encoders with arbitrary ANSI strings.
        const method = fillValidAsciiString(rand, &str_buf, 48);
        const message = fillValidAsciiString(rand, &msg_buf, 80);

        const notif = try protocol.notification(allocator, method, protocol.ForegroundChangedParams{
            .session_id = message,
            .pid = @intCast((i % 65000) + 1),
            .comm = method,
            .argv = &.{ method, message },
        });
        defer allocator.free(notif);
        std.debug.assert(std.mem.endsWith(u8, notif, "\n"));

        var parsed_notif = try protocol.parseRequest(allocator, notif);
        defer parsed_notif.deinit();
        std.debug.assert(std.mem.eql(u8, parsed_notif.method, method));
        std.debug.assert(std.mem.eql(u8, parsed_notif.id_json, "null"));

        const err_frame = try protocol.@"error"(allocator, "\"fuzz-id\"", protocol.ErrorCode.session_error, message);
        defer allocator.free(err_frame);
        std.debug.assert(std.mem.endsWith(u8, err_frame, "\n"));
        var parsed_err = try std.json.parseFromSlice(std.json.Value, allocator, err_frame, .{});
        defer parsed_err.deinit();
        std.debug.assert(parsed_err.value == .object);

        const ok_frame = try protocol.result(allocator, "42", .{ .echo = message, .ok = true });
        defer allocator.free(ok_frame);
        std.debug.assert(std.mem.endsWith(u8, ok_frame, "\n"));
        var parsed_ok = try std.json.parseFromSlice(std.json.Value, allocator, ok_frame, .{});
        defer parsed_ok.deinit();
        std.debug.assert(parsed_ok.value == .object);
    }
}

fn verifyValidJson(allocator: std.mem.Allocator, payload: []const u8) !void {
    var parsed = try std.json.parseFromSlice(std.json.Value, allocator, payload, .{});
    defer parsed.deinit();
}

fn fuzzAggregations(allocator: std.mem.Allocator, rand: std.Random, iters: usize) !void {
    std.debug.assert(iters > 0);
    const methods = [_][]const u8{
        "models.aggregateScores",
        "models.deduplicateChatMessageIndexes",
        "models.deduplicateChatBlocks",
        "models.chatBlockCanMerge",
        "models.chatBlockHasOverlap",
        "models.chatBlockMerge",
        "models.chatBlockMergedStreamingContent",
        "models.sseFiltered",
        "models.sseExtractRunId",
        "models.sseRunIdMatches",
        "models.sseNormalizedRunId",
    };

    var a_buf: [96]u8 = undefined;
    var b_buf: [96]u8 = undefined;
    var raw_buf: [320]u8 = undefined;

    for (0..iters) |i| {
        // 1. ANSI/UTF-8 overlapping chat block streaming & deduplication fuzz.
        const part_a = fillValidAsciiString(rand, &a_buf, 64);
        const part_b = fillValidAsciiString(rand, &b_buf, 64);

        var chat_json: std.Io.Writer.Allocating = .init(allocator);
        defer chat_json.deinit();
        try chat_json.writer.print(
            "{{\"blocks\":[" ++
                "{{\"id\":\"b1\",\"itemId\":\"it-1\",\"runId\":\"r1\",\"nodeId\":\"n1\",\"attempt\":1,\"role\":\"assistant\",\"content\":{f},\"timestampMs\":{d}}}," ++
                "{{\"id\":\"b2\",\"itemId\":\"it-1\",\"runId\":\"r1\",\"nodeId\":\"n1\",\"attempt\":1,\"role\":\"assistant\",\"content\":{f},\"timestampMs\":{d}}}" ++
                "]}}",
            .{ std.json.fmt(part_a, .{}), i, std.json.fmt(part_b, .{}), i + 5 },
        );
        var parsed_chat = try std.json.parseFromSlice(std.json.Value, allocator, chat_json.written(), .{});
        defer parsed_chat.deinit();
        const dedup_out = (try aggregations.call(allocator, "models.deduplicateChatBlocks", parsed_chat.value)).?;
        defer allocator.free(dedup_out);
        try verifyValidJson(allocator, dedup_out);

        // 2. Streaming overlap & merge helpers with adversarial ANSI/escape slices.
        var merge_json: std.Io.Writer.Allocating = .init(allocator);
        defer merge_json.deinit();
        try merge_json.writer.print(
            "{{\"existing\":{f},\"incoming\":{f},\"existingTimestampMs\":10,\"incomingTimestampMs\":20}}",
            .{ std.json.fmt(part_a, .{}), std.json.fmt(part_b, .{}) },
        );
        var parsed_merge = try std.json.parseFromSlice(std.json.Value, allocator, merge_json.written(), .{});
        defer parsed_merge.deinit();
        const merged_out = (try aggregations.call(allocator, "models.chatBlockMergedStreamingContent", parsed_merge.value)).?;
        defer allocator.free(merged_out);
        try verifyValidJson(allocator, merged_out);

        // 3. Score aggregation with extreme / negative / repeated scorer names.
        var score_json: std.Io.Writer.Allocating = .init(allocator);
        defer score_json.deinit();
        const s1: f64 = @as(f64, @floatFromInt(rand.intRangeAtMost(i32, -1000, 1000))) / 10.0;
        const s2: f64 = @as(f64, @floatFromInt(rand.intRangeAtMost(i32, -1000, 1000))) / 10.0;
        try score_json.writer.print(
            "{{\"scores\":[{{\"scorerId\":{f},\"scorerName\":{f},\"score\":{d}}},{{\"scorerId\":{f},\"score\":{d}}}]}}",
            .{ std.json.fmt(part_a, .{}), std.json.fmt(part_b, .{}), s1, std.json.fmt(part_a, .{}), s2 },
        );
        var parsed_scores = try std.json.parseFromSlice(std.json.Value, allocator, score_json.written(), .{});
        defer parsed_scores.deinit();
        const scores_out = (try aggregations.call(allocator, "models.aggregateScores", parsed_scores.value)).?;
        defer allocator.free(scores_out);
        try verifyValidJson(allocator, scores_out);

        // 4. SSE cross-run isolation invariant: conflicting eventRunId vs payload runId MUST yield "null".
        var sse_conflict: std.Io.Writer.Allocating = .init(allocator);
        defer sse_conflict.deinit();
        try sse_conflict.writer.print(
            "{{\"event\":\"delta\",\"expectedRunId\":\"run-a\",\"eventRunId\":\"run-a\",\"data\":\"{{\\\"runId\\\":\\\"run-b\\\",\\\"n\\\":{d}}}\"}}",
            .{i},
        );
        var parsed_sse = try std.json.parseFromSlice(std.json.Value, allocator, sse_conflict.written(), .{});
        defer parsed_sse.deinit();
        const sse_out = (try aggregations.call(allocator, "models.sseFiltered", parsed_sse.value)).?;
        defer allocator.free(sse_out);
        std.debug.assert(std.mem.eql(u8, sse_out, "null"));

        // 5. Arbitrary JSON value fuzz across all 11 aggregation dispatch methods.
        const raw = fillAdversarialUtf8(rand, &raw_buf, 200);
        if (std.json.parseFromSlice(std.json.Value, allocator, raw, .{})) |parsed_any| {
            var p = parsed_any;
            defer p.deinit();
            const m = methods[rand.uintLessThan(usize, methods.len)];
            if (try aggregations.call(allocator, m, p.value)) |out_any| {
                defer allocator.free(out_any);
                try verifyValidJson(allocator, out_any);
            }
        } else |_| {}
    }
}

pub fn main() !void {
    var gpa: std.heap.GeneralPurposeAllocator(.{}) = .{};
    defer {
        const leak = gpa.deinit();
        std.debug.assert(leak == .ok);
    }
    const allocator = gpa.allocator();

    var iters: usize = default_iterations;
    var arg_it = try std.process.argsWithAllocator(allocator);
    defer arg_it.deinit();
    _ = arg_it.next();
    while (arg_it.next()) |arg| {
        if (std.mem.startsWith(u8, arg, "--iterations=")) {
            iters = try std.fmt.parseInt(usize, arg["--iterations=".len..], 10);
        }
    }
    std.debug.assert(iters > 0);

    var prng = std.Random.DefaultPrng.init(0x5a17be7500001337);
    const rand = prng.random();

    try fuzzProtocolFrames(allocator, rand, iters);
    try fuzzAggregations(allocator, rand, iters);

    var buf: [512]u8 = undefined;
    var stdout_w = std.fs.File.stdout().writer(&buf);
    const out = &stdout_w.interface;
    try out.print(
        "libsmithers fuzz: PASS (protocol + 11 aggregation methods, {d} iterations/target, 0 crashes, 0 leaks)\n",
        .{iters},
    );
    try out.flush();
}
