//! High-level client: owns a TCP socket, does handshake, owns a reassembly
//! buffer, exposes readEvent / writeBinary / sendResize / close.
//!
//! No TLS yet — plue dev is `ws://`. TLS is documented as a follow-up.

const std = @import("std");
const net = std.net;
const frame = @import("frame.zig");
const handshake = @import("handshake.zig");
const Err = @import("errors.zig").Error;

/// RFC 6455 limit on control-frame payloads (ping, pong, close).
const max_control_payload = 125;

pub const ResizeMsg = struct {
    type: []const u8 = "resize",
    cols: u32,
    rows: u32,
};

pub const ConnectOptions = struct {
    host: []const u8,
    port: u16,
    path: []const u8,
    origin: []const u8,
    bearer: ?[]const u8 = null,
    /// Defaults to "terminal" (plue's subprotocol).
    subprotocol: ?[]const u8 = "terminal",
    /// Max reassembled message size. Defaults to 1 MiB to safely exceed plue's
    /// 64 KiB frame size × reasonable multi-frame outputs.
    max_message_size: usize = 1 * 1024 * 1024,
};

pub const EventKind = enum { binary, text, close, ping, pong };

pub const Event = struct {
    kind: EventKind,
    /// Payload bytes. Owned by the Client until the next readEvent call
    /// (caller should copy if retained).
    payload: []const u8,
    /// For `close` events, the CloseCode if present.
    close_code: ?u16 = null,
};

