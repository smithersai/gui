//! `zig build fuzz -Dseconds=N -Dseed=N`. Every round is a function of its seed, so a failure can
//! be repeated with the seed that it prints.
const std = @import("std");
const generate = @import("generate.zig");
const hostile = @import("hostile.zig");
const simulate = @import("simulate.zig");

/// A crash also tells its seed.
pub const panic = std.debug.FullPanic(crash);
var current: u64 = 0;

fn crash(message: []const u8, address: ?usize) noreturn {
    std.debug.print("seed {d} crashed\n", .{current});
    std.debug.defaultPanic(message, address);
}

pub fn main(init: std.process.Init) !void {
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    const seconds = if (args.len > 1) try std.fmt.parseInt(u32, args[1], 10) else 10;
    const first = if (args.len > 2) try std.fmt.parseInt(u64, args[2], 10) else 1;
    const start = std.Io.Clock.awake.now(init.io);
    var seed = first;
    var splits: usize = 0;
    while (start.untilNow(init.io, .awake).toSeconds() < seconds) : (seed +%= 1) {
        current = seed;
        round(seed, &splits) catch |err| {
            std.debug.print("seed {d}: {t}\n", .{ seed, err });
            std.process.exit(1);
        };
    }
    std.debug.print("fuzz: {d} rounds from seed {d}, no failure ({d} split texts, {d} sessions, {d} hostile frames)\n", .{
        seed -% first, first, splits, seed -% first, (seed -% first) * 300,
    });
}

fn round(seed: u64, splits: *usize) !void {
    var debug: std.heap.DebugAllocator(.{}) = .init;
    const gpa = debug.allocator();
    {
        var prng: std.Random.DefaultPrng = .init(seed);
        for (0..20) |_| {
            try generate.splits(gpa, prng.random(), 300);
            try hostile.texts(gpa, prng.random());
        }
        splits.* += 20;
        try simulate.run(gpa, seed, 250);
        try hostile.run(gpa, seed, 300);
    }
    if (debug.deinit() == .leak) return error.Leak;
}
