//! Loopback terminal server implementing the three designs side by side.
//!
//!   raw     what the backend is documented to do today: one shell per
//!           WebSocket, killed when the socket closes, raw output bytes
//!   replay  best evolution of that: the shell survives, output is a byte log
//!           resumed by offset, input carries offsets so nothing is doubled
//!   sync    the shell survives and the server owns the screen; clients are
//!           sent differences between screen states, over a WebSocket or UDP

const std = @import("std");
const posix = std.posix;
const ws = @import("ws_pty");
const vt = @import("vt.zig");
const sync = @import("sync.zig");
const link = @import("link.zig");
const now = link.now;

pub const Design = enum { raw, replay, sync };
pub const Carrier = enum { websocket, udp };

/// How long the application gets to echo before silence counts as an answer.
const echo_grace_ms = 50;
/// Unsent bytes the server lets a slow WebSocket accumulate before it stops
/// reading the PTY.
const backlog_limit = 64 * 1024;
pub const replay_log = 256 * 1024;
/// The replay lane bounds its queue with acknowledgements: smaller makes ^C
/// quicker, larger makes catching up quicker.
const replay_window = 32 * 1024;
const replay_backlog = 16 * 1024;
/// Screen updates allowed in flight, in bytes. Keeps queues, and so ^C, short.
const sync_window = 8 * 1024;
const datagram = 1200;

extern "c" fn forkpty(master: *c_int, name: ?[*]u8, termios: ?*const anyopaque, size: ?*const posix.winsize) c_int;

const Pty = struct {
    fd: posix.fd_t = -1,
    pid: posix.pid_t = 0,

    fn spawn(self: *Pty, argv: [*:null]const ?[*:0]const u8, cwd: [:0]const u8, cols: u8, rows: u8) !void {
        const size = posix.winsize{ .row = rows, .col = cols, .xpixel = 0, .ypixel = 0 };
        var fd: c_int = -1;
        const pid = forkpty(&fd, null, null, &size);
        if (pid < 0) return error.ForkPty;
        if (pid == 0) {
            const env = [_:null]?[*:0]const u8{ "PATH=/usr/bin:/bin", "TERM=xterm-256color", "LANG=C.UTF-8", "PS1=$ ", "HISTFILE=/dev/null", "BASH_SILENCE_DEPRECATION_WARNING=1" };
            _ = std.c.chdir(cwd);
            _ = std.c.execve(argv[0].?, argv, &env);
            std.c._exit(127);
        }
        self.* = .{ .fd = fd, .pid = pid };
        const flags = try posix.fcntl(fd, posix.F.GETFL, 0);
        _ = try posix.fcntl(fd, posix.F.SETFL, flags | @as(usize, @as(u32, @bitCast(posix.O{ .NONBLOCK = true }))));
        _ = try posix.fcntl(fd, posix.F.SETFD, posix.FD_CLOEXEC);
    }
    fn kill(self: *Pty) void {
        if (self.fd < 0) return;
        posix.close(self.fd); // hangs up the session, as ending SSH does
        posix.kill(-self.pid, posix.SIG.HUP) catch {};
        posix.kill(-self.pid, posix.SIG.KILL) catch {};
        _ = posix.waitpid(self.pid, 0);
        self.fd = -1;
    }
    fn resize(self: *Pty, cols: u8, rows: u8) void {
        const size = posix.winsize{ .row = rows, .col = cols, .xpixel = 0, .ypixel = 0 };
        _ = std.c.ioctl(self.fd, posix.T.IOCSWINSZ, &size);
    }
};

const SentState = struct { num: u32, at: f64, bytes: usize, screen: vt.Screen };

