//! Runs identical sessions (real bash in a real PTY) through every lane over
//! an emulated phone link, and prints one JSON object per measurement.
//!
//!   bench [typing|flood|drop|tui|idle|secret|history|demo|all] [seeds]

const std = @import("std");
const vt = @import("vt.zig");
const link = @import("link.zig");
const Server = @import("server.zig").Server;
const client_mod = @import("client.zig");
const Client = client_mod.Client;
const Lane = client_mod.Lane;
const now = link.now;

const gpa = std.heap.c_allocator;
const lanes = std.enums.values(Lane);
const shell = [_:null]?[*:0]const u8{ "/bin/bash", "--norc", "--noprofile", "-i" };

const Rig = struct {
    server: *Server,
    net: *link.Link,
    client: *Client,

    fn start(lane: Lane, cond: link.Conditions, seed: u64) !Rig {
        const session = 0x5EED_0000 + seed;
        const server = try Server.start(gpa, lane.design(), lane.carrier(), session, &shell, "/tmp", 80, 24);
        const net = try link.Link.start(gpa, cond, lane == .sync_udp, server.port, seed);
        const client = try gpa.create(Client);
        try client.init(gpa, lane, net.port, session, 80, 24);
        const rig = Rig{ .server = server, .net = net, .client = client };
        if (!try rig.prompt(15_000)) return error.NoPrompt;
        return rig;
    }
    fn stop(self: Rig) void {
        self.client.deinit();
        gpa.destroy(self.client);
        self.net.stop();
        self.server.stop();
    }
    fn tick(self: Rig) !void {
        try self.client.pump();
        std.Thread.sleep(std.time.ns_per_ms);
    }
    fn run(self: Rig, ms: f64) !void {
        const end = now() + ms;
        while (now() < end) try self.tick();
    }
    /// Wait until the user sees `text`; returns elapsed ms, or null.
    fn see(self: Rig, text: []const u8, limit: f64) !?f64 {
        const t = now();
        while (now() - t < limit) {
            try self.tick();
            if (self.client.term.screen.contains(text)) return now() - t;
        }
        return null;
    }
    fn converged(self: Rig, limit: f64) !?f64 {
        const t = now();
        while (now() - t < limit) {
            try self.tick();
            const truth = self.server.screen();
            if (self.client.term.screen.cellsEql(&truth)) return now() - t;
        }
        return null;
    }
    /// Ready for a command: the cursor sits after "$ " and nothing is pending.
    fn prompt(self: Rig, limit: f64) !bool {
        const t = now();
        while (now() - t < limit) {
            try self.tick();
            const s = &self.client.term.screen;
            const c = self.client;
            if (s.col == 2 and s.cells[s.row][0].cp == '$' and c.input.items.len == 0 and
                (c.lane == .today or c.echo_ack == c.input_base)) return true;
        }
        return false;
    }
    fn say(self: Rig, line: []const u8) !void {
        for (line) |ch| _ = try self.client.typeBytes(&.{ch});
        _ = try self.client.typeBytes("\r");
    }
    fn inputCount(self: Rig, text: []const u8) usize {
        self.server.mutex.lock();
        defer self.server.mutex.unlock();
        return std.mem.count(u8, self.server.input_log.items, text);
    }
};

var out_mutex: std.Thread.Mutex = .{};
fn emit(comptime fmt: []const u8, args: anytype) void {
    var buf: [2048]u8 = undefined;
    const line = std.fmt.bufPrint(&buf, fmt ++ "\n", args) catch return;
    out_mutex.lock();
    defer out_mutex.unlock();
    std.fs.File.stdout().writeAll(line) catch {};
}
/// JSON number or null.
fn num(v: ?f64) Num {
    return .{ .v = v };
}
const Num = struct {
    v: ?f64,
    pub fn format(self: Num, w: *std.Io.Writer) !void {
        if (self.v) |v| try w.print("{d:.1}", .{v}) else try w.writeAll("null");
    }
};

