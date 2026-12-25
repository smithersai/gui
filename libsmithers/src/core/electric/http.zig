//! Minimal HTTP/1.1 client for Electric shape responses. Promoted from
//! poc/zig-electric-client/src/http.zig — we keep the hand-rolled
//! implementation instead of std.http.Client because the latter's API
//! shifted between Zig versions and we need exact control over Electric
//! response headers (`electric-handle`, `electric-offset`,
//! `electric-cursor`, `electric-schema`).
//!
//! Scope: GET-only for shape polling; chunked + Content-Length bodies;
//! long-poll-friendly (connection kept open by server via `?live=true`);
//! HTTP only (no TLS — plue dev stack is plaintext, TLS is a follow-up).

const std = @import("std");
const Err = @import("errors.zig").Error;

pub const Header = struct { name: []const u8, value: []const u8 };

pub const Response = struct {
    status: u16,
    headers: []Header,
    body: []u8,
    allocator: std.mem.Allocator,

    pub fn deinit(self: *Response) void {
        self.allocator.free(self.body);
        for (self.headers) |h| {
            self.allocator.free(h.name);
            self.allocator.free(h.value);
        }
        self.allocator.free(self.headers);
    }

    pub fn header(self: Response, name: []const u8) ?[]const u8 {
        for (self.headers) |h| {
            if (std.ascii.eqlIgnoreCase(h.name, name)) return h.value;
        }
        return null;
    }
};

pub const Request = struct {
    host: []const u8,
    port: u16,
    path_and_query: []const u8,
    bearer: ?[]const u8 = null,
    handle: ?[]const u8 = null,
    /// Lets another thread abort this request; see `Interrupt`.
    interrupt: ?*Interrupt = null,
};

/// Aborts a blocking `fetch` from another thread. A live shape poll stays
/// silent until the server has something to say, so the owner of the polling
/// thread needs a way to end it without waiting for the server.
pub const Interrupt = struct {
    mutex: std.Thread.Mutex = .{},
    stream: ?std.net.Stream = null,
    tripped: bool = false,

    /// End the request in flight, and fail every later one at once.
    pub fn trip(self: *Interrupt) void {
        self.mutex.lock();
        defer self.mutex.unlock();
        self.tripped = true;
        // Shutdown, not close: the polling thread still owns the descriptor.
        if (self.stream) |s| std.posix.shutdown(s.handle, .both) catch {};
    }

    fn isTripped(self: *Interrupt) bool {
        self.mutex.lock();
        defer self.mutex.unlock();
        return self.tripped;
    }

    fn arm(self: *Interrupt, stream: std.net.Stream) error{Interrupted}!void {
        self.mutex.lock();
        defer self.mutex.unlock();
        if (self.tripped) return error.Interrupted;
        self.stream = stream;
    }

    fn disarm(self: *Interrupt) void {
        self.mutex.lock();
        defer self.mutex.unlock();
        self.stream = null;
    }
};

pub const WriteMethod = enum {
    POST,
    DELETE,

    fn asString(self: WriteMethod) []const u8 {
        return switch (self) {
            .POST => "POST",
            .DELETE => "DELETE",
        };
    }
};

pub fn renderRequest(allocator: std.mem.Allocator, r: Request) ![]u8 {
    var buf: std.ArrayList(u8) = .empty;
    errdefer buf.deinit(allocator);
    try buf.print(allocator, "GET {s} HTTP/1.1\r\n", .{r.path_and_query});
    try buf.print(allocator, "Host: {s}\r\n", .{r.host});
    try buf.appendSlice(allocator, "Accept: application/json\r\n");
    try buf.appendSlice(allocator, "Connection: close\r\n");
    if (r.bearer) |t| try buf.print(allocator, "Authorization: Bearer {s}\r\n", .{t});
    if (r.handle) |h| try buf.print(allocator, "electric-handle: {s}\r\n", .{h});
    try buf.appendSlice(allocator, "\r\n");
    return buf.toOwnedSlice(allocator);
}

