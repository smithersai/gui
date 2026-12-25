const std = @import("std");
const builtin = @import("builtin");

const required_zig = std.SemanticVersion{ .major = 0, .minor = 15, .patch = 2 };
const macos_deployment_target = std.SemanticVersion{ .major = 14, .minor = 0, .patch = 0 };

comptime {
    if (builtin.zig_version.order(required_zig) != .eq) {
        const msg = std.fmt.comptimePrint(
            "libsmithers requires Zig {}. You have {}. Run `zvm use {}`.",
            .{ required_zig, builtin.zig_version, required_zig },
        );
        @compileError(msg);
    }
}

pub fn build(b: *std.Build) void {
    var target = b.standardTargetOptions(.{});
    if (target.result.os.tag == .macos and target.query.os_version_min == null) {
        var query = target.query;
        query.os_version_min = .{ .semver = macos_deployment_target };
        target = b.resolveTargetQuery(query);
    }
    const optimize = b.standardOptimizeOption(.{});

    const root_mod = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
    });
    configureSQLite(b, root_mod, target);

    const lib = b.addLibrary(.{
        .linkage = .static,
        .name = "smithers",
        .root_module = root_mod,
    });

    b.installArtifact(lib);
    b.getInstallStep().dependOn(&b.addInstallHeaderFile(
        b.path("include/smithers.h"),
        "smithers.h",
    ).step);

    const daemon_mod = b.createModule(.{
        .root_source_file = b.path("src/session/daemon.zig"),
        .target = target,
        .optimize = optimize,
    });
    daemon_mod.link_libc = true;

    const daemon = b.addExecutable(.{
        .name = "smithers-session-daemon",
        .root_module = daemon_mod,
    });
    if (target.result.os.tag == .linux) daemon.linkSystemLibrary("util");
    if (target.result.os.tag == .macos) daemon.linkSystemLibrary("proc");
    // iOS targets cannot spawn child processes, so the local-PTY helper
    // binaries are macOS/Linux-only. Skip their install step for iOS.
    if (target.result.os.tag != .ios) b.installArtifact(daemon);

    const fd_passing_mod = b.createModule(.{
        .root_source_file = b.path("src/session/fd_passing.zig"),
        .target = target,
        .optimize = optimize,
    });

    const connect_mod = b.createModule(.{
        .root_source_file = b.path("cli/session-connect.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{
            .{ .name = "fd_passing", .module = fd_passing_mod },
        },
    });
    connect_mod.link_libc = true;

    const connect = b.addExecutable(.{
        .name = "smithers-session-connect",
        .root_module = connect_mod,
    });
    if (target.result.os.tag == .linux) connect.linkSystemLibrary("util");
    if (target.result.os.tag != .ios) b.installArtifact(connect);

    const connect_unit_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("cli/session-connect.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "fd_passing", .module = fd_passing_mod },
            },
        }),
    });
    connect_unit_tests.linkLibC();
    if (target.result.os.tag == .linux) connect_unit_tests.linkSystemLibrary("util");
    const run_connect_unit_tests = b.addRunArtifact(connect_unit_tests);

    const tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("test/e2e.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "libsmithers", .module = root_mod },
            },
        }),
    });
    configureSQLite(b, tests.root_module, target);

    const run_tests = b.addRunArtifact(tests);

    const devtools_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("test/devtools_stream.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "libsmithers", .module = root_mod },
            },
        }),
    });
    configureSQLite(b, devtools_tests.root_module, target);
    const run_devtools_tests = b.addRunArtifact(devtools_tests);
    const unit_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/main.zig"),
            .target = target,
            .optimize = optimize,
        }),
    });
    configureSQLite(b, unit_tests.root_module, target);
    const run_unit_tests = b.addRunArtifact(unit_tests);

    const daemon_unit_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/session/daemon.zig"),
            .target = target,
            .optimize = optimize,
        }),
    });
    daemon_unit_tests.linkLibC();
    if (target.result.os.tag == .linux) daemon_unit_tests.linkSystemLibrary("util");
    if (target.result.os.tag == .macos) daemon_unit_tests.linkSystemLibrary("proc");
    const run_daemon_unit_tests = b.addRunArtifact(daemon_unit_tests);

    // Core FFI smoke test — exercises the `smithers_core_*` extern symbols
    // declared by `src/core/ffi.zig`. Uses `test/core/ffi_smoke.zig` as
    // the root with `libsmithers` imported so the `pub export fn` bodies
    // are linked into the test binary.
    const core_ffi_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("test/core/ffi_smoke.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "libsmithers", .module = root_mod }},
        }),
    });
    configureSQLite(b, core_ffi_tests.root_module, target);
    const run_core_ffi_tests = b.addRunArtifact(core_ffi_tests);

    // Ticket 0140 real-transport integration tests. Compile + run
    // unconditionally; the tests themselves detect POC_ELECTRIC_STACK=1
    // and degrade to a passing no-op when the stack isn't up.
    const core_integration_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("test/core/integration/real_transport.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "libsmithers", .module = root_mod }},
        }),
    });
    configureSQLite(b, core_integration_tests.root_module, target);
    const run_core_integration_tests = b.addRunArtifact(core_integration_tests);

    // RealTransport against an in-process HTTP / WebSocket peer.
    const core_transport_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("test/core/local_transport.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "libsmithers", .module = root_mod }},
        }),
    });
    configureSQLite(b, core_transport_tests.root_module, target);
    const run_core_transport_tests = b.addRunArtifact(core_transport_tests);

    const test_step = b.step("test", "Run libsmithers e2e tests");
    test_step.dependOn(&run_tests.step);
    test_step.dependOn(&run_unit_tests.step);
    test_step.dependOn(&run_daemon_unit_tests.step);
    test_step.dependOn(&run_connect_unit_tests.step);
    test_step.dependOn(&run_devtools_tests.step);
    test_step.dependOn(&run_core_ffi_tests.step);
    test_step.dependOn(&run_core_integration_tests.step);
    test_step.dependOn(&run_core_transport_tests.step);
    test_step.dependOn(&(blk: {
        const integration_tests = b.addTest(.{ .root_module = b.createModule(.{
            .root_source_file = b.path("test/integration/all.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "libsmithers", .module = root_mod }},
        }) });
        configureSQLite(b, integration_tests.root_module, target);
        const run_integration_tests = b.addRunArtifact(integration_tests);
        break :blk run_integration_tests;
    }).step);

    // Dedicated integration test for the native session daemon. This test
    // drives src/session/server.zig directly (spawning the server on a
    // background thread and exchanging JSON-RPC over a UNIX socket), which
    // requires a module rooted at the test file with server.zig exposed as
    // an import. It runs as a separate artifact so its module scope does not
    // clash with the shared libsmithers root module.
    test_step.dependOn(&(blk: {
        const session_server_mod = b.createModule(.{
            .root_source_file = b.path("src/session/server.zig"),
            .target = target,
            .optimize = optimize,
        });
        session_server_mod.link_libc = true;
        if (target.result.os.tag == .linux) session_server_mod.linkSystemLibrary("util", .{});

        const session_daemon_tests = b.addTest(.{
            .root_module = b.createModule(.{
                .root_source_file = b.path("test/integration/session_daemon.zig"),
                .target = target,
                .optimize = optimize,
                .imports = &.{.{ .name = "session_server", .module = session_server_mod }},
            }),
        });
        session_daemon_tests.linkLibC();
        if (target.result.os.tag == .linux) session_daemon_tests.linkSystemLibrary("util");
        if (target.result.os.tag == .macos) session_daemon_tests.linkSystemLibrary("proc");
        const run_session_daemon_tests = b.addRunArtifact(session_daemon_tests);
        break :blk run_session_daemon_tests;
    }).step);

    // ------------------------------------------------------------------
    // JSON-RPC protocol & model aggregation benchmarks (`zig build bench`)
    // and adversarial UTF-8/JSON/ANSI fuzzer (`zig build fuzz`).
    // ------------------------------------------------------------------
    const session_protocol_mod = b.createModule(.{
        .root_source_file = b.path("src/session/protocol.zig"),
        .target = target,
        .optimize = optimize,
    });
    const model_aggregations_mod = b.createModule(.{
        .root_source_file = b.path("src/models/aggregations.zig"),
        .target = target,
        .optimize = optimize,
    });

    const bench_exe = b.addExecutable(.{
        .name = "libsmithers-protocol-bench",
        .root_module = b.createModule(.{
            .root_source_file = b.path("test/bench_protocol.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "session_protocol", .module = session_protocol_mod },
                .{ .name = "model_aggregations", .module = model_aggregations_mod },
            },
        }),
    });
    const run_bench = b.addRunArtifact(bench_exe);
    if (b.args) |args| run_bench.addArgs(args);
    const bench_step = b.step("bench", "Run JSON-RPC protocol and aggregation microbenchmarks (pass -- --smoke for CI mode)");
    bench_step.dependOn(&run_bench.step);

    const fuzz_exe = b.addExecutable(.{
        .name = "libsmithers-protocol-fuzz",
        .root_module = b.createModule(.{
            .root_source_file = b.path("test/fuzz_protocol_aggregations.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "session_protocol", .module = session_protocol_mod },
                .{ .name = "model_aggregations", .module = model_aggregations_mod },
            },
        }),
    });
    const run_fuzz = b.addRunArtifact(fuzz_exe);
    if (b.args) |args| run_fuzz.addArgs(args);
    const fuzz_step = b.step("fuzz", "Run adversarial JSON-RPC protocol and ANSI/UTF-8 aggregation fuzzer");
    fuzz_step.dependOn(&run_fuzz.step);
}

