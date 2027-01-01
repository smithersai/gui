//! Mutable frame tree: applies the orchestrator's path deltas and renders the
//! same snapshot JSON that `getDevToolsSnapshot` returns.
const std = @import("std");
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

pub const NONE: u32 = std.math.maxInt(u32);

/// Interned strings. Frame histories repeat the same few values thousands of
/// times, so equality, deduplication and substring scans all work on ids.
pub const Pool = struct {
    map: std.StringArrayHashMapUnmanaged(void) = .empty,

    pub fn intern(self: *Pool, a: Allocator, s: []const u8) !u32 {
        const g = try self.map.getOrPut(a, s);
        if (!g.found_existing) g.key_ptr.* = try a.dupe(u8, s);
        return @intCast(g.index);
    }
    pub fn find(self: *const Pool, s: []const u8) ?u32 {
        return if (self.map.getIndex(s)) |i| @intCast(i) else null;
    }
    pub fn str(self: *const Pool, id: u32) []const u8 {
        return self.map.keys()[id];
    }
};

/// Ids every pool interns first, in this order.
pub const Known = struct {
    pub const text: u32 = 0; // reserved key: a node's own text, never a real prop
    pub const id: u32 = 1;
    pub const state: u32 = 2;
    pub const task_tag: u32 = 3;
    pub const all = [_][]const u8{ "\x00text", "id", "state", "smithers:task" };
};

pub const Prop = struct { key: u32, val: u32 };

pub const Node = struct {
    is_text: bool,
    tag: u32,
    /// Identity in the history index; NONE until committed.
    id: u32 = NONE,
    dirty: bool = false,
    props: std.ArrayList(Prop) = .empty,
    children: std.ArrayList(*Node) = .empty,
    rolled: []const u8 = "",

    pub fn get(self: *const Node, key: u32) ?u32 {
        for (self.props.items) |p| if (p.key == key) return p.val;
        return null;
    }
    fn set(self: *Node, a: Allocator, key: u32, val: u32) !void {
        for (self.props.items) |*p| if (p.key == key) {
            p.val = val;
            return;
        };
        try self.props.append(a, .{ .key = key, .val = val });
    }
    fn unset(self: *Node, key: u32) void {
        for (self.props.items, 0..) |p, i| if (p.key == key) {
            _ = self.props.orderedRemove(i);
            return;
        };
    }
};

