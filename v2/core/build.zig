const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    // Safe keeps the assertions in the app, where a wrong offset must stop and not corrupt.
    const optimize = b.option(std.builtin.Optimize, "optimize", "Mode of the library (default: safe)") orelse .safe;
    const wasm_optimize = b.option(std.builtin.Optimize, "wasm-optimize", "Mode of the wasm module (default: small)") orelse .small;

    const lib = library(b, target, optimize);
    b.installArtifact(lib);

    const wasm = webassembly(b, wasm_optimize);
    const install_wasm = b.addInstallArtifact(wasm, .{ .dest_dir = .{ .override = .lib } });
    b.step("wasm", "Build smithers_core.wasm").dependOn(&install_wasm.step);

    tests(b, target, lib, wasm);
    fuzz(b, target);
    bench(b, target, wasm);
}

fn library(b: *std.Build, target: std.Build.ResolvedTarget, optimize: std.builtin.Optimize) *std.Build.Step.Compile {
    const lib = b.addLibrary(.{
        .name = "smithers_core",
        .linkage = .static,
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/c_api.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
        }),
    });
    // Swift and Clang link the archive without Zig, so it has to be complete.
    lib.bundle_compiler_rt = true;
    lib.installHeader(b.path("include/smithers_core.h"), "smithers_core.h");
    return lib;
}

fn webassembly(b: *std.Build, optimize: std.builtin.Optimize) *std.Build.Step.Compile {
    const wasm = b.addExecutable(.{
        .name = "smithers_core",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/c_api.zig"),
            .target = b.resolveTargetQuery(.{ .cpu_arch = .wasm32, .os_tag = .freestanding }),
            .optimize = optimize,
            .single_threaded = true,
            .strip = true,
        }),
    });
    wasm.entry = .disabled;
    wasm.rdynamic = true;
    wasm.export_memory = true;
    wasm.stack_size = 256 << 10;
    return wasm;
}

fn module(b: *std.Build, target: std.Build.ResolvedTarget, optimize: std.builtin.Optimize) *std.Build.Module {
    return b.createModule(.{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = optimize,
    });
}

fn program(b: *std.Build, name: []const u8, path: []const u8, target: std.Build.ResolvedTarget, optimize: std.builtin.Optimize) *std.Build.Step.Compile {
    return b.addExecutable(.{ .name = name, .root_module = b.createModule(.{
        .root_source_file = b.path(path),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
        .imports = &.{.{ .name = "core", .module = module(b, target, optimize) }},
    }) });
}

fn tests(b: *std.Build, target: std.Build.ResolvedTarget, lib: *std.Build.Step.Compile, wasm: *std.Build.Step.Compile) void {
    const step = b.step("test", "Run every test, the header check and the wasm check");
    const unit_step = b.step("test-unit", "Run the Zig tests");
    const abi_step = b.step("test-abi", "Call the static library from C");
    const wasm_step = b.step("test-wasm", "Call the wasm module from Node");
    for ([_]*std.Build.Step{ unit_step, abi_step, wasm_step }) |part| step.dependOn(part);
    const filters = b.option([]const []const u8, "test-filter", "Run only tests whose name has this text") orelse &.{};
    for ([_][]const u8{ "test/all.zig", "test/generators.zig" }, [_]std.builtin.Optimize{ .debug, .safe }) |path, mode| {
        const unit = b.addTest(.{
            .name = std.fs.path.stem(path),
            .filters = filters,
            .root_module = b.createModule(.{
                .root_source_file = b.path(path),
                .target = target,
                .optimize = mode,
                .imports = &.{.{ .name = "core", .module = module(b, target, mode) }},
            }),
        });
        unit_step.dependOn(&b.addRunArtifact(unit).step);
    }

    // A C program that sees only the header and the archive, like the Mac app does.
    const abi = b.addExecutable(.{
        .name = "abi",
        .root_module = b.createModule(.{ .target = target, .optimize = .debug, .link_libc = true }),
    });
    abi.root_module.addCSourceFile(.{ .file = b.path("test/abi.c"), .flags = &.{ "-std=c11", "-Wall", "-Wextra", "-Werror" } });
    abi.root_module.addIncludePath(b.path("include"));
    abi.root_module.linkLibrary(lib);
    const run_abi = b.addRunArtifact(abi);
    run_abi.expectExitCode(0);
    abi_step.dependOn(&run_abi.step);

    if (b.findProgram(.{ .names = &.{"node"} })) |node| {
        const run_wasm = b.addSystemCommand(&.{node});
        run_wasm.addFileArg(b.path("test/wasm.mjs"));
        run_wasm.addArtifactArg(wasm);
        run_wasm.expectExitCode(0);
        wasm_step.dependOn(&run_wasm.step);
    }
}

fn fuzz(b: *std.Build, target: std.Build.ResolvedTarget) void {
    const seconds = b.option(u32, "seconds", "How long to fuzz (default: 10)") orelse 10;
    const seed = b.option(u64, "seed", "First seed of the fuzzer (default: 1)") orelse 1;
    const mode = b.option(std.builtin.Optimize, "fuzz-optimize", "Mode of the fuzzer (default: safe)") orelse .safe;
    const exe = program(b, "fuzz", "test/fuzz.zig", target, mode);
    const run = b.addRunArtifact(exe);
    run.addArgs(&.{ b.fmt("{d}", .{seconds}), b.fmt("{d}", .{seed}) });
    run.has_side_effects = true;
    b.step("fuzz", "Fuzz for -Dseconds from -Dseed").dependOn(&run.step);
}

fn bench(b: *std.Build, target: std.Build.ResolvedTarget, wasm: *std.Build.Step.Compile) void {
    const mode = b.option(std.builtin.Optimize, "bench-optimize", "Mode of the benchmark (default: fast)") orelse .fast;
    const exe = program(b, "bench", "bench/main.zig", target, mode);
    const run = b.addRunArtifact(exe);
    run.addArtifactArg(wasm);
    run.has_side_effects = true;
    b.step("bench", "Measure and print a table").dependOn(&run.step);
}
