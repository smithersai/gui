/**
 * Everything the session has printed, as text.
 *
 * A terminal grid stores a line as cells: xterm.js spends 12 bytes on each
 * column of each row, printed or not. The ledger stores the characters, once,
 * in blocks of about 64 Ki UTF-16 units joined by newlines, with the few style
 * changes beside them. A full block becomes one string, so searching it is the
 * browser's own string search, and a line knows how many cells it needs, so
 * fitting a million lines to a new width is one division per line.
 *
 * Lines are logical: rows the terminal wrapped are one line here.
 */
import { cellsOf } from "./width";

declare const BREAK: string;

const SEAL = 65536;
const NEWLINE = 10;

/** One stretch of a line in one style; it ends where the next begins. */
export interface Run {
  readonly start: number;
  readonly style: number;
}
export interface Line {
  readonly text: string;
  readonly runs: ReadonlyArray<Run>;
  readonly cells: number;
  /** Whether a character may not be one cell wide. */
  readonly fancy: boolean;
}

const grow = <T extends Uint32Array | Uint16Array | Uint8Array>(array: T, need: number): T => {
  if (need <= array.length) return array;
  const next = new (array.constructor as new (length: number) => T)(Math.max(need, array.length * 2));
  next.set(array as never);
  return next;
};

const latin1 = new TextDecoder("latin1");
const utf16 = new TextDecoder("utf-16le");

class Block {
  /** The block's text once full; until then it is `units`. */
  text: string | undefined;
  units = new Uint16Array(SEAL + 1024);
  length = 0;
  lines = 0;
  /** Where each line starts, in units, and one past the last. */
  starts = new Uint32Array(1024);
  cells = new Uint32Array(1024);
  fancy = new Uint8Array(1024);
  /** Style changes: unit offset in the block, then style. */
  runs = new Uint32Array(1024);
  runLength = 0;
  runStarts = new Uint32Array(1024);
  /** The rows the block takes at `width` columns. */
  width = 0;
  rows = 0;

  constructor(readonly firstLine: number) {}

  string(): string {
    return this.text ?? utf16.decode(this.units.subarray(0, this.length));
  }

  seal(): void {
    const { length, units } = this;
    let high = 0;
    for (let i = 0; i < length; i++) high |= units[i]!;
    // A block of Latin-1 takes one byte a character; its C1 range never gets here.
    this.text = high < 256 ? latin1.decode(Uint8Array.from(units.subarray(0, length))) : utf16.decode(units.subarray(0, length));
    this.units = new Uint16Array(0);
    this.starts = this.starts.slice(0, this.lines + 1);
    this.cells = this.cells.slice(0, this.lines);
    this.fancy = this.fancy.slice(0, this.lines);
    this.runs = this.runs.slice(0, this.runLength);
    this.runStarts = this.runStarts.slice(0, this.lines + 1);
  }

  /** Takes a sealed block back to where it can change. */
  open(): void {
    if (this.text === undefined) return;
    const { text } = this;
    this.units = new Uint16Array(Math.max(SEAL + 1024, text.length));
    for (let i = 0; i < text.length; i++) this.units[i] = text.charCodeAt(i);
    this.text = undefined;
  }

  bytes(): number {
    const text = this.text === undefined ? this.units.byteLength : this.text.length * (/[^\x00-\xff]/.test(this.text) ? 2 : 1);
    return text + this.starts.byteLength + this.cells.byteLength + this.fancy.byteLength + this.runs.byteLength + this.runStarts.byteLength;
  }
}

/** The rows a line takes at `width` columns, counting the cell a wide character leaves empty at the edge. */
export const rowsOf = (cells: number, fancy: boolean, text: () => string, width: number): number => {
  if (cells <= width) return 1;
  if (!fancy) return Math.ceil(cells / width);
  let rows = 1;
  let x = 0;
  for (const { cells: wide } of cellsOf(text())) {
    if (x + wide > width) {
      rows += 1;
      x = 0;
    }
    x += wide;
  }
  return rows;
};

export class Ledger {
  readonly blocks: Array<Block> = [new Block(0)];
  /** Lines let go from the top, so a line keeps its number. */
  dropped = 0;
  /** Changes whenever lines already in the ledger may have. */
  epoch = 0;
  #open = false;
  #style = 0;
  #units = 0;

  /** `maxUnits` bounds the text kept; the oldest blocks go first. */
  constructor(readonly maxUnits = 512 * 1024 * 1024) {}

  /** One past the newest line's number. */
  get end(): number {
    const tail = this.#tail();
    return tail.firstLine + tail.lines;
  }

  get size(): number {
    return this.end - this.dropped;
  }

