//! Fundamentally different approach: no database.
//!
//! `glance.snap` is an immutable, memory-mapped file whose first bytes are the
//! inbox index already in display order. `glance.log` holds hashed batches
//! applied since that snapshot. Reading the first page touches the header, the
//! pending index and the rows shown, whatever the total history size.
//!
//! Durability matches WAL + synchronous=NORMAL: a batch survives a process
//! kill once `apply` returns; fsync happens at compaction, and a torn tail is
//! dropped at a batch boundary.
const std = @import("std");
const row = @import("row.zig");
const Row = row.Row;

const snap_magic = "GLNC0001".*;
const frame_magic: u32 = 0x474c4246;
const compact_floor = 1 << 20;

const Header = extern struct {
    magic: [8]u8,
    epoch: u64,
    scope: u64,
    synced_ms: i64,
    file_len: u64,
    rows: u32,
    pending: u32,
    /// Hash of the pending part of the index.
    index_hash: u64,
    /// Hash of every field above.
    header_hash: u64,
};
/// Entries: pending ones first in inbox order, then the rest.
const Entry = extern struct { created_ms: i64, off: u64, pk_len: u32, json_len: u32, hash: u64 };
const LogHeader = extern struct { magic: [8]u8, epoch: u64 };
const Frame = extern struct { magic: u32, len: u32, synced_ms: i64, hash: u64 };
const Record = extern struct { created_ms: i64, pk_len: u32, json_len: u32, pending: u32, deleted: u32 };

const Live = struct { created_ms: i64, pending: bool, json: ?[]const u8 };
const Item = struct { ms: i64, pending: bool, pk: []const u8, json: []const u8 };

fn itemLess(_: void, a: Item, b: Item) bool {
    if (a.pending != b.pending) return a.pending;
    return row.before(a.ms, a.pk, b.ms, b.pk);
}

pub const Options = struct {
    /// Negative-control switch: false skips every hash comparison.
    verify: bool = true,
};

