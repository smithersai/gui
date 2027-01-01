const std = @import("std");
const builtin = @import("builtin");

const posix = std.posix;

const fd_passing = @import("fd_passing");

const buffer_size: usize = 32 * 1024;
// Attach payload now carries a base64-encoded scrollback replay so the
// client can restore prior terminal state (tmux-style). Size the buffer
// to fit ~256 KiB of raw scrollback plus base64 overhead and JSON wrapping.
const attach_payload_max: usize = 512 * 1024;

var g_saved_termios: ?posix.termios = null;
var g_saved_termios_fd: posix.fd_t = 0;
var g_winch_flag = std.atomic.Value(bool).init(false);
var g_socket_path_for_signals: ?[]const u8 = null;
var g_session_id_for_signals: ?[]const u8 = null;

pub fn main() !void {
    var dbg: std.heap.DebugAllocator(.{}) = .init;
    const allocator = dbg.allocator();
    defer _ = dbg.deinit();

    const argv = try std.process.argsAlloc(allocator);
    defer std.process.argsFree(allocator, argv);

    var session_id: ?[]const u8 = null;
    var explicit_socket_path: ?[]const u8 = null;
    var spawn_daemon = false;

    var i: usize = 1;
    while (i < argv.len) : (i += 1) {
        const a = argv[i];
        if (std.mem.eql(u8, a, "--socket")) {
            i += 1;
            if (i >= argv.len) return fail("missing value for --socket", .{});
            explicit_socket_path = argv[i];
        } else if (std.mem.eql(u8, a, "--spawn-daemon")) {
            spawn_daemon = true;
        } else if (std.mem.eql(u8, a, "--help") or std.mem.eql(u8, a, "-h")) {
            try printUsage();
            return;
        } else if (a.len > 0 and a[0] == '-') {
            return fail("unknown flag: {s}", .{a});
        } else if (session_id == null) {
            session_id = a;
        } else {
            return fail("unexpected argument: {s}", .{a});
        }
    }

    const sid = session_id orelse return fail("session_id is required", .{});

    const path = if (explicit_socket_path) |value|
        try allocator.dupe(u8, value)
    else
        try resolveSocketPath(allocator);
    defer allocator.free(path);

    const socket_fd = try connectWithRetry(allocator, path, spawn_daemon);
    defer posix.close(socket_fd);

    // Send attach request.
    const attach_req = try attachRequest(allocator, sid);
    defer allocator.free(attach_req);
    try writeAll(socket_fd, attach_req);

    var reader: fd_passing.MessageReader = .init(allocator, socket_fd, attach_payload_max);
    defer reader.deinit();
    const response = try readAttachResponse(allocator, &reader);
    defer response.deinit();

    if (response.value.@"error") |rpc_error| {
        try stderrWrite("session-connect: ");
        try stderrWrite(rpc_error.message);
        try stderrWrite("\n");
        std.process.exit(1);
    }
    const pty_fd = reader.fd orelse return error.MissingFileDescriptor;

    const stdin_fd: posix.fd_t = 0;
    const stdout_fd: posix.fd_t = 1;

    const stdin_is_tty = posix.isatty(stdin_fd);
    if (stdin_is_tty) try enterRawMode(stdin_fd);
    defer restoreTermios();

    // Install signal handlers.
    g_socket_path_for_signals = path;
    g_session_id_for_signals = sid;
    installSigwinchHandler();
    installExitRestoreHandlers();

    // Replay any prior scrollback the daemon captured while we were
    // detached. This is what makes reattach feel tmux-like: the previously
    // rendered Claude Code / shell output is redrawn instead of disappearing.
    if (response.value.result) |result| replayScrollback(allocator, result.replayBase64, stdout_fd) catch {};

    // Send an initial resize from our terminal's current size, if known.
    sendResize(allocator, path, sid, stdout_fd) catch {};

    runLoop(stdin_fd, stdout_fd, pty_fd, socket_fd, allocator, path, sid) catch |err| {
        restoreTermios();
        var ebuf: [256]u8 = undefined;
        var ew = std.fs.File.stderr().writer(&ebuf);
        ew.interface.print("session-connect: {s}\n", .{@errorName(err)}) catch {};
        ew.interface.flush() catch {};
        std.process.exit(1);
    };
}

