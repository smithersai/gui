//! Temporal index over one run's frames.
//!
//! Every element keeps one identity for as long as it is mounted, and every
//! property keeps a list of (from-frame, value) versions. A question about the
//! whole run is then a scan over *changes*, not over frames x tree size, and
//! any frame can be rebuilt by asking which versions were current.
const std = @import("std");
const tree = @import("tree.zig");
const c = @cImport(@cInclude("sqlite3.h"));
const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const Known = tree.Known;
const NONE = tree.NONE;

pub const Range = struct { from: u32, to: u32 }; // half-open, in frame positions
pub const Term = struct { key: []const u8, val: []const u8, contains: bool };
pub const Hit = struct { key: []const u8, ranges: []Range };

const Ver = struct { from: u32, val: u32 };
const Series = struct { node: u32, key: u32, next: u32, vers: std.ArrayList(Ver) = .empty };
const Item = struct {
    is_text: bool,
    tag: u32,
    parent: u32,
    born: u32,
    died: u32 = NONE,
    // Every child ever mounted, in document order; dead ones are skipped.
    first_child: u32 = NONE,
    next_sibling: u32 = NONE,
    first_series: u32 = NONE,
    live: std.ArrayList(u32) = .empty,
};
const Span = struct { from: i64, state: u32, iteration: i64 };
const Frame = struct { no: i64, ts: i64 };

pub const Db = struct {
    h: *c.sqlite3,

    pub fn open(path: [:0]const u8) !Db {
        var h: ?*c.sqlite3 = null;
        if (c.sqlite3_open_v2(path.ptr, &h, c.SQLITE_OPEN_READONLY, null) != c.SQLITE_OK) {
            _ = c.sqlite3_close(h);
            return error.DbOpenFailed;
        }
        _ = c.sqlite3_busy_timeout(h, 5000);
        return .{ .h = h.? };
    }
    pub fn close(self: Db) void {
        _ = c.sqlite3_close(self.h);
    }
    pub fn exec(self: Db, sql: [:0]const u8) !void {
        if (c.sqlite3_exec(self.h, sql.ptr, null, null, null) != c.SQLITE_OK) return error.SqlFailed;
    }
    pub fn prepare(self: Db, sql: [:0]const u8, run: []const u8, ints: []const i64) !Stmt {
        var s: ?*c.sqlite3_stmt = null;
        if (c.sqlite3_prepare_v2(self.h, sql.ptr, -1, &s, null) != c.SQLITE_OK) return error.SqlFailed;
        const st = Stmt{ .s = s.? };
        // The caller keeps `run` alive for the life of the statement.
        _ = c.sqlite3_bind_text(st.s, 1, run.ptr, @intCast(run.len), null);
        for (ints, 2..) |v, i| _ = c.sqlite3_bind_int64(st.s, @intCast(i), v);
        return st;
    }
};
pub const Stmt = struct {
    s: *c.sqlite3_stmt,
    pub fn deinit(self: Stmt) void {
        _ = c.sqlite3_finalize(self.s);
    }
    pub fn step(self: Stmt) !bool {
        return switch (c.sqlite3_step(self.s)) {
            c.SQLITE_ROW => true,
            c.SQLITE_DONE => false,
            else => error.SqlFailed,
        };
    }
    pub fn int(self: Stmt, col: c_int) i64 {
        return c.sqlite3_column_int64(self.s, col);
    }
    pub fn isNull(self: Stmt, col: c_int) bool {
        return c.sqlite3_column_type(self.s, col) == c.SQLITE_NULL;
    }
    /// Valid until the next step.
    pub fn text(self: Stmt, col: c_int) []const u8 {
        const p = c.sqlite3_column_text(self.s, col) orelse return "";
        return p[0..@intCast(c.sqlite3_column_bytes(self.s, col))];
    }
};

