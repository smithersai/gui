//! PoC Zig ↔ Swift observable counter.
//!
//! Threading model (MUST match README + header):
//!   - One background thread per session runs `loop()`.
//!   - Producers call `ffi_tick` from any thread; it increments a counter and
//!     pushes the new value onto an in-memory FIFO queue under `queue_mutex`,
//!     then signals `queue_cond`.
//!   - The loop thread drains the queue under the mutex, releases the mutex,
//!     then invokes every live subscriber for each drained value in order.
//!   - Subscribers live in an `ArrayList(Subscriber)` protected by `sub_mutex`.
//!     For each delivery the loop copies the next live subscriber under the
//!     mutex, then releases it, so callbacks never run with `sub_mutex` held
//!     and the loop never allocates.
//!   - Unsubscribe removes the handle from the live set. Other threads wait
//!     for its callback to finish, but the callback cannot wait on itself.
//!   - Close signals stop. The loop delivers queued events before exiting,
//!     then close joins the thread and frees state.

const std = @import("std");
const builtin = @import("builtin");
const Thread = std.Thread;

pub const Callback = *const fn (counter: u64, user_data: ?*anyopaque) callconv(.c) void;

const Subscriber = struct {
    id: u64,
    cb: Callback,
    user_data: ?*anyopaque,
};

pub const Session = struct {
    allocator: std.mem.Allocator,
    counter: u64 = 0,

    queue: std.ArrayList(u64) = .empty,
    queue_mutex: Thread.Mutex = .{},
    queue_cond: Thread.Condition = .{},

    subs: std.ArrayList(Subscriber) = .empty,
    sub_mutex: Thread.Mutex = .{},
    loop_id: ?Thread.Id = null,
    inflight_id: u64 = 0,
    inflight_cond: Thread.Condition = .{},
    next_sub_id: u64 = 1,

    stop: bool = false,
    thread: Thread = undefined,

    pub fn create(allocator: std.mem.Allocator) !*Session {
        const s = try allocator.create(Session);
        errdefer allocator.destroy(s);
        s.* = .{ .allocator = allocator };
        s.thread = try Thread.spawn(.{}, loop, .{s});
        return s;
    }

    pub fn destroy(self: *Session) void {
        self.queue_mutex.lock();
        self.stop = true;
        self.queue_cond.broadcast();
        self.queue_mutex.unlock();
        self.thread.join();

        self.queue.deinit(self.allocator);
        self.subs.deinit(self.allocator);
        const allocator = self.allocator;
        allocator.destroy(self);
    }

    pub fn tick(self: *Session) u64 {
        self.queue_mutex.lock();
        defer self.queue_mutex.unlock();
        self.counter += 1;
        const value = self.counter;
        self.queue.append(self.allocator, value) catch {
            // Out-of-memory: the "no drops" contract holds only when allocation
            // succeeds. We propagate the counter value back so callers see the
            // advance even if the event was lost. (PoC-level handling.)
            return value;
        };
        self.queue_cond.signal();
        return value;
    }

    pub fn subscribe(self: *Session, cb: Callback, user_data: ?*anyopaque) !u64 {
        self.sub_mutex.lock();
        defer self.sub_mutex.unlock();
        const id = self.next_sub_id;
        self.next_sub_id += 1;
        try self.subs.append(self.allocator, .{
            .id = id,
            .cb = cb,
            .user_data = user_data,
        });
        return id;
    }

    pub fn unsubscribe(self: *Session, handle: u64) void {
        if (handle == 0) return;
        self.sub_mutex.lock();
        defer self.sub_mutex.unlock();
        // Remove before waiting so a queued tick cannot start another delivery.
        for (self.subs.items, 0..) |sub, i| {
            if (sub.id == handle) {
                _ = self.subs.orderedRemove(i);
                break;
            }
        }
        if (self.loop_id == Thread.getCurrentId()) return;
        while (self.inflight_id == handle) {
            self.inflight_cond.wait(&self.sub_mutex);
        }
    }

    /// Mark the next live subscriber with `after < id < limit` as in flight and
    /// return it. `subs` stays sorted by id: ids only increase and removal
    /// keeps order.
    fn beginDispatch(self: *Session, after: u64, limit: u64) ?Subscriber {
        self.sub_mutex.lock();
        defer self.sub_mutex.unlock();
        for (self.subs.items) |sub| {
            if (sub.id >= limit) break;
            if (sub.id > after) {
                self.inflight_id = sub.id;
                return sub;
            }
        }
        return null;
    }

    fn loop(self: *Session) void {
        self.sub_mutex.lock();
        self.loop_id = Thread.getCurrentId();
        self.sub_mutex.unlock();

        while (true) {
            self.queue_mutex.lock();
            while (!self.stop and self.queue.items.len == 0) {
                self.queue_cond.wait(&self.queue_mutex);
            }
            // Drain the final batch on the same thread, with the same live
            // handle checks as every other batch.
            const finishing = self.stop;
            if (finishing and self.queue.items.len == 0) {
                self.queue_mutex.unlock();
                return;
            }
            // Take the whole queue without allocating, then release the mutex
            // before dispatching. An accepted tick cannot be lost here.
            var drained = self.queue;
            self.queue = .empty;
            self.queue_mutex.unlock();
            defer drained.deinit(self.allocator);

            // Subscribers added after this point start with the next batch.
            self.sub_mutex.lock();
            const id_limit = self.next_sub_id;
            self.sub_mutex.unlock();

            for (drained.items) |value| {
                var last_id: u64 = 0;
                while (self.beginDispatch(last_id, id_limit)) |sub| {
                    sub.cb(value, sub.user_data);

                    self.sub_mutex.lock();
                    self.inflight_id = 0;
                    self.inflight_cond.broadcast();
                    self.sub_mutex.unlock();
                    last_id = sub.id;
                }
            }
            if (finishing) return;
        }
    }
};