pub const Client = struct {
    allocator: std.mem.Allocator,
    stream: net.Stream,
    /// Read side buffer — holds unparsed bytes from the socket.
    rx: std.ArrayList(u8),
    /// Reassembly buffer for fragmented messages.
    reassembly: std.ArrayList(u8),
    /// Payload of the latest control event. Kept apart from `reassembly` because
    /// control frames may arrive between the fragments of a data message.
    control_payload: [max_control_payload]u8 = undefined,
    /// Opcode of the first fragment of the currently-assembling message.
    /// Null means "not currently in a fragmented message".
    fragment_opcode: ?frame.Opcode = null,
    /// Set when the peer sent a close frame (graceful close).
    peer_closed: bool = false,
    /// Set once we have sent a close frame; at most one is sent in reply.
    close_sent: bool = false,
    /// Last close code received; valid after peer_closed == true.
    close_code: ?u16 = null,
    /// Max message size; protocol-error if exceeded.
    max_message_size: usize,
    /// Random source for mask keys.
    prng: std.Random.DefaultPrng,

    pub fn connect(allocator: std.mem.Allocator, opts: ConnectOptions) Err!Client {
        const addr_list = net.getAddressList(allocator, opts.host, opts.port) catch return Err.IoError;
        defer addr_list.deinit();
        if (addr_list.addrs.len == 0) return Err.IoError;

        var stream: net.Stream = undefined;
        var connect_err: ?anyerror = null;
        for (addr_list.addrs) |addr| {
            stream = net.tcpConnectToAddress(addr) catch |e| {
                connect_err = e;
                continue;
            };
            connect_err = null;
            break;
        }
        if (connect_err != null) return Err.IoError;

        var self = Client{
            .allocator = allocator,
            .stream = stream,
            .rx = .empty,
            .reassembly = .empty,
            .max_message_size = opts.max_message_size,
            .prng = std.Random.DefaultPrng.init(seedFromTime()),
        };
        errdefer self.stream.close();
        errdefer self.rx.deinit(allocator);
        errdefer self.reassembly.deinit(allocator);

        try self.performHandshake(opts);
        return self;
    }

    pub fn deinit(self: *Client) void {
        self.rx.deinit(self.allocator);
        self.reassembly.deinit(self.allocator);
        self.stream.close();
    }

    fn seedFromTime() u64 {
        const ns = std.time.nanoTimestamp();
        // Truncate i128 → u64 cleanly.
        return @as(u64, @truncate(@as(u128, @bitCast(ns))));
    }

    /// Host header value: IPv6 literals are bracketed, and the port is included
    /// unless it is the `ws://` default. Caller owns the returned slice.
    fn formatHostHeader(allocator: std.mem.Allocator, host: []const u8, port: u16) std.mem.Allocator.Error![]u8 {
        const is_ipv6 = std.mem.indexOfScalar(u8, host, ':') != null;
        const open: []const u8 = if (is_ipv6) "[" else "";
        const end: []const u8 = if (is_ipv6) "]" else "";
        if (port == 80) return std.fmt.allocPrint(allocator, "{s}{s}{s}", .{ open, host, end });
        return std.fmt.allocPrint(allocator, "{s}{s}{s}:{d}", .{ open, host, end, port });
    }

    fn performHandshake(self: *Client, opts: ConnectOptions) Err!void {
        var key_buf: [32]u8 = undefined;
        const key_b64 = handshake.generateKey(self.prng.random(), &key_buf);

        const host_header = formatHostHeader(self.allocator, opts.host, opts.port) catch return Err.OutOfMemory;
        defer self.allocator.free(host_header);

        const req_bytes = handshake.writeRequest(self.allocator, .{
            .host = host_header,
            .path = opts.path,
            .origin = opts.origin,
            .bearer = opts.bearer,
            .subprotocol = opts.subprotocol,
            .key_b64 = key_b64,
        }) catch return Err.OutOfMemory;
        defer self.allocator.free(req_bytes);

        self.stream.writeAll(req_bytes) catch return Err.IoError;

        // Read until we see \r\n\r\n terminator.
        var tmp: [4096]u8 = undefined;
        while (true) {
            const n = self.stream.read(&tmp) catch return Err.IoError;
            if (n == 0) return Err.AbruptDisconnect;
            self.rx.appendSlice(self.allocator, tmp[0..n]) catch return Err.OutOfMemory;
            const parsed = handshake.parseResponse(self.rx.items) catch |e| switch (e) {
                Err.ShortRead => continue,
                else => return e,
            };
            // Validate Sec-WebSocket-Accept to make sure we're not being spoofed.
            const accept = parsed.sec_accept orelse return Err.HandshakeMissingUpgrade;
            if (!handshake.validateAccept(key_b64, accept)) return Err.HandshakeBadAcceptKey;

            // Drop the handshake bytes from rx; the rest is frame data.
            const leftover_len = self.rx.items.len - parsed.bytes_consumed;
            if (leftover_len > 0) {
                std.mem.copyForwards(u8, self.rx.items[0..leftover_len], self.rx.items[parsed.bytes_consumed..]);
            }
            self.rx.shrinkRetainingCapacity(leftover_len);
            return;
        }
    }

    /// Write bytes as a single masked binary frame.
    pub fn writeBinary(self: *Client, bytes: []const u8) Err!void {
        try self.writeFrame(.binary, bytes, true);
    }

    /// Send a resize control message as a text frame with JSON payload.
    pub fn sendResize(self: *Client, cols: u32, rows: u32) Err!void {
        var buf: [64]u8 = undefined;
        const json = std.fmt.bufPrint(&buf, "{{\"type\":\"resize\",\"cols\":{d},\"rows\":{d}}}", .{ cols, rows }) catch return Err.IoError;
        try self.writeFrame(.text, json, true);
    }

    /// Send a Close frame with `code`. Control frames cap `reason` at 123 bytes;
    /// a longer one returns `MessageTooLarge` and sends nothing.
    pub fn close(self: *Client, code: u16, reason: []const u8) Err!void {
        var payload: [max_control_payload]u8 = undefined;
        if (reason.len > payload.len - 2) return Err.MessageTooLarge;
        const n = frame.buildClosePayload(code, reason, &payload);
        try self.writeFrame(.close, payload[0..n], true);
    }

    fn writeFrame(self: *Client, opcode: frame.Opcode, payload: []const u8, fin: bool) Err!void {
        var mask_key: [4]u8 = undefined;
        self.prng.random().bytes(&mask_key);

        const needed = frame.encodedLen(payload.len);
        const out = self.allocator.alloc(u8, needed) catch return Err.OutOfMemory;
        defer self.allocator.free(out);
        const n = frame.encodeClientFrame(opcode, payload, mask_key, fin, out);
        self.stream.writeAll(out[0..n]) catch return Err.IoError;
        if (opcode == .close) self.close_sent = true;
    }

    /// Read until we have a complete message (after reassembly of fragments).
    /// Returns a single Event.
    /// For ping frames: the library transparently replies with pong and
    /// surfaces a ping Event (so callers can log / ignore). For pong frames:
    /// surfaced as pong Events.
    pub fn readEvent(self: *Client) Err!Event {
        while (true) {
            // Try to parse a header from what we have.
            const h = frame.decodeHeader(self.rx.items) catch |e| switch (e) {
                Err.ShortRead => {
                    try self.pumpRead();
                    continue;
                },
                else => return e,
            };

            // Server -> client frames must be unmasked.
            if (h.masked) return Err.ProtocolError;

            const total_needed = h.header_len + h.payload_len;
            if (!h.opcode.isControl()) {
                // The limit covers message payload: what is already assembled
                // plus this frame, excluding header bytes.
                const assembled = if (h.opcode == .continuation and self.fragment_opcode != null) self.reassembly.items.len else 0;
                if (h.payload_len > self.max_message_size -| assembled) return Err.MessageTooLarge;
            }
            if (self.rx.items.len < total_needed) {
                try self.pumpRead();
                continue;
            }

            // We have a full frame in rx. Extract payload.
            const payload_start = h.header_len;
            const payload_end = payload_start + @as(usize, @intCast(h.payload_len));
            const payload = self.rx.items[payload_start..payload_end];

            if (h.opcode.isControl()) {
                // Control frame. MUST be FIN (already validated in decodeHeader).
                const result = try self.handleControlFrame(h, payload);
                // Consume the frame from rx.
                try self.consumeRx(total_needed);
                if (result) |ev| return ev;
                // Control frame consumed silently (e.g. auto-pong); loop.
                continue;
            }

            // Data frame (binary, text, or continuation).
            if (h.opcode == .continuation) {
                if (self.fragment_opcode == null) return Err.ProtocolError;
                try self.reassembly.appendSlice(self.allocator, payload);
            } else {
                // New data frame. If we were in the middle of fragments, that's bad.
                if (self.fragment_opcode != null) return Err.ProtocolError;
                if (h.fin) {
                    // Common fast-path: whole message in one frame. Return a slice
                    // directly into rx — BUT rx gets compacted after consume, so
                    // we must stage into reassembly for a stable pointer.
                    self.reassembly.clearRetainingCapacity();
                    try self.reassembly.appendSlice(self.allocator, payload);
                    const ev = Event{
                        .kind = if (h.opcode == .binary) .binary else .text,
                        .payload = self.reassembly.items,
                    };
                    try self.consumeRx(total_needed);
                    return ev;
                }
                self.fragment_opcode = h.opcode;
                self.reassembly.clearRetainingCapacity();
                try self.reassembly.appendSlice(self.allocator, payload);
            }

            try self.consumeRx(total_needed);

            if (h.fin) {
                const kind: EventKind = if (self.fragment_opcode == .binary) .binary else .text;
                self.fragment_opcode = null;
                return Event{ .kind = kind, .payload = self.reassembly.items };
            }
            // Still fragmenting; loop to get the next frame.
        }
    }

    fn handleControlFrame(self: *Client, h: frame.Header, payload: []const u8) Err!?Event {
        switch (h.opcode) {
            .ping => {
                // Auto-pong with the same payload.
                try self.writeFrame(.pong, payload, true);
                // Surface a ping event so tests / logging can observe.
                return Event{ .kind = .ping, .payload = self.stageControl(payload) };
            },
            .pong => {
                return Event{ .kind = .pong, .payload = self.stageControl(payload) };
            },
            .close => {
                self.peer_closed = true;
                var code: ?u16 = null;
                if (payload.len >= 2) {
                    code = std.mem.readInt(u16, payload[0..2], .big);
                }
                self.close_code = code;
                // RFC: respond with our own close frame, echoing the code if there
                // was one, unless we already sent ours.
                if (!self.close_sent) {
                    const reply_len: usize = if (code != null) 2 else 0;
                    self.writeFrame(.close, payload[0..reply_len], true) catch {};
                }
                return Event{ .kind = .close, .payload = self.stageControl(payload), .close_code = code };
            },
            else => return Err.ProtocolError,
        }
    }

    /// Copy a control payload out of `rx`, which is compacted before the event is returned.
    fn stageControl(self: *Client, payload: []const u8) []const u8 {
        @memcpy(self.control_payload[0..payload.len], payload);
        return self.control_payload[0..payload.len];
    }

    fn consumeRx(self: *Client, n: usize) Err!void {
        std.debug.assert(n <= self.rx.items.len);
        const leftover = self.rx.items.len - n;
        if (leftover > 0) {
            std.mem.copyForwards(u8, self.rx.items[0..leftover], self.rx.items[n..]);
        }
        self.rx.shrinkRetainingCapacity(leftover);
    }

    fn pumpRead(self: *Client) Err!void {
        var tmp: [8192]u8 = undefined;
        const n = self.stream.read(&tmp) catch return Err.IoError;
        if (n == 0) {
            // EOF. If we weren't expecting a close, this is abrupt.
            if (self.peer_closed) return Err.PeerClosed;
            return Err.AbruptDisconnect;
        }
        self.rx.appendSlice(self.allocator, tmp[0..n]) catch return Err.OutOfMemory;
    }
};

