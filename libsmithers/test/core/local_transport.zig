//! RealTransport and Session tests against an in-process HTTP / WebSocket
//! peer. Unlike `integration/real_transport.zig` these need no running stack.

const std = @import("std");
const libsmithers = @import("libsmithers");
const core = libsmithers.core;
const testing = std.testing;
const ns_per_ms = std.time.ns_per_ms;

const Reply = union(enum) {
    /// A complete response. The connection closes after it.
    raw: []const u8,
    /// A long poll with nothing to report.
    hold,
    /// Accept the WebSocket upgrade, then never answer.
    websocket,
};

/// Picks the reply to the `index`-th request.
const Handler = *const fn (request: []const u8, index: usize) Reply;

fn shape(comptime offset: []const u8, comptime body: []const u8) Reply {
    return .{ .raw = std.fmt.comptimePrint(
        "HTTP/1.1 200 OK\r\nelectric-handle: h1\r\nelectric-offset: {s}\r\nContent-Length: {d}\r\nConnection: close\r\n\r\n{s}",
        .{ offset, body.len, body },
    ) };
}

const up_to_date = "{\"headers\":{\"control\":\"up-to-date\"}}";

fn change(comptime op: []const u8, comptime pk: []const u8, comptime value: []const u8) []const u8 {
    return "{\"headers\":{\"operation\":\"" ++ op ++ "\"},\"key\":\"\\\"public\\\".\\\"agent_sessions\\\"/\\\"" ++ pk ++ "\\\"\",\"value\":" ++ value ++ "}";
}

