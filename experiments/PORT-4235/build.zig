const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const tsan = b.option(bool, "tsan", "Build the C host demo with ThreadSanitizer") orelse false;

    // The shipped core and the shipped PoC, imported by path and unmodified.
    const smithers = b.createModule(.{
        .root_source_file = b.path("../../libsmithers/src/main.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    smithers.linkSystemLibrary("sqlite3", .{});
    if (target.result.os.tag == .linux) smithers.linkSystemLibrary("util", .{});
    const poc = b.createModule(.{
        .root_source_file = b.path("../../poc/zig-swift-ffi/src/ffi_poc.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });

    const step_test = b.step("test", "Run unit, oracle and negative-control tests");
    const tests = b.addTest(.{ .root_module = module(b, "src/tests.zig", target, optimize) });
    tests.root_module.addImport("libsmithers", smithers);
    step_test.dependOn(&b.addRunArtifact(tests).step);

    const bench = b.addExecutable(.{ .name = "bench", .root_module = module(b, "src/bench.zig", target, optimize) });
    bench.root_module.addImport("libsmithers", smithers);
    bench.root_module.addImport("ffi_poc", poc);
    b.installArtifact(bench);

    // Static library a Swift or C host links, plus the C reference host.
    const lib_mod = module(b, "src/liveview.zig", target, optimize);
    if (tsan) lib_mod.sanitize_thread = true;
    const lib = b.addLibrary(.{ .name = "liveview", .root_module = lib_mod });
    lib.installHeader(b.path("include/liveview.h"), "liveview.h");
    const install_lib = b.addInstallArtifact(lib, .{});
    b.getInstallStep().dependOn(&install_lib.step);
    b.step("lib", "Build only the static library (use with -Dtarget=aarch64-ios)").dependOn(&install_lib.step);

    const demo = b.addExecutable(.{ .name = "demo", .root_module = b.createModule(.{
        .target = target,
        .optimize = optimize,
        .link_libc = true,
        .sanitize_thread = tsan,
    }) });
    demo.root_module.addCSourceFile(.{ .file = b.path("host/demo.c"), .flags = &.{ "-std=c11", "-Wall", "-Wextra", "-Werror" } });
    demo.root_module.addIncludePath(b.path("include"));
    demo.root_module.linkLibrary(lib);
    b.installArtifact(demo);
    b.step("demo", "Run the C host demo").dependOn(&b.addRunArtifact(demo).step);
}

fn module(b: *std.Build, path: []const u8, target: std.Build.ResolvedTarget, optimize: std.builtin.OptimizeMode) *std.Build.Module {
    const m = b.createModule(.{ .root_source_file = b.path(path), .target = target, .optimize = optimize, .link_libc = true });
    m.addIncludePath(b.path("include"));
    return m;
}