/// How often a pending connect checks whether it was interrupted.
const connect_poll_ms = 50;

fn connectInterruptible(allocator: std.mem.Allocator, req: Request, interrupt: *Interrupt) !std.net.Stream {
    const list = try std.net.getAddressList(allocator, req.host, req.port);
    defer list.deinit();
    for (list.addrs) |addr| {
        return connectAddress(addr, interrupt) catch |e| switch (e) {
            error.Interrupted => return e,
            else => continue,
        };
    }
    return error.ConnectionRefused;
}

fn connectAddress(addr: std.net.Address, interrupt: *Interrupt) !std.net.Stream {
    const posix = std.posix;
    const fd = try posix.socket(
        addr.any.family,
        posix.SOCK.STREAM | posix.SOCK.CLOEXEC | posix.SOCK.NONBLOCK,
        posix.IPPROTO.TCP,
    );
    errdefer posix.close(fd);
    posix.connect(fd, &addr.any, addr.getOsSockLen()) catch |e| switch (e) {
        error.WouldBlock => {
            var fds = [_]posix.pollfd{.{ .fd = fd, .events = posix.POLL.OUT, .revents = 0 }};
            while (true) {
                if (interrupt.isTripped()) return error.Interrupted;
                if (try posix.poll(&fds, connect_poll_ms) > 0) break;
            }
            try posix.getsockoptError(fd);
        },
        else => return e,
    };
    // The request itself uses blocking reads and writes.
    const flags = try posix.fcntl(fd, posix.F.GETFL, 0);
    const nonblock: usize = 1 << @bitOffsetOf(posix.O, "NONBLOCK");
    _ = try posix.fcntl(fd, posix.F.SETFL, flags & ~nonblock);
    return .{ .handle = fd };
}

pub fn fetch(allocator: std.mem.Allocator, req: Request) Err!Response {
    const rendered = renderRequest(allocator, req) catch return Err.OutOfMemory;
    defer allocator.free(rendered);

    var stream = if (req.interrupt) |interrupt|
        connectInterruptible(allocator, req, interrupt) catch return Err.IoError
    else
        std.net.tcpConnectToHost(allocator, req.host, req.port) catch return Err.IoError;
    defer stream.close();
    if (req.interrupt) |interrupt| interrupt.arm(stream) catch return Err.IoError;
    defer if (req.interrupt) |interrupt| interrupt.disarm();

    _ = stream.writeAll(rendered) catch return Err.IoError;

    var raw: std.ArrayList(u8) = .empty;
    defer raw.deinit(allocator);
    var scratch: [4096]u8 = undefined;
    while (true) {
        const n = stream.read(&scratch) catch return Err.IoError;
        if (n == 0) break;
        raw.appendSlice(allocator, scratch[0..n]) catch return Err.OutOfMemory;
    }

    return parseResponse(allocator, raw.items);
}

/// POST request variant — used for HTTP JSON writes (`smithers_core_write`).
/// Adds Content-Type + Content-Length and sends `body` after the header.
pub fn post(
    allocator: std.mem.Allocator,
    req: Request,
    body: []const u8,
) Err!Response {
    return sendJson(allocator, .POST, req, body);
}

pub fn delete(
    allocator: std.mem.Allocator,
    req: Request,
    body: []const u8,
) Err!Response {
    return sendJson(allocator, .DELETE, req, body);
}

