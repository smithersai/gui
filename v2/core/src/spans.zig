//! Splits a range of one row into runs of one style. It allocates nothing.
//!
//! A marker counts only when its partner exists, so the reader looks ahead for the partner. Two
//! facts keep that linear for any input. A search that succeeds covers text in which the same
//! style cannot open again, and a search that fails is remembered, because a later one would fail
//! as well.
const std = @import("std");
const abi = @import("abi.zig");
const limits = @import("limits.zig");
const assert = std.debug.assert;
const Span = abi.Span;
const Style = abi.Style;

const none = std.math.maxInt(u32);

/// `quoted` is for text whose later lines may still carry quote markers and indentation, which are
/// left out. Returns how many spans were written. A full `out` may mean that text is missing.
pub fn inlines(text: []const u8, off: u32, len: u32, quoted: bool, out: []Span) u32 {
    assert(off <= text.len and len <= text.len - off);
    var reader: Reader = .{ .text = text, .start = off, .end = off + len, .at = off, .run = off, .sink = .{
        .text = text,
        .out = out,
        .quoted = quoted,
    } };
    while (reader.at < reader.end and !reader.sink.full) reader.step();
    reader.flush(reader.end);
    return reader.sink.count;
}

/// Code as it is, without the indentation that the opening fence had. `column` is that indentation.
pub fn code(text: []const u8, off: u32, len: u32, column: u32, out: []Span) u32 {
    assert(off <= text.len and len <= text.len - off);
    var sink: Sink = .{ .text = text, .out = out, .quoted = false };
    if (column == 0) {
        sink.add(off, off + len, Style.plain, 0, 0);
        return sink.count;
    }
    const end = off + len;
    var at = off;
    while (at < end and !sink.full) {
        const line_start = at == 0 or text[at - 1] == '\n';
        var skipped: u32 = 0;
        while (line_start and at < end and skipped < column) : (at += 1) switch (text[at]) {
            ' ' => skipped += 1,
            '\t' => skipped += 4,
            else => break,
        };
        const stop: u32 = if (std.mem.findScalarPos(u8, text[0..end], at, '\n')) |found| @intCast(found + 1) else end;
        sink.add(at, stop, Style.plain, 0, 0);
        at = stop;
    }
    return sink.count;
}

const Sink = struct {
    text: []const u8,
    out: []Span,
    quoted: bool,
    count: u32 = 0,
    full: bool = false,

    fn add(self: *Sink, start: u32, end: u32, style: u32, url_off: u32, url_len: u32) void {
        if (start >= end) return;
        if (self.count > 0) {
            const last = &self.out[self.count - 1];
            const joins = last.off + last.len == start and last.style == style and
                last.url_off == url_off and last.url_len == url_len;
            if (joins) {
                last.len += end - start;
                return;
            }
        }
        if (self.count == self.out.len) {
            self.full = true;
            return;
        }
        self.out[self.count] = .{
            .off = start,
            .len = end - start,
            .url_off = url_off,
            .url_len = url_len,
            .style = style,
        };
        self.count += 1;
    }

    /// Like `add`, but leaves out what a line starts with when the range is quoted.
    fn lines(self: *Sink, start: u32, end: u32, style: u32, url_off: u32, url_len: u32) void {
        if (!self.quoted) return self.add(start, end, style, url_off, url_len);
        var at = start;
        while (at < end and !self.full) {
            const found = std.mem.findScalarPos(u8, self.text[0..end], at, '\n') orelse {
                return self.add(at, end, style, url_off, url_len);
            };
            self.add(at, @intCast(found + 1), style, url_off, url_len);
            at = @intCast(found + 1);
            while (at < end) : (at += 1) switch (self.text[at]) {
                ' ', '\t', '>' => {},
                else => break,
            };
        }
    }
};

const Link = struct { label_end: u32, url_off: u32, url_len: u32, next: u32 };

/// The markers that need a partner. Bold and italic each have two spellings.
const Mark = enum(u3) { star, stars, under, unders, tildes };

