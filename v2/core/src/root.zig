//! The core as a Zig module, for the tests, the fuzzer and the benchmark.
pub const abi = @import("abi.zig");
pub const blocks = @import("blocks.zig");
pub const estimate = @import("estimate.zig");
pub const fenwick = @import("fenwick.zig");
pub const index = @import("index.zig");
pub const items = @import("items.zig");
pub const json = @import("json.zig");
pub const limits = @import("limits.zig");
pub const link = @import("link.zig");
pub const say = @import("say.zig");
pub const spans = @import("spans.zig");
pub const Core = @import("core.zig").Core;
pub const Error = @import("core.zig").Error;
pub const Timeline = @import("timeline.zig").Timeline;
