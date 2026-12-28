//! A short, fixed run of what `zig build fuzz` does for as long as it is told to. It is a binary
//! of its own in safe mode: every assertion is on, and it runs next to the other tests.
const std = @import("std");
const hostile = @import("hostile.zig");
const simulate = @import("simulate.zig");
const gpa = std.testing.allocator;

test "a client on a bad network ends up with the state of the host" {
    for (0..600) |seed| simulate.run(gpa, seed, 300) catch |err| {
        std.debug.print("simulation seed {d}: {t}\n", .{ seed, err });
        return err;
    };
}

test "hostile frames never crash, leak or apply in part" {
    for (0..400) |seed| hostile.run(gpa, seed, 400) catch |err| {
        std.debug.print("hostile seed {d}: {t}\n", .{ seed, err });
        return err;
    };
}

test "random text never puts a span out of place" {
    var prng: std.Random.DefaultPrng = .init(1);
    for (0..20_000) |_| try hostile.texts(gpa, prng.random());
}
