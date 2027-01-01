//! Today's path, running the shipped core unmodified: Session + SQLite cache +
//! one SHAPE_DELTA callback per row. The callback body models what
//! Shared/Sources/SmithersStore does for each event: parse the payload, call
//! cacheQuery(limit: 500), decode every row, sort, publish.
//!
//! Run rows travel under the `agent_sessions` shape because that is the only
//! shape whose rows the shipped core stores at this revision (`hasLiveAdapter`).
const std = @import("std");
const smithers = @import("libsmithers");
const abi = @import("abi.zig");
const row = @import("row.zig");

pub const query_limit = 500; // RunsStore.swift

pub const Mode = enum {
    /// Shipped behaviour: reload on every event.
    per_event,
    /// Cheapest host-only change: reload once per drained batch.
    coalesced,
};

pub const Item = struct { pk: []const u8, run: row.Run };

pub const Host = struct {
    gpa: std.mem.Allocator,
    core: *smithers.core.Core,
    session: *smithers.core.session.Session,
    fake: *smithers.core.transport.FakeTransport,
    mode: Mode,
    arena: std.heap.ArenaAllocator,
    items: []Item = &.{},
    publishes: usize = 0,

    fn credentials(_: ?*anyopaque, out: *smithers.core.Credentials) callconv(.c) bool {
        out.* = .{ .bearer = "offline-benchmark" };
        return true;
    }

    pub fn open(gpa: std.mem.Allocator, mode: Mode) !*Host {
        const core = try smithers.core.Core.create(gpa, credentials, null);
        core.testing_use_fake_transport = true;
        const session = try core.connect(.{ .engine_id = "bench", .base_url = "http://127.0.0.1:1" });
        // Step the pump by hand so its 5 ms sleep is not charged to today.
        if (session.pump_thread) |t| {
            session.pump_stop.store(true, .release);
            t.join();
            session.pump_thread = null;
        }
        _ = try session.subscribe("agent_sessions", "{}");
        const self = try gpa.create(Host);
        self.* = .{
            .gpa = gpa,
            .core = core,
            .session = session,
            .fake = @ptrCast(@alignCast(session.transport_impl.ctx.?)),
            .mode = mode,
            .arena = .init(gpa),
        };
        session.registerCallback(onEvent, self);
        return self;
    }

    pub fn close(self: *Host) void {
        self.core.destroy();
        self.arena.deinit();
        self.gpa.destroy(self);
    }

    /// Queue what the transport would have received. Not part of the timing.
    pub fn enqueue(self: *Host, deltas: []const abi.Delta) !void {
        for (deltas) |d| {
            const shape = try self.gpa.dupe(u8, "agent_sessions");
            const pk = try self.gpa.dupe(u8, abi.pkOf(d));
            try self.fake.enqueue(if (abi.jsonOf(d)) |j|
                .{ .row_upsert = .{ .shape = shape, .pk = pk, .row_json = try self.gpa.dupe(u8, j) } }
            else
                .{ .row_delete = .{ .shape = shape, .pk = pk } });
        }
    }

    pub fn pump(self: *Host) !void {
        try self.session.tick();
        if (self.mode == .coalesced) self.reload();
    }

    fn onEvent(ud: ?*anyopaque, tag: smithers.core.session.EventTag, payload: ?[*:0]const u8) callconv(.c) void {
        const self: *Host = @ptrCast(@alignCast(ud.?));
        if (tag != .shape_delta or self.mode == .coalesced) return;
        const Event = struct { shape: []const u8 };
        const event = std.json.parseFromSlice(Event, self.gpa, std.mem.span(payload orelse return), row.options) catch return;
        defer event.deinit();
        if (std.mem.eql(u8, event.value.shape, "agent_sessions")) self.reload();
    }

    fn reload(self: *Host) void {
        const json = self.session.queryCache("agent_sessions", query_limit, 0) catch return;
        defer self.gpa.free(json);
        _ = self.arena.reset(.retain_capacity);
        self.items = &.{};
        const a = self.arena.allocator();
        // One undecodable row fails the whole array, exactly like
        // `try decode([WorkflowRunRow].self)`. alloc_always: rows outlive json.
        const wires = std.json.parseFromSliceLeaky([]row.Wire, a, json, .{
            .ignore_unknown_fields = true,
            .allocate = .alloc_always,
        }) catch return;
        const items = a.alloc(Item, wires.len) catch return;
        for (wires, items) |w, *it| it.* = .{ .pk = w.run_id, .run = row.project(w) };
        std.mem.sort(Item, items, {}, newer);
        self.items = items;
        self.publishes += 1;
    }

    /// The screen's first rows, in the common format, plus the counts the host
    /// can derive from what it was given.
    pub fn frame(self: *Host, q: abi.Query, out: *abi.Buffers) void {
        out.frame = std.mem.zeroes(abi.Frame);
        for (self.items) |it| {
            out.frame.counts[it.run.status] += 1;
            if (q.status != abi.c.LV_ALL and q.status != it.run.status) continue;
            out.frame.total += 1;
            if (out.frame.total <= q.first or out.frame.row_count >= q.count) continue;
            const at: usize = out.frame.text_len;
            @memcpy(out.text[at..][0..it.pk.len], it.pk);
            @memcpy(out.text[at + it.pk.len ..][0..it.run.title.len], it.run.title);
            out.rows[out.frame.row_count] = .{
                .id_off = @intCast(at),
                .id_len = @intCast(it.pk.len),
                .title_off = @intCast(at + it.pk.len),
                .title_len = @intCast(it.run.title.len),
                .updated_ms = it.run.updated_ms,
                .status = it.run.status,
                .reserved = 0,
            };
            out.frame.row_count += 1;
            out.frame.text_len = at + it.pk.len + it.run.title.len;
        }
    }
};

fn newer(_: void, a: Item, b: Item) bool {
    if (a.run.updated_ms != b.run.updated_ms) return a.run.updated_ms > b.run.updated_ms;
    return std.mem.lessThan(u8, a.pk, b.pk);
}