pub const History = struct {
    gpa: Allocator,
    db: Db,
    run: []const u8,
    arena: std.heap.ArenaAllocator, // everything that lives as long as the index
    states_arena: std.heap.ArenaAllocator,
    pool: tree.Pool = .{},
    items: std.ArrayList(Item) = .empty,
    series: std.ArrayList(Series) = .empty,
    by_key: std.AutoHashMapUnmanaged(u32, std.ArrayList(u32)) = .empty,
    frames: std.ArrayList(Frame) = .empty,
    /// Frames whose stored delta chain is unreadable. Never presented as fact.
    lost: std.ArrayList(Range) = .empty,
    spans: std.AutoHashMapUnmanaged(u32, []Span) = .empty,
    order: []u32 = &.{}, // frame positions by timestamp, only if the clock went backwards
    monotone: bool = true,
    live: tree.Tree,
    broken: bool = true,
    last_hash: []const u8 = "",

    pub fn init(gpa: Allocator, db: Db, run: []const u8) !History {
        var self = History{
            .gpa = gpa,
            .db = db,
            .run = run,
            .arena = .init(gpa),
            .states_arena = .init(gpa),
            .live = try .init(gpa),
        };
        errdefer self.deinit();
        const a = self.arena.allocator();
        for (Known.all) |s| _ = try self.pool.intern(a, s);
        try self.items.append(a, .{ .is_text = false, .tag = NONE, .parent = NONE, .born = 0 });
        self.live.top.id = 0;
        return self;
    }
    pub fn deinit(self: *History) void {
        self.live.deinit();
        self.states_arena.deinit();
        self.arena.deinit();
    }

    /// Ingest frames the index has not seen, up to `limit` new ones. A rewind
    /// rewrites history, so the last ingested row is re-checked first.
    pub fn catchUp(self: *History, limit: usize) !usize {
        // One read transaction, so frames and attempts describe the same moment.
        try self.db.exec("BEGIN");
        defer self.db.exec("COMMIT") catch {};
        if (self.frames.items.len > 0 and !try self.sameTip()) {
            const fresh = try History.init(self.gpa, self.db, self.run);
            self.deinit();
            self.* = fresh;
        }
        const after: i64 = if (self.frames.getLastOrNull()) |f| f.no else -1;
        const st = try self.db.prepare("SELECT frame_no, created_at_ms, encoding, xml_json FROM _smithers_frames WHERE run_id=?1 AND frame_no>?2 ORDER BY frame_no LIMIT ?3", self.run, &.{ after, @intCast(limit) });
        defer st.deinit();
        var scratch = std.heap.ArenaAllocator.init(self.gpa);
        defer scratch.deinit();
        var n: usize = 0;
        while (try st.step()) : (n += 1) {
            _ = scratch.reset(.retain_capacity);
            try self.ingest(scratch.allocator(), .{ .no = st.int(0), .ts = st.int(1) }, st.text(2), st.text(3));
        }
        if (n > 0) {
            const tip = try self.db.prepare("SELECT xml_hash FROM _smithers_frames WHERE run_id=?1 AND frame_no=?2", self.run, &.{self.frames.getLast().no});
            defer tip.deinit();
            if (try tip.step()) self.last_hash = try self.arena.allocator().dupe(u8, tip.text(0));
        }
        try self.loadStates();
        return n;
    }

    fn sameTip(self: *History) !bool {
        const tip = self.frames.getLast();
        const st = try self.db.prepare("SELECT created_at_ms, xml_hash FROM _smithers_frames WHERE run_id=?1 AND frame_no=?2", self.run, &.{tip.no});
        defer st.deinit();
        return try st.step() and st.int(0) == tip.ts and std.mem.eql(u8, st.text(1), self.last_hash);
    }

    fn ingest(self: *History, scratch: Allocator, f: Frame, encoding: []const u8, body: []const u8) !void {
        const a = self.arena.allocator();
        const at: u32 = @intCast(self.frames.items.len);
        if (self.frames.getLastOrNull()) |p| if (f.ts < p.ts) {
            self.monotone = false;
        };
        try self.frames.append(a, f);
        const parsed = std.json.parseFromSliceLeaky(Value, scratch, body, .{}) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            else => null,
        };
        if (!std.mem.eql(u8, encoding, "delta")) {
            // Keyframe or legacy full row: rebuild the live tree, then reconcile.
            const v = parsed orelse return self.lose(at);
            var next = try tree.Tree.init(self.gpa);
            next.top.id = 0;
            next.load(&self.pool, a, v) catch |e| {
                next.deinit();
                if (e == error.OutOfMemory) return e;
                return self.lose(at);
            };
            self.live.deinit();
            self.live = next;
            self.broken = false;
        } else {
            if (self.broken) return self.lose(at);
            const v = parsed orelse return self.lose(at);
            self.live.apply(&self.pool, a, v) catch |e| {
                if (e == error.OutOfMemory) return e;
                return self.lose(at);
            };
        }
        for (self.live.touched.items) |n| {
            if (n.id == NONE or self.items.items[n.id].died != NONE) continue;
            try self.commit(scratch, n, at);
        }
        self.live.clearTouched();
    }

    /// The tree is unknown from here until the next keyframe.
    fn lose(self: *History, at: u32) !void {
        self.broken = true;
        if (self.lost.items.len > 0 and self.lost.items[self.lost.items.len - 1].to == at) {
            self.lost.items[self.lost.items.len - 1].to = at + 1;
        } else try self.lost.append(self.arena.allocator(), .{ .from = at, .to = at + 1 });
    }

    fn commit(self: *History, scratch: Allocator, n: *tree.Node, at: u32) error{OutOfMemory}!void {
        const a = self.arena.allocator();
        for (n.props.items) |p| try self.record(a, n.id, p.key, p.val, at);
        var s = self.items.items[n.id].first_series;
        while (s != NONE) : (s = self.series.items[s].next) {
            const e = &self.series.items[s];
            if (n.get(e.key) == null) try push(a, e, NONE, at);
        }
        try self.reconcile(scratch, n, at);
    }

    fn record(self: *History, a: Allocator, node: u32, key: u32, val: u32, at: u32) !void {
        var s = self.items.items[node].first_series;
        while (s != NONE) : (s = self.series.items[s].next) {
            if (self.series.items[s].key == key) return push(a, &self.series.items[s], val, at);
        }
        const id: u32 = @intCast(self.series.items.len);
        try self.series.append(a, .{ .node = node, .key = key, .next = self.items.items[node].first_series });
        self.items.items[node].first_series = id;
        const g = try self.by_key.getOrPut(a, key);
        if (!g.found_existing) g.value_ptr.* = .empty;
        try g.value_ptr.append(a, id);
        try push(a, &self.series.items[id], val, at);
    }
    fn push(a: Allocator, s: *Series, val: u32, at: u32) !void {
        const n = s.vers.items.len;
        if (n > 0 and s.vers.items[n - 1].val == val) return;
        if (n > 0 and s.vers.items[n - 1].from == at) {
            s.vers.items[n - 1].val = val;
        } else try s.vers.append(a, .{ .from = at, .val = val });
    }

    /// Give each current child an identity: the one it already has, one from an
    /// equivalent child that just left, or a new one. Matches only move forward,
    /// so the sibling list never needs reordering.
    fn reconcile(self: *History, scratch: Allocator, n: *tree.Node, at: u32) !void {
        const a = self.arena.allocator();
        const old = self.items.items[n.id].live.items;
        const now = n.children.items;
        if (old.len == now.len) {
            for (old, now) |o, x| {
                if (o != x.id) break;
            } else return;
        }
        var where: std.AutoHashMapUnmanaged(u64, u32) = .empty;
        for (old, 0..) |o, i| {
            try where.put(scratch, o, @intCast(i));
            try where.put(scratch, self.signature(o), @intCast(i));
        }
        var mounted: std.AutoHashMapUnmanaged(u32, void) = .empty;
        for (now) |x| if (x.id != NONE) try mounted.put(scratch, x.id, {});
        const live = try scratch.alloc(u32, now.len);
        var cursor: usize = 0;
        var tail: u32 = NONE;
        for (now, live) |x, *out| {
            var hit: ?usize = null;
            if (x.id != NONE) {
                const p = where.get(x.id).?;
                if (p >= cursor) hit = p else tree.forget(x);
            }
            if (x.id == NONE) {
                const sig = signatureOf(x);
                if (where.get(sig)) |latest| if (latest >= cursor) {
                    hit = latest;
                    // Without an id several siblings look alike; take the nearest.
                    for (old[cursor..latest], cursor..) |o, i| if (self.signature(o) == sig) {
                        hit = i;
                        break;
                    };
                    // Leave a sibling that is still mounted under its own identity.
                    if (mounted.contains(old[hit.?])) hit = null;
                };
            }
            const fresh = x.id == NONE;
            if (hit) |i| {
                for (old[cursor..i]) |o| self.kill(o, at);
                cursor = i + 1;
                x.id = old[i];
            } else {
                x.id = @intCast(self.items.items.len);
                try self.items.append(a, .{ .is_text = x.is_text, .tag = x.tag, .parent = n.id, .born = at });
                const slot = if (tail == NONE) &self.items.items[n.id].first_child else &self.items.items[tail].next_sibling;
                self.items.items[x.id].next_sibling = slot.*;
                slot.* = x.id;
            }
            tail = x.id;
            out.* = x.id;
            if (fresh) try self.commit(scratch, x, at);
        }
        for (old[cursor..]) |o| self.kill(o, at);
        const kept = &self.items.items[n.id].live;
        kept.clearRetainingCapacity();
        try kept.appendSlice(a, live);
    }
    const sig_bit: u64 = 1 << 63;
    fn signature(self: *const History, id: u32) u64 {
        const it = &self.items.items[id];
        const key = self.keyOf(id, NONE) orelse NONE;
        return sig_bit | (@as(u64, it.tag) << 33) | (@as(u64, @intFromBool(it.is_text)) << 32) | key;
    }
    fn signatureOf(n: *const tree.Node) u64 {
        return sig_bit | (@as(u64, n.tag) << 33) | (@as(u64, @intFromBool(n.is_text)) << 32) | (n.get(Known.id) orelse NONE);
    }
    fn kill(self: *History, id: u32, at: u32) void {
        const it = &self.items.items[id];
        if (it.died != NONE) return;
        it.died = at;
        for (it.live.items) |k| self.kill(k, at);
    }

    fn find(self: *const History, node: u32, key: u32) ?*const Series {
        var s = self.items.items[node].first_series;
        while (s != NONE) : (s = self.series.items[s].next) {
            if (self.series.items[s].key == key) return &self.series.items[s];
        }
        return null;
    }
    fn valueAt(s: *const Series, at: u32) u32 {
        const i = std.sort.upperBound(Ver, s.vers.items, at, struct {
            fn cmp(t: u32, v: Ver) std.math.Order {
                return std.math.order(t, v.from);
            }
        }.cmp);
        return if (i == 0) NONE else s.vers.items[i - 1].val;
    }
    /// The element's `id` prop at a frame (NONE for its latest).
    fn keyOf(self: *const History, node: u32, at: u32) ?u32 {
        const s = self.find(node, Known.id) orelse return null;
        const v = valueAt(s, at);
        return if (v == NONE) null else v;
    }

    // --- task state -------------------------------------------------------

    const Attempt = struct { node: u32, iteration: i64, attempt: i64, state: u32, start: i64, end: ?i64 };

    fn loadStates(self: *History) !void {
        _ = self.states_arena.reset(.retain_capacity);
        self.spans = .empty;
        const a = self.states_arena.allocator();
        var rows: std.ArrayList(Attempt) = .empty;
        const st = try self.db.prepare("SELECT node_id, iteration, attempt, state, started_at_ms, finished_at_ms FROM _smithers_attempts WHERE run_id=?1 AND started_at_ms IS NOT NULL ORDER BY node_id", self.run, &.{});
        defer st.deinit();
        const pa = self.arena.allocator();
        while (try st.step()) try rows.append(a, .{
            .node = try self.pool.intern(pa, st.text(0)),
            .iteration = st.int(1),
            .attempt = st.int(2),
            .state = try self.pool.intern(pa, tree.normalizeState(st.text(3))),
            .start = st.int(4),
            .end = if (st.isNull(5)) null else st.int(5),
        });
        var i: usize = 0;
        while (i < rows.items.len) {
            var j = i;
            while (j < rows.items.len and rows.items[j].node == rows.items[i].node) j += 1;
            try self.spans.put(a, rows.items[i].node, try self.spansOf(a, rows.items[i..j]));
            i = j;
        }
        self.order = &.{};
        if (!self.monotone) {
            self.order = try a.alloc(u32, self.frames.items.len);
            for (self.order, 0..) |*o, k| o.* = @intCast(k);
            std.sort.pdq(u32, self.order, self, struct {
                fn lt(h: *History, x: u32, y: u32) bool {
                    const tx = h.frames.items[x].ts;
                    const ty = h.frames.items[y].ts;
                    return tx < ty or (tx == ty and x < y);
                }
            }.lt);
        }
    }

    /// Latest iteration, then latest attempt, among attempts already started.
    fn spansOf(self: *History, a: Allocator, rows: []Attempt) ![]Span {
        const Ev = struct { ts: i64, row: ?u32 };
        const evs = try a.alloc(Ev, rows.len * 2);
        var n: usize = 0;
        for (rows, 0..) |r, i| {
            evs[n] = .{ .ts = r.start, .row = @intCast(i) };
            n += 1;
            if (r.end) |e| {
                evs[n] = .{ .ts = e, .row = null };
                n += 1;
            }
        }
        std.sort.pdq(Ev, evs[0..n], {}, struct {
            fn lt(_: void, x: Ev, y: Ev) bool {
                return x.ts < y.ts;
            }
        }.lt);
        const running = try self.pool.intern(self.arena.allocator(), "running");
        var out: std.ArrayList(Span) = .empty;
        var best: ?*const Attempt = null;
        var i: usize = 0;
        while (i < n) {
            const ts = evs[i].ts;
            while (i < n and evs[i].ts == ts) : (i += 1) if (evs[i].row) |r| {
                const x = &rows[r];
                if (best) |b| {
                    if (x.iteration < b.iteration or (x.iteration == b.iteration and x.attempt < b.attempt)) continue;
                }
                best = x;
            };
            const b = best orelse continue;
            const s = Span{ .from = ts, .state = if (b.end != null and b.end.? <= ts) b.state else running, .iteration = b.iteration };
            if (out.getLastOrNull()) |l| if (l.state == s.state and l.iteration == s.iteration) continue;
            try out.append(a, s);
        }
        return out.items;
    }

    fn stateAt(ctx: *const anyopaque, task: u32, ts: i64) ?tree.Seg {
        const self: *const History = @ptrCast(@alignCast(ctx));
        const spans = self.spans.get(task) orelse return null;
        const i = std.sort.upperBound(Span, spans, ts, struct {
            fn cmp(t: i64, s: Span) std.math.Order {
                return std.math.order(t, s.from);
            }
        }.cmp);
        if (i == 0) return null;
        return .{ .ts = spans[i - 1].from, .state = self.pool.str(spans[i - 1].state), .iteration = spans[i - 1].iteration };
    }
    pub fn states(self: *const History) tree.States {
        return .{ .ctx = self, .at = stateAt };
    }

    // --- any frame --------------------------------------------------------

    pub fn position(self: *const History, frame_no: i64) ?u32 {
        const i = std.sort.lowerBound(Frame, self.frames.items, frame_no, struct {
            fn cmp(t: i64, f: Frame) std.math.Order {
                return std.math.order(t, f.no);
            }
        }.cmp);
        return if (i < self.frames.items.len and self.frames.items[i].no == frame_no) @intCast(i) else null;
    }
    pub fn isLost(self: *const History, at: u32) bool {
        for (self.lost.items) |r| if (at >= r.from and at < r.to) return true;
        return false;
    }

    /// Same payload as `getDevToolsSnapshot` for a historical frame.
    pub fn snapshot(self: *const History, w: *std.Io.Writer, frame_no: i64) !void {
        const at = self.position(frame_no) orelse return error.NoSuchFrame;
        if (self.isLost(at)) return error.FrameUnreadable;
        var arena = std.heap.ArenaAllocator.init(self.gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const top = (try self.materialize(a, 0, at)).children.items;
        if (top.len == 0) return error.FrameUnreadable;
        try writeSnapshot(w, a, self.db, &self.pool, self.states(), self.run, self.frames.items[at], top[0]);
    }

    fn materialize(self: *const History, a: Allocator, id: u32, at: u32) !*tree.Node {
        const it = &self.items.items[id];
        const n = try a.create(tree.Node);
        n.* = .{ .is_text = it.is_text, .tag = it.tag };
        var s = it.first_series;
        while (s != NONE) : (s = self.series.items[s].next) {
            const e = &self.series.items[s];
            const v = valueAt(e, at);
            if (v != NONE) try n.props.append(a, .{ .key = e.key, .val = v });
        }
        var k = it.first_child;
        while (k != NONE) : (k = self.items.items[k].next_sibling) {
            const x = &self.items.items[k];
            if (x.born <= at and at < x.died) try n.children.append(a, try self.materialize(a, k, at));
        }
        return n;
    }

    // --- questions about the whole run ------------------------------------

    const Match = union(enum) {
        none,
        one: u32,
        many: std.DynamicBitSetUnmanaged,
        fn has(m: Match, v: u32) bool {
            return switch (m) {
                .none => false,
                .one => |o| o == v,
                .many => |b| v < b.bit_length and b.isSet(v),
            };
        }
    };
    const Part = struct { node: u32, r: Range };

    /// Which elements satisfied *all* terms at once, and during which frames.
    pub fn ask(self: *const History, a: Allocator, terms: []const Term) ![]Hit {
        var parts: std.ArrayList(Part) = .empty;
        const n: u32 = @intCast(self.frames.items.len);
        // Start from a stored property when there is one: its versions are
        // listed by key, so elements that never had it cost nothing.
        var lead: usize = 0;
        for (terms, 0..) |t, i| if (isProp(t)) {
            lead = i;
            if (!t.contains) break;
        };
        if (terms.len == 0) return &.{};
        const m = try self.match(a, terms[lead]);
        if (isProp(terms[lead])) {
            const key = self.pool.find(propName(terms[lead])) orelse return &.{};
            if (self.by_key.get(key)) |list| for (list.items) |s| try self.propParts(a, &self.series.items[s], m, .{ .from = 0, .to = n }, &parts);
        } else for (self.items.items[1..], 1..) |it, id| {
            const r = Range{ .from = it.born, .to = @min(it.died, n) };
            try self.narrow(a, terms[lead], m, .{ .node = @intCast(id), .r = r }, &parts);
        }
        for (terms, 0..) |t, i| {
            if (i == lead) continue;
            const mt = try self.match(a, t);
            var next: std.ArrayList(Part) = .empty;
            for (parts.items) |p| try self.narrow(a, t, mt, p, &next);
            parts = next;
        }
        return self.group(a, try self.withoutLost(a, parts.items));
    }

    /// Values during an unreadable stretch are carried over, not observed.
    fn withoutLost(self: *const History, a: Allocator, parts: []Part) ![]Part {
        var in = parts;
        for (self.lost.items) |l| {
            var out: std.ArrayList(Part) = .empty;
            for (in) |p| {
                if (p.r.to <= l.from or p.r.from >= l.to) {
                    try out.append(a, p);
                    continue;
                }
                if (p.r.from < l.from) try out.append(a, .{ .node = p.node, .r = .{ .from = p.r.from, .to = l.from } });
                if (p.r.to > l.to) try out.append(a, .{ .node = p.node, .r = .{ .from = l.to, .to = p.r.to } });
            }
            in = out.items;
        }
        return in;
    }

    fn isProp(t: Term) bool {
        return !std.mem.eql(u8, t.key, "state") and !std.mem.eql(u8, t.key, "tag");
    }
    fn propName(t: Term) []const u8 {
        return if (std.mem.eql(u8, t.key, "text")) Known.all[Known.text] else t.key;
    }

    fn match(self: *const History, a: Allocator, t: Term) !Match {
        if (!t.contains) return if (self.pool.find(t.val)) |v| .{ .one = v } else .none;
        var bits = try std.DynamicBitSetUnmanaged.initEmpty(a, self.pool.map.count());
        const needle = try std.ascii.allocLowerString(a, t.val);
        if (isProp(t)) {
            // Only values this property ever held.
            const key = self.pool.find(propName(t)) orelse return .none;
            const list = self.by_key.get(key) orelse return .none;
            var seen = try std.DynamicBitSetUnmanaged.initEmpty(a, self.pool.map.count());
            for (list.items) |s| for (self.series.items[s].vers.items) |v| {
                if (v.val == NONE or seen.isSet(v.val)) continue;
                seen.set(v.val);
                if (containsFold(self.pool.str(v.val), needle)) bits.set(v.val);
            };
        } else for (self.pool.map.keys(), 0..) |s, i| if (s.len < 64 and containsFold(s, needle)) bits.set(i);
        return .{ .many = bits };
    }

    fn propParts(self: *const History, a: Allocator, s: *const Series, m: Match, clip: Range, out: *std.ArrayList(Part)) !void {
        const it = &self.items.items[s.node];
        const end = @min(@min(it.died, clip.to), @as(u32, @intCast(self.frames.items.len)));
        const v = s.vers.items;
        for (v, 0..) |x, i| {
            if (x.val == NONE or !m.has(x.val)) continue;
            const from = @max(x.from, clip.from);
            const to = @min(if (i + 1 < v.len) v[i + 1].from else end, end);
            // Text lives in a text child but reads as a property of its element.
            if (from < to) try out.append(a, .{ .node = if (it.is_text) it.parent else s.node, .r = .{ .from = from, .to = to } });
        }
    }

    fn narrow(self: *const History, a: Allocator, t: Term, m: Match, p: Part, out: *std.ArrayList(Part)) !void {
        const it = &self.items.items[p.node];
        if (it.is_text or p.r.from >= p.r.to) return;
        if (std.mem.eql(u8, t.key, "tag")) {
            if (m.has(it.tag)) try out.append(a, p);
            return;
        }
        if (std.mem.eql(u8, t.key, "state")) return self.stateParts(a, m, p, out);
        const key = self.pool.find(propName(t)) orelse return;
        if (self.find(p.node, key)) |s| try self.propParts(a, s, m, p.r, out);
        if (key != Known.text) return;
        var k = it.first_child;
        while (k != NONE) : (k = self.items.items[k].next_sibling) {
            if (!self.items.items[k].is_text) continue;
            if (self.find(k, key)) |s| try self.propParts(a, s, m, p.r, out);
        }
    }

    fn stateParts(self: *const History, a: Allocator, m: Match, p: Part, out: *std.ArrayList(Part)) !void {
        if (self.items.items[p.node].tag != Known.task_tag) return;
        const ids = self.find(p.node, Known.id) orelse return;
        const pending = self.pool.find("pending");
        for (ids.vers.items, 0..) |idv, i| {
            const r = Range{ .from = @max(p.r.from, idv.from), .to = @min(p.r.to, if (i + 1 < ids.vers.items.len) ids.vers.items[i + 1].from else NONE) };
            if (r.from >= r.to or idv.val == NONE) continue;
            // An explicit `state` prop outranks the attempts table, as in the GUI.
            if (self.find(p.node, Known.state)) |s| for (s.vers.items, 0..) |v, j| {
                const e = Range{ .from = @max(r.from, v.from), .to = @min(r.to, if (j + 1 < s.vers.items.len) s.vers.items[j + 1].from else NONE) };
                if (e.from < e.to and v.val != NONE and self.pool.str(v.val).len > 0 and m.has(v.val)) try out.append(a, .{ .node = p.node, .r = e });
            };
            const spans = self.spans.get(idv.val) orelse &.{};
            var from: i64 = std.math.minInt(i64);
            var state = pending;
            for (0..spans.len + 1) |k| {
                const to = if (k < spans.len) spans[k].from else std.math.maxInt(i64);
                if (state) |x| if (m.has(x)) try self.during(a, p.node, from, to, k == spans.len, r, out);
                if (k < spans.len) {
                    from = to;
                    state = spans[k].state;
                }
            }
        }
    }

    /// Frames stamped within [from, to), clipped to `r`, minus explicit states.
    fn during(self: *const History, a: Allocator, node: u32, from: i64, to: i64, open: bool, r: Range, out: *std.ArrayList(Part)) !void {
        const fr = self.frames.items;
        const explicit = self.find(node, Known.state);
        if (self.monotone and explicit == null) {
            const cmp = struct {
                fn cmp(t: i64, f: Frame) std.math.Order {
                    return std.math.order(t, f.ts);
                }
            }.cmp;
            const lo: u32 = @intCast(std.sort.lowerBound(Frame, fr, from, cmp));
            const hi: u32 = if (open) @intCast(fr.len) else @intCast(std.sort.lowerBound(Frame, fr, to, cmp));
            const x = Range{ .from = @max(lo, r.from), .to = @min(hi, r.to) };
            if (x.from < x.to) try out.append(a, .{ .node = node, .r = x });
            return;
        }
        if (!self.monotone) {
            const Ctx = struct {
                fr: []const Frame,
                t: i64,
                fn cmp(x: @This(), pos: u32) std.math.Order {
                    return std.math.order(x.t, x.fr[pos].ts);
                }
            };
            const lo = std.sort.lowerBound(u32, self.order, Ctx{ .fr = fr, .t = from }, Ctx.cmp);
            const hi = if (open) self.order.len else std.sort.lowerBound(u32, self.order, Ctx{ .fr = fr, .t = to }, Ctx.cmp);
            for (self.order[lo..hi]) |pos| {
                if (pos >= r.from and pos < r.to) try self.single(a, node, pos, explicit, out);
            }
            return;
        }
        for (fr[r.from..r.to], r.from..) |f, pos| {
            if (f.ts >= from and (open or f.ts < to)) try self.single(a, node, @intCast(pos), explicit, out);
        }
    }
    fn single(self: *const History, a: Allocator, node: u32, pos: u32, explicit: ?*const Series, out: *std.ArrayList(Part)) !void {
        if (explicit) |s| {
            const v = valueAt(s, pos);
            if (v != NONE and self.pool.str(v).len > 0) return;
        }
        if (out.items.len > 0) {
            const l = &out.items[out.items.len - 1];
            if (l.node == node and l.r.to == pos) {
                l.r.to += 1;
                return;
            }
        }
        try out.append(a, .{ .node = node, .r = .{ .from = pos, .to = pos + 1 } });
    }

    /// Report by element id, so an unmount/remount reads as one element.
    fn group(self: *const History, a: Allocator, parts: []Part) ![]Hit {
        const Row = struct { key: u32, tagged: bool, r: Range };
        var rows: std.ArrayList(Row) = .empty;
        for (parts) |p| {
            const it = &self.items.items[p.node];
            const ids = self.find(p.node, Known.id);
            if (ids == null) {
                try rows.append(a, .{ .key = it.tag, .tagged = true, .r = p.r });
                continue;
            }
            if (ids.?.vers.items[0].from > p.r.from) try rows.append(a, .{ .key = it.tag, .tagged = true, .r = .{ .from = p.r.from, .to = @min(p.r.to, ids.?.vers.items[0].from) } });
            for (ids.?.vers.items, 0..) |v, i| {
                const r = Range{ .from = @max(p.r.from, v.from), .to = @min(p.r.to, if (i + 1 < ids.?.vers.items.len) ids.?.vers.items[i + 1].from else NONE) };
                if (r.from >= r.to) continue;
                const named = v.val != NONE and self.pool.str(v.val).len > 0;
                try rows.append(a, .{ .key = if (named) v.val else it.tag, .tagged = !named, .r = r });
            }
        }
        std.sort.pdq(Row, rows.items, {}, struct {
            fn lt(_: void, x: Row, y: Row) bool {
                if (x.tagged != y.tagged) return y.tagged;
                if (x.key != y.key) return x.key < y.key;
                return x.r.from < y.r.from;
            }
        }.lt);
        var hits: std.ArrayList(Hit) = .empty;
        var i: usize = 0;
        while (i < rows.items.len) {
            const head = rows.items[i];
            var rs: std.ArrayList(Range) = .empty;
            while (i < rows.items.len and rows.items[i].key == head.key and rows.items[i].tagged == head.tagged) : (i += 1) {
                const r = rows.items[i].r;
                if (rs.items.len > 0 and r.from <= rs.items[rs.items.len - 1].to) {
                    rs.items[rs.items.len - 1].to = @max(rs.items[rs.items.len - 1].to, r.to);
                } else try rs.append(a, r);
            }
            const name = self.pool.str(head.key);
            try hits.append(a, .{ .key = if (head.tagged) try std.fmt.allocPrint(a, "<{s}>", .{name}) else name, .ranges = rs.items });
        }
        std.sort.pdq(Hit, hits.items, {}, struct {
            fn lt(_: void, x: Hit, y: Hit) bool {
                if (x.ranges[0].from != y.ranges[0].from) return x.ranges[0].from < y.ranges[0].from;
                return std.mem.lessThan(u8, x.key, y.key);
            }
        }.lt);
        return hits.items;
    }

    /// Everything that changed at one frame, for "what else happened here?".
    pub fn changedAt(self: *const History, a: Allocator, at: u32) ![][]const u8 {
        var out: std.ArrayList([]const u8) = .empty;
        for (self.items.items[1..], 1..) |it, i| {
            const id: u32 = @intCast(i);
            if (it.is_text) continue;
            const name = if (self.keyOf(id, at)) |k| self.pool.str(k) else self.pool.str(it.tag);
            if (it.born == at) try out.append(a, try std.fmt.allocPrint(a, "{s} mounted", .{name}));
            if (it.died == at) try out.append(a, try std.fmt.allocPrint(a, "{s} unmounted", .{name}));
        }
        for (self.series.items) |s| for (s.vers.items, 0..) |v, i| {
            if (v.from != at or i == 0) continue;
            const it = &self.items.items[s.node];
            if (it.died == at) continue;
            const owner = if (it.is_text) it.parent else s.node;
            const name = if (self.keyOf(owner, at)) |k| self.pool.str(k) else self.pool.str(self.items.items[owner].tag);
            const old = if (s.vers.items[i - 1].val == NONE) "(unset)" else self.pool.str(s.vers.items[i - 1].val);
            const new = if (v.val == NONE) "(unset)" else self.pool.str(v.val);
            const key = if (s.key == Known.text) "text" else self.pool.str(s.key);
            try out.append(a, try std.fmt.allocPrint(a, "{s} {s}: {s} -> {s}", .{ name, key, shorten(old), shorten(new) }));
        };
        var it = self.spans.iterator();
        const ts = self.frames.items[at].ts;
        const before: i64 = if (at == 0) std.math.minInt(i64) else self.frames.items[at - 1].ts;
        while (it.next()) |e| for (e.value_ptr.*) |s| if (s.from > before and s.from <= ts) {
            try out.append(a, try std.fmt.allocPrint(a, "{s} became {s}", .{ self.pool.str(e.key_ptr.*), self.pool.str(s.state) }));
        };
        std.sort.pdq([]const u8, out.items, {}, struct {
            fn lt(_: void, x: []const u8, y: []const u8) bool {
                return std.mem.lessThan(u8, x, y);
            }
        }.lt);
        return out.items;
    }

    pub fn bytes(self: *const History) usize {
        return self.arena.queryCapacity() + self.states_arena.queryCapacity() + self.live.arena.queryCapacity();
    }
};