fn runLoop(
    stdin_fd: posix.fd_t,
    stdout_fd: posix.fd_t,
    pty_fd: posix.fd_t,
    socket_fd: posix.fd_t,
    allocator: std.mem.Allocator,
    socket_path: []const u8,
    session_id: []const u8,
) !void {
    var daemon_fd = socket_fd;
    var buf: [buffer_size]u8 = undefined;

    while (true) {
        if (g_winch_flag.swap(false, .seq_cst)) {
            sendResize(allocator, socket_path, session_id, stdout_fd) catch {};
        }

        var fds = [_]posix.pollfd{
            .{ .fd = stdin_fd, .events = posix.POLL.IN, .revents = 0 },
            .{ .fd = pty_fd, .events = posix.POLL.IN, .revents = 0 },
            .{ .fd = daemon_fd, .events = posix.POLL.IN, .revents = 0 },
        };
        const ready = try pollInterruptible(&fds, 1000);
        if (ready == 0) continue;

        // The daemon pushes notifications on this connection. Discard them so
        // they don't fill the socket. The PTY outlives the daemon, so keep
        // going if it closes; poll ignores a negative descriptor.
        if (fds[2].revents != 0) {
            const n = posix.read(daemon_fd, &buf) catch 0;
            if (n == 0) daemon_fd = -1;
        }

        if ((fds[1].revents & posix.POLL.IN) != 0) {
            const n = posix.read(pty_fd, &buf) catch |err| switch (err) {
                error.InputOutput => return, // EIO on master after child exits
                error.WouldBlock => 0,
                else => return err,
            };
            if (n == 0) return; // EOF
            try writeAllFd(stdout_fd, buf[0..n]);
        }

        if ((fds[1].revents & (posix.POLL.HUP | posix.POLL.ERR)) != 0) {
            // Unread output can remain after a hangup. Keep reading until EOF
            // or EIO, and stop forwarding input to the closed PTY.
            if ((fds[1].revents & posix.POLL.IN) == 0) return;
            continue;
        }

        if ((fds[0].revents & posix.POLL.IN) != 0) {
            const n = posix.read(stdin_fd, &buf) catch |err| switch (err) {
                error.WouldBlock => 0,
                else => return err,
            };
            if (n == 0) {
                // stdin closed: shut down write side of PTY, keep draining output.
                // Simpler: exit.
                return;
            }
            try writeAllFd(pty_fd, buf[0..n]);
        }

        // Unread input can remain after a hangup; a read of zero ends the loop.
        if ((fds[0].revents & (posix.POLL.HUP | posix.POLL.ERR)) != 0 and (fds[0].revents & posix.POLL.IN) == 0) return;
    }
}

/// Like `posix.poll`, but reports no ready descriptors when a signal arrives
/// instead of retrying, so the caller can act on the signal promptly.
fn pollInterruptible(fds: []posix.pollfd, timeout_ms: c_int) !usize {
    const rc = std.c.poll(fds.ptr, @intCast(fds.len), timeout_ms);
    return switch (posix.errno(rc)) {
        .SUCCESS => @as(usize, @intCast(rc)),
        .INTR => 0,
        .NOMEM => error.SystemResources,
        else => |err| posix.unexpectedErrno(err),
    };
}

fn connectWithRetry(allocator: std.mem.Allocator, path: []const u8, spawn_daemon: bool) !posix.fd_t {
    if (tryConnect(path)) |fd| return fd else |err| switch (err) {
        error.ConnectionRefused, error.FileNotFound => {
            if (!spawn_daemon) return err;
        },
        else => return err,
    }

    try spawnDaemonDetached(allocator, path);

    const deadline_ms = std.time.milliTimestamp() + 2000;
    while (std.time.milliTimestamp() < deadline_ms) {
        if (tryConnect(path)) |fd| return fd else |err| switch (err) {
            error.ConnectionRefused, error.FileNotFound => {
                std.Thread.sleep(50 * std.time.ns_per_ms);
            },
            else => return err,
        }
    }
    return error.DaemonUnavailable;
}