const Reader = struct {
    text: []const u8,
    start: u32,
    end: u32,
    at: u32,
    /// Start of the text that has not been written yet.
    run: u32,
    sink: Sink,
    style: u32 = Style.plain,
    link: ?Link = null,
    /// Where the open styles end.
    bold_end: u32 = none,
    italic_end: u32 = none,
    strike_end: u32 = none,
    /// No partner for this marker exists between here and that offset. A label has its own row,
    /// because a search from outside does not look into labels.
    barren: [2][5]u32 = @splat(@splat(0)),
    /// From this offset on no run of n backticks has a partner. It is an offset and not a flag,
    /// because a search ahead can fail far behind code spans that are still to be read.
    ticks_gone: [limits.code_ticks_max + 1]u32 = @splat(none),

    fn step(self: *Reader) void {
        const c = self.text[self.at];
        switch (c) {
            '\\' => self.escape(),
            '`' => self.codeSpan(),
            '*', '_', '~' => self.markers(c),
            '[' => self.openLink(self.at),
            '!' => {
                const image = self.at + 1 < self.end and self.text[self.at + 1] == '[';
                if (image) self.openLink(self.at + 1) else self.at += 1;
            },
            ']' => self.closeLink(),
            '<' => self.angleLink(),
            'h' => self.bareLink(),
            else => self.at += 1,
        }
    }

    fn flush(self: *Reader, to: u32) void {
        self.write(self.run, to, self.style);
        self.run = to;
    }

    fn write(self: *Reader, start: u32, end: u32, style: u32) void {
        if (self.link) |link| {
            self.sink.lines(start, end, style | Style.link, link.url_off, link.url_len);
        } else self.sink.lines(start, end, style, 0, 0);
    }

    /// A link's label is a world of its own: nothing that opens in it closes outside.
    fn limit(self: *const Reader) u32 {
        return if (self.link) |link| link.label_end else self.end;
    }

    fn before(self: *const Reader, at: u32) u8 {
        return if (at > self.start) self.text[at - 1] else ' ';
    }

    fn after(self: *const Reader, at: u32) u8 {
        return if (at < self.end) self.text[at] else ' ';
    }

    fn escape(self: *Reader) void {
        if (self.at + 1 < self.limit() and escapes(self.text[self.at + 1])) {
            self.flush(self.at);
            self.run = self.at + 1;
            self.at += 2;
        } else self.at += 1;
    }

    fn codeSpan(self: *Reader) void {
        const start = self.at;
        const inside = self.runEnd(start);
        const close = self.codeEnd(start) orelse {
            self.at = inside;
            return;
        };
        self.flush(start);
        const ticks = inside - start;
        var low = inside;
        var high = close - ticks;
        // One blank on each side is padding, so that code can start with a backtick.
        const padded = high - low >= 2 and self.text[low] == ' ' and self.text[high - 1] == ' ';
        if (padded and std.mem.findNone(u8, self.text[low..high], " ") != null) {
            low += 1;
            high -= 1;
        }
        self.write(low, high, self.style | Style.code);
        self.at = close;
        self.run = close;
    }

    /// The end of the run of one repeated byte that starts at `start`.
    fn runEnd(self: *const Reader, start: u32) u32 {
        var at = start + 1;
        while (at < self.end and self.text[at] == self.text[start]) at += 1;
        return at;
    }

    /// Where the code span that opens at `start` ends, behind its closing backticks.
    fn codeEnd(self: *Reader, start: u32) ?u32 {
        assert(self.text[start] == '`');
        const inside = self.runEnd(start);
        const ticks = inside - start;
        if (ticks > limits.code_ticks_max) return null;
        if (start >= self.ticks_gone[ticks]) return null;
        var at = inside;
        while (std.mem.findScalarPos(u8, self.text[0..self.end], at, '`')) |found| {
            const close = self.runEnd(@intCast(found));
            if (close - found == ticks) return close;
            at = close;
        }
        // This run itself would close an earlier one, so each length fails once at most.
        self.ticks_gone[ticks] = start;
        return null;
    }

    /// A run of `*`, `_` or `~`. It first closes what ends here and then opens what it can.
    fn markers(self: *Reader, c: u8) void {
        const start = self.at;
        const stop = @min(self.runEnd(start), self.limit());
        self.flush(start);
        var left = stop - start;
        if (self.bold_end == start) {
            self.bold_end = none;
            self.style &= ~Style.bold;
            left -= 2;
        }
        if (self.italic_end == start) {
            self.italic_end = none;
            self.style &= ~Style.italic;
            left -= 1;
        }
        if (self.strike_end == start) {
            self.strike_end = none;
            self.style &= ~Style.strike;
            left -= 2;
        }
        const opens = !isSpace(self.after(stop)) and (c != '_' or !isWord(self.before(start)));
        if (opens and left > 0) left -= self.open(c, left, stop);
        self.run = stop - left; // What found no partner is text.
        self.at = stop;
    }

    /// Returns how many characters of the run became markers.
    fn open(self: *Reader, c: u8, left: u32, stop: u32) u32 {
        var used: u32 = 0;
        if (c == '~') {
            if (left < 2 or self.strike_end != none) return 0;
            self.strike_end = self.partner(.tildes, stop) orelse return 0;
            self.style |= Style.strike;
            return 2;
        }
        const double: Mark = if (c == '*') .stars else .unders;
        const single: Mark = if (c == '*') .star else .under;
        if (left >= 2 and self.bold_end == none) {
            if (self.partner(double, stop)) |end| {
                self.bold_end = end;
                self.style |= Style.bold;
                used = 2;
            }
        } else if (left == 2) return 0;
        if (left - used >= 1 and self.italic_end == none) {
            if (self.partner(single, stop)) |end| {
                self.italic_end = end;
                self.style |= Style.italic;
                used += 1;
            }
        }
        return used;
    }

    /// The run that closes `mark`, looking from `from` to the end of the label or the row.
    fn partner(self: *Reader, mark: Mark, from: u32) ?u32 {
        const stop = self.limit();
        const known = &self.barren[@intFromBool(self.link != null)][@backingInt(mark)];
        if (known.* >= stop) return null;
        const wanted: u8 = switch (mark) {
            .star, .stars => '*',
            .under, .unders => '_',
            .tildes => '~',
        };
        var at = from;
        while (at < stop) {
            const c = self.text[at];
            if (c == wanted) {
                const end = @min(self.runEnd(at), stop);
                if (self.closes(mark, at, end)) return at;
                at = end;
            } else at = self.skip(c, at);
        }
        known.* = stop;
        return null;
    }

    fn closes(self: *const Reader, mark: Mark, start: u32, end: u32) bool {
        if (isSpace(self.before(start))) return false;
        const len = end - start;
        return switch (mark) {
            .star => len != 2,
            .stars, .tildes => len >= 2,
            .under => len != 2 and !isWord(self.after(end)),
            .unders => len >= 2 and !isWord(self.after(end)),
        };
    }

    /// Steps over one character, or over a whole escape, code span or link.
    fn skip(self: *Reader, c: u8, at: u32) u32 {
        switch (c) {
            '\\' => return if (escapes(self.after(at + 1))) at + 2 else at + 1,
            '`' => return self.codeEnd(at) orelse self.runEnd(at),
            '[' => {
                if (self.link != null) return at + 1;
                return if (self.readLink(at)) |link| link.next else at + 1;
            },
            else => return at + 1,
        }
    }

    fn openLink(self: *Reader, bracket: u32) void {
        const link = (if (self.link == null) self.readLink(bracket) else null) orelse {
            self.at = bracket + 1;
            return;
        };
        self.flush(self.at); // Up to the '!' of an image, which shows its label like a link does.
        self.link = link;
        self.run = bracket + 1;
        self.at = bracket + 1;
    }

    fn closeLink(self: *Reader) void {
        const link = self.link orelse {
            self.at += 1;
            return;
        };
        if (self.at != link.label_end) {
            self.at += 1;
            return;
        }
        self.flush(self.at);
        self.link = null;
        self.at = link.next;
        self.run = link.next;
    }

    /// Reads `[label](target "title")`. A label holds no other bracket outside of code, so scans
    /// of different brackets never cover the same text.
    fn readLink(self: *Reader, bracket: u32) ?Link {
        assert(self.text[bracket] == '[');
        var at = bracket + 1;
        while (at < self.end) {
            const c = self.text[at];
            if (c == ']') break;
            if (c == '[') return null;
            at = switch (c) {
                '\\' => if (escapes(self.after(at + 1))) at + 2 else at + 1,
                '`' => self.codeEnd(at) orelse self.runEnd(at),
                else => at + 1,
            };
        }
        if (at + 2 >= self.end or self.text[at + 1] != '(') return null;
        const label_end = at;
        at = self.skipSpace(at + 2);
        const url_off = at + @intFromBool(self.after(at) == '<');
        const url_end = self.targetEnd(at) orelse return null;
        if (url_end == url_off) return null;
        at = self.skipSpace(url_end + (url_off - at));
        at = self.titleEnd(at) orelse return null;
        if (self.after(at) != ')') return null;
        return .{ .label_end = label_end, .url_off = url_off, .url_len = url_end - url_off, .next = at + 1 };
    }

    fn skipSpace(self: *const Reader, start: u32) u32 {
        var at = start;
        const stop = @min(self.end, start +| limits.trim_max);
        while (at < stop and isSpace(self.text[at])) at += 1;
        return at;
    }

    /// The end of a link target. A bare target may hold balanced parentheses.
    fn targetEnd(self: *const Reader, start: u32) ?u32 {
        const stop = @min(self.end, start +| limits.url_bytes_max);
        if (self.after(start) == '<') {
            var at = start + 1;
            while (at < stop) : (at += 1) switch (self.text[at]) {
                '>' => return at,
                '<', '\n' => return null,
                else => {},
            };
            return null;
        }
        const nested_max = 8;
        var nested: u32 = 0;
        var at = start;
        while (at < stop) : (at += 1) switch (self.text[at]) {
            '(' => {
                nested += 1;
                if (nested > nested_max) return null;
            },
            ')' => {
                if (nested == 0) return at;
                nested -= 1;
            },
            0...' ', 0x7f => return if (nested == 0) at else null,
            else => {},
        };
        return null;
    }

    /// Steps over a title and the blanks behind it. Without a title nothing moves.
    fn titleEnd(self: *const Reader, start: u32) ?u32 {
        const close: u8 = switch (self.after(start)) {
            '"' => '"',
            '\'' => '\'',
            else => return start,
        };
        const stop = @min(self.end, start +| limits.link_title_max);
        const end = std.mem.findScalarPos(u8, self.text[0..stop], start + 1, close) orelse return null;
        return self.skipSpace(@intCast(end + 1));
    }

    /// `<https://example.com>`. Any other angle bracket is text, HTML included.
    fn angleLink(self: *Reader) void {
        const open_at = self.at;
        self.at += 1;
        if (self.link != null or !self.hasScheme(self.at)) return;
        const stop = @min(self.urlStop(), self.at +| limits.url_bytes_max);
        var end = self.at;
        while (end < stop and !endsUrl(self.text[end])) end += 1;
        if (self.after(end) != '>' or end >= self.urlStop()) return;
        self.flush(open_at);
        self.url(self.at, end);
        self.run = end + 1;
        self.at = end + 1;
    }

    fn bareLink(self: *Reader) void {
        const start = self.at;
        if (self.link != null or isWord(self.before(start)) or !self.hasScheme(start)) {
            self.at += 1;
            return;
        }
        const end = self.urlEnd(start);
        self.flush(start);
        self.url(start, end);
        self.run = end;
        self.at = end;
    }

    fn url(self: *Reader, start: u32, end: u32) void {
        self.sink.add(start, end, self.style | Style.link, start, end - start);
    }

    fn hasScheme(self: *const Reader, start: u32) bool {
        const rest = self.text[@min(start, self.end)..self.urlStop()];
        inline for (.{ "https://", "http://" }) |scheme| {
            if (std.mem.startsWith(u8, rest, scheme)) {
                return rest.len > scheme.len and std.ascii.isAlphanumeric(rest[scheme.len]);
            }
        }
        return false;
    }

    /// A URL in bold text stops where the bold does.
    fn urlStop(self: *const Reader) u32 {
        return @max(self.at, @min(self.end, self.bold_end, self.italic_end, self.strike_end));
    }

    /// A bare URL without the punctuation of the sentence around it.
    fn urlEnd(self: *const Reader, start: u32) u32 {
        const stop = self.urlStop();
        var balance: i64 = 0;
        var end = start;
        while (end < stop and !endsUrl(self.text[end])) : (end += 1) switch (self.text[end]) {
            '(' => balance += 1,
            ')' => balance -= 1,
            else => {},
        };
        while (end > start) : (end -= 1) switch (self.text[end - 1]) {
            '.', ',', ';', ':', '!', '?', '\'', '*', '_', '~' => {},
            ')' => {
                if (balance >= 0) break;
                balance += 1;
            },
            else => break,
        };
        assert(end > start);
        return end;
    }
};

fn endsUrl(c: u8) bool {
    return switch (c) {
        0...' ', 0x7f, '<', '>', '"', '`', '[', ']', '|', '\\' => true,
        else => false,
    };
}

fn isSpace(c: u8) bool {
    return c == ' ' or c == '\t' or c == '\n' or c == '\r';
}

fn isWord(c: u8) bool {
    return std.ascii.isAlphanumeric(c) or c >= 0x80;
}

/// Markdown escapes ASCII punctuation. A backslash before a line break is a hard break.
fn escapes(c: u8) bool {
    return switch (c) {
        '!'...'/', ':'...'@', '['...'`', '{'...'~', '\n' => true,
        else => false,
    };
}
