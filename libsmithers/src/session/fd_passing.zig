const std = @import("std");
const builtin = @import("builtin");

const posix = std.posix;

const CmsgLen = if (builtin.os.tag == .linux) usize else posix.socklen_t;

const Cmsghdr = extern struct {
    cmsg_len: CmsgLen,
    cmsg_level: c_int,
    cmsg_type: c_int,
};

pub fn sendFd(socket_fd: posix.fd_t, fd: posix.fd_t, payload: []const u8) !void {
    var sent = try sendFdStart(socket_fd, fd, payload);
    while (sent < payload.len) sent += try posix.write(socket_fd, payload[sent..]);
}

/// Send a descriptor with the start of `payload` and return the length sent.
/// The descriptor goes with the first byte. An interrupted or nonblocking send
/// can stop short, so write whatever is left as ordinary data.
pub fn sendFdStart(socket_fd: posix.fd_t, fd: posix.fd_t, payload: []const u8) !usize {
    var iov = [_]posix.iovec_const{.{
        .base = payload.ptr,
        .len = payload.len,
    }};

    var control: [cmsgSpace(@sizeOf(posix.fd_t))]u8 align(@alignOf(Cmsghdr)) = undefined;
    @memset(&control, 0);

    const header: *Cmsghdr = @ptrCast(@alignCast(&control[0]));
    header.* = .{
        .cmsg_len = @intCast(cmsgLen(@sizeOf(posix.fd_t))),
        .cmsg_level = solSocket(),
        .cmsg_type = scmRights(),
    };

    const data_offset = cmsgAlign(@sizeOf(Cmsghdr));
    const fd_ptr: *posix.fd_t = @ptrCast(@alignCast(&control[data_offset]));
    fd_ptr.* = fd;

    const msg: posix.msghdr_const = .{
        .name = null,
        .namelen = 0,
        .iov = &iov,
        .iovlen = @intCast(iov.len),
        .control = &control,
        .controllen = @intCast(control.len),
        .flags = 0,
    };
    return posix.sendmsg(socket_fd, &msg, 0);
}

/// Reads newline-terminated messages from a stream socket, along with a
/// descriptor sent with any of them. One recvmsg can return part of a message
/// or several messages.
pub const MessageReader = struct {
    allocator: std.mem.Allocator,
    socket_fd: posix.fd_t,
    max_message: usize,
    buffer: std.ArrayList(u8) = .empty,
    /// Length of the message returned by the last `next`, with its newline.
    consumed: usize = 0,
    /// First descriptor received. `deinit` closes it.
    fd: ?posix.fd_t = null,

    const chunk_size = 64 * 1024;

    pub fn init(allocator: std.mem.Allocator, socket_fd: posix.fd_t, max_message: usize) MessageReader {
        return .{ .allocator = allocator, .socket_fd = socket_fd, .max_message = max_message };
    }

    pub fn deinit(self: *MessageReader) void {
        if (self.fd) |fd| posix.close(fd);
        self.buffer.deinit(self.allocator);
    }

    /// The next message without its newline. The slice is valid until the
    /// following call.
    pub fn next(self: *MessageReader) ![]const u8 {
        self.buffer.replaceRangeAssumeCapacity(0, self.consumed, &.{});
        self.consumed = 0;

        var scanned: usize = 0;
        while (true) {
            if (std.mem.indexOfScalarPos(u8, self.buffer.items, scanned, '\n')) |end| {
                if (end > self.max_message) return error.MessageTooLong;
                self.consumed = end + 1;
                return self.buffer.items[0..end];
            }
            scanned = self.buffer.items.len;
            if (scanned > self.max_message) return error.MessageTooLong;
            try self.receive();
        }
    }

    fn receive(self: *MessageReader) !void {
        try self.buffer.ensureUnusedCapacity(self.allocator, chunk_size);
        const chunk = self.buffer.unusedCapacitySlice()[0..chunk_size];
        var iov = [_]posix.iovec{.{ .base = chunk.ptr, .len = chunk.len }};

        var control: [cmsgSpace(@sizeOf(posix.fd_t))]u8 align(@alignOf(Cmsghdr)) = undefined;
        @memset(&control, 0);

        var msg: posix.msghdr = .{
            .name = null,
            .namelen = 0,
            .iov = &iov,
            .iovlen = @intCast(iov.len),
            .control = &control,
            .controllen = @intCast(control.len),
            .flags = 0,
        };

        const read_len = while (true) {
            const rc = posix.system.recvmsg(self.socket_fd, &msg, 0);
            switch (posix.errno(rc)) {
                .SUCCESS => break @as(usize, @intCast(rc)),
                .INTR => continue,
                .AGAIN => return error.WouldBlock,
                .CONNRESET => return error.ConnectionResetByPeer,
                .BADF => unreachable,
                .FAULT => unreachable,
                .INVAL => unreachable,
                .NOTSOCK => return error.FileDescriptorNotASocket,
                else => |err| return posix.unexpectedErrno(err),
            }
        };

        if (receivedFd(&control)) |fd| {
            if (self.fd == null) self.fd = fd else posix.close(fd);
        }
        if (read_len == 0) return error.EndOfStream;
        self.buffer.items.len += read_len;
    }
};