fn tryConnect(path: []const u8) !posix.fd_t {
    const fd = try posix.socket(posix.AF.UNIX, posix.SOCK.STREAM | posix.SOCK.CLOEXEC, 0);
    errdefer posix.close(fd);
    const address = std.net.Address.initUnix(path) catch return error.FileNotFound;
    try posix.connect(fd, &address.any, address.getOsSockLen());
    return fd;
}

fn spawnDaemonDetached(allocator: std.mem.Allocator, socket_path: []const u8) !void {
    // Locate the daemon binary by looking next to our own executable.
    const self_path = std.fs.selfExePathAlloc(allocator) catch |err| return err;
    defer allocator.free(self_path);
    const dir = std.fs.path.dirname(self_path) orelse ".";
    const daemon_path = try std.fs.path.join(allocator, &.{ dir, "smithers-session-daemon" });
    defer allocator.free(daemon_path);

    const pid = try posix.fork();
    if (pid != 0) return;

    // Child: detach and exec.
    _ = std.c.setsid();
    // Redirect stdio to /dev/null.
    const devnull = posix.open("/dev/null", .{ .ACCMODE = .RDWR }, 0) catch std.c._exit(127);
    _ = std.c.dup2(devnull, 0);
    _ = std.c.dup2(devnull, 1);
    _ = std.c.dup2(devnull, 2);
    if (devnull > 2) posix.close(devnull);

    const daemon_z = allocator.dupeZ(u8, daemon_path) catch std.c._exit(127);
    const socket_flag_z = allocator.dupeZ(u8, "--socket") catch std.c._exit(127);
    const path_z = allocator.dupeZ(u8, socket_path) catch std.c._exit(127);
    const argv = [_:null]?[*:0]const u8{ daemon_z.ptr, socket_flag_z.ptr, path_z.ptr };
    const envp: [*:null]const ?[*:0]const u8 = @ptrCast(std.c.environ);
    posix.execvpeZ(daemon_z.ptr, &argv, envp) catch {};
    std.c._exit(127);
}

fn enterRawMode(fd: posix.fd_t) !void {
    const current = posix.tcgetattr(fd) catch |err| switch (err) {
        error.NotATerminal => return,
        else => return err,
    };
    g_saved_termios = current;
    g_saved_termios_fd = fd;

    var raw = current;
    // Input: disable CR/NL translation, parity, strip, XON/XOFF.
    raw.iflag.BRKINT = false;
    raw.iflag.ICRNL = false;
    raw.iflag.INPCK = false;
    raw.iflag.ISTRIP = false;
    raw.iflag.IXON = false;
    // Output: disable post-processing (we forward bytes verbatim).
    raw.oflag.OPOST = false;
    // Local: disable echo, canonical mode, signal generation, extended input.
    raw.lflag.ECHO = false;
    raw.lflag.ECHONL = false;
    raw.lflag.ICANON = false;
    raw.lflag.ISIG = false;
    raw.lflag.IEXTEN = false;

    try posix.tcsetattr(fd, .FLUSH, raw);
}

fn restoreTermios() void {
    if (g_saved_termios) |saved| {
        posix.tcsetattr(g_saved_termios_fd, .FLUSH, saved) catch {};
        g_saved_termios = null;
    }
}

fn winchHandler(_: c_int) callconv(.c) void {
    g_winch_flag.store(true, .seq_cst);
}

fn exitRestoreHandler(sig: c_int) callconv(.c) void {
    restoreTermios();
    // Reset to default and re-raise so the default action takes effect.
    var dfl: posix.Sigaction = undefined;
    @memset(std.mem.asBytes(&dfl), 0);
    dfl.handler = .{ .handler = null };
    dfl.mask = std.mem.zeroes(posix.sigset_t);
    dfl.flags = 0;
    posix.sigaction(@intCast(sig), &dfl, null);
    _ = std.c.raise(sig);
}