fn configureSQLite(b: *std.Build, module: *std.Build.Module, target: std.Build.ResolvedTarget) void {
    module.link_libc = true;
    if (target.result.os.tag == .macos or target.result.os.tag == .ios) {
        if (appleSdkRoot(b, target)) |sdk_root| {
            module.addLibraryPath(.{ .cwd_relative = b.pathJoin(&.{ sdk_root, "usr/lib" }) });
        }
    }
    module.linkSystemLibrary("sqlite3", .{});
}

fn appleSdkRoot(b: *std.Build, target: std.Build.ResolvedTarget) ?[]const u8 {
    // SDKROOT is the canonical signal — set by xcrun-style invocations and
    // by the iOS xcframework build script. Trust it when its libsqlite3
    // exports this target, regardless of platform.
    if (b.graph.env_map.get("SDKROOT")) |sdk_root| {
        if (sdkHasSQLite(b, sdk_root, target)) return sdk_root;
    }

    // A Command Line Tools SDK can ship a libsqlite3.tbd that lists
    // arm64e-macos but not arm64-macos (macOS 26.5 SDK). Linking against it
    // on Apple silicon fails with undefined _sqlite3_* symbols, so each
    // candidate must export this target's slice.
    //
    // The selected Xcode (xcode-select or DEVELOPER_DIR) comes first: CI
    // selects Xcode 26.3, whose SDK exports arm64-macos, while
    // /Applications/Xcode.app is a newer Xcode whose SDK does not.
    if (xcrunSdkPath(b, target)) |sdk_root| {
        if (sdkHasSQLite(b, sdk_root, target)) return sdk_root;
    }
    const candidates = [_][]const u8{
        "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk",
        "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk",
    };
    for (candidates) |sdk_root| {
        if (sdkHasSQLite(b, sdk_root, target)) return sdk_root;
    }
    return null;
}