pub const Tree = struct {
    arena: std.heap.ArenaAllocator,
    /// Holds the root as its only child, so replacing the root is not special.
    top: *Node,
    touched: std.ArrayList(*Node) = .empty,

    pub fn init(gpa: Allocator) !Tree {
        var arena = std.heap.ArenaAllocator.init(gpa);
        const top = try arena.allocator().create(Node);
        top.* = .{ .is_text = false, .tag = NONE };
        return .{ .arena = arena, .top = top };
    }
    pub fn deinit(self: *Tree) void {
        self.arena.deinit();
    }
    pub fn root(self: *const Tree) ?*Node {
        return if (self.top.children.items.len > 0) self.top.children.items[0] else null;
    }

    pub fn load(self: *Tree, pool: *Pool, pa: Allocator, v: Value) !void {
        self.top.children.clearRetainingCapacity();
        if (v != .null) try self.top.children.append(self.arena.allocator(), try self.build(pool, pa, v));
        try self.touch(self.top);
    }

    fn touch(self: *Tree, n: *Node) !void {
        if (n.dirty) return;
        n.dirty = true;
        try self.touched.append(self.arena.allocator(), n);
    }
    pub fn clearTouched(self: *Tree) void {
        for (self.touched.items) |n| n.dirty = false;
        self.touched.clearRetainingCapacity();
    }

    fn build(self: *Tree, pool: *Pool, pa: Allocator, v: Value) error{ OutOfMemory, BadFrame }!*Node {
        if (v != .object) return error.BadFrame;
        const a = self.arena.allocator();
        const kind = strOf(v.object.get("kind")) orelse "element";
        const n = try a.create(Node);
        n.* = .{
            .is_text = !std.mem.eql(u8, kind, "element"),
            .tag = try pool.intern(pa, strOf(v.object.get("tag")) orelse ""),
        };
        if (strOf(v.object.get("text"))) |t| try n.set(a, Known.text, try pool.intern(pa, t));
        if (v.object.get("props")) |p| try self.setProps(n, pool, pa, p);
        if (v.object.get("children")) |c| try self.setChildren(n, pool, pa, c);
        return n;
    }
    fn setProps(self: *Tree, n: *Node, pool: *Pool, pa: Allocator, v: Value) !void {
        if (v != .object) return error.BadFrame;
        var it = v.object.iterator();
        while (it.next()) |e| try n.set(self.arena.allocator(), try pool.intern(pa, e.key_ptr.*), try propId(pool, pa, e.value_ptr.*));
    }
    fn setChildren(self: *Tree, n: *Node, pool: *Pool, pa: Allocator, v: Value) !void {
        if (v != .array) return error.BadFrame;
        for (v.array.items) |c| try n.children.append(self.arena.allocator(), try self.build(pool, pa, c));
    }

    pub fn apply(self: *Tree, pool: *Pool, pa: Allocator, delta: Value) !void {
        if (delta != .object) return error.BadFrame;
        const version = delta.object.get("version") orelse return error.BadFrame;
        if (version != .integer or version.integer != 1) return error.BadFrame;
        const ops = delta.object.get("ops") orelse return error.BadFrame;
        if (ops != .array) return error.BadFrame;
        for (ops.array.items) |op| {
            if (op != .object) return error.BadFrame;
            const name = strOf(op.object.get("op")) orelse return error.BadFrame;
            const path = op.object.get("path") orelse return error.BadFrame;
            if (path != .array) return error.BadFrame;
            const kind = std.meta.stringToEnum(Op, name) orelse return error.BadFrame;
            const value = op.object.get("value");
            if (kind != .remove and value == null) return error.BadFrame;
            try self.applyOne(pool, pa, kind, path.array.items, value orelse .null);
        }
    }
    const Op = enum { set, insert, remove };

    fn applyOne(self: *Tree, pool: *Pool, pa: Allocator, op: Op, path: []const Value, v: Value) !void {
        const a = self.arena.allocator();
        if (path.len == 0) {
            if (op == .insert) return error.BadFrame;
            return self.load(pool, pa, if (op == .remove) .null else v);
        }
        var parent = self.top;
        var node = self.root() orelse return error.BadFrame;
        var rest = path;
        while (rest.len > 2 and isKey(rest[0], "children")) : (rest = rest[2..]) {
            const i = try index(rest[1], node.children.items.len);
            parent = node;
            node = node.children.items[i];
        }
        const field = strOf(rest[0]) orelse return error.BadFrame;
        if (std.mem.eql(u8, field, "children")) {
            if (rest.len == 1) {
                if (op != .set) return error.BadFrame;
                node.children.clearRetainingCapacity();
                try self.setChildren(node, pool, pa, v);
                return self.touch(node);
            }
            const len = node.children.items.len;
            const i = try index(rest[1], if (op == .insert) len + 1 else len);
            switch (op) {
                .set => node.children.items[i] = try self.build(pool, pa, v),
                .insert => try node.children.insert(a, i, try self.build(pool, pa, v)),
                .remove => _ = node.children.orderedRemove(i),
            }
            return self.touch(node);
        }
        if (op == .insert) return error.BadFrame;
        if (std.mem.eql(u8, field, "props")) {
            if (rest.len == 1) {
                const t = node.get(Known.text);
                node.props.clearRetainingCapacity();
                if (t) |x| try node.set(a, Known.text, x);
                if (op == .set) try self.setProps(node, pool, pa, v);
            } else if (rest.len == 2) {
                const key = try pool.intern(pa, strOf(rest[1]) orelse return error.BadFrame);
                if (op == .set) try node.set(a, key, try propId(pool, pa, v)) else node.unset(key);
            } else return error.BadFrame;
            return self.touch(node);
        }
        if (rest.len != 1) return error.BadFrame;
        if (std.mem.eql(u8, field, "text")) {
            if (op == .remove) node.unset(Known.text) else try node.set(a, Known.text, try pool.intern(pa, strOf(v) orelse return error.BadFrame));
            return self.touch(node);
        }
        // Changing an element's type makes it a different element.
        if (std.mem.eql(u8, field, "tag")) {
            node.tag = try pool.intern(pa, if (op == .remove) "" else strOf(v) orelse return error.BadFrame);
        } else if (std.mem.eql(u8, field, "kind")) {
            node.is_text = op == .set and !isKey(v, "element");
        } else return error.BadFrame;
        forget(node);
        try self.touch(parent);
    }
};

/// Drop history identity for a whole subtree so it is committed as new.
pub fn forget(n: *Node) void {
    n.id = NONE;
    for (n.children.items) |c| forget(c);
}