pub const Server = struct {
    allocator: std.mem.Allocator,
    design: Design,
    carrier: Carrier,
    argv: [*:null]const ?[*:0]const u8,
    cwd: [:0]const u8,
    session: u64,
    socket: posix.socket_t,
    port: u16,
    thread: ?std.Thread = null,
    stopping: std.atomic.Value(bool) = .init(false),

    /// Guards everything a test reads while the server runs.
    mutex: std.Thread.Mutex = .{},
    term: vt.Terminal,
    history: vt.History,
    pty: Pty = .{},
    shells: usize = 0,
    pty_bytes: u64 = 0,
    /// Every input byte handed to a shell, for exactly-once checks.
    input_log: std.ArrayList(u8) = .empty,

    // Connection (websocket carriers).
    conn: posix.socket_t = -1,
    upgraded: bool = false,
    rx: std.ArrayList(u8) = .empty,
    tx: std.ArrayList(u8) = .empty,
    tx_pos: usize = 0,

    // Input accounting (replay and sync).
    input_seen: u64 = 0,
    echo_ack: u64 = 0,
    pending_echo: std.ArrayList(struct { end: u64, at: f64 }) = .empty,
    acks_dirty: bool = false,
    accepted_at: f64 = 0,

    // Replay log.
    log: std.ArrayList(u8) = .empty,
    log_base: u64 = 0,
    log_sent: u64 = 0,
    log_acked: u64 = 0,

    // Sync.
    peer: ?std.net.Address = null,
    states: std.ArrayList(SentState) = .empty,
    next_num: u32 = 1,
    sent_version: u64 = 0,
    ts_echo: u32 = 0,
    ts_at: f64 = 0,
    srtt: f64 = 100,
    last_send: f64 = 0,
    history_want: ?u32 = null,

    pub fn start(a: std.mem.Allocator, design: Design, carrier: Carrier, session: u64, argv: [*:null]const ?[*:0]const u8, cwd: [:0]const u8, cols: u8, rows: u8) !*Server {
        const l = try link.listen(if (carrier == .udp) posix.SOCK.DGRAM else posix.SOCK.STREAM);
        if (carrier == .websocket) link.smallBuffers(l.fd);
        const self = try a.create(Server);
        self.* = .{
            .allocator = a,
            .design = design,
            .carrier = carrier,
            .argv = argv,
            .cwd = cwd,
            .session = session,
            .socket = l.fd,
            .port = l.port,
            .history = .{ .allocator = a },
            .term = undefined,
        };
        self.term = .init(cols, rows, &self.history);
        // State 0 is the blank default screen every client starts from.
        try self.states.append(a, .{ .num = 0, .at = 0, .bytes = 0, .screen = .{} });
        if (design != .raw) try self.spawn();
        self.thread = try std.Thread.spawn(.{}, run, .{self});
        return self;
    }

    pub fn stop(self: *Server) void {
        self.stopping.store(true, .release);
        self.thread.?.join();
        self.pty.kill();
        self.dropConn();
        posix.close(self.socket);
        self.history.deinit();
        const a = self.allocator;
        inline for (.{ &self.input_log, &self.rx, &self.tx, &self.pending_echo, &self.log, &self.states }) |l| l.deinit(a);
        a.destroy(self);
    }

    pub fn screen(self: *Server) vt.Screen {
        self.mutex.lock();
        defer self.mutex.unlock();
        return self.term.screen;
    }

    fn spawn(self: *Server) !void {
        self.pty.kill();
        self.history.clear();
        self.term = .init(self.term.screen.cols, self.term.screen.rows, &self.history);
        try self.pty.spawn(self.argv, self.cwd, self.term.screen.cols, self.term.screen.rows);
        self.shells += 1;
    }

    fn run(self: *Server) void {
        self.loop() catch |e| std.debug.panic("server: {}", .{e});
    }

    fn loop(self: *Server) !void {
        const ws_carrier = self.carrier == .websocket;
        while (!self.stopping.load(.acquire)) {
            // A byte stream must not outrun the socket; a screen may.
            const throttled = self.conn >= 0 and self.backlogged();
            const read_pty = self.pty.fd >= 0 and (self.design == .sync or !throttled);
            var fds = [_]posix.pollfd{
                .{ .fd = self.socket, .events = posix.POLL.IN, .revents = 0 },
                .{ .fd = self.conn, .events = posix.POLL.IN | @as(i16, if (self.unsent() > 0) posix.POLL.OUT else 0), .revents = 0 },
                .{ .fd = if (read_pty) self.pty.fd else -1, .events = posix.POLL.IN, .revents = 0 },
            };
            _ = try posix.poll(&fds, 2);
            self.mutex.lock();
            defer self.mutex.unlock();

            if (fds[0].revents != 0) {
                if (ws_carrier) {
                    const fd = posix.accept(self.socket, null, null, posix.SOCK.NONBLOCK | posix.SOCK.CLOEXEC) catch -1;
                    if (fd >= 0) {
                        self.dropConn();
                        link.smallBuffers(fd);
                        self.conn = fd;
                        continue;
                    }
                } else try self.readDatagrams();
            }
            if (fds[1].revents & ~@as(i16, posix.POLL.OUT) != 0) try self.readConn();
            if (fds[2].revents != 0) try self.readPty();
            self.settleEchoes();
            switch (self.design) {
                .raw => {},
                .replay => try self.pumpReplay(),
                .sync => try self.pumpSync(),
            }
            self.flush();
        }
    }

    fn backlogged(self: *const Server) bool {
        return self.unsent() >= @as(usize, if (self.design == .replay) replay_backlog else backlog_limit);
    }
    fn unsent(self: *const Server) usize {
        var n = self.tx.items.len - self.tx_pos;
        if (self.design == .replay) n += @intCast(self.log_base + self.log.items.len - self.log_sent);
        return n;
    }

    // --- PTY -------------------------------------------------------------

    fn readPty(self: *Server) !void {
        var buf: [16 * 1024]u8 = undefined;
        // Bounded so a flood cannot starve input handling.
        for (0..16) |_| {
            const n = posix.read(self.pty.fd, &buf) catch |e| switch (e) {
                error.WouldBlock => return,
                else => return self.pty.kill(), // EIO: the shell exited
            };
            if (n == 0) return self.pty.kill();
            const bytes = buf[0..n];
            self.pty_bytes += n;
            self.term.feed(bytes);
            switch (self.design) {
                .raw => try self.frame(.binary, bytes),
                .replay => {
                    try self.log.appendSlice(self.allocator, bytes);
                    // Trim lazily: keep between 1x and 2x the nominal size.
                    if (self.log.items.len > 2 * replay_log) {
                        const cut = self.log.items.len - replay_log;
                        self.log.replaceRangeAssumeCapacity(0, cut, &.{});
                        self.log_base += cut;
                    }
                },
                .sync => {},
            }
            if (self.design != .sync and self.conn >= 0 and self.backlogged()) return;
        }
    }

    fn accept(self: *Server, offset: u64, bytes: []const u8) !void {
        if (offset > self.input_seen) return; // gap: wait for retransmission
        self.acks_dirty = true;
        self.accepted_at = now();
        const skip = self.input_seen - offset;
        if (skip >= bytes.len) return;
        try self.write(bytes[@intCast(skip)..]);
        self.input_seen = offset + bytes.len;
        try self.pending_echo.append(self.allocator, .{ .end = self.input_seen, .at = now() });
    }

    fn write(self: *Server, bytes: []const u8) !void {
        if (self.pty.fd < 0) return;
        try self.input_log.appendSlice(self.allocator, bytes);
        var rest = bytes;
        while (rest.len > 0) {
            const n = posix.write(self.pty.fd, rest) catch |e| {
                if (e != error.WouldBlock) return;
                std.Thread.sleep(std.time.ns_per_ms);
                continue;
            };
            rest = rest[n..];
        }
    }

    fn settleEchoes(self: *Server) void {
        const t = now();
        while (self.pending_echo.items.len > 0 and t - self.pending_echo.items[0].at >= echo_grace_ms) {
            self.echo_ack = self.pending_echo.orderedRemove(0).end;
            self.acks_dirty = true;
        }
    }

    // --- WebSocket plumbing ----------------------------------------------

    fn dropConn(self: *Server) void {
        if (self.conn < 0) return;
        posix.close(self.conn);
        self.conn = -1;
        self.upgraded = false;
        self.rx.clearRetainingCapacity();
        self.tx.clearRetainingCapacity();
        self.tx_pos = 0;
        if (self.design == .raw) self.pty.kill();
    }

    fn frame(self: *Server, op: ws.frame.Opcode, payload: []const u8) !void {
        var head: [10]u8 = undefined;
        head[0] = 0x80 | @as(u8, @intFromEnum(op));
        var n: usize = 2;
        if (payload.len < 126) head[1] = @intCast(payload.len) else if (payload.len <= 0xFFFF) {
            head[1] = 126;
            std.mem.writeInt(u16, head[2..4], @intCast(payload.len), .big);
            n = 4;
        } else {
            head[1] = 127;
            std.mem.writeInt(u64, head[2..10], payload.len, .big);
            n = 10;
        }
        try self.tx.appendSlice(self.allocator, head[0..n]);
        try self.tx.appendSlice(self.allocator, payload);
    }

    fn flush(self: *Server) void {
        while (self.conn >= 0 and self.tx_pos < self.tx.items.len) {
            const n = posix.send(self.conn, self.tx.items[self.tx_pos..], posix.MSG.NOSIGNAL) catch |e| {
                if (e != error.WouldBlock) self.dropConn();
                return;
            };
            self.tx_pos += n;
        }
        self.tx.clearRetainingCapacity();
        self.tx_pos = 0;
    }

    fn readConn(self: *Server) !void {
        var buf: [16 * 1024]u8 = undefined;
        while (true) {
            const n = posix.recv(self.conn, &buf, 0) catch |e| blk: {
                if (e == error.WouldBlock) break;
                break :blk @as(usize, 0);
            };
            if (n == 0) return self.dropConn();
            try self.rx.appendSlice(self.allocator, buf[0..n]);
        }
        if (!self.upgraded and !try self.upgrade()) return;
        while (true) {
            const h = ws.frame.decodeHeader(self.rx.items) catch |e| {
                if (e != error.ShortRead) self.dropConn();
                return;
            };
            const total = h.header_len + @as(usize, @intCast(h.payload_len));
            if (total > 1024 * 1024 or !h.masked) return self.dropConn();
            if (self.rx.items.len < total) return;
            const payload = self.rx.items[h.header_len..total];
            ws.frame.unmask(h.mask_key, payload);
            switch (h.opcode) {
                .close => return self.dropConn(),
                .binary => switch (self.design) {
                    .raw => try self.write(payload),
                    .replay => if (payload.len >= 16) {
                        const acked = std.mem.readInt(u64, payload[8..16], .big);
                        self.log_acked = std.math.clamp(acked, self.log_acked, self.log_sent);
                        if (payload.len > 16) try self.accept(std.mem.readInt(u64, payload[0..8], .big), payload[16..]);
                    },
                    .sync => try self.clientMessage(payload),
                },
                .text => {
                    const Resize = struct { type: []const u8, cols: u32, rows: u32 };
                    if (std.json.parseFromSlice(Resize, self.allocator, payload, .{})) |p| {
                        defer p.deinit();
                        self.resize(p.value.cols, p.value.rows);
                    } else |_| {}
                },
                else => {},
            }
            self.rx.replaceRangeAssumeCapacity(0, total, &.{});
        }
    }

    fn resize(self: *Server, cols: u32, rows: u32) void {
        if (cols == 0 or rows == 0 or cols > vt.max_cols or rows > vt.max_rows) return;
        if (cols == self.term.screen.cols and rows == self.term.screen.rows) return;
        self.term.resize(@intCast(cols), @intCast(rows));
        self.pty.resize(@intCast(cols), @intCast(rows));
    }

    /// True once the request line and headers have arrived and been answered.
    fn upgrade(self: *Server) !bool {
        const end = (std.mem.indexOf(u8, self.rx.items, "\r\n\r\n") orelse return false) + 4;
        var key: ?[]const u8 = null;
        var from: u64 = 0;
        var lines = std.mem.splitSequence(u8, self.rx.items[0..end], "\r\n");
        const request = lines.next().?;
        if (std.mem.indexOf(u8, request, "from=")) |i| {
            const rest = request[i + 5 ..];
            const len = std.mem.indexOfNone(u8, rest, "0123456789") orelse rest.len;
            from = std.fmt.parseInt(u64, rest[0..len], 10) catch 0;
        }
        while (lines.next()) |l| {
            if (std.ascii.startsWithIgnoreCase(l, "sec-websocket-key: ")) key = l[19..];
        }
        var accept_buf: [32]u8 = undefined;
        const answer = ws.handshake.computeAccept(key orelse {
            self.dropConn();
            return false;
        }, &accept_buf);
        try self.tx.print(self.allocator, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {s}\r\nSec-WebSocket-Protocol: terminal\r\n\r\n", .{answer});
        self.rx.replaceRangeAssumeCapacity(0, end, &.{});
        self.upgraded = true;
        switch (self.design) {
            .raw => try self.spawn(),
            .replay => {
                self.log_sent = std.math.clamp(from, self.log_base, self.log_base + self.log.items.len);
                self.log_acked = self.log_sent;
                var b: [64]u8 = undefined;
                try self.frame(.text, try std.fmt.bufPrint(&b, "from {d}", .{self.log_sent}));
                self.acks_dirty = true;
            },
            .sync => self.unsendAll(),
        }
        return true;
    }

    // --- Replay ----------------------------------------------------------

    fn pumpReplay(self: *Server) !void {
        if (!self.upgraded) return;
        const end = self.log_base + self.log.items.len;
        while (self.log_sent < end and self.log_sent - self.log_acked < replay_window) {
            const chunk = self.log.items[@intCast(self.log_sent - self.log_base)..];
            const n = @min(chunk.len, 8 * 1024);
            try self.frame(.binary, chunk[0..n]);
            self.log_sent += n;
        }
        if (self.acks_dirty) {
            var b: [64]u8 = undefined;
            try self.frame(.text, try std.fmt.bufPrint(&b, "ack {d} {d}", .{ self.input_seen, self.echo_ack }));
            self.acks_dirty = false;
        }
    }

    // --- Sync ------------------------------------------------------------

    fn readDatagrams(self: *Server) !void {
        var buf: [2048]u8 = undefined;
        while (true) {
            var from: std.net.Address = undefined;
            var len: posix.socklen_t = @sizeOf(std.net.Address);
            const n = posix.recvfrom(self.socket, &buf, posix.MSG.DONTWAIT, &from.any, &len) catch return;
            const m = sync.decodeClient(buf[0..n]) catch continue;
            if (m.session != self.session) continue;
            // Roaming: replies follow the newest source address. The real
            // thing needs an authenticated transport such as QUIC here.
            if (self.peer == null or !self.peer.?.eql(from)) {
                self.peer = from;
                self.unsendAll();
            }
            try self.clientMessage(buf[0..n]);
        }
    }

    /// Whatever was in flight on the old path no longer counts against the window.
    fn unsendAll(self: *Server) void {
        for (self.states.items) |*s| s.bytes = 0;
        self.acks_dirty = true;
    }

    fn clientMessage(self: *Server, bytes: []const u8) !void {
        const m = sync.decodeClient(bytes) catch return;
        if (m.session != self.session) return;
        if (self.ts_at == 0 or m.ts -% self.ts_echo < 1 << 31) {
            self.ts_echo = m.ts;
            self.ts_at = now();
        }
        self.resize(m.cols, m.rows);
        for (self.states.items, 0..) |s, i| if (s.num == m.ack and i > 0) {
            if (s.at > 0) self.srtt += (now() - s.at - self.srtt) / 8;
            self.states.replaceRangeAssumeCapacity(0, i, &.{});
            break;
        };
        if (m.input.len > 0) try self.accept(m.input_offset, m.input);
        if (m.input.len == 0 and m.history_from == sync.no_history and m.ack == self.states.items[self.states.items.len - 1].num and self.states.items.len == 1) {
            // Nothing outstanding either way: this was a liveness probe or a
            // plain ack. Only the former deserves an answer.
            if (now() - self.last_send > 2000) self.acks_dirty = true;
        }
        if (m.history_from != sync.no_history) self.history_want = m.history_from;
    }

    fn pumpSync(self: *Server) !void {
        if (if (self.carrier == .udp) self.peer == null else !self.upgraded) return;
        const t = now();
        const changed = self.term.screen.version != self.sent_version or
            // Let the echo, normally a moment away, share the acknowledgement.
            (self.acks_dirty and t - self.accepted_at >= 5);
        var in_flight: usize = 0;
        for (self.states.items[1..]) |s| in_flight += s.bytes;
        const newest = self.states.items[self.states.items.len - 1];
        const rto = @max(60, 1.5 * self.srtt + 40);
        // A WebSocket never loses what it accepted, so only UDP repeats itself.
        const overdue = self.states.items.len > 1 and
            (newest.bytes == 0 or (self.carrier == .udp and t - newest.at > rto));
        const pace: f64 = if (in_flight == 0) 8 else 20;
        const allowed = in_flight < sync_window and t - self.last_send >= pace;
        if ((changed and allowed) or overdue) try self.sendState(t);
        if (self.history_want) |from| if (t - self.last_send >= pace or !changed) {
            self.history_want = null;
            var next = from;
            for (0..sync.history_batch) |_| {
                var out: std.ArrayList(u8) = .empty;
                defer out.deinit(self.allocator);
                next = try sync.encodeHistory(self.allocator, &out, &self.history, next, datagram);
                try self.sendMessage(out.items, 0);
                if (next >= self.history.total()) break;
            }
        };
    }

    fn sendState(self: *Server, t: f64) !void {
        const a = self.allocator;
        if (self.states.items.len >= 32) self.states.replaceRangeAssumeCapacity(1, 8, &.{});
        const num = self.next_num;
        self.next_num += 1;
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(a);
        const base = &self.states.items[0];
        try sync.encodeFrame(a, &out, .{
            .num = num,
            .base = base.num,
            .input_ack = self.input_seen,
            .echo_ack = self.echo_ack,
            // Advanced by our own holding time, so the client measures the path.
            // 0 until we have heard a timestamp.
            .ts_echo = if (self.ts_at == 0) 0 else self.ts_echo +% @as(u32, @intFromFloat(@min(t - self.ts_at, 1e9))),
            .history_total = self.history.total(),
        }, &base.screen, &self.term.screen);
        if (self.carrier == .udp) for (self.states.items) |*s| if (t - s.at > @max(60, 1.5 * self.srtt)) {
            s.bytes = 0; // presumed delivered or lost; no longer queued
        };
        try self.states.append(a, .{ .num = num, .at = t, .bytes = out.items.len, .screen = self.term.screen });
        try self.sendMessage(out.items, num);
        self.sent_version = self.term.screen.version;
        self.acks_dirty = false;
        self.last_send = t;
    }

    /// UDP messages larger than a datagram are split; losing any part loses
    /// the message, and the next state supersedes it.
    fn sendMessage(self: *Server, bytes: []const u8, num: u32) !void {
        if (self.carrier == .websocket) return self.frame(.binary, bytes);
        const parts = std.math.divCeil(usize, bytes.len, datagram) catch unreachable;
        if (parts > 255) return;
        for (0..parts) |i| {
            var buf: [datagram + 6]u8 = undefined;
            const part = bytes[i * datagram .. @min(bytes.len, (i + 1) * datagram)];
            std.mem.writeInt(u32, buf[0..4], num, .big);
            buf[4] = @intCast(i);
            buf[5] = @intCast(parts);
            @memcpy(buf[6..][0..part.len], part);
            _ = posix.sendto(self.socket, buf[0 .. part.len + 6], posix.MSG.DONTWAIT, &self.peer.?.any, self.peer.?.getOsSockLen()) catch {};
        }
    }
};
