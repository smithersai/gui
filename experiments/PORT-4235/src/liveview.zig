//! Candidate: the core owns the list. It keeps every row ordered in memory by
//! two order-statistic treaps (all rows, and rows of one status), so any
//! window at any scroll position and every count is available per frame.
const std = @import("std");
const abi = @import("abi.zig");
const row = @import("row.zig");
const c = abi.c;

const nil: u32 = std.math.maxInt(u32);
const Link = struct { left: u32 = nil, right: u32 = nil, size: u32 = 1 };
const Entry = struct {
    pk: []u8,
    title: []u8,
    updated_ms: i64,
    status: u8,
    prio: u32,
    links: [2]Link = .{ .{}, .{} }, // [0] all rows, [1] same status
};

/// Rows applied per lock hold. Bounds how long a frame can wait on ingest.
const chunk_rows = 128;

pub const Core = struct {
    gpa: std.mem.Allocator,
    mutex: std.Thread.Mutex = .{},
    /// Frames announce themselves so ingest yields the (unfair) mutex to them.
    frame_waiting: std.atomic.Value(u32) = .init(0),
    wake: c.lv_wake_fn,
    userdata: ?*anyopaque,

    entries: std.ArrayList(Entry) = .empty,
    free: std.ArrayList(u32) = .empty,
    by_pk: std.StringHashMapUnmanaged(u32) = .empty,
    root_all: u32 = nil,
    root_status: [abi.status_count]u32 = @splat(nil),
    rng: std.Random.SplitMix64 = .init(0x4235),
    revision: u64 = 1,
    armed: bool = true,
    /// Test-only fault: never re-arm the wake, so updates get stranded.
    fault_no_rearm: bool = false,

    pub fn create(gpa: std.mem.Allocator, wake: c.lv_wake_fn, ud: ?*anyopaque) !*Core {
        const self = try gpa.create(Core);
        self.* = .{ .gpa = gpa, .wake = wake, .userdata = ud };
        return self;
    }

    pub fn destroy(self: *Core) void {
        var it = self.by_pk.valueIterator();
        while (it.next()) |i| {
            self.gpa.free(self.entries.items[i.*].pk);
            self.gpa.free(self.entries.items[i.*].title);
        }
        self.entries.deinit(self.gpa);
        self.free.deinit(self.gpa);
        self.by_pk.deinit(self.gpa);
        self.gpa.destroy(self);
    }

    pub fn apply(self: *Core, deltas: []const abi.Delta) usize {
        var arena_state = std.heap.ArenaAllocator.init(self.gpa);
        defer arena_state.deinit();
        var rejected: usize = 0;
        var at: usize = 0;
        while (at < deltas.len) {
            const part = deltas[at..@min(deltas.len, at + chunk_rows)];
            at += part.len;
            _ = arena_state.reset(.retain_capacity);
            // JSON decoding is the expensive half; do it with no lock held.
            var decoded: [chunk_rows]?row.Run = undefined;
            for (part, 0..) |d, i| {
                decoded[i] = if (abi.jsonOf(d)) |j| row.decode(arena_state.allocator(), j) catch null else null;
            }
            while (self.frame_waiting.load(.acquire) != 0) std.Thread.yield() catch {};
            self.mutex.lock();
            var changed = false;
            for (part, 0..) |d, i| {
                if (d.json == null) {
                    changed = self.remove(abi.pkOf(d)) or changed;
                } else if (decoded[i]) |r| {
                    if (self.put(abi.pkOf(d), r)) |did| {
                        changed = did or changed;
                    } else |_| rejected += 1;
                } else rejected += 1;
            }
            var fire = false;
            if (changed) {
                self.revision += 1;
                fire = self.armed;
                self.armed = false;
            }
            self.mutex.unlock();
            if (fire) if (self.wake) |w| w(self.userdata);
        }
        return rejected;
    }

    pub fn frame(self: *Core, q: abi.Query, out: *abi.Frame, rows: []abi.Row, text: []u8) c_int {
        if (q.status < c.LV_ALL or q.status >= abi.status_count) return c.LV_INVALID;
        _ = self.frame_waiting.fetchAdd(1, .acq_rel);
        self.mutex.lock();
        _ = self.frame_waiting.fetchSub(1, .acq_rel);
        defer self.mutex.unlock();

        out.revision = self.revision;
        out.row_count = 0;
        out.text_len = 0;
        if (q.since_revision == self.revision) {
            self.rearm();
            return c.LV_UNCHANGED;
        }
        for (self.root_status, 0..) |root, s| out.counts[s] = self.size(1, root);
        const which: u1 = if (q.status == c.LV_ALL) 0 else 1;
        const root = if (which == 0) self.root_all else self.root_status[@intCast(q.status)];
        out.total = self.size(which, root);
        if (q.count > rows.len) return c.LV_TOO_SMALL;

        // Descend to rank `first`, remembering ancestors still to be visited.
        var stack: [128]u32 = undefined;
        var depth: usize = 0;
        var skip = q.first;
        var node = root;
        while (node != nil) {
            const l = self.link(which, node).*;
            const left = self.size(which, l.left);
            if (skip < left) {
                stack[depth] = node;
                depth += 1;
                node = l.left;
            } else if (skip == left) {
                stack[depth] = node;
                depth += 1;
                break;
            } else {
                skip -= left + 1;
                node = l.right;
            }
        }
        var need: usize = 0;
        while (out.row_count < q.count and depth > 0) {
            depth -= 1;
            const i = stack[depth];
            const e = &self.entries.items[i];
            const end = need + e.pk.len + e.title.len;
            if (end <= text.len) {
                @memcpy(text[need..][0..e.pk.len], e.pk);
                @memcpy(text[need + e.pk.len ..][0..e.title.len], e.title);
                rows[out.row_count] = .{
                    .id_off = @intCast(need),
                    .id_len = @intCast(e.pk.len),
                    .title_off = @intCast(need + e.pk.len),
                    .title_len = @intCast(e.title.len),
                    .updated_ms = e.updated_ms,
                    .status = e.status,
                    .reserved = 0,
                };
            }
            need = end;
            out.row_count += 1;
            node = e.links[which].right;
            while (node != nil) : (node = self.link(which, node).left) {
                stack[depth] = node;
                depth += 1;
            }
        }
        out.text_len = need;
        // The wake stays disarmed: this frame was not delivered, retry it.
        if (need > text.len) return c.LV_TOO_SMALL;
        self.rearm();
        return c.LV_OK;
    }

    fn rearm(self: *Core) void {
        if (!self.fault_no_rearm) self.armed = true;
    }

    // --- rows (mutex held) -------------------------------------------------

    fn put(self: *Core, pk: []const u8, r: row.Run) !bool {
        if (self.by_pk.get(pk)) |i| {
            const e = &self.entries.items[i];
            const same_title = std.mem.eql(u8, e.title, r.title);
            if (same_title and e.updated_ms == r.updated_ms and e.status == r.status) return false;
            const title = if (same_title) e.title else try self.gpa.dupe(u8, r.title);
            if (e.updated_ms != r.updated_ms or e.status != r.status) {
                self.unindex(i);
                e.updated_ms = r.updated_ms;
                e.status = r.status;
                self.index(i);
            }
            if (!same_title) {
                self.gpa.free(e.title);
                e.title = title;
            }
            return true;
        }
        const own_pk = try self.gpa.dupe(u8, pk);
        errdefer self.gpa.free(own_pk);
        const title = try self.gpa.dupe(u8, r.title);
        errdefer self.gpa.free(title);
        try self.by_pk.ensureUnusedCapacity(self.gpa, 1);
        // Reserve the free-list slot now so removal can never fail.
        try self.free.ensureTotalCapacity(self.gpa, self.entries.items.len + 1);
        const i: u32 = self.free.pop() orelse blk: {
            _ = try self.entries.addOne(self.gpa);
            break :blk @intCast(self.entries.items.len - 1);
        };
        self.entries.items[i] = .{
            .pk = own_pk,
            .title = title,
            .updated_ms = r.updated_ms,
            .status = r.status,
            .prio = @truncate(self.rng.next()),
        };
        self.by_pk.putAssumeCapacity(own_pk, i);
        self.index(i);
        return true;
    }

    fn remove(self: *Core, pk: []const u8) bool {
        const kv = self.by_pk.fetchRemove(pk) orelse return false;
        self.unindex(kv.value);
        const e = &self.entries.items[kv.value];
        self.gpa.free(e.pk);
        self.gpa.free(e.title);
        self.free.appendAssumeCapacity(kv.value);
        return true;
    }

    fn index(self: *Core, i: u32) void {
        self.root_all = self.insert(0, self.root_all, i);
        const s = &self.root_status[self.entries.items[i].status];
        s.* = self.insert(1, s.*, i);
    }
    fn unindex(self: *Core, i: u32) void {
        self.root_all = self.erase(0, self.root_all, i);
        const s = &self.root_status[self.entries.items[i].status];
        s.* = self.erase(1, s.*, i);
    }

    // --- treap -------------------------------------------------------------

    fn link(self: *Core, which: u1, i: u32) *Link {
        return &self.entries.items[i].links[which];
    }
    fn size(self: *Core, which: u1, i: u32) u32 {
        return if (i == nil) 0 else self.link(which, i).size;
    }
    fn resize(self: *Core, which: u1, i: u32) void {
        const l = self.link(which, i);
        l.size = 1 + self.size(which, l.left) + self.size(which, l.right);
    }
    /// Newest first; ties broken by primary key so order never flickers.
    fn before(self: *Core, a: u32, b: u32) bool {
        const x = &self.entries.items[a];
        const y = &self.entries.items[b];
        if (x.updated_ms != y.updated_ms) return x.updated_ms > y.updated_ms;
        return std.mem.lessThan(u8, x.pk, y.pk);
    }
    fn insert(self: *Core, which: u1, t: u32, i: u32) u32 {
        if (t == nil) {
            self.link(which, i).* = .{};
            return i;
        }
        if (self.entries.items[i].prio > self.entries.items[t].prio) {
            const parts = self.split(which, t, i);
            self.link(which, i).* = .{ .left = parts[0], .right = parts[1] };
            self.resize(which, i);
            return i;
        }
        const l = self.link(which, t);
        if (self.before(i, t)) l.left = self.insert(which, l.left, i) else l.right = self.insert(which, l.right, i);
        self.resize(which, t);
        return t;
    }
    fn split(self: *Core, which: u1, t: u32, key: u32) [2]u32 {
        if (t == nil) return .{ nil, nil };
        const l = self.link(which, t);
        if (self.before(t, key)) {
            const p = self.split(which, l.right, key);
            l.right = p[0];
            self.resize(which, t);
            return .{ t, p[1] };
        }
        const p = self.split(which, l.left, key);
        l.left = p[1];
        self.resize(which, t);
        return .{ p[0], t };
    }
    fn erase(self: *Core, which: u1, t: u32, i: u32) u32 {
        const l = self.link(which, t);
        if (t == i) return self.merge(which, l.left, l.right);
        if (self.before(i, t)) l.left = self.erase(which, l.left, i) else l.right = self.erase(which, l.right, i);
        self.resize(which, t);
        return t;
    }
    fn merge(self: *Core, which: u1, a: u32, b: u32) u32 {
        if (a == nil) return b;
        if (b == nil) return a;
        if (self.entries.items[a].prio > self.entries.items[b].prio) {
            const l = self.link(which, a);
            l.right = self.merge(which, l.right, b);
            self.resize(which, a);
            return a;
        }
        const l = self.link(which, b);
        l.left = self.merge(which, a, l.left);
        self.resize(which, b);
        return b;
    }
};

// --- C ABI -----------------------------------------------------------------

export fn lv_open(wake: c.lv_wake_fn, ud: ?*anyopaque) ?*Core {
    return Core.create(std.heap.c_allocator, wake, ud) catch null;
}
export fn lv_close(core: ?*Core) void {
    if (core) |x| x.destroy();
}
export fn lv_apply(core: ?*Core, deltas: ?[*]const abi.Delta, n: usize) usize {
    if (n == 0) return 0;
    const x = core orelse return n;
    return x.apply((deltas orelse return n)[0..n]);
}
export fn lv_frame(core: ?*Core, q: ?*const abi.Query, out: ?*abi.Frame, rows: ?[*]abi.Row, row_cap: usize, text: ?[*]u8, text_cap: usize) c_int {
    const x = core orelse return c.LV_INVALID;
    const r: []abi.Row = if (rows) |p| p[0..row_cap] else &.{};
    const t: []u8 = if (text) |p| p[0..text_cap] else &.{};
    return x.frame((q orelse return c.LV_INVALID).*, out orelse return c.LV_INVALID, r, t);
}
