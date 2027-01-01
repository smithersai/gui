//! The phone's side of each design. All four lanes expose the same surface:
//! type bytes, pump the network, look at a screen.

const std = @import("std");
const posix = std.posix;
const ws = @import("ws_pty");
const vt = @import("vt.zig");
const sync = @import("sync.zig");
const link = @import("link.zig");
const server = @import("server.zig");
const Predictor = @import("predict.zig").Predictor;
const now = link.now;

pub const Lane = enum {
    today,
    replay,
    sync_ws,
    sync_udp,

    pub fn design(self: Lane) server.Design {
        return switch (self) {
            .today => .raw,
            .replay => .replay,
            else => .sync,
        };
    }
    pub fn carrier(self: Lane) server.Carrier {
        return if (self == .sync_udp) .udp else .websocket;
    }
};

/// The repository's own `ws_pty.Client` with one blocking reader thread, the
/// way libsmithers' RealTransport drives it.
const Socket = struct {
    allocator: std.mem.Allocator,
    client: ws.Client = undefined,
    state: std.atomic.Value(State) = .init(.connecting),
    thread: std.Thread = undefined,
    mutex: std.Thread.Mutex = .{},
    inbox: std.ArrayList(Event) = .empty,
    port: u16,
    path: [96]u8 = undefined,
    path_len: usize = 0,
    nodelay: bool,

    const State = enum(u8) { connecting, open, closed };
    const Event = struct { text: bool, bytes: []u8 };

    fn open(a: std.mem.Allocator, port: u16, from: u64, nodelay: bool) !*Socket {
        const self = try a.create(Socket);
        self.* = .{ .allocator = a, .port = port, .nodelay = nodelay };
        self.path_len = (try std.fmt.bufPrint(&self.path, "/api/repos/o/r/workspace/sessions/s/terminal?from={d}", .{from})).len;
        self.thread = try std.Thread.spawn(.{}, run, .{self});
        return self;
    }
    fn run(self: *Socket) void {
        defer self.state.store(.closed, .release);
        self.client = ws.Client.connect(self.allocator, .{
            .host = "127.0.0.1",
            .port = self.port,
            .path = self.path[0..self.path_len],
            .origin = "http://127.0.0.1",
        }) catch return;
        defer self.client.deinit();
        // ws_pty leaves Nagle on, which can hold a keystroke for a delayed ACK
        // (40 ms here). Today's lane keeps that; the others turn it off.
        if (self.nodelay) posix.setsockopt(self.client.stream.handle, posix.IPPROTO.TCP, posix.TCP.NODELAY, &std.mem.toBytes(@as(c_int, 1))) catch {};
        self.state.store(.open, .release);
        while (true) {
            const ev = self.client.readEvent() catch return;
            switch (ev.kind) {
                .binary, .text => {
                    const copy = self.allocator.dupe(u8, ev.payload) catch return;
                    self.mutex.lock();
                    defer self.mutex.unlock();
                    self.inbox.append(self.allocator, .{ .text = ev.kind == .text, .bytes = copy }) catch return;
                },
                .close => return,
                else => {},
            }
        }
    }
    /// Everything received so far. One batch per pump, so a flood cannot
    /// keep the user interface from getting a turn.
    fn take(self: *Socket) std.ArrayList(Event) {
        self.mutex.lock();
        defer self.mutex.unlock();
        defer self.inbox = .empty;
        return self.inbox;
    }
    fn send(self: *Socket, bytes: []const u8) void {
        if (self.state.load(.acquire) == .open) self.client.writeBinary(bytes) catch {};
    }
    fn close(self: *Socket) void {
        while (self.state.load(.acquire) == .connecting) std.Thread.sleep(std.time.ns_per_ms);
        if (self.state.load(.acquire) == .open) posix.shutdown(self.client.stream.handle, .both) catch {};
        self.thread.join();
        for (self.inbox.items) |e| self.allocator.free(e.bytes);
        self.inbox.deinit(self.allocator);
        self.allocator.destroy(self);
    }
};

const Held = struct { num: u32, screen: vt.Screen };