  #tail(): Block {
    return this.blocks[this.blocks.length - 1]!;
  }

  /** Starts a line. The one before it is finished. */
  begin(): void {
    this.finish();
    let block = this.#tail();
    if (block.length >= SEAL) {
      block.seal();
      this.#units += block.length;
      const next = new Block(block.firstLine + block.lines);
      this.blocks.push(next);
      block = next;
      while (this.#units > this.maxUnits && this.blocks.length > 1) {
        const old = this.blocks.shift()!;
        this.#units -= old.length;
        this.dropped = old.firstLine + old.lines;
        this.epoch += 1;
      }
    }
    const line = block.lines++;
    block.starts = grow(block.starts, line + 2);
    block.cells = grow(block.cells, line + 1);
    block.fancy = grow(block.fancy, line + 1);
    block.runStarts = grow(block.runStarts, line + 2);
    block.starts[line] = block.length;
    block.starts[line + 1] = block.length;
    block.cells[line] = 0;
    block.fancy[line] = 0;
    block.runStarts[line] = block.runLength;
    block.runStarts[line + 1] = block.runLength;
    block.width = 0;
    this.#open = true;
    this.#style = 0;
  }

  /** Ends the newest line, if it is still open. */
  finish(): void {
    if (!this.#open) return;
    this.#open = false;
    if (BREAK === "lost-line" && this.end % 1000 === 0) return this.#forget();
    const block = this.#tail();
    block.units = grow(block.units, block.length + 1);
    block.units[block.length++] = NEWLINE;
  }

  #forget(): void {
    const block = this.#tail();
    const line = --block.lines;
    block.length = block.starts[line]!;
    block.runLength = block.runStarts[line]!;
    block.width = 0;
  }

  /** Whether a wrapped row can still join the newest line. */
  get joinable(): boolean {
    return this.#open;
  }

  /**
   * Adds cells to the open line. `cp` holds code points, 0 for an untouched
   * cell, `tail` for the second half of a wide one, and `cluster` turns anything
   * above Unicode into its string.
   */
  add(cp: Uint32Array, st: Uint32Array, from: number, to: number, tail: number, cluster: (id: number) => string): void {
    const block = this.#tail();
    const line = block.lines - 1;
    const units = (block.units = grow(block.units, block.length + (to - from) * 2 + 1));
    let runs = block.runs;
    let runLength = block.runLength;
    let length = block.length;
    let style = this.#style;
    let fancy = 0;
    for (let x = from; x < to; x++) {
      let c = cp[x]!;
      if (c === tail) continue;
      if (st[x] !== style) {
        style = st[x]!;
        if (runLength + 2 > runs.length) runs = block.runs = grow(runs, runLength + 2);
        runs[runLength++] = length;
        runs[runLength++] = style;
      }
      if (c === 0) c = 32;
      if (c < 0x300) units[length++] = c;
      else {
        fancy = 1;
        if (c < 0x10000) units[length++] = c;
        else if (c <= 0x10ffff) {
          units[length++] = 0xd7c0 + (c >> 10);
          units[length++] = 0xdc00 + (c & 0x3ff);
        } else {
          const text = cluster(c);
          block.length = length;
          const wide = (block.units = grow(units, length + text.length + (to - x) * 2 + 1));
          for (let i = 0; i < text.length; i++) wide[length++] = text.charCodeAt(i);
          block.length = length;
          block.runLength = runLength;
          block.starts[line + 1] = length;
          block.runStarts[line + 1] = runLength;
          block.fancy[line] = 1;
          block.cells[line]! += x + 1 - from;
          block.width = 0;
          this.#style = style;
          return this.add(cp, st, x + 1, to, tail, cluster);
        }
      }
    }
    block.length = length;
    block.runLength = runLength;
    block.starts[line + 1] = length;
    block.runStarts[line + 1] = runLength;
    block.cells[line]! += to - from;
    block.fancy[line]! |= fancy;
    block.width = 0;
    this.#style = style;
  }

  #at(line: number): Block {
    const { blocks } = this;
    let low = 0;
    let high = blocks.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (blocks[middle]!.firstLine <= line) low = middle;
      else high = middle - 1;
    }
    return blocks[low]!;
  }

  /** Line `number`, counted from the session's first. */
  line(number: number): Line {
    const block = this.#at(number);
    const index = number - block.firstLine;
    const start = block.starts[index]!;
    // A finished line's successor starts after its newline.
    const newline = index < block.lines - 1 || !(block === this.#tail() && this.#open);
    const end = index < block.lines - 1 ? block.starts[index + 1]! - 1 : newline ? block.length - 1 : block.length;
    const text = block.text === undefined ? utf16.decode(block.units.subarray(start, end)) : block.text.slice(start, end);
    const runs: Array<Run> = [];
    for (let i = block.runStarts[index]!; i < block.runStarts[index + 1]!; i += 2) runs.push({ start: block.runs[i]! - start, style: block.runs[i + 1]! });
    return { text, runs, cells: block.cells[index]!, fancy: block.fancy[index] === 1 };
  }

  /** Takes the newest line back out. */
  pop(): Line | undefined {
    if (this.size === 0) return undefined;
    let block = this.#tail();
    if (block.lines === 0) {
      this.blocks.pop();
      block = this.#tail();
      block.open();
      this.#units -= block.length;
    }
    const line = this.line(block.firstLine + block.lines - 1);
    this.#forget();
    this.#open = false;
    this.epoch += 1;
    return line;
  }

  clear(): void {
    const end = this.end;
    this.blocks.length = 0;
    this.blocks.push(new Block(end));
    this.dropped = end;
    this.#open = false;
    this.#units = 0;
    this.epoch += 1;
  }

  #blockRows(block: Block, width: number): number {
    if (block.width === width) return block.rows;
    let rows = 0;
    const { cells, fancy, lines } = block;
    let text: string | undefined;
    for (let i = 0; i < lines; i++) {
      const count = cells[i]!;
      if (count <= width) rows += 1;
      else if (fancy[i] === 0) rows += Math.ceil(count / width);
      else {
        text ??= block.string();
        const [from, to] = [block.starts[i]!, i < lines - 1 ? block.starts[i + 1]! - 1 : block.length];
        rows += rowsOf(count, true, () => text!.slice(from, to).replace("\n", ""), width);
      }
    }
    block.width = width;
    block.rows = rows;
    return rows;
  }

  /** The rows every line takes at `width` columns. */
  rows(width: number): number {
    let rows = 0;
    for (const block of this.blocks) rows += this.#blockRows(block, width);
    return rows;
  }

  #lineRows(block: Block, index: number, width: number): number {
    return rowsOf(block.cells[index]!, block.fancy[index] === 1, () => this.line(block.firstLine + index).text, width);
  }

  /** The line on row `row` at `width` columns, and the row it starts on. */
  lineAt(row: number, width: number): { readonly line: number; readonly row: number } {
    let before = 0;
    for (const block of this.blocks) {
      const rows = this.#blockRows(block, width);
      if (row < before + rows) {
        for (let i = 0; i < block.lines; i++) {
          const next = before + this.#lineRows(block, i, width);
          if (row < next) return { line: block.firstLine + i, row: before };
          before = next;
        }
      }
      before += rows;
    }
    return { line: this.end, row: before };
  }

  /** The row line `number` starts on at `width` columns. */
  rowOf(number: number, width: number): number {
    let row = 0;
    for (const block of this.blocks) {
      if (number >= block.firstLine + block.lines) {
        row += this.#blockRows(block, width);
        continue;
      }
      for (let i = 0; i < number - block.firstLine; i++) row += this.#lineRows(block, i, width);
      break;
    }
    return row;
  }

  /** The line and offset in it of `offset` units into block `index`. */
  resolve(index: number, offset: number): { readonly line: number; readonly start: number } {
    const block = this.blocks[index]!;
    let low = 0;
    let high = block.lines - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (block.starts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: block.firstLine + low, start: offset - block.starts[low]! };
  }

  bytes(): number {
    return this.blocks.reduce((sum, block) => sum + block.bytes(), 0);
  }
}