fn percentile(sorted: []const f64, p: f64) f64 {
    const i: usize = @intFromFloat(@round(p * @as(f64, @floatFromInt(sorted.len - 1))));
    return sorted[i];
}

const wifi = link.Conditions{ .name = "wifi_20ms", .delay_ms = 10 };
const lte = link.Conditions{ .name = "lte_80ms_1pct", .delay_ms = 40, .loss = 0.01, .rate = 1.25e6 };
const poor = link.Conditions{ .name = "poor_300ms_5pct", .delay_ms = 150, .loss = 0.05, .rate = 125e3 };

/// Keystroke-to-glyph latency for someone typing about 80 words a minute.
fn typing(lane: Lane, seed: u64) !void {
    for ([_]link.Conditions{ wifi, lte, poor }) |cond| {
        const rig = try Rig.start(lane, cond, seed);
        defer rig.stop();
        const lines = [_][]const u8{ ":_the_quick_brown_fox_jumps_over_it", ":_pack_my_box_with_five_dozen_jugs_", ":_sphinx_of_black_quartz_judge_vow__" };
        var lat: std.ArrayList(f64) = .empty;
        defer lat.deinit(gpa);
        var unseen: usize = 0;
        for (lines) |line| {
            if (!try rig.prompt(20_000)) break;
            const row = rig.client.term.screen.row;
            var typed_at: [64]f64 = undefined;
            var seen: usize = 0;
            var typed: usize = 0;
            var next = now();
            const deadline = next + 25_000;
            while (seen < line.len and now() < deadline) {
                if (typed < line.len and now() >= next) {
                    typed_at[typed] = now();
                    _ = try rig.client.typeBytes(line[typed .. typed + 1]);
                    typed += 1;
                    next += 150;
                }
                while (seen < typed and rig.client.visible(row, 2 + seen) == line[seen]) : (seen += 1) {
                    try lat.append(gpa, now() - typed_at[seen]);
                }
                try rig.tick();
            }
            unseen += line.len - seen;
            _ = try rig.client.typeBytes("\r");
        }
        const settled = try rig.converged(15_000);
        std.mem.sort(f64, lat.items, {}, std.sort.asc(f64));
        emit("{{\"test\":\"typing\",\"net\":\"{s}\",\"lane\":\"{s}\",\"seed\":{d},\"keys\":{d},\"unseen\":{d},\"p50_ms\":{d:.1},\"p90_ms\":{d:.1},\"p99_ms\":{d:.1},\"max_ms\":{d:.1},\"glitches\":{d},\"correct\":{}}}", .{
            cond.name,                    @tagName(lane),                   seed,                       lat.items.len,
            unseen,                       percentile(lat.items, 0.5),       percentile(lat.items, 0.9), percentile(lat.items, 0.99),
            lat.items[lat.items.len - 1], rig.client.predictor.shown_wrong, settled != null,
        });
    }
}

/// Runaway output on a slow link: how long until ^C visibly takes effect?
fn flood(lane: Lane, seed: u64) !void {
    for ([_]f64{ 125e3, 1.25e6 }) |rate| {
        const cond = link.Conditions{ .name = "flood", .delay_ms = 50, .rate = rate };
        const rig = try Rig.start(lane, cond, seed);
        defer rig.stop();
        try rig.say("seq -f 'compiling module %.0f with a fairly ordinary line of output' 1 999999999");
        try rig.run(3000);
        const bytes0 = rig.net.to_client.load(.monotonic);
        const t = now();
        _ = try rig.client.typeBytes("\x03");
        const interrupted = try rig.see("^C", 60_000);
        const at_prompt = try rig.prompt(60_000);
        const back = now() - t;
        try rig.say("echo OK-$((40+2))");
        const ok = (try rig.see("OK-42", 20_000)) != null and (try rig.converged(20_000)) != null;
        emit("{{\"test\":\"flood\",\"rate_kBps\":{d:.0},\"lane\":\"{s}\",\"seed\":{d},\"interrupt_seen_ms\":{f},\"prompt_ms\":{f},\"kB_after_interrupt\":{d:.1},\"kB_total\":{d:.1},\"correct\":{}}}", .{
            rate / 1000,                                                                 @tagName(lane),                                                     seed, num(interrupted), num(if (at_prompt) back else null),
            @as(f64, @floatFromInt(rig.net.to_client.load(.monotonic) - bytes0)) / 1000, @as(f64, @floatFromInt(rig.net.to_client.load(.monotonic))) / 1000, ok,
        });
    }
}