pub const Store = struct {
    gpa: std.mem.Allocator,
    opts: Options,
    dir: std.fs.Dir,
    scope: u64,
    map: ?[]align(std.heap.page_size_min) const u8 = null,
    head: Header = undefined,
    log: std.fs.File = undefined,
    log_len: u64 = 0,
    synced_ms: i64 = 0,
    /// Batches since the snapshot; strings live in `arena`.
    overlay: std.StringHashMapUnmanaged(Live) = .empty,
    arena: std.heap.ArenaAllocator,

    pub fn open(gpa: std.mem.Allocator, path: []const u8, scope: []const u8, opts: Options) !*Store {
        const s = try gpa.create(Store);
        errdefer gpa.destroy(s);
        s.* = .{
            .gpa = gpa,
            .opts = opts,
            .dir = try std.fs.cwd().openDir(path, .{}),
            .scope = std.hash.Wyhash.hash(7, scope),
            .arena = std.heap.ArenaAllocator.init(gpa),
        };
        errdefer s.dir.close();
        s.log = try s.dir.createFile("glance.log", .{ .read = true, .truncate = false });
        errdefer s.log.close();
        errdefer {
            s.unmap();
            s.overlay.deinit(gpa);
            s.arena.deinit();
        }
        const usable = s.mapSnapshot() catch |e| switch (e) {
            error.FileNotFound, error.Corrupt => false,
            else => return e,
        };
        // A damaged or foreign cache is dropped; the server is the authority.
        if (!usable) try s.wipe() else try s.replay();
        return s;
    }

    pub fn close(s: *Store) void {
        s.unmap();
        s.log.close();
        s.dir.close();
        s.overlay.deinit(s.gpa);
        s.arena.deinit();
        s.gpa.destroy(s);
    }

    pub fn apply(s: *Store, rows: []const Row, now_ms: i64) !void {
        var buf: std.ArrayList(u8) = .empty;
        defer buf.deinit(s.gpa);
        try buf.appendNTimes(s.gpa, 0, @sizeOf(Frame));
        // `find` sees the state before this tick, so the unchanged shortcut
        // only holds for the first change to a key within it.
        var touched: std.StringHashMapUnmanaged(void) = .empty;
        defer touched.deinit(s.gpa);
        for (rows) |r| {
            const again = (try touched.getOrPut(s.gpa, r.pk)).found_existing;
            const old = try s.find(r.pk);
            const f: row.Facts = if (r.json) |j| blk: {
                if (!again and old != null and std.mem.eql(u8, old.?, j)) continue;
                break :blk try row.facts(s.gpa, j);
            } else blk: {
                if (!again and old == null) continue;
                break :blk .{ .created_ms = 0, .pending = false };
            };
            const j = r.json orelse "";
            try buf.appendSlice(s.gpa, std.mem.asBytes(&Record{
                .created_ms = f.created_ms,
                .pk_len = @intCast(r.pk.len),
                .json_len = @intCast(j.len),
                .pending = @intFromBool(f.pending),
                .deleted = @intFromBool(r.json == null),
            }));
            try buf.appendSlice(s.gpa, r.pk);
            try buf.appendSlice(s.gpa, j);
        }
        const payload = buf.items[@sizeOf(Frame)..];
        const frame: Frame = .{
            .magic = frame_magic,
            .len = @intCast(payload.len),
            .synced_ms = now_ms,
            .hash = frameHash(now_ms, payload),
        };
        @memcpy(buf.items[0..@sizeOf(Frame)], std.mem.asBytes(&frame));
        // One write at the last valid offset, so a torn earlier tail is replaced.
        try s.log.pwriteAll(buf.items, s.log_len);
        s.log_len += buf.items.len;
        try s.absorb(payload);
        s.synced_ms = now_ms;
        if (s.log_len > @max(compact_floor, s.head.file_len / 2)) try s.compact();
    }

    pub fn replaceAll(s: *Store, rows: []const Row, now_ms: i64) !void {
        var items: std.ArrayList(Item) = .empty;
        defer items.deinit(s.gpa);
        for (rows) |r| {
            const j = r.json orelse continue;
            const f = try row.facts(s.gpa, j);
            try items.append(s.gpa, .{ .ms = f.created_ms, .pending = f.pending, .pk = r.pk, .json = j });
        }
        try s.publish(items.items, now_ms);
    }

    pub fn page(s: *Store, limit: usize) ![]u8 {
        // Newest pending rows from the log, merged with the mapped index.
        var fresh: std.ArrayList(Item) = .empty;
        defer fresh.deinit(s.gpa);
        var it = s.overlay.iterator();
        while (it.next()) |e| if (e.value_ptr.pending)
            try fresh.append(s.gpa, .{ .ms = e.value_ptr.created_ms, .pending = true, .pk = e.key_ptr.*, .json = e.value_ptr.json.? });
        std.mem.sort(Item, fresh.items, {}, itemLess);

        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(s.gpa);
        try out.append(s.gpa, '[');
        var a: usize = 0;
        var b: usize = 0;
        for (0..limit) |_| {
            var mapped: ?Item = null;
            while (b < s.head.pending) : (b += 1) {
                const m = try s.entry(b);
                if (s.overlay.contains(m.pk)) continue; // superseded by the log
                mapped = m;
                break;
            }
            const logged: ?Item = if (a < fresh.items.len) fresh.items[a] else null;
            const pick = if (logged != null and (mapped == null or itemLess({}, logged.?, mapped.?))) blk: {
                a += 1;
                break :blk logged.?;
            } else if (mapped) |m| blk: {
                b += 1;
                break :blk m;
            } else break;
            if (out.items.len > 1) try out.append(s.gpa, ',');
            try out.appendSlice(s.gpa, pick.json);
        }
        try out.append(s.gpa, ']');
        return out.toOwnedSlice(s.gpa);
    }

    pub fn count(s: *Store) !u64 {
        var items = try s.collect();
        defer items.deinit(s.gpa);
        return items.items.len;
    }

    pub fn syncedMs(s: *Store) !i64 {
        return s.synced_ms;
    }

    pub fn digest(s: *Store) !u64 {
        var items = try s.collect();
        defer items.deinit(s.gpa);
        std.mem.sort(Item, items.items, {}, pkLess);
        var d: row.Digest = .{};
        for (items.items) |i| d.add(i.pk, i.json);
        return d.final();
    }

    /// Publishes an empty snapshot over the old one and empties the log.
    pub fn wipe(s: *Store) !void {
        try s.publish(&.{}, 0);
    }

    // --- internals ---------------------------------------------------------

    fn mapSnapshot(s: *Store) !bool {
        const f = try s.dir.openFile("glance.snap", .{});
        defer f.close();
        const len = (try f.stat()).size;
        if (len < @sizeOf(Header)) return error.Corrupt;
        const m = try std.posix.mmap(null, len, std.posix.PROT.READ, .{ .TYPE = .SHARED }, f.handle, 0);
        s.unmap();
        s.map = m;
        s.head = std.mem.bytesToValue(Header, m[0..@sizeOf(Header)]);
        const h = &s.head;
        if (!std.mem.eql(u8, &h.magic, &snap_magic) or h.file_len != len or h.pending > h.rows or
            @sizeOf(Header) + indexBytes(h.rows) > len) return error.Corrupt;
        if (s.opts.verify) {
            if (h.header_hash != headerHash(h)) return error.Corrupt;
            const idx = m[@sizeOf(Header)..][0 .. @as(usize, h.pending) * @sizeOf(Entry)];
            if (h.index_hash != std.hash.Wyhash.hash(1, idx)) return error.Corrupt;
        }
        s.synced_ms = h.synced_ms;
        return h.scope == s.scope;
    }

    fn unmap(s: *Store) void {
        if (s.map) |m| std.posix.munmap(m);
        s.map = null;
    }

    fn entry(s: *Store, i: usize) !Item {
        const m = s.map.?;
        const e = std.mem.bytesToValue(Entry, m[@sizeOf(Header) + i * @sizeOf(Entry) ..][0..@sizeOf(Entry)]);
        const len = @as(u64, e.pk_len) + e.json_len;
        if (e.off > m.len or len > m.len - e.off) return error.Corrupt;
        const bytes = m[@intCast(e.off)..][0..@intCast(len)];
        if (s.opts.verify and e.hash != std.hash.Wyhash.hash(2, bytes)) return error.Corrupt;
        return .{ .ms = e.created_ms, .pending = i < s.head.pending, .pk = bytes[0..e.pk_len], .json = bytes[e.pk_len..] };
    }

    /// Current JSON for a key: log first, then binary search by key order.
    fn find(s: *Store, pk: []const u8) !?[]const u8 {
        if (s.overlay.get(pk)) |l| return l.json;
        const order = s.map.?[@sizeOf(Header) + @as(usize, s.head.rows) * @sizeOf(Entry) ..];
        var lo: usize = 0;
        var hi: usize = s.head.rows;
        while (lo < hi) {
            const mid = lo + (hi - lo) / 2;
            const i = std.mem.readInt(u32, order[mid * 4 ..][0..4], .little);
            if (i >= s.head.rows) return error.Corrupt;
            const e = try s.entry(i);
            switch (std.mem.order(u8, e.pk, pk)) {
                .eq => return e.json,
                .lt => lo = mid + 1,
                .gt => hi = mid,
            }
        }
        return null;
    }

    fn replay(s: *Store) !void {
        const data = try s.log.readToEndAlloc(s.gpa, 1 << 31);
        defer s.gpa.free(data);
        s.log_len = @sizeOf(LogHeader);
        const ok = data.len >= @sizeOf(LogHeader) and blk: {
            const h = std.mem.bytesToValue(LogHeader, data[0..@sizeOf(LogHeader)]);
            break :blk std.mem.eql(u8, &h.magic, &snap_magic) and h.epoch == s.head.epoch;
        };
        // A log from an older epoch is already inside the snapshot.
        if (!ok) return s.resetLog();
        var at: usize = @sizeOf(LogHeader);
        while (data.len - at >= @sizeOf(Frame)) {
            const f = std.mem.bytesToValue(Frame, data[at..][0..@sizeOf(Frame)]);
            const rest = data[at + @sizeOf(Frame) ..];
            if (f.magic != frame_magic or f.len > rest.len) break;
            const payload = rest[0..f.len];
            if (s.opts.verify and f.hash != frameHash(f.synced_ms, payload)) break;
            try s.absorb(payload);
            s.synced_ms = f.synced_ms;
            at += @sizeOf(Frame) + f.len;
        }
        s.log_len = at;
        // Drop the bad tail now, so nothing after it can be read later.
        if (at != data.len) try s.log.setEndPos(at);
    }

    fn absorb(s: *Store, payload: []const u8) !void {
        const a = s.arena.allocator();
        var p = payload;
        while (p.len >= @sizeOf(Record)) {
            const r = std.mem.bytesToValue(Record, p[0..@sizeOf(Record)]);
            p = p[@sizeOf(Record)..];
            if (@as(u64, r.pk_len) + r.json_len > p.len) return error.Corrupt;
            const pk = p[0..r.pk_len];
            const json = p[r.pk_len..][0..r.json_len];
            p = p[r.pk_len + r.json_len ..];
            const g = try s.overlay.getOrPut(s.gpa, pk);
            if (!g.found_existing) g.key_ptr.* = try a.dupe(u8, pk);
            g.value_ptr.* = .{
                .created_ms = r.created_ms,
                .pending = r.pending != 0,
                .json = if (r.deleted != 0) null else try a.dupe(u8, json),
            };
        }
    }

    fn collect(s: *Store) !std.ArrayList(Item) {
        var items: std.ArrayList(Item) = .empty;
        errdefer items.deinit(s.gpa);
        for (0..s.head.rows) |i| {
            const e = try s.entry(i);
            if (!s.overlay.contains(e.pk)) try items.append(s.gpa, e);
        }
        var it = s.overlay.iterator();
        while (it.next()) |e| if (e.value_ptr.json) |j|
            try items.append(s.gpa, .{ .ms = e.value_ptr.created_ms, .pending = e.value_ptr.pending, .pk = e.key_ptr.*, .json = j });
        return items;
    }

    fn compact(s: *Store) !void {
        var items = try s.collect();
        defer items.deinit(s.gpa);
        try s.publish(items.items, s.synced_ms);
    }

    /// Write a complete snapshot, fsync, rename into place, then reset the log.
    fn publish(s: *Store, items: []Item, now_ms: i64) !void {
        std.mem.sort(Item, items, {}, itemLess);
        const n = items.len;
        const base = @sizeOf(Header) + indexBytes(n);
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(s.gpa);
        try out.resize(s.gpa, base);
        const order = try s.gpa.alloc(u32, n);
        defer s.gpa.free(order);
        var pending: u32 = 0;
        for (items, 0..) |item, i| {
            const off = out.items.len;
            try out.appendSlice(s.gpa, item.pk);
            try out.appendSlice(s.gpa, item.json);
            const e: Entry = .{
                .created_ms = item.ms,
                .off = off,
                .pk_len = @intCast(item.pk.len),
                .json_len = @intCast(item.json.len),
                .hash = std.hash.Wyhash.hash(2, out.items[off..]),
            };
            @memcpy(out.items[@sizeOf(Header) + i * @sizeOf(Entry) ..][0..@sizeOf(Entry)], std.mem.asBytes(&e));
            pending += @intFromBool(item.pending);
            order[i] = @intCast(i);
        }
        std.mem.sort(u32, order, items, struct {
            fn lt(all: []Item, a: u32, b: u32) bool {
                return pkLess({}, all[a], all[b]);
            }
        }.lt);
        for (order, 0..) |v, i| std.mem.writeInt(u32, out.items[@sizeOf(Header) + n * @sizeOf(Entry) + i * 4 ..][0..4], v, .little);
        var h: Header = .{
            .magic = snap_magic,
            .epoch = std.crypto.random.int(u64),
            .scope = s.scope,
            .synced_ms = now_ms,
            .file_len = out.items.len,
            .rows = @intCast(n),
            .pending = pending,
            .index_hash = std.hash.Wyhash.hash(1, out.items[@sizeOf(Header)..][0 .. @as(usize, pending) * @sizeOf(Entry)]),
            .header_hash = 0,
        };
        h.header_hash = headerHash(&h);
        @memcpy(out.items[0..@sizeOf(Header)], std.mem.asBytes(&h));
        {
            const f = try s.dir.createFile("glance.tmp", .{});
            defer f.close();
            try f.writeAll(out.items);
            try f.sync();
        }
        try s.dir.rename("glance.tmp", "glance.snap");
        _ = try s.mapSnapshot();
        s.overlay.clearRetainingCapacity();
        _ = s.arena.reset(.free_all);
        try s.resetLog();
    }

    fn resetLog(s: *Store) !void {
        try s.log.setEndPos(0);
        try s.log.pwriteAll(std.mem.asBytes(&LogHeader{ .magic = snap_magic, .epoch = s.head.epoch }), 0);
        s.log_len = @sizeOf(LogHeader);
    }
};

fn pkLess(_: void, a: Item, b: Item) bool {
    return std.mem.lessThan(u8, a.pk, b.pk);
}
fn indexBytes(rows: usize) usize {
    return rows * (@sizeOf(Entry) + 4);
}
fn headerHash(h: *const Header) u64 {
    return std.hash.Wyhash.hash(3, std.mem.asBytes(h)[0..@offsetOf(Header, "header_hash")]);
}
fn frameHash(synced_ms: i64, payload: []const u8) u64 {
    return std.hash.Wyhash.hash(@bitCast(synced_ms), payload);
}
