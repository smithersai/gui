//! PORT-4234 bench. Host: `zig build test` / `zig build -Doptimize=ReleaseFast`.
//! Device archive: `zig build -Dtarget=aarch64-ios -Doptimize=ReleaseFast`
//! (sqlite3_* stays undefined; the Xcode app link supplies libsqlite3.tbd).
const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const ios = target.result.os.tag == .ios;

    const device_mod = b.createModule(.{
        .root_source_file = b.path("src/device.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    const lib = b.addLibrary(.{ .name = "port4234", .root_module = device_mod, .linkage = .static });
    lib.installHeader(b.path("include/port4234.h"), "port4234.h");
    b.installArtifact(lib);
    if (ios) return;

    // The baselines are the repository's own files, compiled in place.
    const cache = b.createModule(.{
        .root_source_file = b.path("../../libsmithers/src/core/cache.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    const poc = b.createModule(.{
        .root_source_file = b.path("../../poc/zig-sqlite-ios/src/sqlite_poc.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    const imports = &[_]std.Build.Module.Import{
        .{ .name = "production_cache", .module = cache },
        .{ .name = "sqlite_poc", .module = poc },
    };
    const main_mod = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
        .imports = imports,
    });
    main_mod.linkSystemLibrary("sqlite3", .{});
    b.installArtifact(b.addExecutable(.{ .name = "port4234", .root_module = main_mod }));

    const test_mod = b.createModule(.{
        .root_source_file = b.path("src/tests.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
        .imports = imports,
    });
    test_mod.linkSystemLibrary("sqlite3", .{});
    const tests = b.addTest(.{ .root_module = test_mod });
    b.step("test", "Correctness, corruption and negative-control tests")
        .dependOn(&b.addRunArtifact(tests).step);
}