fn shorten(s: []const u8) []const u8 {
    var n = @min(s.len, 48);
    while (n < s.len and n > 0 and s[n] & 0xC0 == 0x80) n -= 1;
    return s[0..n];
}

/// ASCII case-insensitive; `needle` is already lower case.
fn containsFold(hay: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return true;
    if (needle.len > hay.len) return false;
    const V = @Vector(16, u8);
    const lo: V = @splat(needle[0]);
    const up: V = @splat(std.ascii.toUpper(needle[0]));
    const last = hay.len - needle.len;
    var i: usize = 0;
    while (i <= last) {
        if (i + 16 <= hay.len) {
            const x: V = hay[i..][0..16].*;
            var mask: u16 = @as(u16, @bitCast(x == lo)) | @as(u16, @bitCast(x == up));
            while (mask != 0) : (mask &= mask - 1) {
                const p = i + @ctz(mask);
                if (p <= last and std.ascii.eqlIgnoreCase(hay[p..][0..needle.len], needle)) return true;
            }
            i += 16;
        } else {
            if (std.ascii.eqlIgnoreCase(hay[i..][0..needle.len], needle)) return true;
            i += 1;
        }
    }
    return false;
}

fn writeSnapshot(w: *std.Io.Writer, a: Allocator, db: Db, pool: *const tree.Pool, st: tree.States, run: []const u8, f: Frame, root: *tree.Node) !void {
    const q = try db.prepare("SELECT task_index_json FROM _smithers_frames WHERE run_id=?1 AND frame_no=?2", run, &.{f.no});
    defer q.deinit();
    const raw = if (try q.step()) q.text(0) else "";
    const tasks = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch .null;
    try w.print("{{\"runId\":{f},\"frameNo\":{},\"seq\":{},\"root\":", .{ std.json.fmt(run, .{}), f.no, f.no });
    try tree.render(w, a, pool, root, st, f.ts, tasks);
    try w.writeByte('}');
}