const Peer = struct {
    server: std.net.Server,
    handler: Handler,
    accept_thread: std.Thread = undefined,
    stopping: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    mutex: std.Thread.Mutex = .{},
    requests: std.ArrayList([]u8) = .empty,
    connections: std.ArrayList(std.Thread) = .empty,

    /// How long a silent reply lasts. Bounded so that a client which waits
    /// for the server fails its assertion instead of hanging the suite.
    const silence_ms = 4000;

    fn start(handler: Handler) !*Peer {
        const self = try testing.allocator.create(Peer);
        errdefer testing.allocator.destroy(self);
        const address = try std.net.Address.parseIp("127.0.0.1", 0);
        self.* = .{ .server = try address.listen(.{}), .handler = handler };
        self.accept_thread = try std.Thread.spawn(.{}, acceptLoop, .{self});
        return self;
    }

    fn stop(self: *Peer) void {
        self.stopping.store(true, .release);
        if (std.net.tcpConnectToAddress(self.server.listen_address)) |s| s.close() else |_| {}
        self.accept_thread.join();
        for (self.connections.items) |t| t.join();
        self.connections.deinit(testing.allocator);
        for (self.requests.items) |r| testing.allocator.free(r);
        self.requests.deinit(testing.allocator);
        self.server.deinit();
        testing.allocator.destroy(self);
    }

    fn acceptLoop(self: *Peer) void {
        while (true) {
            const conn = self.server.accept() catch return;
            if (self.stopping.load(.acquire)) return conn.stream.close();
            const t = std.Thread.spawn(.{}, serve, .{ self, conn.stream }) catch return conn.stream.close();
            self.connections.append(testing.allocator, t) catch return;
        }
    }

    fn serve(self: *Peer, stream: std.net.Stream) void {
        defer stream.close();
        var buf: [8192]u8 = undefined;
        var len: usize = 0;
        while (std.mem.indexOf(u8, buf[0..len], "\r\n\r\n") == null) {
            const n = stream.read(buf[len..]) catch return;
            if (n == 0) return;
            len += n;
        }
        const index = self.record(buf[0..len]) catch return;
        switch (self.handler(buf[0..len], index)) {
            .raw => |bytes| stream.writeAll(bytes) catch {},
            .hold => waitForHangup(stream),
            .websocket => {
                const needle = "Sec-WebSocket-Key: ";
                const start_ = (std.mem.indexOf(u8, buf[0..len], needle) orelse return) + needle.len;
                const end = std.mem.indexOfPos(u8, buf[0..len], start_, "\r\n") orelse return;
                var accept_buf: [32]u8 = undefined;
                const accept = core.wspty.handshake.computeAccept(buf[start_..end], &accept_buf);
                var out: [256]u8 = undefined;
                const reply = std.fmt.bufPrint(&out, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {s}\r\n\r\n", .{accept}) catch return;
                stream.writeAll(reply) catch return;
                waitForHangup(stream);
            },
        }
    }

    fn waitForHangup(stream: std.net.Stream) void {
        const deadline = std.time.milliTimestamp() + silence_ms;
        var sink: [256]u8 = undefined;
        while (std.time.milliTimestamp() < deadline) {
            var fds = [_]std.posix.pollfd{.{ .fd = stream.handle, .events = std.posix.POLL.IN, .revents = 0 }};
            if ((std.posix.poll(&fds, 20) catch return) == 0) continue;
            if ((stream.read(&sink) catch return) == 0) return;
        }
    }

    fn record(self: *Peer, request: []const u8) !usize {
        self.mutex.lock();
        defer self.mutex.unlock();
        try self.requests.append(testing.allocator, try testing.allocator.dupe(u8, request));
        return self.requests.items.len - 1;
    }

    fn requestCount(self: *Peer) usize {
        self.mutex.lock();
        defer self.mutex.unlock();
        return self.requests.items.len;
    }

    /// Request line of the `index`-th request.
    fn requestLine(self: *Peer, index: usize) []const u8 {
        self.mutex.lock();
        defer self.mutex.unlock();
        const request = self.requests.items[index];
        return request[0..std.mem.indexOf(u8, request, "\r\n").?];
    }
};

const Events = struct {
    mutex: std.Thread.Mutex = .{},
    auth_expired: usize = 0,
    shape_deltas: usize = 0,
    /// Payloads of PTY_DATA events, one per line.
    pty: std.ArrayList(u8) = .empty,

    fn deinit(self: *Events) void {
        self.pty.deinit(testing.allocator);
    }

    fn record(ud: ?*anyopaque, tag: core.EventTag, payload: ?[*:0]const u8) callconv(.c) void {
        const self: *Events = @ptrCast(@alignCast(ud.?));
        self.mutex.lock();
        defer self.mutex.unlock();
        switch (tag) {
            .auth_expired => self.auth_expired += 1,
            .shape_delta => self.shape_deltas += 1,
            .pty_data => {
                self.pty.appendSlice(testing.allocator, std.mem.sliceTo(payload.?, 0)) catch {};
                self.pty.append(testing.allocator, '\n') catch {};
            },
            else => {},
        }
    }
};

fn staticToken(_: ?*anyopaque, out: *core.Credentials) callconv(.c) bool {
    out.* = .{ .bearer = "token" };
    return true;
}

const Harness = struct {
    peer: *Peer,
    core: *core.Core,
    session: *core.Session,

    fn start(handler: Handler) !Harness {
        const peer = try Peer.start(handler);
        errdefer peer.stop();
        const c = try core.Core.create(testing.allocator, staticToken, null);
        errdefer c.destroy();
        var url_buf: [64]u8 = undefined;
        const url = try std.fmt.bufPrint(&url_buf, "http://127.0.0.1:{d}", .{peer.server.listen_address.getPort()});
        return .{ .peer = peer, .core = c, .session = try c.connect(.{ .engine_id = "local", .base_url = url }) };
    }

    fn stop(self: *Harness) void {
        self.core.destroy();
        self.peer.stop();
    }

    fn waitForRequests(self: *Harness, count: usize) !void {
        var waited: usize = 0;
        while (self.peer.requestCount() < count) : (waited += 5) {
            if (waited > 3000) return error.PeerSawTooFewRequests;
            std.Thread.sleep(5 * ns_per_ms);
        }
    }

    /// Cached agent_sessions rows. Caller frees.
    fn rows(self: *Harness) ![]u8 {
        try self.session.tick();
        return self.session.queryCache("agent_sessions", 0, 0);
    }
};

fn expectContains(haystack: []const u8, needle: []const u8) !void {
    if (std.mem.indexOf(u8, haystack, needle) != null) return;
    std.debug.print("expected {s}\nto contain {s}\n", .{ haystack, needle });
    return error.TestExpectedContains;
}

fn expectLacks(haystack: []const u8, needle: []const u8) !void {
    if (std.mem.indexOf(u8, haystack, needle) == null) return;
    std.debug.print("expected {s}\nnot to contain {s}\n", .{ haystack, needle });
    return error.TestExpectedLacks;
}

fn snapshotThenIdle(_: []const u8, index: usize) Reply {
    return switch (index) {
        0 => shape("0_1", "[" ++ change("insert", "a", "{\"session_id\":\"a\"}") ++ "," ++ up_to_date ++ "]"),
        else => .hold,
    };
}

test "unsubscribe ends an idle long poll" {
    var h = try Harness.start(snapshotThenIdle);
    defer h.stop();
    const sub = try h.session.subscribe("agent_sessions", "{}");
    try h.waitForRequests(2);

    var timer = try std.time.Timer.start();
    try h.session.unsubscribe(sub);
    try testing.expect(timer.read() < 1500 * ns_per_ms);
}

test "disconnect ends an idle long poll" {
    var h = try Harness.start(snapshotThenIdle);
    defer h.stop();
    _ = try h.session.subscribe("agent_sessions", "{}");
    try h.waitForRequests(2);

    var timer = try std.time.Timer.start();
    h.session.destroy();
    try testing.expect(timer.read() < 1500 * ns_per_ms);
}

fn silentTerminal(_: []const u8, _: usize) Reply {
    return .websocket;
}

test "detaching a PTY does not wait for the server" {
    var h = try Harness.start(silentTerminal);
    defer h.stop();
    const pty = try h.session.attachPty("s1");

    var timer = try std.time.Timer.start();
    h.session.detachPty(pty);
    try testing.expect(timer.read() < 1500 * ns_per_ms);
}

fn rotatingShape(_: []const u8, index: usize) Reply {
    return switch (index) {
        0 => shape("0_1", "[" ++ change("insert", "a", "{\"session_id\":\"a\"}") ++ "," ++
            change("insert", "b", "{\"session_id\":\"b\"}") ++ "," ++ up_to_date ++ "]"),
        1 => .{ .raw = "HTTP/1.1 409 Conflict\r\nelectric-handle: h2\r\nContent-Length: 45\r\n\r\n[{\"headers\":{\"control\":\"must-refetch\"}}]     " },
        2 => shape("0_2", "[" ++ change("insert", "b", "{\"session_id\":\"b\"}") ++ "," ++ up_to_date ++ "]"),
        else => .hold,
    };
}

test "a rotated shape is fetched again and replaces the cached rows" {
    var h = try Harness.start(rotatingShape);
    defer h.stop();
    _ = try h.session.subscribe("agent_sessions", "{}");
    try h.waitForRequests(4);

    // The refetch starts from scratch; Electric rejects live=true there.
    const refetch = h.peer.requestLine(2);
    try expectContains(refetch, "offset=-1");
    try expectLacks(refetch, "handle=");
    try expectLacks(refetch, "live=true");

    const rows = try h.rows();
    defer testing.allocator.free(rows);
    try testing.expectEqualStrings("[{\"session_id\":\"b\"}]", rows);
}

fn emptiedShape(_: []const u8, index: usize) Reply {
    return switch (index) {
        0 => shape("0_1", "[" ++ change("insert", "a", "{\"session_id\":\"a\"}") ++ "," ++ up_to_date ++ "]"),
        1 => shape("0_1", "[{\"headers\":{\"control\":\"must-refetch\"}}]"),
        2 => shape("0_2", "[" ++ up_to_date ++ "]"),
        else => .hold,
    };
}

test "a refetch that finds no rows still notifies the host" {
    var h = try Harness.start(emptiedShape);
    defer h.stop();
    var events = Events{};
    defer events.deinit();
    h.session.registerCallback(Events.record, &events);
    _ = try h.session.subscribe("agent_sessions", "{}");
    try h.waitForRequests(4);

    const rows = try h.rows();
    defer testing.allocator.free(rows);
    try testing.expectEqualStrings("[]", rows);
    // One for the insert, one for the refetch that removed it.
    try testing.expectEqual(@as(usize, 2), events.shape_deltas);
}

fn partialUpdate(_: []const u8, index: usize) Reply {
    return switch (index) {
        0 => shape("0_1", "[" ++ change("insert", "a", "{\"session_id\":\"a\",\"title\":\"one\",\"agent_slug\":\"codex\"}") ++ "," ++ up_to_date ++ "]"),
        1 => shape("0_2", "[" ++ change("update", "a", "{\"session_id\":\"a\",\"title\":\"two\"}") ++ "," ++ up_to_date ++ "]"),
        else => .hold,
    };
}

test "an update keeps the columns it does not mention" {
    var h = try Harness.start(partialUpdate);
    defer h.stop();
    _ = try h.session.subscribe("agent_sessions", "{}");
    try h.waitForRequests(3);

    const rows = try h.rows();
    defer testing.allocator.free(rows);
    try testing.expectEqualStrings("[{\"session_id\":\"a\",\"title\":\"two\",\"agent_slug\":\"codex\"}]", rows);
}

fn rejectAll(_: []const u8, _: usize) Reply {
    return .{ .raw = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n" };
}

test "a rejected token is retried once and then reported" {
    var h = try Harness.start(rejectAll);
    defer h.stop();
    var events = Events{};
    defer events.deinit();
    h.session.registerCallback(Events.record, &events);
    _ = try h.session.subscribe("agent_sessions", "{}");
    try h.waitForRequests(2);

    std.Thread.sleep(300 * ns_per_ms);
    try h.session.tick();
    try testing.expectEqual(@as(usize, 2), h.peer.requestCount());
    try testing.expectEqual(@as(usize, 1), events.auth_expired);
}

fn idle(_: []const u8, _: usize) Reply {
    return .hold;
}

test "subscribe params become an encoded where clause" {
    var h = try Harness.start(idle);
    defer h.stop();
    _ = try h.session.subscribe("devtools_snapshots",
        \\{"where":"repository_id IN (7) AND session_id IN ('a&b')"}
    );
    try h.waitForRequests(1);
    try testing.expectEqualStrings(
        "GET /v1/shape?table=devtools_snapshots&where=repository_id%20IN%20%287%29%20AND%20session_id%20IN%20%28%27a%26b%27%29&offset=-1 HTTP/1.1",
        h.peer.requestLine(0),
    );

    _ = try h.session.subscribe("agent_sessions", "{}");
    try h.waitForRequests(2);
    try testing.expectEqualStrings("GET /v1/shape?table=agent_sessions&offset=-1 HTTP/1.1", h.peer.requestLine(1));

    try testing.expectError(error.TransportError, h.session.subscribe("agent_sessions", "[1]"));
}

fn perRepository(request: []const u8, _: usize) Reply {
    if (std.mem.indexOf(u8, request, "offset=-1") == null) return .hold;
    if (std.mem.indexOf(u8, request, "one") != null) return shape("0_1", "[" ++ change("insert", "a", "{\"session_id\":\"a\"}") ++ "," ++ up_to_date ++ "]");
    return shape("0_1", "[" ++ change("insert", "b", "{\"session_id\":\"b\"}") ++ "," ++ up_to_date ++ "]");
}

test "subscriptions to the same shape keep their own rows" {
    var h = try Harness.start(perRepository);
    defer h.stop();
    const one = try h.session.subscribe("agent_sessions", "{\"where\":\"one\"}");
    _ = try h.session.subscribe("agent_sessions", "{\"where\":\"two\"}");
    try h.waitForRequests(4);
    try h.session.tick();

    try h.session.unsubscribe(one);
    const rows = try h.rows();
    defer testing.allocator.free(rows);
    try testing.expectEqualStrings("[{\"session_id\":\"b\"}]", rows);
}

/// Like the Swift host: a single buffer backs every borrowed bearer, so two
/// concurrent calls would pull it out from under each other.
const ReusedBuffer = struct {
    active: std.atomic.Value(u32) = std.atomic.Value(u32).init(0),
    overlapped: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),

    fn provide(ud: ?*anyopaque, out: *core.Credentials) callconv(.c) bool {
        const self: *ReusedBuffer = @ptrCast(@alignCast(ud.?));
        if (self.active.fetchAdd(1, .acq_rel) != 0) self.overlapped.store(true, .release);
        std.Thread.sleep(5 * ns_per_ms);
        _ = self.active.fetchSub(1, .acq_rel);
        out.* = .{ .bearer = "token" };
        return true;
    }
};

test "the credentials callback never runs concurrently" {
    const peer = try Peer.start(idle);
    defer peer.stop();
    var host = ReusedBuffer{};
    const c = try core.Core.create(testing.allocator, ReusedBuffer.provide, &host);
    defer c.destroy();
    var url_buf: [64]u8 = undefined;
    const url = try std.fmt.bufPrint(&url_buf, "http://127.0.0.1:{d}", .{peer.server.listen_address.getPort()});
    const s = try c.connect(.{ .engine_id = "local", .base_url = url });

    const shapes = [_][]const u8{ "agent_sessions", "agent_messages", "agent_parts", "workspaces", "approvals", "workflow_runs" };
    for (shapes) |name| _ = try s.subscribe(name, "{}");
    var waited: usize = 0;
    while (peer.requestCount() < shapes.len) : (waited += 5) {
        try testing.expect(waited < 3000);
        std.Thread.sleep(5 * ns_per_ms);
    }
    try testing.expect(!host.overlapped.load(.acquire));
}

fn fakeSession(c: *core.Core) !struct { *core.Session, *core.transport.FakeTransport } {
    c.testing_use_fake_transport = true;
    const s = try c.connect(.{ .engine_id = "fake", .base_url = "http://localhost" });
    return .{ s, @ptrCast(@alignCast(s.transport_impl.ctx.?)) };
}

test "PTY output keeps a character that spans two frames" {
    const c = try core.Core.create(testing.allocator, staticToken, null);
    defer c.destroy();
    const s, const ft = try fakeSession(c);
    var events = Events{};
    defer events.deinit();
    s.registerCallback(Events.record, &events);

    _ = try s.attachPty("s1");
    // "─" is E2 94 80 and "🚀" is F0 9F 9A 80.
    for ([_][]const u8{ "ok \xe2\x94", "\x80 \xf0", "\x9f", "\x9a\x80 done" }) |bytes| {
        try ft.enqueue(.{ .pty_data = .{ .handle = 1, .bytes = try testing.allocator.dupe(u8, bytes) } });
    }
    try s.tick();

    var text: std.ArrayList(u8) = .empty;
    defer text.deinit(testing.allocator);
    var lines = std.mem.tokenizeScalar(u8, events.pty.items, '\n');
    while (lines.next()) |line| {
        const Payload = struct { handle: u64, bytes: []const u8 };
        const payload = try std.json.parseFromSlice(Payload, testing.allocator, line, .{});
        defer payload.deinit();
        try text.appendSlice(testing.allocator, payload.value.bytes);
    }
    try testing.expectEqualStrings("ok ─ 🚀 done", text.items);
}

test "cache query accepts an offset without a limit" {
    const c = try core.Core.create(testing.allocator, staticToken, null);
    defer c.destroy();
    const s, const ft = try fakeSession(c);
    _ = try s.subscribe("agent_sessions", "{}");
    for ([_][]const u8{ "a", "b" }) |pk| {
        try ft.enqueue(.{ .row_upsert = .{
            .shape = try testing.allocator.dupe(u8, "agent_sessions"),
            .pk = try testing.allocator.dupe(u8, pk),
            .row_json = try testing.allocator.dupe(u8, "{}"),
        } });
    }
    try s.tick();
    const rows = try s.queryCache("agent_sessions", 0, 1);
    defer testing.allocator.free(rows);
    try testing.expectEqualStrings("[{}]", rows);
}