fn sendJson(
    allocator: std.mem.Allocator,
    method: WriteMethod,
    req: Request,
    body: []const u8,
) Err!Response {
    var buf: std.ArrayList(u8) = .empty;
    defer buf.deinit(allocator);
    buf.print(allocator, "{s} {s} HTTP/1.1\r\n", .{ method.asString(), req.path_and_query }) catch return Err.OutOfMemory;
    buf.print(allocator, "Host: {s}\r\n", .{req.host}) catch return Err.OutOfMemory;
    buf.appendSlice(allocator, "Accept: application/json\r\n") catch return Err.OutOfMemory;
    buf.appendSlice(allocator, "Content-Type: application/json\r\n") catch return Err.OutOfMemory;
    buf.print(allocator, "Content-Length: {d}\r\n", .{body.len}) catch return Err.OutOfMemory;
    buf.appendSlice(allocator, "Connection: close\r\n") catch return Err.OutOfMemory;
    if (req.bearer) |t| buf.print(allocator, "Authorization: Bearer {s}\r\n", .{t}) catch return Err.OutOfMemory;
    buf.appendSlice(allocator, "\r\n") catch return Err.OutOfMemory;
    buf.appendSlice(allocator, body) catch return Err.OutOfMemory;

    var stream = std.net.tcpConnectToHost(allocator, req.host, req.port) catch return Err.IoError;
    defer stream.close();
    _ = stream.writeAll(buf.items) catch return Err.IoError;

    var raw: std.ArrayList(u8) = .empty;
    defer raw.deinit(allocator);
    var scratch: [4096]u8 = undefined;
    while (true) {
        const n = stream.read(&scratch) catch return Err.IoError;
        if (n == 0) break;
        raw.appendSlice(allocator, scratch[0..n]) catch return Err.OutOfMemory;
    }
    return parseResponse(allocator, raw.items);
}

pub fn parseResponse(allocator: std.mem.Allocator, buf: []const u8) Err!Response {
    const header_end = std.mem.indexOf(u8, buf, "\r\n\r\n") orelse return Err.HttpMalformed;
    const head = buf[0..header_end];
    const after_headers = buf[header_end + 4 ..];

    var lines = std.mem.splitSequence(u8, head, "\r\n");
    const status_line = lines.next() orelse return Err.HttpMalformed;
    var sp = std.mem.splitScalar(u8, status_line, ' ');
    _ = sp.next() orelse return Err.HttpMalformed;
    const code_str = sp.next() orelse return Err.HttpMalformed;
    const status = std.fmt.parseInt(u16, code_str, 10) catch return Err.HttpMalformed;

    var headers: std.ArrayList(Header) = .empty;
    errdefer {
        for (headers.items) |h| {
            allocator.free(h.name);
            allocator.free(h.value);
        }
        headers.deinit(allocator);
    }

    var content_length: ?usize = null;
    var chunked = false;

    while (lines.next()) |line| {
        if (line.len == 0) continue;
        const colon = std.mem.indexOfScalar(u8, line, ':') orelse return Err.HttpMalformed;
        const name = std.mem.trim(u8, line[0..colon], " \t");
        const value = std.mem.trim(u8, line[colon + 1 ..], " \t");
        if (std.ascii.eqlIgnoreCase(name, "content-length")) {
            content_length = std.fmt.parseInt(usize, value, 10) catch return Err.HttpMalformed;
        } else if (std.ascii.eqlIgnoreCase(name, "transfer-encoding") and std.ascii.eqlIgnoreCase(value, "chunked")) {
            chunked = true;
        }
        const n_copy = allocator.dupe(u8, name) catch return Err.OutOfMemory;
        errdefer allocator.free(n_copy);
        const v_copy = allocator.dupe(u8, value) catch return Err.OutOfMemory;
        errdefer allocator.free(v_copy);
        headers.append(allocator, .{ .name = n_copy, .value = v_copy }) catch return Err.OutOfMemory;
    }

    var body: []u8 = &.{};
    if (chunked) {
        body = decodeChunked(allocator, after_headers) catch |e| switch (e) {
            error.OutOfMemory => return Err.OutOfMemory,
            else => return Err.HttpMalformed,
        };
    } else if (content_length) |clen| {
        if (after_headers.len < clen) return Err.ShortRead;
        body = allocator.dupe(u8, after_headers[0..clen]) catch return Err.OutOfMemory;
    } else {
        body = allocator.dupe(u8, after_headers) catch return Err.OutOfMemory;
    }

    return Response{
        .status = status,
        .headers = headers.toOwnedSlice(allocator) catch return Err.OutOfMemory,
        .body = body,
        .allocator = allocator,
    };
}