/// Best version of today's design: same keyframe + delta replay, but on one
/// connection, with a native tree and the last window kept decoded. It borrows
/// frame metadata and task states from `h`; it does not use the index.
pub const Replayer = struct {
    h: *History,
    live: tree.Tree,
    at: ?i64 = null,

    pub fn init(h: *History) !Replayer {
        return .{ .h = h, .live = try .init(h.gpa) };
    }
    pub fn deinit(self: *Replayer) void {
        self.live.deinit();
    }
    pub fn snapshot(self: *Replayer, w: *std.Io.Writer, frame_no: i64) !void {
        const h = self.h;
        const pa = h.arena.allocator();
        var scratch = std.heap.ArenaAllocator.init(h.gpa);
        defer scratch.deinit();
        const a = scratch.allocator();
        const k = try h.db.prepare("SELECT frame_no FROM _smithers_frames WHERE run_id=?1 AND encoding<>'delta' AND frame_no<=?2 ORDER BY frame_no DESC LIMIT 1", h.run, &.{frame_no});
        defer k.deinit();
        if (!try k.step()) return error.NoSuchFrame;
        const key = k.int(0);
        const resume_from = if (self.at) |x| (if (x >= key and x <= frame_no) x + 1 else key) else key;
        self.at = null;
        const st = try h.db.prepare("SELECT frame_no, encoding, xml_json FROM _smithers_frames WHERE run_id=?1 AND frame_no>=?2 AND frame_no<=?3 ORDER BY frame_no", h.run, &.{ resume_from, frame_no });
        defer st.deinit();
        while (try st.step()) {
            const v = std.json.parseFromSliceLeaky(Value, a, st.text(2), .{}) catch return error.FrameUnreadable;
            if (std.mem.eql(u8, st.text(1), "delta")) {
                try self.live.apply(&h.pool, pa, v);
            } else {
                self.live.deinit();
                self.live = try .init(h.gpa);
                try self.live.load(&h.pool, pa, v);
            }
            self.live.clearTouched();
        }
        self.at = frame_no;
        const root = self.live.root() orelse return error.FrameUnreadable;
        const pos = h.position(frame_no) orelse return error.NoSuchFrame;
        try writeSnapshot(w, a, h.db, &h.pool, h.states(), h.run, h.frames.items[pos], root);
    }
};

pub fn parseTerms(a: Allocator, q: []const u8) ![]Term {
    var out: std.ArrayList(Term) = .empty;
    var it = std.mem.tokenizeScalar(u8, q, ' ');
    while (it.next()) |t| {
        const i = std.mem.indexOfAny(u8, t, "=~") orelse return error.BadQuery;
        if (i == 0) return error.BadQuery;
        try out.append(a, .{ .key = t[0..i], .val = t[i + 1 ..], .contains = t[i] == '~' });
    }
    if (out.items.len == 0) return error.BadQuery;
    return out.items;
}