fn installSigwinchHandler() void {
    var act: posix.Sigaction = undefined;
    @memset(std.mem.asBytes(&act), 0);
    act.handler = .{ .handler = winchHandler };
    act.mask = std.mem.zeroes(posix.sigset_t);
    act.flags = 0;
    posix.sigaction(std.c.SIG.WINCH, &act, null);
}

fn installExitRestoreHandlers() void {
    // Restore termios before the default action takes us down. Raw mode turns
    // off ISIG, so control keys still reach the child through pty_fd; these
    // handlers cover signals sent to this process.
    var act: posix.Sigaction = undefined;
    @memset(std.mem.asBytes(&act), 0);
    act.handler = .{ .handler = exitRestoreHandler };
    act.mask = std.mem.zeroes(posix.sigset_t);
    act.flags = 0;
    posix.sigaction(std.c.SIG.HUP, &act, null);
    posix.sigaction(std.c.SIG.PIPE, &act, null);
    posix.sigaction(std.c.SIG.QUIT, &act, null);
    // A parent may start us with INT or TERM ignored; leave those alone.
    for ([_]u8{ std.c.SIG.INT, std.c.SIG.TERM }) |sig| {
        var current: posix.Sigaction = undefined;
        posix.sigaction(sig, null, &current);
        if (current.handler.handler == posix.SIG.IGN) continue;
        posix.sigaction(sig, &act, null);
    }
}

fn attachRequest(allocator: std.mem.Allocator, session_id: []const u8) ![]u8 {
    return std.fmt.allocPrint(
        allocator,
        "{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.attach\",\"params\":{{\"sessionId\":{f}}}}}\n",
        .{std.json.fmt(session_id, .{})},
    );
}

fn resizeRequest(allocator: std.mem.Allocator, session_id: []const u8, cols: u16, rows: u16) ![]u8 {
    return std.fmt.allocPrint(
        allocator,
        "{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.resize\",\"params\":{{\"sessionId\":{f},\"cols\":{d},\"rows\":{d}}}}}\n",
        .{ std.json.fmt(session_id, .{}), cols, rows },
    );
}

fn sendResize(
    allocator: std.mem.Allocator,
    socket_path: []const u8,
    session_id: []const u8,
    tty_fd: posix.fd_t,
) !void {
    var wsz: posix.winsize = undefined;
    const req = tiocgwinsz();
    if (std.c.ioctl(tty_fd, @as(c_int, @bitCast(@as(u32, @truncate(req)))), &wsz) != 0) return;
    if (wsz.col == 0 or wsz.row == 0) return;

    const fd = tryConnect(socket_path) catch return;
    defer posix.close(fd);

    const msg = try resizeRequest(allocator, session_id, wsz.col, wsz.row);
    defer allocator.free(msg);
    writeAll(fd, msg) catch {};
    // Drain response (best-effort; we don't care about the body).
    var drain: [256]u8 = undefined;
    _ = posix.read(fd, &drain) catch {};
}

// Mirrors daemon.zig::socketPath. Keep in sync.
fn resolveSocketPath(allocator: std.mem.Allocator) ![]u8 {
    if (std.posix.getenv("XDG_RUNTIME_DIR")) |xdg| {
        if (xdg.len > 0) return std.fs.path.join(allocator, &.{ xdg, "smithers-sessions.sock" });
    }
    const home = std.posix.getenv("HOME") orelse "/tmp";
    return std.fs.path.join(allocator, &.{ home, ".smithers", "sessions.sock" });
}

fn tiocgwinsz() usize {
    return switch (builtin.os.tag) {
        .macos, .ios, .tvos, .watchos, .visionos => 0x40087468,
        else => 0x5413, // TIOCGWINSZ on Linux
    };
}