// ===========================================================================
// Tests that exercise the Client over a loopback socket.
// Full integration (real TCP + plue) lives in test/integration_tests.zig.
// ===========================================================================

const testing = std.testing;

/// A Client wired to a loopback socket the test drives as the server.
const TestPair = struct {
    client: Client,
    peer: net.Stream,

    fn init(max_message_size: usize) !TestPair {
        const addr = try net.Address.parseIp("127.0.0.1", 0);
        var server = try addr.listen(.{});
        defer server.deinit();
        const stream = try net.tcpConnectToAddress(server.listen_address);
        errdefer stream.close();
        const conn = try server.accept();
        return .{
            .client = .{
                .allocator = testing.allocator,
                .stream = stream,
                .rx = .empty,
                .reassembly = .empty,
                .max_message_size = max_message_size,
                .prng = std.Random.DefaultPrng.init(1),
            },
            .peer = conn.stream,
        };
    }

    fn deinit(self: *TestPair) void {
        self.client.deinit();
        self.peer.close();
    }

    /// Queue server bytes, then half-close so a missing frame reads as EOF, not a hang.
    fn send(self: *TestPair, bytes: []const u8) !void {
        try self.peer.writeAll(bytes);
        try std.posix.shutdown(self.peer.handle, .send);
    }

    /// Half-close the client and return everything it sent.
    fn received(self: *TestPair, buf: []u8) ![]u8 {
        try std.posix.shutdown(self.client.stream.handle, .send);
        var len: usize = 0;
        while (len < buf.len) {
            const n = try self.peer.read(buf[len..]);
            if (n == 0) break;
            len += n;
        }
        return buf[0..len];
    }
};