/** One hit: its line, and its offsets in the line's text. */
export interface Hit {
  readonly line: number;
  readonly start: number;
  readonly end: number;
}

/**
 * A search that reads the newest block first and yields to the page between
 * blocks, so the nearest hits show at once and typing never waits.
 */
export class Search {
  readonly #pattern: RegExp;
  readonly #epoch: number;
  readonly #firsts: Array<number> = [];
  #next: number;
  /** Hits newest block first; within a block, in order. */
  readonly #hits: Array<{ readonly block: Block; readonly offsets: Uint32Array }> = [];
  count = 0;
  constructor(readonly ledger: Ledger, readonly query: string, options: { readonly caseSensitive?: boolean } = {}) {
    const source = query.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    this.#pattern = new RegExp(source, options.caseSensitive === true ? "g" : "gi");
    this.#epoch = ledger.epoch;
    this.#next = ledger.blocks.length - 1;
  }

  get done(): boolean {
    return this.#next < 0;
  }

  /** Whether the ledger changed under the search, so its hits no longer hold. */
  get stale(): boolean {
    return this.#epoch !== this.ledger.epoch;
  }

  /** Searches for about `budget` ms; answers whether it finished. */
  step(budget: number): boolean {
    const until = performance.now() + budget;
    const pattern = this.#pattern;
    while (this.#next >= 0) {
      const block = this.ledger.blocks[this.#next--]!;
      const text = block.string();
      const found: Array<number> = [];
      pattern.lastIndex = 0;
      for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
        if (match[0].length === 0) pattern.lastIndex += 1;
        else found.push(match.index, match.index + match[0].length);
      }
      if (found.length > 0) {
        this.#hits.push({ block, offsets: Uint32Array.from(found) });
        this.#firsts.push(this.count);
        this.count += found.length / 2;
      }
      if (performance.now() >= until) break;
    }
    return this.done;
  }

  /** Hit `index`, 0 for the newest. */
  hit(index: number): Hit | undefined {
    if (index < 0 || index >= this.count) return undefined;
    let low = 0;
    let high = this.#firsts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.#firsts[middle]! <= index) low = middle;
      else high = middle - 1;
    }
    const { block, offsets } = this.#hits[low]!;
    const at = offsets.length - 2 * (index - this.#firsts[low]!) - 2;
    const { line, start } = this.ledger.resolve(this.ledger.blocks.indexOf(block), offsets[at]!);
    return { line, start, end: start + offsets[at + 1]! - offsets[at]! };
  }
}