// ---- C ABI ----------------------------------------------------------------

fn sessionAllocator() std.mem.Allocator {
    return std.heap.c_allocator;
}

export fn ffi_new_session() callconv(.c) ?*Session {
    const s = Session.create(sessionAllocator()) catch return null;
    return s;
}

export fn ffi_close_session(s: ?*Session) callconv(.c) void {
    if (s) |ss| ss.destroy();
}

export fn ffi_tick(s: ?*Session) callconv(.c) u64 {
    const ss = s orelse return 0;
    return ss.tick();
}

export fn ffi_subscribe(s: ?*Session, cb: ?Callback, user_data: ?*anyopaque) callconv(.c) u64 {
    const ss = s orelse return 0;
    const real_cb = cb orelse return 0;
    return ss.subscribe(real_cb, user_data) catch 0;
}

export fn ffi_unsubscribe(s: ?*Session, handle: u64) callconv(.c) void {
    const ss = s orelse return;
    if (handle == 0) return;
    ss.unsubscribe(handle);
}

// ---- Tests (run via `zig build test` inside poc/zig-swift-ffi/) -----------

const testing = std.testing;

fn testCb(counter: u64, user_data: ?*anyopaque) callconv(.c) void {
    const ctx: *TestCtx = @ptrCast(@alignCast(user_data.?));
    ctx.mu.lock();
    defer ctx.mu.unlock();
    ctx.values.append(ctx.allocator, counter) catch unreachable;
    ctx.cond.signal();
}

const TestCtx = struct {
    allocator: std.mem.Allocator,
    values: std.ArrayList(u64) = .empty,
    mu: Thread.Mutex = .{},
    cond: Thread.Condition = .{},
};