/// The SDK path `xcrun` reports for the selected Xcode, or null when xcrun
/// is missing or fails (non-Apple hosts, no Xcode).
fn xcrunSdkPath(b: *std.Build, target: std.Build.ResolvedTarget) ?[]const u8 {
    const sdk: []const u8 = switch (target.result.os.tag) {
        .macos => "macosx",
        .ios => if (target.result.abi == .simulator) "iphonesimulator" else "iphoneos",
        else => return null,
    };
    const result = std.process.Child.run(.{
        .allocator = b.allocator,
        .argv = &.{ "xcrun", "--sdk", sdk, "--show-sdk-path" },
    }) catch return null;
    switch (result.term) {
        .Exited => |code| if (code != 0) return null,
        else => return null,
    }
    const path = std.mem.trim(u8, result.stdout, " \t\r\n");
    return if (path.len == 0) null else path;
}

fn sdkHasSQLite(b: *std.Build, sdk_root: []const u8, target: std.Build.ResolvedTarget) bool {
    const sqlite_stub = b.pathJoin(&.{ sdk_root, "usr/lib/libsqlite3.tbd" });
    const stub = std.fs.cwd().readFileAlloc(b.allocator, sqlite_stub, 4 << 20) catch return false;
    const slice = tbdTarget(b, target) orelse return true;
    return tbdExportsTarget(stub, slice);
}

/// The text-based stub (.tbd) name of a target's slice, such as
/// `arm64-macos` or `arm64-ios-simulator`, or null when the stub format
/// has no name for it.
fn tbdTarget(b: *std.Build, target: std.Build.ResolvedTarget) ?[]const u8 {
    const arch: []const u8 = switch (target.result.cpu.arch) {
        .aarch64 => "arm64",
        .x86_64 => "x86_64",
        else => return null,
    };
    const platform: []const u8 = switch (target.result.os.tag) {
        .macos => "macos",
        .ios => if (target.result.abi == .simulator) "ios-simulator" else "ios",
        else => return null,
    };
    return b.fmt("{s}-{s}", .{ arch, platform });
}

