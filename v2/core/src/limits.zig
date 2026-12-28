//! Every fixed limit of the core. A frame or a call that goes past one is refused as a whole.

/// Rule 9 of the protocol. A longer frame closes the socket.
pub const frame_bytes_max: usize = 8 << 20;
pub const json_depth_max: u32 = 64;
pub const id_bytes_max: usize = 256;
pub const name_bytes_max: usize = 128;
pub const token_bytes_max: usize = 16 << 10;

/// Offsets into an item's text are 32 bits. The limit keeps every sum of two offsets in range.
pub const item_text_max: usize = 512 << 20;
/// Shared bytes for ids and row JSON, with 32 bit offsets.
pub const blob_bytes_max: usize = 1 << 31;

/// A row key keeps 20 bits for the block, so an item has at most this many rows. The last one
/// takes the rest of the text.
pub const block_bits = 20;
pub const blocks_max: u32 = 1 << block_bits;

/// An item handle is a slot and a generation. Slot 0 stays empty, so handle 0 is never valid.
pub const item_slot_bits = 22;
pub const items_max: u32 = (1 << item_slot_bits) - 1;

pub const timeline_slot_bits = 10;
pub const timelines_max: u32 = (1 << timeline_slot_bits) - 1;
/// Open timelines. The host closes a socket that watches more scopes than this. The other slots
/// are for timelines that have closed and still wait for a page.
pub const watched_max: u32 = 64;

pub const table_rows_max: u32 = 1 << 16;

pub const ops_max: u32 = 4096;
pub const ops_bytes_max: usize = 64 << 20;

/// Items that one `watch` asks for.
pub const page_items: u32 = 200;

/// Markdown. A line longer than `marker_line_max` is never a fence, a rule or a table delimiter,
/// so what a line is depends on a bounded prefix and a long line is never read twice.
pub const marker_line_max: u32 = 1024;
pub const table_header_max: u32 = 4096;
pub const list_depth_max: u32 = 8;
pub const trim_max: u32 = 64;
pub const url_bytes_max: u32 = 2048;
pub const link_title_max: u32 = 1024;
pub const code_ticks_max: u32 = 32;

/// Reconnect delays.
pub const backoff_first_ms: u64 = 250;
pub const backoff_ceiling_ms: u64 = 8_000;
/// A live connection that lasts this long clears the count of failures.
pub const stable_ms: u64 = 10_000;

/// Height of one row in points. 2^24 is the last whole number that a 32 bit float counts to.
pub const height_max: f32 = 1 << 24;

/// Garbage in the blob that is worth a compaction.
pub const compact_bytes_min: usize = 1 << 20;
/// Temporary memory that is kept from one frame to the next.
pub const scratch_keep_bytes: usize = 256 << 10;
