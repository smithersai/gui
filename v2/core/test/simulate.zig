//! One client, one host and a bad network. Whatever happens in between, the client must end up
//! with what the host has.
const std = @import("std");
const core_module = @import("core");
const check = @import("check.zig");
const generate = @import("generate.zig");
const host_file = @import("host.zig");
const Core = core_module.Core;
const Host = host_file.Host;
const scopes = host_file.scopes;
const Allocator = std.mem.Allocator;

const Simulation = struct {
    gpa: Allocator,
    random: std.Random,
    core: *Core,
    host: *Host,
    open: [scopes.len]?u32 = @splat(null),
    now: u64 = 0,
    /// A frame got lost while the socket stayed open. Real sockets do not do that.
    lossy: bool = false,

    /// Gives up to `count` frames to the client. A lost one shows as a gap later.
    fn deliver(self: *Simulation, count: usize) !void {
        for (0..count) |_| {
            if (self.host.wire.items.len == 0) return;
            const frame = self.host.wire.orderedRemove(0);
            const page = std.mem.startsWith(u8, frame, "{\"t\":\"page\"");
            const early = self.core.link.state != .live or !self.core.link.snapshot;
            if (self.lossy and !page and !early and self.random.uintLessThan(u8, 40) == 0) {
                if (!std.mem.startsWith(u8, frame, "{\"t\":\"done\"")) continue;
            }
            const before = check.digest(self.core);
            self.core.ingest(frame) catch |err| {
                // The only error a correct host can cause is the gap of a lost frame.
                if (err != error.Order or !self.lossy) return err;
                if (before != check.digest(self.core)) return error.HalfApplied;
                return self.disconnect();
            };
            try check.invariants(self.gpa, self.core);
            if (self.random.uintLessThan(u8, 4) != 0) try self.drain();
        }
    }

    fn drain(self: *Simulation) !void {
        while (try self.core.nextOut()) |frame| {
            if (self.core.link.state == .closed) return error.SentWhileClosed;
            try self.host.receive(frame);
        }
    }

    fn connect(self: *Simulation) !void {
        if (self.core.link.state != .closed) return;
        self.now = @max(self.now, self.core.link.retryAt());
        try self.core.opened("token");
        try self.drain();
    }

    fn disconnect(self: *Simulation) void {
        self.host.disconnect();
        self.now += self.random.uintLessThan(u64, 20_000);
        self.core.closed(self.now, self.random.int(u32));
    }

    fn step(self: *Simulation) !void {
        const random = self.random;
        const which = random.uintLessThan(usize, scopes.len);
        switch (random.uintLessThan(u8, 40)) {
            0...17 => {
                try self.host.step();
                // A host that lost its history has also lost its sockets.
                if (!self.host.connected and self.core.link.state != .closed) self.disconnect();
            },
            18...29 => try self.deliver(random.uintLessThan(usize, 6)),
            30 => if (self.core.link.state != .closed) self.disconnect(),
            31...32 => try self.connect(),
            33 => if (self.open[which]) |timeline| {
                if (random.uintLessThan(u8, 4) != 0) return;
                self.core.closeTimeline(timeline);
                self.open[which] = null;
            },
            34 => self.open[which] = try self.core.openTimeline(scopes[which]),
            35 => if (self.open[which]) |timeline| {
                _ = self.core.moreTimeline(timeline);
            },
            36 => if (self.open[which]) |timeline| {
                _ = try self.core.say(timeline, if (random.boolean()) " hello\n" else "**hi** \"there\"", "test");
            },
            37 => _ = try self.core.op("space.touch", "{\"x\":[1,2]}"),
            38 => {
                const ops = self.core.ops.list.items;
                if (ops.len > 0) self.core.forget(ops[random.uintLessThan(usize, ops.len)].number);
            },
            else => try self.look(which),
        }
        try check.invariants(self.gpa, self.core);
        if (self.core.link.state != .closed and random.boolean()) try self.drain();
    }

    /// What a view does: it measures rows, asks for places and reads spans.
    fn look(self: *Simulation, which: usize) !void {
        const timeline = self.open[which] orelse return;
        const rows = self.core.timelineAt(timeline).?.rows.items;
        if (rows.len == 0) return;
        const at = self.random.uintLessThan(usize, rows.len);
        const row = rows[at];
        self.core.measured(timeline, row.key, self.random.float(f32) * 300);
        if (self.core.rowIndex(timeline, row.key) != @as(u32, @intCast(at))) return error.KeyMoved;
        const y = self.core.rowY(timeline, @intCast(at));
        const found = self.core.rowAtY(timeline, y);
        if (rows[at].height > 0 and found != at) return error.WrongRow;
        var spans: [16]core_module.abi.Span = undefined;
        _ = self.core.spans(row.item, row.off, row.len, &spans);
        if (self.random.uintLessThan(u8, 10) == 0) self.core.widthChanged(timeline);
    }

    /// Lets everything arrive. Afterwards nothing may be left to say on either side.
    fn settle(self: *Simulation) !void {
        if (self.lossy) for (self.host.items.items) |*item| {
            // The end of an item tells its length, and that shows lost text.
            if (!item.gone and item.live) try self.host.finish(item);
        };
        self.lossy = false;
        self.host.lossy = false;
        // Lost frames show with the next one, so there has to be a next one.
        for (0..2) |_| {
            try self.host.addItem(0, "note", "", "");
            try self.quiet();
            if (self.core.link.state != .closed) self.disconnect();
            try self.quiet();
        }
    }

    fn quiet(self: *Simulation) !void {
        for (0..200) |_| {
            try self.connect();
            try self.drain();
            if (self.host.wire.items.len == 0) return;
            self.deliver(self.host.wire.items.len) catch |err| {
                if (err != error.Order) return err;
                self.disconnect(); // The gap of a frame that was lost before.
            };
        }
        return error.NeverQuiet;
    }

    fn compare(self: *Simulation) !void {
        for (0..self.core.tables.len) |table| try self.compareTable(table);
        for (self.open, 0..) |handle, scope| {
            if (handle) |timeline| try self.compareTimeline(timeline, scope);
        }
        for (self.core.ops.list.items) |op| if (op.state == .waiting) return error.NeverAnswered;
    }

    fn compareTable(self: *Simulation, number: usize) !void {
        const table = self.core.tableOf(@intCast(number)).?;
        var expected: usize = 0;
        for (self.host.rows.items) |row| {
            if (row.gone or row.table != number) continue;
            expected += 1;
            const found = table.find(&self.core.blob, self.core.hash(row.id), row.id) orelse return error.RowMissing;
            if (table.rows.items(.rev)[found] != row.rev) return error.RowStale;
            if (table.rows.items(.at)[found] != row.at) return error.RowStale;
        }
        if (expected != table.count()) return error.RowTooMany;
    }

    fn compareTimeline(self: *Simulation, handle: u32, scope: usize) !void {
        const core = self.core;
        const timeline = core.timelineAt(handle).?;
        var place: usize = 0;
        for (self.host.items.items) |item| {
            if (item.gone or item.scope != scope) continue;
            if (item.n < timeline.floor) continue; // `more` is true then, as an invariant.
            if (place == timeline.order.items.len) return error.ItemMissing;
            const have = core.items.rows.get(timeline.order.items[place]);
            place += 1;
            if (have.flags.local or have.n != item.n) return error.ItemMissing;
            if (!std.mem.eql(u8, core.blob.get(have.id), item.id)) return error.ItemWrong;
            if (have.rev != item.rev or have.flags.live != item.live) return error.ItemStale;
            if (!std.mem.eql(u8, have.text.items, item.text.items)) return error.TextWrong;
        }
        // Behind the items of the host only messages that failed may be left.
        for (timeline.order.items[place..]) |slot| {
            const flags = core.items.rows.items(.flags)[slot];
            if (!flags.local or !flags.failed) return error.LeftOver;
        }
    }
};

pub fn run(gpa: Allocator, seed: u64, steps: usize) !void {
    var arena: std.heap.ArenaAllocator = .init(gpa);
    defer arena.deinit();
    var prng: std.Random.DefaultPrng = .init(seed);
    const random = prng.random();
    var host: Host = .{ .arena = arena.allocator(), .random = random };
    const core = try Core.create(gpa, random.array(u8, 16));
    defer core.destroy();
    var simulation: Simulation = .{
        .gpa = gpa,
        .random = random,
        .core = core,
        .host = &host,
        .lossy = random.uintLessThan(u8, 3) == 0,
    };
    host.lossy = simulation.lossy;
    host.repeats_items = random.boolean();
    for (0..steps) |_| try simulation.step();
    try simulation.settle();
    try simulation.compare();
}
