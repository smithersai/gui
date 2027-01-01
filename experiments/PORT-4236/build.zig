const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    // The existing PoC client is used unmodified by every WebSocket lane.
    const ws_pty = b.createModule(.{
        .root_source_file = .{ .cwd_relative = b.pathFromRoot("../../poc/zig-ws-pty/src/root.zig") },
        .target = target,
        .optimize = optimize,
    });

    const steps = .{
        .{ "bench", "src/bench.zig", "Measure every lane: zig build bench -- [test] [seeds]" },
        .{ "vt-dump", "src/vt_dump.zig", "Decode a byte stream from stdin" },
    };
    inline for (steps) |s| {
        const exe = b.addExecutable(.{ .name = s[0], .root_module = module(b, s[1], target, optimize, ws_pty) });
        b.installArtifact(exe);
        const run = b.addRunArtifact(exe);
        if (b.args) |args| run.addArgs(args);
        b.step(s[0], s[2]).dependOn(&run.step);
    }

    const tests = b.addTest(.{ .root_module = module(b, "test/tests.zig", target, optimize, ws_pty) });
    tests.root_module.addImport("sync_term", module(b, "src/root.zig", target, optimize, ws_pty));
    b.step("test", "Codec, decoder, predictor and end-to-end tests").dependOn(&b.addRunArtifact(tests).step);
}

fn module(b: *std.Build, path: []const u8, target: std.Build.ResolvedTarget, optimize: std.builtin.OptimizeMode, ws_pty: *std.Build.Module) *std.Build.Module {
    return b.createModule(.{
        .root_source_file = b.path(path),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
        .imports = &.{.{ .name = "ws_pty", .module = ws_pty }},
    });
}
