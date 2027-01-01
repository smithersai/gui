//! Speculative local echo. Guesses are recorded for every keystroke but only
//! shown once the server has confirmed a guess made since the last control key,
//! so prompts that do not echo (passwords) never reveal what was typed.

const std = @import("std");
const vt = @import("vt.zig");

pub const Predictor = struct {
    const Guess = struct { end: u64, row: u8, col: u8, cp: u8, epoch: u32 };
    guesses: [256]Guess = undefined,
    len: usize = 0,
    /// Typed, but not yet placeable because the cursor is unknown.
    tail: [256]struct { end: u64, cp: u8 } = undefined,
    tail_len: usize = 0,
    epoch: u32 = 0,
    confirmed: bool = false,
    /// No guesses until the server has echoed input up to this offset.
    hold_until: u64 = 0,
    acked: u64 = 0,
    /// Guesses that were shown and later contradicted: visible glitches.
    shown_wrong: usize = 0,

    /// `end` is the input offset just after `bytes`.
    pub fn onInput(self: *Predictor, bytes: []const u8, end: u64, screen: *const vt.Screen) void {
        if (bytes.len > 16) return self.barrier(end); // paste: wait for the truth
        const start = end - bytes.len;
        for (bytes, 1..) |b, i| {
            // Anything after a control byte may belong to an escape sequence.
            if (b < 0x20 or b >= 0x7F) return self.barrier(end);
            if (self.tail_len == self.tail.len) return self.barrier(end);
            self.tail[self.tail_len] = .{ .end = start + i, .cp = b };
            self.tail_len += 1;
        }
        // With guesses standing we extend them. Otherwise the cursor is only
        // trustworthy if every earlier byte has been accounted for.
        if (self.len > 0 or start <= self.acked) self.place(screen);
    }

    fn place(self: *Predictor, screen: *const vt.Screen) void {
        if (self.hold_until > self.acked) return;
        for (self.tail[0..self.tail_len]) |t| {
            if (t.end <= self.acked) continue;
            const prev: ?Guess = if (self.len > 0) self.guesses[self.len - 1] else null;
            const row = if (prev) |g| g.row else screen.row;
            const col = if (prev) |g| g.col + 1 else screen.col;
            if (col + 1 >= screen.cols or self.len == self.guesses.len) return self.barrier(self.tail[self.tail_len - 1].end);
            self.guesses[self.len] = .{ .end = t.end, .row = row, .col = col, .cp = t.cp, .epoch = self.epoch };
            self.len += 1;
        }
        self.tail_len = 0;
    }

    fn barrier(self: *Predictor, end: u64) void {
        self.epoch += 1;
        self.confirmed = false;
        self.hold_until = end;
        self.tail_len = 0;
    }

    /// Call after every authoritative screen change.
    pub fn onScreen(self: *Predictor, screen: *const vt.Screen, echo_ack: u64, input_ack: u64) void {
        self.acked = @max(self.acked, echo_ack);
        var done: usize = 0;
        while (done < self.len and self.guesses[done].end <= self.acked) : (done += 1) {
            const g = self.guesses[done];
            const right = g.row < screen.rows and g.col < screen.cols and screen.cells[g.row][g.col].cp == g.cp;
            if (right) {
                // A blank cell "matching" a typed space proves nothing.
                if (g.epoch == self.epoch and g.cp != ' ') self.confirmed = true;
            } else if (g.epoch == self.epoch) {
                if (self.confirmed) self.shown_wrong += 1;
                const last = self.guesses[self.len - 1].end;
                self.len = 0;
                self.barrier(last);
                return;
            }
        }
        std.mem.copyForwards(Guess, self.guesses[0 .. self.len - done], self.guesses[done..self.len]);
        self.len -= done;
        // Bytes between the two acks may or may not be on screen yet, so only
        // re-anchor to the cursor when there are none.
        if (self.len == 0 and echo_ack == input_ack) self.place(screen);
    }

    pub fn reset(self: *Predictor, end: u64) void {
        self.len = 0;
        self.barrier(end);
    }

    /// The code point the user sees at (row, col).
    pub fn visible(self: *const Predictor, screen: *const vt.Screen, row: usize, col: usize) u32 {
        if (self.confirmed) for (self.guesses[0..self.len]) |g| {
            if (g.epoch == self.epoch and g.row == row and g.col == col) return g.cp;
        };
        return screen.cells[row][col].cp;
    }
};