/// Whether a .tbd stub can serve `slice`. Version 4 stubs name their slices
/// in `targets: [ ... ]` lists, and the slice must appear in one as a whole
/// name: `arm64-macos` does not match `arm64e-macos`, and `arm64-ios` does
/// not match `arm64-ios-simulator`. Stubs without such a list (version 3
/// `archs:` and `platform:` keys, or JSON version 5) are accepted as before.
fn tbdExportsTarget(stub: []const u8, slice: []const u8) bool {
    const key = "targets:";
    var listed = false;
    var start: usize = 0;
    while (std.mem.indexOfPos(u8, stub, start, key)) |at| {
        start = at + key.len;
        var open = start;
        while (open < stub.len and std.ascii.isWhitespace(stub[open])) open += 1;
        if (open == stub.len or stub[open] != '[') continue;
        const close = std.mem.indexOfScalarPos(u8, stub, open, ']') orelse break;
        listed = true;
        if (listsName(stub[open + 1 .. close], slice)) return true;
        start = close + 1;
    }
    return !listed;
}

fn listsName(list: []const u8, name: []const u8) bool {
    var start: usize = 0;
    while (std.mem.indexOfPos(u8, list, start, name)) |at| : (start = at + 1) {
        const end = at + name.len;
        const whole_start = at == 0 or !isTbdNameByte(list[at - 1]);
        const whole_end = end == list.len or !isTbdNameByte(list[end]);
        const line_start = if (std.mem.lastIndexOfScalar(u8, list[0..at], '\n')) |nl| nl + 1 else 0;
        const commented = std.mem.indexOfScalar(u8, list[line_start..at], '#') != null;
        if (whole_start and whole_end and !commented) return true;
    }
    return false;
}

fn isTbdNameByte(c: u8) bool {
    return std.ascii.isAlphanumeric(c) or c == '-' or c == '_';
}

test "tbdExportsTarget rejects an arm64e-only Command Line Tools stub for arm64-macos" {
    const stub =
        \\targets:         [ x86_64-macos, x86_64-maccatalyst, x86_64h-macos, x86_64h-maccatalyst,
        \\                   arm64e-macos, arm64e-maccatalyst ]
    ;
    try std.testing.expect(!tbdExportsTarget(stub, "arm64-macos"));
    try std.testing.expect(tbdExportsTarget(stub, "x86_64-macos"));
}

test "tbdExportsTarget accepts the Xcode SDK stub for arm64-macos" {
    const stub =
        \\targets:         [ x86_64-macos, x86_64-maccatalyst, x86_64h-macos, x86_64h-maccatalyst,
        \\                   arm64-macos, arm64-maccatalyst, arm64e-macos, arm64e-maccatalyst ]
    ;
    try std.testing.expect(tbdExportsTarget(stub, "arm64-macos"));
}

test "tbdExportsTarget keeps device and simulator slices apart" {
    const stub = "targets: [ arm64-ios-simulator, x86_64-ios-simulator ]";
    try std.testing.expect(!tbdExportsTarget(stub, "arm64-ios"));
    try std.testing.expect(tbdExportsTarget(stub, "arm64-ios-simulator"));
}

test "tbdExportsTarget accepts version 3 stubs, which name archs and platform separately" {
    const stub =
        \\--- !tapi-tbd-v3
        \\archs:           [ x86_64 ]
        \\platform:        macosx
        \\install-name:    /usr/lib/libsqlite3.dylib
    ;
    try std.testing.expect(tbdExportsTarget(stub, "arm64-macos"));
}

test "tbdExportsTarget ignores a slice named outside the targets lists" {
    const stub =
        \\# built without arm64-macos
        \\targets:         [ arm64e-macos ]
        \\install-name:    '/usr/lib/libsqlite3.dylib'
    ;
    try std.testing.expect(!tbdExportsTarget(stub, "arm64-macos"));
    try std.testing.expect(tbdExportsTarget(stub, "arm64e-macos"));
}

test "tbdExportsTarget reads a targets list that starts on the next line" {
    const stub =
        \\targets:
        \\  [ x86_64-macos, arm64e-macos ]
    ;
    try std.testing.expect(!tbdExportsTarget(stub, "arm64-macos"));
    try std.testing.expect(tbdExportsTarget(stub, "x86_64-macos"));
}

test "tbdExportsTarget ignores a commented-out slice inside a targets list" {
    const stub =
        \\targets:         [ x86_64-macos, # arm64-macos
        \\                   arm64e-macos ]
    ;
    try std.testing.expect(!tbdExportsTarget(stub, "arm64-macos"));
    try std.testing.expect(tbdExportsTarget(stub, "arm64e-macos"));
}