fn decodeChunked(allocator: std.mem.Allocator, buf: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(allocator);
    var pos: usize = 0;
    while (pos < buf.len) {
        const line_end = std.mem.indexOfPos(u8, buf, pos, "\r\n") orelse return error.Truncated;
        const size_line = buf[pos..line_end];
        const semi = std.mem.indexOfScalar(u8, size_line, ';');
        const hex = if (semi) |s| size_line[0..s] else size_line;
        const chunk_size = try std.fmt.parseInt(usize, hex, 16);
        pos = line_end + 2;
        if (chunk_size == 0) break;
        if (pos + chunk_size + 2 > buf.len) return error.Truncated;
        try out.appendSlice(allocator, buf[pos .. pos + chunk_size]);
        pos += chunk_size;
        if (!std.mem.eql(u8, buf[pos .. pos + 2], "\r\n")) return error.Truncated;
        pos += 2;
    }
    return out.toOwnedSlice(allocator);
}

// -----------------------------------------------------------------------
// Tests — mirror the PoC coverage for HTTP parsing / rendering.
// -----------------------------------------------------------------------

const testing = std.testing;

test "renderRequest: bearer + handle" {
    const s = try renderRequest(testing.allocator, .{
        .host = "api.example.com",
        .port = 4000,
        .path_and_query = "/v1/shape?table=agent_sessions&offset=-1",
        .bearer = "jjhub_aaaa",
        .handle = "h-123",
    });
    defer testing.allocator.free(s);
    try testing.expect(std.mem.indexOf(u8, s, "GET /v1/shape?table=agent_sessions&offset=-1 HTTP/1.1") != null);
    try testing.expect(std.mem.indexOf(u8, s, "Host: api.example.com") != null);
    try testing.expect(std.mem.indexOf(u8, s, "Authorization: Bearer jjhub_aaaa") != null);
    try testing.expect(std.mem.indexOf(u8, s, "electric-handle: h-123") != null);
}

test "parseResponse: 200 with content-length + electric headers" {
    const raw =
        "HTTP/1.1 200 OK\r\n" ++
        "Content-Type: application/json\r\n" ++
        "Content-Length: 2\r\n" ++
        "electric-handle: abc\r\n" ++
        "electric-offset: 42_0\r\n" ++
        "\r\n" ++
        "[]";
    var r = try parseResponse(testing.allocator, raw);
    defer r.deinit();
    try testing.expectEqual(@as(u16, 200), r.status);
    try testing.expectEqualStrings("[]", r.body);
    try testing.expectEqualStrings("abc", r.header("electric-handle").?);
    try testing.expectEqualStrings("42_0", r.header("ELECTRIC-OFFSET").?);
}

test "parseResponse: chunked body reassembles" {
    const raw =
        "HTTP/1.1 200 OK\r\n" ++
        "Transfer-Encoding: chunked\r\n" ++
        "\r\n" ++
        "3\r\nhel\r\n" ++
        "2\r\nlo\r\n" ++
        "0\r\n\r\n";
    var r = try parseResponse(testing.allocator, raw);
    defer r.deinit();
    try testing.expectEqualStrings("hello", r.body);
}

test "parseResponse: 401 unauthorized" {
    const raw =
        "HTTP/1.1 401 Unauthorized\r\n" ++
        "Content-Length: 0\r\n" ++
        "\r\n";
    var r = try parseResponse(testing.allocator, raw);
    defer r.deinit();
    try testing.expectEqual(@as(u16, 401), r.status);
}

test "parseResponse: malformed status line" {
    const raw = "not http\r\n\r\n";
    const res = parseResponse(testing.allocator, raw);
    try testing.expectError(Err.HttpMalformed, res);
}
