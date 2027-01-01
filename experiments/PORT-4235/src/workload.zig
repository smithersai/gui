//! Deterministic input and the independent oracle every contender is held to.
const std = @import("std");
const abi = @import("abi.zig");
const row = @import("row.zig");

const words = [_][]const u8{
    "Refactor auth middleware",    "Fix \"flaky\" checkout test", "Überprüfung der Rechnungen",
    "Migrate billing to v2",       "修复登录页面",          "Ship onboarding 🚀",
    "Investigate p99\\regression", "Update deps\tweekly",
};
const statuses = [_][]const u8{ "waiting-approval", "failed", "running", "queued", "finished", "paused" };

pub const Gen = struct {
    arena: std.heap.ArenaAllocator,
    prng: std.Random.DefaultPrng,
    clock: i64 = 1_776_000_000_000,

    pub fn init(gpa: std.mem.Allocator, seed: u64) Gen {
        return .{ .arena = .init(gpa), .prng = .init(seed) };
    }
    pub fn deinit(self: *Gen) void {
        self.arena.deinit();
    }

    /// One upsert for run `n`, a few seconds newer than the previous one.
    pub fn run(self: *Gen, n: usize) !abi.Delta {
        const r = self.prng.random();
        self.clock += r.intRangeAtMost(i64, 0, 4000); // equal timestamps happen
        const roll = r.uintLessThan(u8, 100);
        const s: usize = if (roll < 2) 0 else if (roll < 5) 1 else if (roll < 15) 2 else if (roll < 20) 3 else if (roll < 98) 4 else 5;
        return self.make(n, statuses[s], self.clock);
    }

    pub fn make(self: *Gen, n: usize, status: []const u8, updated: i64) !abi.Delta {
        const a = self.arena.allocator();
        const pk = try std.fmt.allocPrint(a, "run_{x:0>12}", .{n *% 0x9E3779B1});
        const title = try std.fmt.allocPrint(a, "{s} #{d}", .{ words[n % words.len], n });
        const json = try std.json.Stringify.valueAlloc(a, .{
            .run_id = pk,
            .engine_id = "eng_7f3a",
            .workspace_id = "ws_19c2",
            .workflow_slug = "implement-and-review",
            .status = status,
            .created_at = updated - 60_000,
            .updated_at = updated,
            .started_at = updated - 50_000,
            .finished_at = @as(?i64, null),
            .summary = title,
        }, .{});
        return abi.upsert(pk, json);
    }

    pub fn snapshot(self: *Gen, n: usize) ![]abi.Delta {
        const out = try self.arena.allocator().alloc(abi.Delta, n);
        for (out, 0..) |*d, i| d.* = try self.run(i);
        return out;
    }

    /// Live traffic: updates to existing runs, 5% new runs, 3% deletes.
    pub fn live(self: *Gen, population: *usize, n: usize) ![]abi.Delta {
        const out = try self.arena.allocator().alloc(abi.Delta, n);
        for (out) |*d| {
            const r = self.prng.random();
            const roll = r.uintLessThan(u8, 100);
            const pick = r.uintLessThan(usize, population.*);
            if (roll < 5) {
                d.* = try self.run(population.*);
                population.* += 1;
            } else if (roll < 8) {
                d.* = abi.delete(abi.pkOf(try self.run(pick)));
            } else d.* = try self.run(pick);
        }
        return out;
    }
};

/// The obviously correct answer: a map, rebuilt into a full sort on demand.
pub const Oracle = struct {
    arena: std.heap.ArenaAllocator,
    rows: std.StringHashMap(row.Run),

    pub fn init(gpa: std.mem.Allocator) Oracle {
        return .{ .arena = .init(gpa), .rows = .init(gpa) };
    }
    pub fn deinit(self: *Oracle) void {
        self.rows.deinit();
        self.arena.deinit();
    }
    pub fn apply(self: *Oracle, deltas: []const abi.Delta) !void {
        const a = self.arena.allocator();
        for (deltas) |d| {
            if (abi.jsonOf(d)) |j| {
                const run = row.decode(a, j) catch continue;
                const slot = try self.rows.getOrPut(abi.pkOf(d));
                if (!slot.found_existing) slot.key_ptr.* = try a.dupe(u8, abi.pkOf(d));
                slot.value_ptr.* = .{ .title = try a.dupe(u8, run.title), .status = run.status, .updated_ms = run.updated_ms };
            } else _ = self.rows.remove(abi.pkOf(d));
        }
    }

    const Pair = struct { pk: []const u8, run: row.Run };
    fn newer(_: void, a: Pair, b: Pair) bool {
        if (a.run.updated_ms != b.run.updated_ms) return a.run.updated_ms > b.run.updated_ms;
        return std.mem.lessThan(u8, a.pk, b.pk);
    }

    pub const Verdict = struct {
        /// Visible slots showing the wrong run or stale content.
        wrong_rows: u32 = 0,
        expected_rows: u32 = 0,
        counts_ok: bool = true,
        pub fn ok(v: Verdict) bool {
            return v.wrong_rows == 0 and v.counts_ok;
        }
    };

    pub fn check(self: *Oracle, gpa: std.mem.Allocator, q: abi.Query, b: *const abi.Buffers) !Verdict {
        var list: std.ArrayList(Pair) = .empty;
        defer list.deinit(gpa);
        var counts: [abi.status_count]u32 = @splat(0);
        var it = self.rows.iterator();
        while (it.next()) |e| {
            counts[e.value_ptr.status] += 1;
            if (q.status == abi.c.LV_ALL or q.status == e.value_ptr.status)
                try list.append(gpa, .{ .pk = e.key_ptr.*, .run = e.value_ptr.* });
        }
        std.mem.sort(Pair, list.items, {}, newer);
        const first = @min(q.first, list.items.len);
        const want = list.items[first..@min(list.items.len, first + q.count)];
        var v: Verdict = .{ .expected_rows = @intCast(want.len) };
        v.counts_ok = b.frame.total == list.items.len and std.mem.eql(u32, &counts, &b.frame.counts);
        for (want, 0..) |w, i| {
            const good = i < b.frame.row_count and std.mem.eql(u8, w.pk, b.id(i)) and
                std.mem.eql(u8, w.run.title, b.title(i)) and
                w.run.updated_ms == b.rows[i].updated_ms and w.run.status == b.rows[i].status;
            if (!good) v.wrong_rows += 1;
        }
        if (b.frame.row_count > want.len) v.wrong_rows += b.frame.row_count - @as(u32, @intCast(want.len));
        return v;
    }
};