/// The phone changes network for 3 s while a job runs.
fn drop(lane: Lane, seed: u64) !void {
    const rig = try Rig.start(lane, lte, seed);
    defer rig.stop();
    try rig.say("export KEPT=yes; for i in 1 2 3 4 5 6; do echo step-$i; sleep 0.5; done; echo JOB-$((40+2))-$KEPT");
    _ = try rig.see("step-2", 10_000);
    // Typed in the instant the network vanishes: delivery is unknown.
    try rig.say("echo typed-at-cut");
    rig.net.down.store(true, .release);
    try rig.run(2000);
    // Typed while plainly offline: must never run.
    const before = rig.client.refused;
    try rig.say("echo typed-offline");
    const refused = rig.client.refused - before;
    try rig.run(1000);
    const bytes0 = rig.net.to_client.load(.monotonic);
    rig.net.down.store(false, .release);
    const result = try rig.see("JOB-42-yes", 12_000);
    const bytes = rig.net.to_client.load(.monotonic) - bytes0;
    // Usable again means a fresh command answers, whichever shell it is.
    try rig.run(500);
    try rig.say("echo ALIVE-$((1+1))-${KEPT:-lost}");
    _ = try rig.see("ALIVE-2", 12_000);
    emit("{{\"test\":\"drop\",\"lane\":\"{s}\",\"seed\":{d},\"job_result_after_ms\":{f},\"kB_to_catch_up\":{d:.1},\"shells\":{d},\"env_kept\":{},\"at_cut_runs\":{d},\"offline_refused\":{},\"offline_runs\":{d},\"correct\":{}}}", .{
        @tagName(lane),                        seed,                                  num(result),
        @as(f64, @floatFromInt(bytes)) / 1000, rig.server.shells,                     rig.client.term.screen.contains("ALIVE-2-yes"),
        rig.inputCount("typed-at-cut"),        refused == "echo typed-offline\r".len, rig.inputCount("typed-offline"),
        (try rig.converged(5000)) != null,
    });
}

/// A full-screen agent UI keeps redrawing while the phone is away. Its header
/// is painted once, long before the output the client can still replay.
const tui = "printf '\\e[?1049h\\e[2J\\e[1;1H\\e[1;36mAGENT RUN 4236\\e[0m\\e[3;1Hplan: build, test, report\\e[24;1Hq to quit'; sleep 1; " ++
    "for ((i=1;i<=$N;i++)); do printf '\\e[5;1H\\e[2K\\e[33mstep %05d\\e[0m [%-60s]' $i '############################'; done; " ++
    "printf '\\e[7;1HREPORT-%d' $((6*7)); read -rsn1";
