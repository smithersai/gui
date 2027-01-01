//! Userspace network emulator on loopback. TCP connections cannot lose bytes,
//! so loss there is modelled as what the application sees: an ordered stall
//! while the lost segment is retransmitted. UDP datagrams are simply dropped.

const std = @import("std");
const posix = std.posix;

pub const Conditions = struct {
    name: []const u8,
    /// One-way delay.
    delay_ms: f64,
    loss: f64 = 0,
    /// Bytes per second in each direction.
    rate: f64 = 12.5e6,
};

const mss = 1400;
/// Bytes the emulated path will hold per direction (TCP: then backpressure,
/// UDP: then tail drop).
const queue_limit = 64 * 1024;

pub fn now() f64 {
    return @as(f64, @floatFromInt(std.time.nanoTimestamp())) / 1e6;
}

pub fn listen(kind: u32) !struct { fd: posix.socket_t, port: u16 } {
    const fd = try posix.socket(posix.AF.INET, kind | posix.SOCK.NONBLOCK | posix.SOCK.CLOEXEC, 0);
    var addr = std.net.Address.initIp4(.{ 127, 0, 0, 1 }, 0);
    try posix.bind(fd, &addr.any, addr.getOsSockLen());
    if (kind == posix.SOCK.STREAM) try posix.listen(fd, 4);
    var len = addr.getOsSockLen();
    try posix.getsockname(fd, &addr.any, &len);
    return .{ .fd = fd, .port = addr.getPort() };
}

/// Small, explicit socket buffers so kernel autotuning cannot dominate the
/// flood results (it would only make the byte-stream lanes worse).
pub fn smallBuffers(fd: posix.socket_t) void {
    const size = std.mem.toBytes(@as(c_int, 32 * 1024));
    posix.setsockopt(fd, posix.SOL.SOCKET, posix.SO.SNDBUF, &size) catch {};
    posix.setsockopt(fd, posix.SOL.SOCKET, posix.SO.RCVBUF, &size) catch {};
    posix.setsockopt(fd, posix.IPPROTO.TCP, posix.TCP.NODELAY, &std.mem.toBytes(@as(c_int, 1))) catch {};
}

const Packet = struct { due: f64, len: usize, data: [2048]u8 };

const Direction = struct {
    queue: std.ArrayList(Packet) = .empty,
    head: usize = 0,
    queued: usize = 0,
    wire_free: f64 = 0,
    last_due: f64 = 0,
    rng: std.Random.DefaultPrng,

    /// Returns false when the packet was dropped.
    fn push(self: *Direction, a: std.mem.Allocator, c: Conditions, ordered: bool, data: []const u8) !bool {
        const t = now();
        // Loss is drawn per packet, so equal traffic sees equal luck.
        var stall: f64 = 0;
        if (ordered) {
            // Tail-loss probe model: 2 RTT, doubling. The usual extra 200 ms
            // delayed-ACK allowance is left out, which favours TCP.
            var penalty = 4 * c.delay_ms;
            while (self.rng.random().float(f64) < c.loss) : (penalty *= 2) stall += @max(penalty, 10);
        } else {
            if (self.rng.random().float(f64) < c.loss) return false;
            if (self.queued + data.len > queue_limit) return false;
        }
        self.wire_free = @max(self.wire_free, t) + @as(f64, @floatFromInt(data.len)) / c.rate * 1000;
        var due = self.wire_free + c.delay_ms + stall;
        if (ordered) {
            due = @max(due, self.last_due);
            self.last_due = due;
        }
        var p = Packet{ .due = due, .len = data.len, .data = undefined };
        @memcpy(p.data[0..data.len], data);
        try self.queue.append(a, p);
        self.queued += data.len;
        return true;
    }
    fn front(self: *Direction) ?*Packet {
        return if (self.head < self.queue.items.len) &self.queue.items[self.head] else null;
    }
    fn pop(self: *Direction) void {
        self.queued -= self.queue.items[self.head].len;
        self.head += 1;
        if (self.head == self.queue.items.len) self.clear() else if (self.head > 256) {
            self.queue.replaceRangeAssumeCapacity(0, self.head, &.{});
            self.head = 0;
        }
    }
    fn clear(self: *Direction) void {
        self.queue.clearRetainingCapacity();
        self.head = 0;
        self.queued = 0;
    }
};