test "tick order and completeness — 1000 rapid ticks" {
    const alloc = testing.allocator;
    const s = try Session.create(alloc);
    defer s.destroy();

    var ctx = TestCtx{ .allocator = alloc };
    defer ctx.values.deinit(alloc);

    const h = try s.subscribe(&testCb, &ctx);
    _ = h;

    const N: u64 = 1000;
    var i: u64 = 0;
    while (i < N) : (i += 1) {
        _ = s.tick();
    }

    // Wait for all callbacks (bounded).
    const deadline = std.time.nanoTimestamp() + 5 * std.time.ns_per_s;
    ctx.mu.lock();
    while (ctx.values.items.len < N) {
        if (std.time.nanoTimestamp() > deadline) break;
        ctx.cond.timedWait(&ctx.mu, 100 * std.time.ns_per_ms) catch {};
    }
    const got = try alloc.dupe(u64, ctx.values.items);
    ctx.mu.unlock();
    defer alloc.free(got);

    try testing.expectEqual(@as(usize, N), got.len);
    for (got, 0..) |v, idx| {
        try testing.expectEqual(@as(u64, @intCast(idx + 1)), v);
    }
}

test "close with live subscribers does not crash" {
    const alloc = testing.allocator;
    const s = try Session.create(alloc);
    var ctx = TestCtx{ .allocator = alloc };
    defer ctx.values.deinit(alloc);
    _ = try s.subscribe(&testCb, &ctx);
    _ = s.tick();
    s.destroy();
}

test "unsubscribe stops callbacks" {
    const alloc = testing.allocator;
    const s = try Session.create(alloc);
    defer s.destroy();

    var ctx = TestCtx{ .allocator = alloc };
    defer ctx.values.deinit(alloc);

    const h = try s.subscribe(&testCb, &ctx);
    _ = s.tick();
    // Wait for the first tick so the test cannot pass without any delivery.
    {
        const deadline = std.time.nanoTimestamp() + 3 * std.time.ns_per_s;
        ctx.mu.lock();
        defer ctx.mu.unlock();
        while (ctx.values.items.len == 0) {
            if (std.time.nanoTimestamp() > deadline) return error.Timeout;
            ctx.cond.timedWait(&ctx.mu, 100 * std.time.ns_per_ms) catch {};
        }
    }

    s.unsubscribe(h);

    // Further ticks should not reach ctx.
    const before = blk: {
        ctx.mu.lock();
        defer ctx.mu.unlock();
        break :blk ctx.values.items.len;
    };
    try testing.expectEqual(@as(usize, 1), before);
    _ = s.tick();
    _ = s.tick();
    std.Thread.sleep(50 * std.time.ns_per_ms);
    const after = blk: {
        ctx.mu.lock();
        defer ctx.mu.unlock();
        break :blk ctx.values.items.len;
    };
    try testing.expectEqual(before, after);
}

test "unsubscribe keeps the remaining subscribers in insertion order" {
    const Tagged = struct {
        log: *TestCtx,
        id: u64,

        fn receive(_: u64, data: ?*anyopaque) callconv(.c) void {
            const ctx: *@This() = @ptrCast(@alignCast(data.?));
            testCb(ctx.id, ctx.log);
        }
    };
    const alloc = testing.allocator;
    var log = TestCtx{ .allocator = alloc };
    defer log.values.deinit(alloc);
    var a = Tagged{ .log = &log, .id = 1 };
    var b = Tagged{ .log = &log, .id = 2 };
    var c = Tagged{ .log = &log, .id = 3 };

    const s = try Session.create(alloc);
    const first = try s.subscribe(&Tagged.receive, &a);
    _ = try s.subscribe(&Tagged.receive, &b);
    _ = try s.subscribe(&Tagged.receive, &c);
    s.unsubscribe(first);
    _ = s.tick();
    s.destroy();

    try testing.expectEqualSlices(u64, &.{ 2, 3 }, log.values.items);
}