fn index(v: Value, len: usize) !usize {
    if (v != .integer or v.integer < 0 or v.integer >= len) return error.BadFrame;
    return @intCast(v.integer);
}
pub fn strOf(v: ?Value) ?[]const u8 {
    const x = v orelse return null;
    return if (x == .string) x.string else null;
}
fn isKey(v: Value, s: []const u8) bool {
    return v == .string and std.mem.eql(u8, v.string, s);
}
fn propId(pool: *Pool, pa: Allocator, v: Value) !u32 {
    var buf: [64]u8 = undefined;
    return switch (v) {
        .string, .number_string => |s| pool.intern(pa, s),
        .integer => |i| pool.intern(pa, std.fmt.bufPrint(&buf, "{}", .{i}) catch unreachable),
        .bool => |b| pool.intern(pa, if (b) "true" else "false"),
        .null => pool.intern(pa, ""),
        else => blk: {
            const s = try std.json.Stringify.valueAlloc(pa, v, .{});
            defer pa.free(s);
            break :blk pool.intern(pa, s);
        },
    };
}

pub const Seg = struct { ts: i64, state: []const u8, iteration: i64 };

/// Answers "what was task X doing at time T" for the renderer.
pub const States = struct {
    ctx: *const anyopaque,
    at: *const fn (ctx: *const anyopaque, task: u32, ts: i64) ?Seg,
};

pub fn render(w: *std.Io.Writer, scratch: Allocator, pool: *const Pool, root: *Node, states: States, ts: i64, task_index: Value) !void {
    var tasks: std.StringHashMapUnmanaged(Value) = .empty;
    if (task_index == .array) for (task_index.array.items) |e| {
        if (e != .object) continue;
        const g = try tasks.getOrPut(scratch, strOf(e.object.get("nodeId")) orelse continue);
        if (!g.found_existing) g.value_ptr.* = e;
    };
    rollup(pool, root, states, ts);
    var r = Renderer{ .w = w, .pool = pool, .states = states, .ts = ts, .tasks = &tasks };
    try r.node(root, 0);
}

fn rollup(pool: *const Pool, n: *Node, states: States, ts: i64) void {
    var best: i32 = -2;
    var rolled: []const u8 = "";
    var has_kids = false;
    for (n.children.items) |c| {
        if (c.is_text) continue;
        has_kids = true;
        rollup(pool, c, states, ts);
        if (c.rolled.len > 0 and rank(c.rolled) > best) {
            best = rank(c.rolled);
            rolled = c.rolled;
        }
    }
    n.rolled = if (n.get(Known.state)) |s| pool.str(s) else "";
    if (n.rolled.len > 0) return;
    if (n.tag == Known.task_tag) {
        if (n.get(Known.id)) |t| {
            n.rolled = if (states.at(states.ctx, t, ts)) |s| s.state else "pending";
            return;
        }
    }
    if (has_kids) n.rolled = rolled;
}

fn rank(s: []const u8) i32 {
    const order = [_][]const u8{ "cancelled", "finished", "pending", "waitingApproval", "blocked", "running", "failed" };
    for (order, 0..) |o, i| if (std.mem.eql(u8, o, s)) return @intCast(i);
    return -1;
}

