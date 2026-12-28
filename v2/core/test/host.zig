//! A small, simple host. It keeps its whole state in plain lists and knows nothing about the
//! core. The simulation compares the two after any number of lost connections.
const std = @import("std");
const core_module = @import("core");
const generate = @import("generate.zig");
const Allocator = std.mem.Allocator;

pub const scopes = [_][]const u8{ "s_1", "r_1/build" };
const kinds = [_][]const u8{ "you", "say", "say", "say", "run", "view", "ask", "note", "tool" };
const tables = [_][]const u8{ "space", "run", "view", "ask", "agent", "route", "plugin" };

pub const Item = struct {
    id: []const u8,
    scope: usize,
    n: u64,
    rev: u64,
    kind: []const u8,
    live: bool,
    cid: []const u8,
    text: std.ArrayList(u8) = .empty,
    gone: bool = false,
};

pub const TableRow = struct { table: usize, id: []const u8, rev: u64, at: u64, gone: bool = false };

/// A `rows` frame that a resume may ask for again. `bare` is the same frame without items.
const Frame = struct { cursor: u64, bytes: []const u8, bare: []const u8 };

pub const Host = struct {
    /// Everything lives as long as the simulation.
    arena: Allocator,
    random: std.Random,
    epoch: u32 = 1,
    cursor: u64 = 1,
    next: u64 = 1,
    items: std.ArrayList(Item) = .empty,
    rows: std.ArrayList(TableRow) = .empty,
    log: std.ArrayList(Frame) = .empty,
    /// How many of the last `rows` frames a resume can still get.
    keep: usize = 12,
    /// Rule 7: the rows that a resume brings have no items, and an item that has ended never
    /// changes. When this is true the host is kinder: it repeats items, and changes any of them.
    repeats_items: bool = false,
    /// Text goes missing although the socket stays open.
    lossy: bool = false,
    answers: std.StringHashMapUnmanaged([]const u8) = .empty,

    connected: bool = false,
    welcomed: bool = false,
    watched: [scopes.len]bool = @splat(false),
    wire: std.ArrayList([]const u8) = .empty,

    fn print(self: *Host, comptime format: []const u8, args: anytype) ![]const u8 {
        return std.fmt.allocPrint(self.arena, format, args);
    }

    fn quoted(self: *Host, bytes: []const u8) ![]const u8 {
        var out: std.ArrayList(u8) = .empty;
        // The standard encoder, so that the core's decoder has an independent partner.
        const raw = try std.json.Stringify.valueAlloc(self.arena, bytes, .{ .escape_unicode = self.random.boolean() });
        try out.appendSlice(self.arena, raw);
        return out.items;
    }

    fn send(self: *Host, bytes: []const u8) !void {
        if (self.connected and self.welcomed) try self.wire.append(self.arena, bytes);
    }

    fn itemJson(self: *Host, item: *const Item) ![]const u8 {
        const cid = if (item.cid.len == 0) "" else try self.print(",\"cid\":\"{s}\"", .{item.cid});
        return self.print("{{\"scope\":\"{s}\",\"n\":{d},\"kind\":\"{s}\",\"len\":{d},\"live\":{},\"rev\":{d}{s}}}", .{
            scopes[item.scope], item.n, item.kind, item.text.items.len, item.live, item.rev, cid,
        });
    }

    fn putItem(self: *Host, item: *const Item) ![]const u8 {
        return self.print("[\"item\",\"{s}\",{d},{s}]", .{ item.id, item.rev, try self.itemJson(item) });
    }

    fn putRow(self: *Host, row: *const TableRow) ![]const u8 {
        return self.print("[\"{s}\",\"{s}\",{d},{{\"at\":{d},\"rev\":{d}}}]", .{ tables[row.table], row.id, row.rev, row.at, row.rev });
    }

    /// Every client gets every `rows` frame, whatever it watches, because the cursor counts them.
    fn publish(self: *Host, puts: []const u8, dels: []const u8) !void {
        self.cursor += 1;
        const bytes = try self.print("{{\"t\":\"rows\",\"cursor\":{d},\"full\":false,\"put\":[{s}],\"del\":[{s}]}}", .{ self.cursor, puts, dels });
        const kept = if (std.mem.startsWith(u8, puts, "[\"item\"")) "" else puts;
        const bare = try self.print("{{\"t\":\"rows\",\"cursor\":{d},\"full\":false,\"put\":[{s}],\"del\":[{s}]}}", .{ self.cursor, kept, dels });
        try self.log.append(self.arena, .{ .cursor = self.cursor, .bytes = bytes, .bare = bare });
        try self.send(bytes);
        if (self.random.uintLessThan(u8, 10) == 0) try self.send(bytes); // A duplicate.
    }

    fn sendText(self: *Host, item: *const Item, from: usize) !void {
        if (!self.watched[item.scope]) return;
        try self.send(try self.print("{{\"t\":\"text\",\"item\":\"{s}\",\"at\":{d},\"s\":{s}}}", .{ item.id, from, try self.quoted(item.text.items[from..]) }));
    }

    // Work that happens on the host.

    pub fn addItem(self: *Host, scope: usize, kind: []const u8, cid: []const u8, text: []const u8) !void {
        const number = self.next;
        self.next += 1 + self.random.uintLessThan(u64, 3); // `n` may have gaps.
        const live = std.mem.eql(u8, kind, "say") and self.random.boolean();
        try self.items.append(self.arena, .{
            .id = try self.print("i_{d}", .{number}),
            .scope = scope,
            .n = number,
            .rev = 1,
            .kind = kind,
            .live = live,
            .cid = cid,
        });
        const item = &self.items.items[self.items.items.len - 1];
        try item.text.appendSlice(self.arena, text);
        try self.publish(try self.putItem(item), "");
        if (text.len > 0) try self.sendText(item, 0);
    }

    pub fn step(self: *Host) !void {
        const random = self.random;
        switch (random.uintLessThan(u8, 20)) {
            0...1 => {
                const kind = kinds[random.uintLessThan(usize, kinds.len)];
                try self.addItem(random.uintLessThan(usize, scopes.len), kind, "", "");
            },
            2...11 => {
                const item = self.pick() orelse return;
                if (!item.live) return;
                const from = item.text.items.len;
                try generate.text(self.arena, random, from + 1 + random.uintLessThan(usize, 60), &item.text);
                if (item.text.items.len == from) return;
                // Sometimes the frame starts earlier than what is new.
                const early = generate.boundary(item.text.items, from - random.uintAtMost(usize, @min(from, 9)));
                if (!self.lossy or random.uintLessThan(u8, 12) != 0) try self.sendText(item, @min(early, from));
            },
            12...14 => {
                const item = self.pick() orelse return;
                if (!item.live and !self.repeats_items) return;
                item.rev += 1;
                item.live = item.live and random.uintLessThan(u8, 3) != 0;
                try self.publish(try self.putItem(item), "");
            },
            15 => {
                const item = self.pick() orelse return;
                if (random.uintLessThan(u8, 3) != 0) return;
                item.gone = true;
                try self.publish("", try self.print("[\"item\",\"{s}\"]", .{item.id}));
            },
            16...18 => try self.changeTable(),
            else => if (random.uintLessThan(u8, 25) == 0) {
                // The host lost its history. Ids start over.
                self.epoch += 1;
                self.cursor = 1;
                self.next = 1;
                self.items.clearRetainingCapacity();
                self.rows.clearRetainingCapacity();
                self.log.clearRetainingCapacity();
                self.answers.clearRetainingCapacity();
                self.disconnect();
            },
        }
    }

    /// Ends an item. Its row then tells the length of the whole text.
    pub fn finish(self: *Host, item: *Item) !void {
        item.live = false;
        item.rev += 1;
        try self.publish(try self.putItem(item), "");
    }

    fn pick(self: *Host) ?*Item {
        if (self.items.items.len == 0) return null;
        const recent = @min(self.items.items.len, 6);
        const at = self.items.items.len - 1 - self.random.uintLessThan(usize, recent);
        return if (self.items.items[at].gone) null else &self.items.items[at];
    }

    fn changeTable(self: *Host) !void {
        const random = self.random;
        const table = random.uintLessThan(usize, tables.len);
        const id = try self.print("x_{d}", .{random.uintLessThan(u8, 6)});
        const at = random.uintLessThan(u64, 4);
        for (self.rows.items) |*row| {
            if (row.table != table or !std.mem.eql(u8, row.id, id)) continue;
            row.rev += 1;
            row.at = at;
            row.gone = !row.gone and random.uintLessThan(u8, 3) == 0;
            const gone = try self.print("[\"{s}\",\"{s}\"]", .{ tables[table], id });
            return if (row.gone) self.publish("", gone) else self.publish(try self.putRow(row), "");
        }
        try self.rows.append(self.arena, .{ .table = table, .id = id, .rev = 1, .at = at });
        try self.publish(try self.putRow(&self.rows.items[self.rows.items.len - 1]), "");
    }

    // The connection.

    pub fn disconnect(self: *Host) void {
        self.connected = false;
        self.welcomed = false;
        self.watched = @splat(false);
        self.wire.clearRetainingCapacity();
    }

    /// Reads one frame of the client with the standard parser.
    pub fn receive(self: *Host, bytes: []const u8) !void {
        const frame = (try std.json.parseFromSliceLeaky(std.json.Value, self.arena, bytes, .{})).object;
        const name = frame.get("t").?.string;
        if (std.mem.eql(u8, name, "hello")) return self.greet(frame);
        std.debug.assert(self.welcomed);
        if (std.mem.eql(u8, name, "watch")) return self.watch(frame);
        if (std.mem.eql(u8, name, "unwatch")) {
            self.watched[scopeOf(frame.get("scope").?.string)] = false;
        } else if (std.mem.eql(u8, name, "need")) {
            const at: usize = @intCast(frame.get("at").?.integer);
            for (self.items.items) |*item| {
                if (item.gone or !std.mem.eql(u8, item.id, frame.get("item").?.string)) continue;
                if (at < item.text.items.len) try self.sendText(item, at);
            }
        } else if (std.mem.eql(u8, name, "op")) {
            try self.operate(frame);
        } else unreachable;
    }

    fn scopeOf(name: []const u8) usize {
        for (scopes, 0..) |scope, at| if (std.mem.eql(u8, scope, name)) return at;
        unreachable;
    }

    fn welcome(self: *Host, cursor: u64) !void {
        try self.send(try self.print("{{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e{d}\",\"cursor\":{d}}}", .{ self.epoch, cursor }));
    }

    fn greet(self: *Host, frame: std.json.ObjectMap) !void {
        self.connected = true;
        self.welcomed = true;
        if (frame.get("resume")) |value| {
            const from: u64 = @intCast(value.object.get("cursor").?.integer);
            const same = std.mem.eql(u8, value.object.get("epoch").?.string, try self.print("e{d}", .{self.epoch}));
            const oldest = self.cursor - @min(self.cursor, self.keep);
            if (same and from >= oldest and from <= self.cursor) {
                try self.welcome(from);
                for (self.log.items) |one| {
                    if (one.cursor > from) try self.send(if (self.repeats_items) one.bytes else one.bare);
                }
                return;
            }
        }
        try self.welcome(self.cursor);
        var puts: std.ArrayList(u8) = .empty;
        for (self.rows.items) |*row| {
            if (row.gone) continue;
            if (puts.items.len > 0) try puts.append(self.arena, ',');
            try puts.appendSlice(self.arena, try self.putRow(row));
        }
        try self.send(try self.print("{{\"t\":\"rows\",\"cursor\":{d},\"full\":true,\"put\":[{s}],\"del\":[]}}", .{ self.cursor, puts.items }));
    }

    fn watch(self: *Host, frame: std.json.ObjectMap) !void {
        const scope = scopeOf(frame.get("scope").?.string);
        self.watched[scope] = true;
        const before: u64 = if (frame.get("before")) |value| @intCast(value.integer) else std.math.maxInt(u64);
        const limit = 1 + self.random.uintLessThan(usize, 5); // A host may send less than asked for.
        var chosen: std.ArrayList([]const u8) = .empty;
        var more = false;
        var at = self.items.items.len;
        while (at > 0) {
            at -= 1;
            const item = &self.items.items[at];
            if (item.gone or item.scope != scope or item.n >= before) continue;
            more = chosen.items.len == limit;
            if (more) break;
            try chosen.append(self.arena, try self.print("[\"{s}\",{d},{s},{s}]", .{ item.id, item.rev, try self.itemJson(item), try self.quoted(item.text.items) }));
        }
        if (self.random.boolean()) std.mem.reverse([]const u8, chosen.items);
        const list = try std.mem.join(self.arena, ",", chosen.items);
        try self.send(try self.print("{{\"t\":\"page\",\"scope\":\"{s}\",\"items\":[{s}],\"more\":{}}}", .{ scopes[scope], list, more }));
    }

    /// Rule of the protocol: a repeated id gets the stored reply, and the work happens once.
    fn operate(self: *Host, frame: std.json.ObjectMap) !void {
        const id = frame.get("id").?.string;
        if (self.answers.get(id)) |reply| return self.send(reply);
        const ok = self.random.uintLessThan(u8, 4) != 0;
        const reply = try self.print("{{\"t\":\"done\",\"id\":\"{s}\",\"ok\":{}}}", .{ id, ok });
        try self.answers.put(self.arena, id, reply);
        const early = self.random.boolean();
        if (early) try self.send(reply);
        if (ok and std.mem.eql(u8, frame.get("name").?.string, "say")) {
            const args = frame.get("args").?.object;
            const text = args.get("text").?.string;
            const kept = if (self.random.boolean()) text else std.mem.trim(u8, text, " \n");
            const scope = scopeOf(args.get("scope").?.string);
            // Words to an agent that has ended start a run, whose row elsewhere has the same `cid`.
            const starts = self.random.uintLessThan(u8, 3) == 0;
            const first = self.random.boolean();
            if (starts and first) try self.addItem(scopes.len - 1 - scope, "run", id, "");
            try self.addItem(scope, "you", id, kept);
            if (starts and !first) try self.addItem(scopes.len - 1 - scope, "run", id, "");
        }
        if (!early) try self.send(reply);
    }
};