fn agentUi(lane: Lane, seed: u64) !void {
    for ([_]u32{ 500, 30_000 }) |updates| {
        const rig = try Rig.start(lane, lte, seed);
        defer rig.stop();
        var b: [32]u8 = undefined;
        try rig.say(try std.fmt.bufPrint(&b, "N={d}", .{updates}));
        _ = try rig.prompt(10_000);
        // Paste as one write, as a phone keyboard shortcut would.
        _ = try rig.client.typeBytes(tui);
        _ = try rig.client.typeBytes("\r");
        _ = try rig.see("AGENT RUN 4236", 10_000);
        rig.net.down.store(true, .release);
        try rig.run(5000);
        const bytes0 = rig.net.to_client.load(.monotonic);
        rig.net.down.store(false, .release);
        const report = try rig.see("REPORT-42", 12_000);
        const bytes = rig.net.to_client.load(.monotonic) - bytes0;
        try rig.run(300);
        const truth = rig.server.screen();
        const s = &rig.client.term.screen;
        emit("{{\"test\":\"tui\",\"updates\":{d},\"lane\":\"{s}\",\"seed\":{d},\"report_after_ms\":{f},\"kB_to_catch_up\":{d:.1},\"header_present\":{},\"screen_matches_app\":{},\"log_gaps\":{d}}}", .{
            updates,                               @tagName(lane),                                             seed,                                          num(report),
            @as(f64, @floatFromInt(bytes)) / 1000, s.contains("AGENT RUN 4236") and s.contains("plan: build"), rig.server.shells == 1 and s.cellsEql(&truth), rig.client.gaps,
        });
    }
}

/// What an open but unused terminal costs.
fn idle(lane: Lane, seed: u64) !void {
    const rig = try Rig.start(lane, lte, seed);
    defer rig.stop();
    try rig.run(2000);
    const d = rig.net.to_client.load(.monotonic);
    const u = rig.net.to_server.load(.monotonic);
    try rig.run(15_000);
    emit("{{\"test\":\"idle\",\"lane\":\"{s}\",\"seed\":{d},\"seconds\":15,\"bytes_down\":{d},\"bytes_up\":{d}}}", .{ @tagName(lane), seed, rig.net.to_client.load(.monotonic) - d, rig.net.to_server.load(.monotonic) - u });
}

fn overlayGlyphs(c: *const Client) usize {
    var n: usize = 0;
    const s = &c.term.screen;
    for (0..s.rows) |r| for (0..s.cols) |col| {
        if (c.visible(r, col) != s.cells[r][col].cp) n += 1;
    };
    return n;
}
fn typeWatched(rig: Rig, text: []const u8) !usize {
    var shown: usize = 0;
    for (text) |ch| {
        _ = try rig.client.typeBytes(&.{ch});
        const end = now() + 120;
        while (now() < end) {
            shown += overlayGlyphs(rig.client);
            try rig.tick();
        }
    }
    return shown;
}
/// Negative control: speculation must never reveal an unechoed password.
/// Positive control: the same detector does fire at an ordinary prompt.
fn secret(lane: Lane, seed: u64) !void {
    const rig = try Rig.start(lane, poor, seed);
    defer rig.stop();
    const open = try typeWatched(rig, ":_visible_text");
    _ = try rig.client.typeBytes("\r");
    _ = try rig.prompt(20_000);
    try rig.say("read -rsp 'Password: ' p; echo; echo \"got ${#p}\"");
    _ = try rig.see("Password:", 20_000);
    try rig.run(1500);
    const hidden = try typeWatched(rig, "correct horse");
    _ = try rig.client.typeBytes("\r");
    const ok = (try rig.see("got 13", 20_000)) != null;
    emit("{{\"test\":\"secret\",\"lane\":\"{s}\",\"seed\":{d},\"speculative_glyph_frames_normal\":{d},\"speculative_glyph_frames_password\":{d},\"password_on_screen\":{},\"received_intact\":{}}}", .{ @tagName(lane), seed, open, hidden, rig.client.term.screen.contains("horse"), ok });
}