const Renderer = struct {
    w: *std.Io.Writer,
    pool: *const Pool,
    states: States,
    ts: i64,
    tasks: *const std.StringHashMapUnmanaged(Value),
    next: u32 = 0,

    fn str(self: *Renderer, s: []const u8) !void {
        try std.json.Stringify.encodeJsonString(s, .{}, self.w);
    }
    fn prop(self: *Renderer, first: *bool, key: []const u8, val: []const u8) !void {
        if (!first.*) try self.w.writeByte(',');
        first.* = false;
        try self.str(key);
        try self.w.writeByte(':');
        try self.str(val);
    }
    fn optional(self: *Renderer, name: []const u8, e: ?Value) !void {
        try self.w.print(",\"{s}\":", .{name});
        if (e) |x| if (x.object.get(name)) |v| if (v == .string or v == .integer) return std.json.Stringify.value(v, .{}, self.w);
        try self.w.writeAll("null");
    }

    fn node(self: *Renderer, n: *Node, depth: u32) std.Io.Writer.Error!void {
        const w = self.w;
        const tag = self.pool.str(n.tag);
        const short = if (std.mem.startsWith(u8, tag, "smithers:")) tag["smithers:".len..] else tag;
        const kind = typeName(tag, short);
        const node_id: ?[]const u8 = if (n.get(Known.id)) |i| self.pool.str(i) else null;
        try w.print("{{\"id\":{},\"type\":\"{s}\",\"name\":", .{ self.next, kind });
        self.next += 1;
        var name: []const u8 = if (tag.len == 0) "node" else short;
        if (node_id) |i| if (i.len > 0) {
            name = i;
        };
        for (n.props.items) |p| if (std.mem.eql(u8, self.pool.str(p.key), "name") and self.pool.str(p.val).len > 0) {
            name = self.pool.str(p.val);
        };
        try self.str(name);

        try w.writeAll(",\"props\":{");
        var first = true;
        var texts: usize = 0;
        if (n.get(Known.text) != null) texts += 1;
        for (n.children.items) |c| if (c.is_text) {
            if (c.get(Known.text)) |t| texts += @intFromBool(self.pool.str(t).len > 0);
        };
        var has_iteration = false;
        for (n.props.items) |p| {
            const key = self.pool.str(p.key);
            if (p.key == Known.text or p.key == Known.state) continue;
            if (texts > 0 and std.mem.eql(u8, key, "text")) continue;
            has_iteration = has_iteration or std.mem.eql(u8, key, "iteration");
            try self.prop(&first, key, self.pool.str(p.val));
        }
        if (texts > 0) try self.text(&first, n);
        if (n.rolled.len > 0) try self.prop(&first, "state", n.rolled);
        const is_task = std.mem.eql(u8, kind, "task") and node_id != null;
        const explicit = if (n.get(Known.state)) |s| self.pool.str(s).len > 0 else false;
        if (is_task and !explicit and !has_iteration) {
            if (self.states.at(self.states.ctx, n.get(Known.id).?, self.ts)) |s| {
                var buf: [24]u8 = undefined;
                try self.prop(&first, "iteration", std.fmt.bufPrint(&buf, "{}", .{s.iteration}) catch unreachable);
            }
        }
        try w.writeAll("},\"task\":");
        if (is_task) {
            const e = self.tasks.get(node_id.?);
            try w.writeAll("{\"nodeId\":");
            try self.str(node_id.?);
            try w.writeAll(",\"kind\":");
            try self.str((if (e) |x| strOf(x.object.get("kind")) else null) orelse "agent");
            for ([_][]const u8{ "agent", "label", "outputTableName", "iteration" }) |f| try self.optional(f, e);
            try w.writeByte('}');
        } else try w.writeAll("null");
        try w.writeAll(",\"children\":[");
        var sep = false;
        for (n.children.items) |c| {
            if (c.is_text) continue;
            if (sep) try w.writeByte(',');
            sep = true;
            try self.node(c, depth + 1);
        }
        try w.print("],\"depth\":{}}}", .{depth});
    }

    fn text(self: *Renderer, first: *bool, n: *Node) !void {
        if (!first.*) try self.w.writeByte(',');
        first.* = false;
        try self.w.writeAll("\"text\":\"");
        var sep = false;
        if (n.get(Known.text)) |t| {
            try std.json.Stringify.encodeJsonStringChars(self.pool.str(t), .{}, self.w);
            sep = true;
        }
        for (n.children.items) |c| if (c.is_text) if (c.get(Known.text)) |t| {
            if (self.pool.str(t).len == 0) continue;
            if (sep) try self.w.writeAll("\\n");
            sep = true;
            try std.json.Stringify.encodeJsonStringChars(self.pool.str(t), .{}, self.w);
        };
        try self.w.writeByte('"');
    }
};

fn typeName(tag: []const u8, short: []const u8) []const u8 {
    if (tag.len == short.len) return "unknown";
    for ([_][]const u8{ "workflow", "sequence", "parallel", "task", "forEach", "conditional" }) |t| if (std.mem.eql(u8, t, short)) return t;
    if (std.mem.eql(u8, short, "foreach") or std.mem.eql(u8, short, "for-each")) return "forEach";
    return if (std.mem.eql(u8, short, "if")) "conditional" else "unknown";
}

/// Maps the orchestrator's state spellings onto the names the GUI renders.
pub fn normalizeState(raw: []const u8) []const u8 {
    var buf: [32]u8 = undefined;
    const t = std.mem.trim(u8, raw, &std.ascii.whitespace);
    if (t.len == 0) return "pending";
    if (t.len > buf.len) return raw;
    for (t, 0..) |c, i| buf[i] = if (c == '_' or c == ' ') '-' else std.ascii.toLower(c);
    const groups = [_]struct { []const u8, []const []const u8 }{
        .{ "running", &.{ "running", "in-progress", "inprogress", "started" } },
        .{ "finished", &.{ "finished", "complete", "completed", "success", "succeeded", "done" } },
        .{ "failed", &.{ "failed", "failure", "error", "errored" } },
        .{ "waitingApproval", &.{ "waiting-approval", "waitingapproval" } },
        .{ "blocked", &.{ "blocked", "paused" } },
        .{ "cancelled", &.{ "cancelled", "canceled", "skipped" } },
        .{ "pending", &.{"pending"} },
    };
    for (groups) |g| for (g[1]) |s| if (std.mem.eql(u8, s, buf[0..t.len])) return g[0];
    return raw;
}