fn writeAll(fd: posix.fd_t, bytes: []const u8) !void {
    var offset: usize = 0;
    while (offset < bytes.len) {
        const n = posix.write(fd, bytes[offset..]) catch |err| switch (err) {
            error.WouldBlock => continue,
            else => return err,
        };
        if (n == 0) return error.WriteZero;
        offset += n;
    }
}

fn writeAllFd(fd: posix.fd_t, bytes: []const u8) !void {
    return writeAll(fd, bytes);
}

const AttachResponse = struct {
    method: ?[]const u8 = null,
    @"error": ?struct { message: []const u8 } = null,
    result: ?struct { replayBase64: []const u8 = "" } = null,
};

/// The daemon pushes notifications on every connection, so one can come before
/// the response. Unlike a response, it names a method.
fn readAttachResponse(
    allocator: std.mem.Allocator,
    reader: *fd_passing.MessageReader,
) !std.json.Parsed(AttachResponse) {
    while (true) {
        const response = try std.json.parseFromSlice(AttachResponse, allocator, try reader.next(), .{
            .ignore_unknown_fields = true,
            .allocate = .alloc_always,
        });
        if (response.value.method == null) return response;
        response.deinit();
    }
}

/// Decode the attach response's `replayBase64` and write the raw bytes to
/// `out_fd` so the terminal redraws the prior session state.
fn replayScrollback(
    allocator: std.mem.Allocator,
    encoded: []const u8,
    out_fd: posix.fd_t,
) !void {
    const decoder = std.base64.standard.Decoder;
    const decoded_len = decoder.calcSizeForSlice(encoded) catch return;
    if (decoded_len == 0) return;
    const decoded = try allocator.alloc(u8, decoded_len);
    defer allocator.free(decoded);
    decoder.decode(decoded, encoded) catch return;
    try writeAllFd(out_fd, decoded);
}

fn stderrWrite(bytes: []const u8) !void {
    var buf: [1024]u8 = undefined;
    var w = std.fs.File.stderr().writer(&buf);
    try w.interface.writeAll(bytes);
    try w.interface.flush();
}

fn fail(comptime fmt: []const u8, args: anytype) error{InvalidArguments} {
    var buf: [1024]u8 = undefined;
    var w = std.fs.File.stderr().writer(&buf);
    w.interface.print("session-connect: " ++ fmt ++ "\n", args) catch {};
    w.interface.flush() catch {};
    return error.InvalidArguments;
}

fn printUsage() !void {
    var buf: [1024]u8 = undefined;
    var w = std.fs.File.stderr().writer(&buf);
    try w.interface.writeAll(
        \\Usage: smithers-session-connect <session_id> [--socket PATH] [--spawn-daemon]
        \\
    );
    try w.interface.flush();
}

test "tiocgwinsz encodes the platform ioctl" {
    const req = tiocgwinsz();
    try std.testing.expect(req != 0);
}

fn testSocketPair() ![2]std.c.fd_t {
    var sockets: [2]std.c.fd_t = undefined;
    if (std.c.socketpair(std.c.AF.UNIX, std.c.SOCK.STREAM, 0, &sockets) != 0) return error.SkipZigTest;
    return sockets;
}

test "attach response keeps a large replay that follows a notification" {
    const allocator = std.testing.allocator;
    const sockets = try testSocketPair();
    defer posix.close(sockets[1]);

    const replay = try allocator.alloc(u8, 349_528);
    defer allocator.free(replay);
    @memset(replay, 'A');
    const line = try std.fmt.allocPrint(
        allocator,
        "{{\"id\":1,\"result\":{{\"id\":\"s1\",\"title\":\"error\",\"replayBase64\":\"{s}\"}}}}\n",
        .{replay},
    );
    defer allocator.free(line);

    const sender = try std.Thread.spawn(.{}, struct {
        fn run(fd: posix.fd_t, payload: []const u8) void {
            defer posix.close(fd);
            writeAll(fd, "{\"method\":\"session_exited\",\"params\":{\"sessionId\":\"s0\"}}\n") catch return;
            fd_passing.sendFd(fd, fd, payload) catch return;
        }
    }.run, .{ sockets[0], line });
    defer sender.join();

    var reader: fd_passing.MessageReader = .init(allocator, sockets[1], attach_payload_max);
    defer reader.deinit();
    const response = try readAttachResponse(allocator, &reader);
    defer response.deinit();
    try std.testing.expect(reader.fd != null);
    // A session may be titled "error".
    try std.testing.expect(response.value.@"error" == null);
    try std.testing.expectEqualStrings(replay, response.value.result.?.replayBase64);
}

