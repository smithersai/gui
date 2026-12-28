const std = @import("std");
const lib = @import("libsmithers");
const fuzz_corpus = @import("fuzz_corpus");

const App = lib.App;
const Palette = lib.commands.palette.Palette;
const structs = lib.apprt.structs;
const ffi = lib.ffi;

const max_query = 16 * 1024;

const modes = [_]structs.PaletteMode{
    .all,
    .commands,
    .files,
    .workflows,
    .workspaces,
    .runs,
};

test "fuzz palette query" {
    try std.testing.fuzz({}, fuzzOne, .{ .corpus = fuzz_corpus.corpus });
}

test "named palette seeds decode to their intended query" {
    try expectSeed(.all, "terminal");
    try expectSeed(.all, "wrkflw");
    try expectSeed(.all, "café 東京");
}

fn expectSeed(mode: structs.PaletteMode, query: []const u8) !void {
    for (fuzz_corpus.corpus) |seed| {
        const decoded = decode(seed);
        if (decoded.mode == mode and
            std.mem.eql(u8, std.mem.trim(u8, decoded.query, "\r\n"), query)) return;
    }
    return error.SeedNotFound;
}

const Decoded = struct { mode: structs.PaletteMode, query: []const u8 };

fn decode(input: []const u8) Decoded {
    const selector = if (input.len == 0) 0 else input[0];
    const query = if (input.len > 1) input[1..] else "";
    return .{
        .mode = modes[selector % modes.len],
        .query = query[0..@min(query.len, max_query)],
    };
}

fn fuzzOne(_: void, input: []const u8) !void {
    const decoded = decode(input);

    var app = try App.create(std.testing.allocator, .{});
    defer app.destroy();
    var palette = try Palette.create(app);
    defer palette.destroy();

    palette.setMode(decoded.mode);
    palette.setQuery(decoded.query);

    const result = palette.itemsJson();
    defer ffi.stringFree(result);

    var parsed = try std.json.parseFromSlice(std.json.Value, std.testing.allocator, stringSlice(result), .{});
    defer parsed.deinit();
    try std.testing.expect(parsed.value == .array);
}

fn stringSlice(s: structs.String) []const u8 {
    return if (s.ptr) |ptr| ptr[0..s.len] else "";
}