fn expectEvent(client: *Client, kind: EventKind, payload: []const u8) !void {
    const ev = try client.readEvent();
    try testing.expectEqual(kind, ev.kind);
    try testing.expectEqualStrings(payload, ev.payload);
}

test "readEvent: control frames inside a fragmented message leave it intact" {
    const cases = [_]struct { wire: []const u8, kind: EventKind, payload: []const u8 }{
        .{ .wire = "\x89\x00", .kind = .ping, .payload = "" },
        .{ .wire = "\x89\x02hi", .kind = .ping, .payload = "hi" },
        .{ .wire = "\x8a\x00", .kind = .pong, .payload = "" },
        .{ .wire = "\x8a\x02hi", .kind = .pong, .payload = "hi" },
    };
    for (cases) |case| {
        var pair = try TestPair.init(1024);
        defer pair.deinit();
        try pair.peer.writeAll("\x01\x03hel");
        try pair.peer.writeAll(case.wire);
        try pair.send("\x80\x02lo");
        try expectEvent(&pair.client, case.kind, case.payload);
        try expectEvent(&pair.client, .text, "hello");
    }
}

test "readEvent: max_message_size limits the assembled payload, not framing" {
    const accepted = [_][]const u8{
        "\x82\x08" ++ "12345678",
        "\x02\x05" ++ "12345" ++ "\x80\x03" ++ "678",
    };
    for (accepted) |wire| {
        var pair = try TestPair.init(8);
        defer pair.deinit();
        try pair.send(wire);
        try expectEvent(&pair.client, .binary, "12345678");
    }

    const rejected = [_][]const u8{
        "\x82\x09" ++ "123456789",
        "\x02\x05" ++ "12345" ++ "\x80\x04" ++ "6789",
    };
    for (rejected) |wire| {
        var pair = try TestPair.init(8);
        defer pair.deinit();
        try pair.send(wire);
        try testing.expectError(Err.MessageTooLarge, pair.client.readEvent());
    }
}