test "an accepted tick is delivered when the loop cannot allocate" {
    var failing = testing.FailingAllocator.init(testing.allocator, .{});
    const s = try Session.create(failing.allocator());
    var ctx = TestCtx{ .allocator = testing.allocator };
    defer ctx.values.deinit(testing.allocator);
    _ = try s.subscribe(&testCb, &ctx);

    // Queue a tick and start failing allocations before the loop can drain it.
    {
        s.queue_mutex.lock();
        defer s.queue_mutex.unlock();
        s.counter += 1;
        try s.queue.append(s.allocator, s.counter);
        failing.fail_index = failing.alloc_index;
        s.queue_cond.signal();
    }
    s.destroy();

    try testing.expectEqualSlices(u64, &.{1}, ctx.values.items);
}

test "a callback can unsubscribe itself while a peer receives all queued ticks" {
    const SelfRemoving = struct {
        session: *Session,
        handle: u64 = 0,
        calls: usize = 0,
        done: Thread.ResetEvent = .{},

        fn receive(_: u64, data: ?*anyopaque) callconv(.c) void {
            const ctx: *@This() = @ptrCast(@alignCast(data.?));
            ctx.calls += 1;
            ffi_unsubscribe(ctx.session, ctx.handle);
            ctx.done.set();
        }
    };
    const alloc = testing.allocator;
    var peer = TestCtx{ .allocator = alloc };
    defer peer.values.deinit(alloc);
    const s = try Session.create(alloc);
    var ctx = SelfRemoving{ .session = s };
    ctx.handle = try s.subscribe(&SelfRemoving.receive, &ctx);
    _ = try s.subscribe(&testCb, &peer);

    _ = s.tick();
    // Joining a deadlocked callback would hang the test process.
    ctx.done.timedWait(3 * std.time.ns_per_s) catch @panic("self-unsubscribe blocked");
    _ = s.tick();
    _ = s.tick();
    s.destroy();

    try testing.expectEqual(@as(usize, 1), ctx.calls);
    try testing.expectEqualSlices(u64, &.{ 1, 2, 3 }, peer.values.items);
}

test "a different thread must wait for the active callback to return" {
    const Blocking = struct {
        started: Thread.ResetEvent = .{},
        release: Thread.ResetEvent = .{},
        unsubscribed: Thread.ResetEvent = .{},

        fn receive(_: u64, data: ?*anyopaque) callconv(.c) void {
            const ctx: *@This() = @ptrCast(@alignCast(data.?));
            ctx.started.set();
            ctx.release.timedWait(5 * std.time.ns_per_s) catch @panic("callback was not released");
        }

        fn remove(ctx: *@This(), s: *Session, h: u64) void {
            s.unsubscribe(h);
            ctx.unsubscribed.set();
        }
    };
    var ctx: Blocking = .{};
    const s = try Session.create(testing.allocator);
    defer s.destroy();
    const h = try s.subscribe(&Blocking.receive, &ctx);
    _ = s.tick();
    try ctx.started.timedWait(3 * std.time.ns_per_s);
    const worker = try Thread.spawn(.{}, Blocking.remove, .{ &ctx, s, h });
    defer worker.join();
    defer ctx.release.set();

    // Wait until the remover has taken the handle out of the live set.
    const deadline = std.time.nanoTimestamp() + 3 * std.time.ns_per_s;
    while (true) {
        s.sub_mutex.lock();
        const removed = s.subs.items.len == 0;
        s.sub_mutex.unlock();
        if (removed) break;
        if (std.time.nanoTimestamp() > deadline) return error.Timeout;
        Thread.sleep(std.time.ns_per_ms);
    }
    // Allow time for an unsubscribe that wrongly skips the wait to finish.
    try testing.expectError(error.Timeout, ctx.unsubscribed.timedWait(100 * std.time.ns_per_ms));
    ctx.release.set();
    try ctx.unsubscribed.timedWait(3 * std.time.ns_per_s);
}