pub const Client = struct {
    allocator: std.mem.Allocator,
    lane: Lane,
    port: u16,
    session: u64,
    cols: u8,
    rows: u8,

    history: vt.History,
    term: vt.Terminal,
    predictor: Predictor = .{},
    predict: bool,

    // Connection management.
    sock: ?*Socket = null,
    was_open: bool = false,
    retry_at: f64 = 0,
    attempts: u32 = 0,
    gave_up: bool = false,
    connects: usize = 0,

    // Input delivery.
    input: std.ArrayList(u8) = .empty,
    input_base: u64 = 0,
    input_ack: u64 = 0,
    echo_ack: u64 = 0,
    oldest_input_at: f64 = 0,
    refused: usize = 0,

    // Replay lane.
    received: u64 = 0,
    reported: u64 = 0,
    /// The server no longer had everything we missed.
    gaps: usize = 0,

    // Sync lanes.
    udp: posix.socket_t = -1,
    held: std.ArrayList(Held) = .empty,
    srtt: f64 = 100,
    last_send: f64 = 0,
    last_recv: f64 = 0,
    need_ack: bool = false,
    parts: Parts = .{},
    history_total: u32 = 0,
    history_goal: u32 = 0,
    history_asked_at: f64 = 0,
    history_chunks: usize = 0,

    const Parts = struct {
        num: u32 = 0,
        seen: u256 = 0,
        count: u8 = 0,
        len: usize = 0,
        data: [64 * 1024]u8 = undefined,
    };

    pub fn init(self: *Client, a: std.mem.Allocator, lane: Lane, port: u16, session: u64, cols: u8, rows: u8) !void {
        self.* = .{
            .allocator = a,
            .lane = lane,
            .port = port,
            .session = session,
            .cols = cols,
            .rows = rows,
            .history = .{ .allocator = a },
            .term = undefined,
            .predict = lane != .today,
        };
        self.term = .init(cols, rows, if (lane.design() == .sync) null else &self.history);
        self.last_recv = now();
        if (lane.design() == .sync) try self.held.append(a, .{ .num = 0, .screen = .{} });
        if (lane == .sync_udp) {
            self.udp = try posix.socket(posix.AF.INET, posix.SOCK.DGRAM | posix.SOCK.NONBLOCK | posix.SOCK.CLOEXEC, 0);
            const to = std.net.Address.initIp4(.{ 127, 0, 0, 1 }, port);
            try posix.connect(self.udp, &to.any, to.getOsSockLen());
            try self.sendSync();
        }
    }
    pub fn deinit(self: *Client) void {
        if (self.sock) |s| s.close();
        if (self.udp >= 0) posix.close(self.udp);
        self.history.deinit();
        self.input.deinit(self.allocator);
        self.held.deinit(self.allocator);
    }

    pub fn visible(self: *const Client, row: usize, col: usize) u32 {
        if (!self.predict) return self.term.screen.cells[row][col].cp;
        return self.predictor.visible(&self.term.screen, row, col);
    }

    /// False while we have reason to believe nobody is receiving.
    pub fn online(self: *const Client) bool {
        if (self.lane != .sync_udp) return self.was_open;
        const t = now();
        if (self.input.items.len > 0 and t - self.oldest_input_at > @max(1000, 4 * self.srtt)) return false;
        return t - self.last_recv < 7000;
    }

    /// Returns false when the keystroke was refused. Like the web terminal,
    /// typing while offline is dropped, never queued to run later.
    pub fn typeBytes(self: *Client, bytes: []const u8) !bool {
        if (!self.online()) {
            self.refused += bytes.len;
            return false;
        }
        if (self.lane == .today) {
            self.sock.?.send(bytes);
            return true;
        }
        if (self.input.items.len == 0) self.oldest_input_at = now();
        const offset = self.input_base + self.input.items.len;
        try self.input.appendSlice(self.allocator, bytes);
        if (self.predict) self.predictor.onInput(bytes, offset + bytes.len, &self.term.screen);
        if (self.lane == .replay) try self.sendReplay(offset) else try self.sendSyncFrom(offset);
        return true;
    }

    fn sendReplay(self: *Client, offset: u64) !void {
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        var b: [16]u8 = undefined;
        std.mem.writeInt(u64, b[0..8], offset, .big);
        std.mem.writeInt(u64, b[8..16], self.received, .big);
        self.reported = self.received;
        try out.appendSlice(self.allocator, &b);
        try out.appendSlice(self.allocator, self.input.items[@intCast(offset - self.input_base)..]);
        self.sock.?.send(out.items);
    }

    pub fn pump(self: *Client) !void {
        if (self.lane == .sync_udp) try self.pumpUdp() else try self.pumpSocket();
    }

    fn settleInput(self: *Client, delivered: u64, echoed: u64) void {
        self.input_ack = @max(self.input_ack, delivered);
        self.echo_ack = @max(self.echo_ack, echoed);
        if (delivered > self.input_base) {
            const n: usize = @intCast(@min(delivered - self.input_base, self.input.items.len));
            self.input.replaceRangeAssumeCapacity(0, n, &.{});
            self.input_base += n;
            self.oldest_input_at = now();
        }
        if (self.predict) self.predictor.onScreen(&self.term.screen, self.echo_ack, self.input_ack);
    }

    // --- WebSocket lanes ---------------------------------------------------

    fn pumpSocket(self: *Client) !void {
        const t = now();
        if (self.sock == null) {
            if (self.gave_up or t < self.retry_at) return;
            self.sock = try Socket.open(self.allocator, self.port, self.received, self.lane != .today);
            return;
        }
        const s = self.sock.?;
        const state = s.state.load(.acquire);
        if (state == .open and !self.was_open) {
            self.was_open = true;
            self.attempts = 0;
            self.connects += 1;
            // Today's reconnect is a new shell writing into the same view.
            if (self.lane == .sync_ws) try self.sendSync();
        }
        var batch = s.take();
        defer batch.deinit(self.allocator);
        for (batch.items) |e| {
            defer self.allocator.free(e.bytes);
            switch (self.lane) {
                .today => self.term.feed(e.bytes),
                .replay => try self.replayEvent(e),
                else => {
                    try self.message(e.bytes);
                    self.last_recv = t;
                },
            }
        }
        if (self.lane == .sync_ws and self.was_open) try self.syncTimers();
        if (self.lane == .replay and self.was_open and self.received -% self.reported >= 4096) {
            try self.sendReplay(self.input_base + self.input.items.len);
        }
        if (state == .closed) {
            s.close();
            self.sock = null;
            self.was_open = false;
            if (self.lane == .today) {
                // RuntimePTYTransport: 1, 2, 4, 8, 16 s, then give up.
                if (self.attempts == 5) {
                    self.gave_up = true;
                    return;
                }
                self.retry_at = t + 1000 * @as(f64, @floatFromInt(@as(u32, 1) << @intCast(self.attempts)));
                self.attempts += 1;
            } else self.retry_at = t + 250;
        }
    }

    fn replayEvent(self: *Client, e: Socket.Event) !void {
        if (!e.text) {
            self.received += e.bytes.len;
            self.term.feed(e.bytes);
            if (self.predict) self.predictor.onScreen(&self.term.screen, self.echo_ack, self.input_ack);
            return;
        }
        var words = std.mem.splitScalar(u8, e.bytes, ' ');
        const kind = words.next().?;
        const n = try std.fmt.parseInt(u64, words.next() orelse return, 10);
        if (std.mem.eql(u8, kind, "from")) {
            self.reported = n;
            if (n != self.received) {
                // Log truncated: restart the view from what is left.
                self.gaps += 1;
                self.received = n;
                self.history.clear();
                self.term = .init(self.cols, self.rows, &self.history);
            }
            if (self.input.items.len > 0) try self.sendReplay(self.input_base);
        } else self.settleInput(n, try std.fmt.parseInt(u64, words.next() orelse return, 10));
    }

    // --- Sync lanes ----------------------------------------------------------

    fn clock() u32 {
        return @truncate(@as(u64, @intFromFloat(now())));
    }
    fn latest(self: *const Client) u32 {
        return self.held.items[self.held.items.len - 1].num;
    }
    fn sendSync(self: *Client) !void {
        try self.sendSyncFrom(self.input_base);
    }
    /// A datagram repeats all unacknowledged input, so any later one repairs
    /// an earlier loss. A WebSocket only needs what is new.
    fn sendSyncFrom(self: *Client, offset: u64) !void {
        const from = if (self.lane == .sync_udp) self.input_base else offset;
        const pending = self.input.items[@intCast(from - self.input_base)..];
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        const have = self.history.total();
        const want = have < self.history_goal and now() - self.history_asked_at > 1.5 * self.srtt + 40;
        if (want) {
            self.history_asked_at = now();
            self.history_chunks = 0;
        }
        try sync.encodeClient(self.allocator, &out, .{
            .session = self.session,
            .ts = clock(),
            .ack = self.latest(),
            .input_offset = from,
            .cols = self.cols,
            .rows = self.rows,
            .history_from = if (want) have else sync.no_history,
            .input = pending[0..@min(pending.len, if (self.lane == .sync_udp) 1000 else pending.len)],
        });
        if (self.lane == .sync_udp) {
            _ = posix.send(self.udp, out.items, 0) catch {};
        } else if (self.sock) |s| s.send(out.items);
        self.last_send = now();
        self.need_ack = false;
    }

    fn syncTimers(self: *Client) !void {
        const idle = now() - self.last_send;
        const rto = @max(60, 1.5 * self.srtt + 40);
        const fetching = self.history.total() < self.history_goal;
        const repeat = self.input.items.len > 0 and self.lane == .sync_udp;
        if (self.need_ack or idle > 3000 or ((repeat or fetching) and idle > rto)) {
            try self.sendSyncFrom(if (self.lane == .sync_udp) self.input_base else self.input_base + self.input.items.len);
        }
    }

    fn pumpUdp(self: *Client) !void {
        var buf: [2048]u8 = undefined;
        while (true) {
            const n = posix.recv(self.udp, &buf, posix.MSG.DONTWAIT) catch break;
            if (n < 7) continue;
            self.last_recv = now();
            const num = std.mem.readInt(u32, buf[0..4], .big);
            const part = buf[4];
            const count = buf[5];
            const body = buf[6..n];
            if (count == 1) {
                try self.message(body);
                continue;
            }
            const p = &self.parts;
            if (num < p.num) continue;
            if (num > p.num) {
                p.num = num;
                p.seen = 0;
                p.len = 0;
                p.count = count;
            }
            const at = @as(usize, part) * 1200;
            if (at + body.len > p.data.len) continue;
            @memcpy(p.data[at..][0..body.len], body);
            p.seen |= @as(u256, 1) << part;
            if (part + 1 == count) p.len = at + body.len;
            if (@popCount(p.seen) == p.count) {
                p.seen = 0;
                try self.message(p.data[0..p.len]);
            }
        }
        try self.syncTimers();
    }

    fn message(self: *Client, bytes: []const u8) !void {
        if (bytes.len > 0 and bytes[0] == 'H') return self.historyChunk(bytes);
        const h = sync.decodeHeader(bytes) catch return;
        if (h.num <= self.latest()) return;
        const base = for (self.held.items, 0..) |s, i| {
            if (s.num == h.base) break i;
        } else return;
        var next = self.held.items[base].screen;
        sync.applyFrame(bytes, &next) catch return;
        self.held.replaceRangeAssumeCapacity(0, base, &.{});
        try self.held.append(self.allocator, .{ .num = h.num, .screen = next });
        self.term.screen = next;
        self.history_total = h.history_total;
        if (h.ts_echo != 0) self.srtt += (@as(f64, @floatFromInt(@min(clock() -% h.ts_echo, 5000))) - self.srtt) / 8;
        self.settleInput(h.input_ack, h.echo_ack);
        self.need_ack = true;
    }

    /// Scrollback is pulled on demand, so it never delays the live screen.
    pub fn fetchHistory(self: *Client) void {
        self.history_goal = self.history_total;
        self.need_ack = true;
    }
    fn historyChunk(self: *Client, bytes: []const u8) !void {
        var chunk = sync.decodeHistory(bytes) catch return;
        const h = &self.history;
        if (h.lines.items.len == 0) h.first = chunk.from; // older lines were trimmed
        if (chunk.from != h.total()) return; // out of order: re-requested later
        while (chunk.next() catch return) |line| {
            const copy = try self.allocator.dupe(u8, line);
            try h.lines.append(self.allocator, copy);
        }
        self.history_chunks += 1;
        if (self.history_chunks == sync.history_batch) {
            self.history_asked_at = 0; // whole batch arrived: ask for the next
            self.need_ack = true;
        }
    }
};