pub const Link = struct {
    allocator: std.mem.Allocator,
    cond: Conditions,
    udp: bool,
    listener: posix.socket_t,
    port: u16,
    target: std.net.Address,
    thread: ?std.Thread = null,
    stopping: std.atomic.Value(bool) = .init(false),
    /// While down: TCP connections are reset and refused, datagrams vanish.
    down: std.atomic.Value(bool) = .init(false),
    /// Payload bytes delivered toward the client / toward the server.
    to_client: std.atomic.Value(u64) = .init(0),
    to_server: std.atomic.Value(u64) = .init(0),
    up: Direction,
    dn: Direction,

    pub fn start(a: std.mem.Allocator, cond: Conditions, udp: bool, target_port: u16, seed: u64) !*Link {
        const l = try listen(if (udp) posix.SOCK.DGRAM else posix.SOCK.STREAM);
        if (!udp) smallBuffers(l.fd);
        const self = try a.create(Link);
        self.* = .{
            .allocator = a,
            .cond = cond,
            .udp = udp,
            .listener = l.fd,
            .port = l.port,
            .target = std.net.Address.initIp4(.{ 127, 0, 0, 1 }, target_port),
            .up = .{ .rng = .init(seed) },
            .dn = .{ .rng = .init(seed ^ 0x9E37_79B9) },
        };
        self.thread = try std.Thread.spawn(.{}, run, .{self});
        return self;
    }
    pub fn stop(self: *Link) void {
        self.stopping.store(true, .release);
        self.thread.?.join();
        posix.close(self.listener);
        self.up.queue.deinit(self.allocator);
        self.dn.queue.deinit(self.allocator);
        self.allocator.destroy(self);
    }

    fn run(self: *Link) void {
        (if (self.udp) self.runUdp() else self.runTcp()) catch |e| std.debug.panic("link: {}", .{e});
    }

    fn timeout(self: *Link) i32 {
        var t: f64 = 5;
        for ([_]*Direction{ &self.up, &self.dn }) |d| if (d.front()) |p| {
            t = @min(t, p.due - now());
        };
        return @intFromFloat(@max(0, @ceil(t)));
    }

    fn upstream(self: *Link) !posix.socket_t {
        const fd = try posix.socket(posix.AF.INET, @as(u32, if (self.udp) posix.SOCK.DGRAM else posix.SOCK.STREAM) | posix.SOCK.CLOEXEC, 0);
        if (!self.udp) smallBuffers(fd);
        try posix.connect(fd, &self.target.any, self.target.getOsSockLen());
        return fd;
    }

    fn runUdp(self: *Link) !void {
        var server = try self.upstream();
        defer posix.close(server);
        var client: ?std.net.Address = null;
        var was_down = false;
        while (!self.stopping.load(.acquire)) {
            var fds = [_]posix.pollfd{
                .{ .fd = self.listener, .events = posix.POLL.IN, .revents = 0 },
                .{ .fd = server, .events = posix.POLL.IN, .revents = 0 },
            };
            _ = try posix.poll(&fds, self.timeout());
            const down = self.down.load(.acquire);
            if (down) {
                self.up.clear();
                self.dn.clear();
            } else if (was_down) {
                // The phone came back on another network: new source address.
                posix.close(server);
                server = try self.upstream();
                fds[1].revents = 0;
            }
            was_down = down;
            var buf: [2048]u8 = undefined;
            if (fds[0].revents != 0) while (true) {
                var from: std.net.Address = undefined;
                var len: posix.socklen_t = @sizeOf(std.net.Address);
                const n = posix.recvfrom(self.listener, &buf, posix.MSG.DONTWAIT, &from.any, &len) catch break;
                client = from;
                if (!down) _ = try self.up.push(self.allocator, self.cond, false, buf[0..n]);
            };
            if (fds[1].revents != 0) while (true) {
                const n = posix.recv(server, &buf, posix.MSG.DONTWAIT) catch break;
                if (!down) _ = try self.dn.push(self.allocator, self.cond, false, buf[0..n]);
            };
            while (self.up.front()) |p| {
                if (p.due > now()) break;
                _ = posix.send(server, p.data[0..p.len], 0) catch {};
                _ = self.to_server.fetchAdd(p.len, .monotonic);
                self.up.pop();
            }
            while (self.dn.front()) |p| {
                if (p.due > now()) break;
                if (client) |c| _ = posix.sendto(self.listener, p.data[0..p.len], 0, &c.any, c.getOsSockLen()) catch {};
                _ = self.to_client.fetchAdd(p.len, .monotonic);
                self.dn.pop();
            }
        }
    }

    fn runTcp(self: *Link) !void {
        var client: posix.socket_t = -1;
        var server: posix.socket_t = -1;
        // TCP's own handshake costs one round trip before data moves.
        var open_at: f64 = 0;
        const closeBoth = struct {
            fn f(l: *Link, a: *posix.socket_t, b: *posix.socket_t) void {
                if (a.* >= 0) posix.close(a.*);
                if (b.* >= 0) posix.close(b.*);
                a.* = -1;
                b.* = -1;
                l.up.clear();
                l.dn.clear();
                l.up.last_due = 0;
                l.dn.last_due = 0;
            }
        }.f;
        defer closeBoth(self, &client, &server);
        while (!self.stopping.load(.acquire)) {
            const down = self.down.load(.acquire);
            if (down) closeBoth(self, &client, &server);
            const ready = client >= 0 and now() >= open_at;
            var fds = [_]posix.pollfd{
                .{ .fd = self.listener, .events = posix.POLL.IN, .revents = 0 },
                .{ .fd = if (ready and self.up.queued < queue_limit) client else -1, .events = posix.POLL.IN, .revents = 0 },
                .{ .fd = if (ready and self.dn.queued < queue_limit) server else -1, .events = posix.POLL.IN, .revents = 0 },
            };
            _ = try posix.poll(&fds, self.timeout());
            if (fds[0].revents != 0) accept: {
                const fd = posix.accept(self.listener, null, null, posix.SOCK.CLOEXEC) catch break :accept;
                if (down) {
                    posix.close(fd);
                    break :accept;
                }
                closeBoth(self, &client, &server);
                client = fd;
                smallBuffers(client);
                server = try self.upstream();
                open_at = now() + 2 * self.cond.delay_ms;
                continue;
            }
            var dead = false;
            inline for (.{ .{ &self.up, 1 }, .{ &self.dn, 2 } }) |pair| {
                const d: *Direction = pair[0];
                if (fds[pair[1]].revents != 0) {
                    var buf: [mss]u8 = undefined;
                    const n = posix.recv(fds[pair[1]].fd, &buf, posix.MSG.DONTWAIT) catch |e| @as(usize, if (e == error.WouldBlock) mss + 1 else 0);
                    if (n == 0) dead = true else if (n <= mss) _ = try d.push(self.allocator, self.cond, true, buf[0..n]);
                }
            }
            for ([_]*Direction{ &self.up, &self.dn }, [_]posix.socket_t{ server, client }, 0..) |d, out, i| {
                while (d.front()) |p| {
                    if (p.due > now() or dead) break;
                    const n = posix.send(out, p.data[0..p.len], posix.MSG.DONTWAIT | posix.MSG.NOSIGNAL) catch |e| {
                        if (e != error.WouldBlock) dead = true;
                        break;
                    };
                    _ = (if (i == 0) &self.to_server else &self.to_client).fetchAdd(n, .monotonic);
                    if (n == p.len) d.pop() else {
                        std.mem.copyForwards(u8, p.data[0 .. p.len - n], p.data[n..p.len]);
                        d.queued -= n;
                        p.len -= n;
                        break;
                    }
                }
            }
            if (dead) closeBoth(self, &client, &server);
        }
    }
};