test "attach error is reported without a descriptor" {
    const allocator = std.testing.allocator;
    const sockets = try testSocketPair();
    defer for (sockets) |fd| posix.close(fd);
    try writeAll(sockets[0], "{\"id\":1,\"error\":{\"code\":-32000,\"message\":\"session not found\"}}\n");

    var reader: fd_passing.MessageReader = .init(allocator, sockets[1], attach_payload_max);
    defer reader.deinit();
    const response = try readAttachResponse(allocator, &reader);
    defer response.deinit();
    try std.testing.expectEqualStrings("session not found", response.value.@"error".?.message);
}

fn testPayload() [40 * 1024]u8 {
    var payload: [40 * 1024]u8 = undefined;
    for (&payload, 0..) |*byte, i| byte.* = @truncate(i);
    return payload;
}

fn testRunLoop(in: posix.fd_t, out: posix.fd_t, pty_fd: posix.fd_t, close_fd: posix.fd_t) void {
    defer posix.close(close_fd);
    runLoop(in, out, pty_fd, -1, std.testing.allocator, "", "") catch {};
}

fn expectUntilEof(fd: posix.fd_t, expected: []const u8) !void {
    var received: std.ArrayList(u8) = .empty;
    defer received.deinit(std.testing.allocator);
    var buf: [4096]u8 = undefined;
    while (true) {
        const n = try posix.read(fd, &buf);
        if (n == 0) break;
        try received.appendSlice(std.testing.allocator, buf[0..n]);
    }
    try std.testing.expectEqualSlices(u8, expected, received.items);
}

test "runLoop forwards all output pending when the PTY hangs up" {
    const payload = testPayload();
    const stdin = try posix.pipe();
    defer for (stdin) |fd| posix.close(fd);
    const stdout = try posix.pipe();
    defer posix.close(stdout[0]);
    const pty = try posix.pipe();
    defer posix.close(pty[0]);
    try writeAll(pty[1], &payload);
    posix.close(pty[1]);

    const loop = try std.Thread.spawn(.{}, testRunLoop, .{ stdin[0], stdout[1], pty[0], stdout[1] });
    defer loop.join();
    try expectUntilEof(stdout[0], &payload);
}

test "runLoop forwards all piped input after the writer closes" {
    const payload = testPayload();
    const stdin = try posix.pipe();
    defer posix.close(stdin[0]);
    try writeAll(stdin[1], &payload);
    posix.close(stdin[1]);
    const pty = try testSocketPair();
    defer posix.close(pty[1]);

    const loop = try std.Thread.spawn(.{}, testRunLoop, .{ stdin[0], @as(posix.fd_t, -1), pty[0], pty[0] });
    defer loop.join();
    try expectUntilEof(pty[1], &payload);
}

test "pollInterruptible returns when a signal arrives" {
    var saved: posix.Sigaction = undefined;
    posix.sigaction(std.c.SIG.WINCH, null, &saved);
    defer posix.sigaction(std.c.SIG.WINCH, &saved, null);
    installSigwinchHandler();
    defer g_winch_flag.store(false, .seq_cst);

    const parent = std.c.getpid();
    const child = try posix.fork();
    if (child == 0) {
        std.Thread.sleep(100 * std.time.ns_per_ms);
        posix.kill(parent, std.c.SIG.WINCH) catch {};
        std.c._exit(0);
    }
    defer _ = posix.waitpid(child, 0);

    var fds = [_]posix.pollfd{.{ .fd = -1, .events = posix.POLL.IN, .revents = 0 }};
    const started = std.time.milliTimestamp();
    try std.testing.expectEqual(@as(usize, 0), try pollInterruptible(&fds, 5000));
    try std.testing.expect(std.time.milliTimestamp() - started < 2500);
    try std.testing.expect(g_winch_flag.load(.seq_cst));
}