/// Scrollback must be complete in every lane.
fn historyTest(lane: Lane, seed: u64) !void {
    const rig = try Rig.start(lane, lte, seed);
    defer rig.stop();
    try rig.say("seq -f 'line %g of the build log' 1 2000");
    _ = try rig.see("line 2000 of", 30_000);
    _ = try rig.prompt(10_000);
    const t = now();
    if (lane.design() == .sync) {
        rig.client.fetchHistory();
        while (rig.client.history.total() < rig.client.history_goal and now() - t < 60_000) try rig.tick();
    }
    const took = now() - t;
    rig.server.mutex.lock();
    defer rig.server.mutex.unlock();
    const want = rig.server.history.lines.items;
    const got = rig.client.history.lines.items;
    var same = want.len == got.len and want.len > 1900;
    if (same) for (want, got) |a, b| {
        same = same and std.mem.eql(u8, a, b);
    };
    emit("{{\"test\":\"history\",\"lane\":\"{s}\",\"seed\":{d},\"lines\":{d},\"complete\":{},\"fetch_ms\":{d:.1},\"kB_total\":{d:.1}}}", .{ @tagName(lane), seed, got.len, same, if (lane.design() == .sync) took else 0, @as(f64, @floatFromInt(rig.net.to_client.load(.monotonic))) / 1000 });
}

/// Same story for every lane, then the four phone screens as the user sees them.
fn demo() !void {
    var rigs: [lanes.len]Rig = undefined;
    for (lanes, &rigs) |lane, *r| r.* = try Rig.start(lane, lte, 1);
    const all = struct {
        fn run(rs: []const Rig, ms: f64) !void {
            const end = now() + ms;
            while (now() < end) for (rs) |r| try r.tick();
        }
    }.run;
    for (rigs) |r| try r.say("for i in 1 2 3 4 5; do echo agent step $i; sleep 0.6; done; echo RESULT: 42 tests passed");
    try all(&rigs, 1500);
    for (rigs) |r| r.net.down.store(true, .release);
    try all(&rigs, 3000);
    for (rigs) |r| r.net.down.store(false, .release);
    try all(&rigs, 5000);
    var buf: [8192]u8 = undefined;
    var w = std.fs.File.stdout().writer(&buf);
    for (rigs) |r| {
        try w.interface.print("---- {s}: 5 s after the network came back ----\n", .{@tagName(r.client.lane)});
        var text: [vt.max_cols * 4]u8 = undefined;
        const s = &r.client.term.screen;
        for (0..@min(s.rows, s.row + 1)) |i| try w.interface.print("| {s}\n", .{vt.rowText(s.cells[i][0..s.cols], &text)});
    }
    try w.interface.flush();
    for (rigs) |r| r.stop();
}

fn guarded(f: *const fn (Lane, u64) anyerror!void, name: []const u8, lane: Lane, seed: u64) void {
    f(lane, seed) catch |e| emit("{{\"test\":\"{s}\",\"lane\":\"{s}\",\"seed\":{d},\"error\":\"{s}\"}}", .{ name, @tagName(lane), seed, @errorName(e) });
}

pub fn main() !void {
    var args = std.process.args();
    _ = args.next();
    const which = args.next() orelse "all";
    const seeds = try std.fmt.parseInt(u64, args.next() orelse "3", 10);
    if (std.mem.eql(u8, which, "demo")) return demo();
    const Test = struct { []const u8, *const fn (Lane, u64) anyerror!void };
    const tests = [_]Test{ .{ "typing", typing }, .{ "flood", flood }, .{ "drop", drop }, .{ "tui", agentUi }, .{ "idle", idle }, .{ "secret", secret }, .{ "history", historyTest } };
    var matched = false;
    for (tests) |t| if (std.mem.eql(u8, which, "all") or std.mem.eql(u8, which, t[0])) {
        matched = true;
        for (1..seeds + 1) |seed| {
            // The lanes run side by side so they share whatever the host is doing.
            var threads: [lanes.len]std.Thread = undefined;
            for (lanes, &threads) |lane, *th| th.* = try std.Thread.spawn(.{ .stack_size = 64 * 1024 * 1024 }, guarded, .{ t[1], t[0], lane, seed });
            for (threads) |th| th.join();
        }
    };
    if (!matched) return error.UnknownTest;
}