fn receivedFd(control: *align(@alignOf(Cmsghdr)) const [cmsgSpace(@sizeOf(posix.fd_t))]u8) ?posix.fd_t {
    const header: *const Cmsghdr = @ptrCast(control);
    if (@as(usize, @intCast(header.cmsg_len)) < cmsgLen(@sizeOf(posix.fd_t)) or
        header.cmsg_level != solSocket() or
        header.cmsg_type != scmRights()) return null;

    const data_offset = cmsgAlign(@sizeOf(Cmsghdr));
    const fd_ptr: *const posix.fd_t = @ptrCast(@alignCast(&control[data_offset]));
    return fd_ptr.*;
}

fn cmsgAlign(len: usize) usize {
    const alignment = @sizeOf(CmsgLen);
    const mask: usize = alignment - 1;
    return (len + mask) & ~mask;
}

fn cmsgLen(comptime len: usize) usize {
    return cmsgAlign(@sizeOf(Cmsghdr)) + len;
}

fn cmsgSpace(comptime len: usize) usize {
    return cmsgAlign(@sizeOf(Cmsghdr)) + cmsgAlign(len);
}

fn solSocket() c_int {
    return switch (builtin.os.tag) {
        .linux => 1,
        .macos, .ios, .tvos, .watchos, .visionos => 0xffff,
        else => @compileError("SCM_RIGHTS is only implemented for Linux and Darwin targets"),
    };
}

fn scmRights() c_int {
    return 0x01;
}

test "SCM_RIGHTS sends and receives a file descriptor" {
    if (!(builtin.os.tag == .linux or builtin.os.tag.isDarwin())) return error.SkipZigTest;

    var sockets: [2]std.c.fd_t = undefined;
    if (std.c.socketpair(std.c.AF.UNIX, std.c.SOCK.STREAM, 0, &sockets) != 0) return error.SkipZigTest;
    defer posix.close(sockets[0]);
    defer posix.close(sockets[1]);

    const file = try std.fs.cwd().openFile("build.zig", .{});
    defer file.close();

    try sendFd(sockets[0], file.handle, "{\"ok\":true}\n");
    var reader: MessageReader = .init(std.testing.allocator, sockets[1], 128);
    defer reader.deinit();

    try std.testing.expectEqualStrings("{\"ok\":true}", try reader.next());

    var byte: [1]u8 = undefined;
    const n = try posix.read(reader.fd.?, &byte);
    try std.testing.expect(n > 0);
}

test "MessageReader reassembles split messages and rejects long ones" {
    if (!(builtin.os.tag == .linux or builtin.os.tag.isDarwin())) return error.SkipZigTest;

    var sockets: [2]std.c.fd_t = undefined;
    if (std.c.socketpair(std.c.AF.UNIX, std.c.SOCK.STREAM, 0, &sockets) != 0) return error.SkipZigTest;
    defer posix.close(sockets[1]);

    const large = try std.testing.allocator.alloc(u8, 400_000);
    defer std.testing.allocator.free(large);
    @memset(large, 'x');
    large[large.len - 1] = '\n';

    const sender = try std.Thread.spawn(.{}, struct {
        fn run(fd: posix.fd_t, payload: []const u8) void {
            defer posix.close(fd);
            _ = posix.write(fd, "first\n") catch return;
            sendFd(fd, fd, payload) catch return;
            _ = posix.write(fd, "second\nunterminated") catch return;
        }
    }.run, .{ sockets[0], large });
    defer sender.join();

    var reader: MessageReader = .init(std.testing.allocator, sockets[1], large.len - 1);
    defer reader.deinit();
    try std.testing.expectEqualStrings("first", try reader.next());
    try std.testing.expectEqualStrings(large[0 .. large.len - 1], try reader.next());
    try std.testing.expect(reader.fd != null);
    try std.testing.expectEqualStrings("second", try reader.next());

    reader.max_message = 4;
    try std.testing.expectError(error.MessageTooLong, reader.next());
}