test "exit restore handlers cover INT and TERM but not ignored signals" {
    const signals = [_]u8{ std.c.SIG.HUP, std.c.SIG.PIPE, std.c.SIG.QUIT, std.c.SIG.INT, std.c.SIG.TERM };
    var saved: [signals.len]posix.Sigaction = undefined;
    for (signals, &saved) |sig, *old| posix.sigaction(sig, null, old);
    defer for (signals, &saved) |sig, *old| posix.sigaction(sig, old, null);

    const expected: ?posix.Sigaction.handler_fn = exitRestoreHandler;
    for ([_]u8{ std.c.SIG.INT, std.c.SIG.TERM }) |sig| {
        var act: posix.Sigaction = .{
            .handler = .{ .handler = posix.SIG.DFL },
            .mask = posix.sigemptyset(),
            .flags = 0,
        };
        var current: posix.Sigaction = undefined;
        posix.sigaction(sig, &act, null);
        installExitRestoreHandlers();
        posix.sigaction(sig, null, &current);
        try std.testing.expect(current.handler.handler == expected);

        act.handler = .{ .handler = posix.SIG.IGN };
        posix.sigaction(sig, &act, null);
        installExitRestoreHandlers();
        posix.sigaction(sig, null, &current);
        try std.testing.expect(current.handler.handler == posix.SIG.IGN);
    }
}

test "requests escape the session id" {
    const allocator = std.testing.allocator;
    const id = "a\"b\\c";
    const attach = try attachRequest(allocator, id);
    defer allocator.free(attach);
    const resize = try resizeRequest(allocator, id, 80, 24);
    defer allocator.free(resize);

    const Request = struct { params: struct { sessionId: []const u8 } };
    for ([_][]const u8{ attach, resize }) |request| {
        const parsed = try std.json.parseFromSlice(Request, allocator, request, .{ .ignore_unknown_fields = true });
        defer parsed.deinit();
        try std.testing.expectEqualStrings(id, parsed.value.params.sessionId);
    }
}

test "runLoop drains daemon notifications and survives the daemon closing" {
    const sockets = try testSocketPair();
    defer posix.close(sockets[1]);
    // Fail instead of hanging when nothing reads the other end.
    const timeout: posix.timeval = .{ .sec = 2, .usec = 0 };
    try posix.setsockopt(sockets[0], posix.SOL.SOCKET, posix.SO.SNDTIMEO, std.mem.asBytes(&timeout));
    const stdin = try posix.pipe();
    defer for (stdin) |fd| posix.close(fd);
    const stdout = try posix.pipe();
    defer for (stdout) |fd| posix.close(fd);
    const pty = try posix.pipe();
    defer posix.close(pty[0]);

    const loop = try std.Thread.spawn(.{}, struct {
        fn run(in: posix.fd_t, out: posix.fd_t, pty_fd: posix.fd_t, socket_fd: posix.fd_t) void {
            runLoop(in, out, pty_fd, socket_fd, std.testing.allocator, "", "") catch {};
        }
    }.run, .{ stdin[0], stdout[1], pty[0], sockets[1] });
    defer loop.join();
    defer posix.close(pty[1]);

    {
        defer posix.close(sockets[0]);
        const chunk = [_]u8{'n'} ** 4096;
        for (0..256) |_| {
            if (try posix.write(sockets[0], &chunk) != chunk.len) return error.NotDrained;
        }
    }
    try writeAll(pty[1], "still attached");
    var buf: [32]u8 = undefined;
    const n = try posix.read(stdout[0], &buf);
    try std.testing.expectEqualStrings("still attached", buf[0..n]);
}
