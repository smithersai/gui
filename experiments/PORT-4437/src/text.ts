/**
 * The file as rows and chunks: pure rules over one string, no DOM.
 *
 * A row is one line with its newline, so the rows joined are the file, byte for byte. A line longer than
 * `LONG_LINE` becomes several rows, since a browser lays a paragraph out whole and one of 3 MB costs seconds.
 * A chunk is the unit the browser skips while it is off screen, and the unit the tokenizer colours.
 */

/** Rows in one chunk at most. Small enough to lay out and colour within a frame. */
export const CHUNK_ROWS = 128;
/** Characters in one chunk at most, unless one row alone holds more. */
export const CHUNK_CHARS = 16_384;
/** A line over this many characters is cut into rows. */
export const LONG_LINE = 8_192;

export interface FileText {
  readonly text: string;
  /** Where each row starts in `text`, plus the text's length at the end. */
  readonly rowStarts: Uint32Array;
  /** The 0-based line each row belongs to. */
  readonly rowLines: Uint32Array;
  readonly lines: number;
  /** The first row of each chunk, plus the row count at the end. */
  readonly chunkRows: Uint32Array;
}

/**
 * Where to cut a long line, at most `LONG_LINE` after `from`: after the last character no identifier holds, so a
 * search for a word never meets a cut, and never inside a surrogate pair.
 */
const cutAfter = (text: string, from: number): number => {
  const limit = from + LONG_LINE;
  for (let at = limit; at > limit - 256; at--) if (!/[\p{L}\p{N}_$\ud800-\udfff]/u.test(text[at - 1]!)) return at;
  const high = text.charCodeAt(limit - 1);
  return high >= 0xd800 && high <= 0xdbff ? limit - 1 : limit;
};

export function readFile(text: string): FileText {
  const starts: Array<number> = [];
  const lines: Array<number> = [];
  let line = 0;
  for (let at = 0; at < text.length; line++) {
    const newline = text.indexOf("\n", at);
    const end = newline === -1 ? text.length : newline + 1;
    while (end - at > LONG_LINE) {
      starts.push(at);
      lines.push(line);
      at = cutAfter(text, at);
    }
    starts.push(at);
    lines.push(line);
    at = end;
  }
  starts.push(text.length);

  const chunks: Array<number> = [];
  const rows = lines.length;
  const long = (row: number): boolean => lines[row] === lines[row - 1] || lines[row] === lines[row + 1];
  for (let row = 0; row < rows;) {
    chunks.push(row);
    const first = row++;
    // A cut line's rows get chunks of their own: they are never coloured, and each is a screenful already.
    while (row < rows && !long(row) && !long(first) && row - first < CHUNK_ROWS && starts[row + 1]! - starts[first]! <= CHUNK_CHARS) row++;
  }
  chunks.push(rows);
  return {
    text,
    rowStarts: Uint32Array.from(starts),
    rowLines: Uint32Array.from(lines),
    lines: line,
    chunkRows: Uint32Array.from(chunks),
  };
}

/** The last index in ascending `values` whose value is at most `target`; the final entry is an end marker, never an answer. */
export function indexOf(values: Uint32Array, target: number): number {
  let low = 0;
  let high = values.length - 2;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (values[middle]! <= target) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The first row of a 0-based line, clamped to the file. */
export function rowOfLine(file: FileText, line: number): number {
  let low = 0;
  let high = file.rowLines.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (file.rowLines[middle]! < line) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Whether a chunk is part of a cut line, which no highlighter colours. */
export function isCut(file: FileText, chunk: number): boolean {
  const row = file.chunkRows[chunk]!;
  return file.rowLines[row] === file.rowLines[row - 1] || file.rowLines[row] === file.rowLines[row + 1];
}

/** The visual rows a chunk wraps to at `columns` characters a row: the height it holds before it is laid out. */
export function wrappedRows(file: FileText, chunk: number, columns: number): number {
  let rows = 0;
  for (let row = file.chunkRows[chunk]!; row < file.chunkRows[chunk + 1]!; row++) {
    rows += Math.max(1, Math.ceil((file.rowStarts[row + 1]! - file.rowStarts[row]! - 1) / columns));
  }
  return rows;
}

/** How far above a chunk a guess at the grammar's state looks for a line at the margin. */
export const GUESS_CHARS = 32_768;

/**
 * Where to start reading so that the colours from `end` on are likely right: the last line above it with text at the
 * margin, where most languages have no string, comment or block open. `end` itself when there is none in reach.
 */
export function guessFrom(text: string, end: number, reach = GUESS_CHARS): number {
  const above = text.slice(Math.max(0, end - reach), end);
  if (above.length === end) return 0;
  for (let newline = above.lastIndexOf("\n", above.length - 2); newline !== -1; newline = newline === 0 ? -1 : above.lastIndexOf("\n", newline - 1)) {
    if (/[^\s*/})\]]/.test(above[newline + 1] ?? " ")) return end - above.length + newline + 1;
  }
  return end;
}