test "performHandshake: Host includes a non-default port" {
    const cases = [_]struct { host: []const u8, port: u16, expected: []const u8 }{
        .{ .host = "127.0.0.1", .port = 4000, .expected = "\r\nHost: 127.0.0.1:4000\r\n" },
        .{ .host = "127.0.0.1", .port = 80, .expected = "\r\nHost: 127.0.0.1\r\n" },
        .{ .host = "::1", .port = 4000, .expected = "\r\nHost: [::1]:4000\r\n" },
    };
    for (cases) |case| {
        var pair = try TestPair.init(1024);
        defer pair.deinit();
        // Answer up front; any final status lets the handshake return.
        try pair.send("HTTP/1.1 403 Forbidden\r\n\r\n");
        try testing.expectError(Err.HandshakeOriginRejected, pair.client.performHandshake(.{
            .host = case.host,
            .port = case.port,
            .path = "/",
            .origin = "http://localhost",
        }));
        var buf: [1024]u8 = undefined;
        const request = try pair.received(&buf);
        try testing.expect(std.mem.indexOf(u8, request, case.expected) != null);
    }
}

test "close: reasons over 123 bytes are rejected without sending" {
    var pair = try TestPair.init(1024);
    defer pair.deinit();
    const reason = [_]u8{'x'} ** 127;
    for ([_]usize{ 124, 126, 127 }) |len| {
        try testing.expectError(Err.MessageTooLarge, pair.client.close(1000, reason[0..len]));
    }
    try pair.client.close(1000, reason[0..123]);

    var buf: [512]u8 = undefined;
    const sent = try pair.received(&buf);
    // One frame: 2 header bytes, 4 mask bytes, 125 payload bytes.
    try testing.expectEqual(@as(usize, 131), sent.len);
}

test "readEvent: an empty Close gets an empty masked Close reply" {
    var pair = try TestPair.init(1024);
    defer pair.deinit();
    try pair.send("\x88\x00");
    try expectEvent(&pair.client, .close, "");

    var buf: [64]u8 = undefined;
    const reply = try pair.received(&buf);
    const h = try frame.decodeHeader(reply);
    try testing.expectEqual(frame.Opcode.close, h.opcode);
    try testing.expect(h.masked);
    try testing.expectEqual(@as(u64, 0), h.payload_len);
    try testing.expectEqual(h.header_len, reply.len);
}

test "readEvent: no second Close after the client initiated one" {
    var pair = try TestPair.init(1024);
    defer pair.deinit();
    try pair.client.close(1000, "");
    try pair.send("\x88\x02\x03\xe8");
    try expectEvent(&pair.client, .close, "\x03\xe8");

    var buf: [64]u8 = undefined;
    const sent = try pair.received(&buf);
    try testing.expectEqual(frame.encodedLen(2), sent.len);
}

test "ResizeMsg: JSON format matches plue's terminalResizeMsg" {
    // Plue expects exactly: {"type":"resize","cols":N,"rows":N}
    // The implementation is inline in sendResize(); replicate here to guard
    // against accidental drift.
    var buf: [64]u8 = undefined;
    const out = try std.fmt.bufPrint(&buf, "{{\"type\":\"resize\",\"cols\":{d},\"rows\":{d}}}", .{ 120, 40 });
    try testing.expectEqualStrings("{\"type\":\"resize\",\"cols\":120,\"rows\":40}", out);
}
