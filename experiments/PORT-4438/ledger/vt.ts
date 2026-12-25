/**
 * The terminal: bytes in, a live screen and a {@link Ledger} out.
 *
 * It takes bytes in any slices, a UTF-8 character or an escape sequence cut
 * anywhere included. A row that leaves the top of the normal screen goes to
 * the ledger; the alternate screen, where full-screen programs draw, never does.
 */
import { Ledger, type Line } from "./ledger";
import { Styles } from "./styles";
import { widthOf } from "./width";

declare const BREAK: string;

/** The second cell of a wide character. */
export const TAIL = 0xffffffff;
const CLUSTER = 0x200000;

export class Row {
  cp: Uint32Array;
  st: Uint32Array;
  /** Whether this row continues the one above. */
  wrapped = false;
  /** One past the last cell that may differ from an untouched one. */
  used = 0;
  dirty = true;
  constructor(cols: number) {
    this.cp = new Uint32Array(cols);
    this.st = new Uint32Array(cols);
  }
  clear(style: number): void {
    this.wrapped = false;
    this.wipe(0, this.cp.length, style);
  }
  wipe(from: number, to: number, style: number): void {
    this.dirty = true;
    if (style === 0 && from >= this.used) return;
    this.cp.fill(0, from, to);
    this.st.fill(style, from, to);
    if (style !== 0) this.used = Math.max(this.used, to);
    else if (to >= this.used) this.used = Math.min(this.used, from);
  }
}

const enum State {
  Ground,
  Escape,
  EscapeByte,
  Csi,
  Osc,
  /** DCS, SOS, PM and APC: read to their end and ignored. */
  Text,
}

interface Saved {
  x: number;
  y: number;
  style: number;
  fg: number;
  bg: number;
  flags: number;
  origin: boolean;
  graphics: ReadonlyArray<boolean>;
  shift: number;
}

// The DEC special graphics set, from "_" to "~".
const graphics = "\u00a0◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·";
const latin = new TextDecoder();
const MAX_STRING = 4096;

export interface Screen {
  rows: Array<Row>;
  x: number;
  y: number;
}

export class Terminal {
  readonly ledger: Ledger;
  readonly styles = new Styles();
  readonly clusters: Array<string> = [];
  readonly #clusterIds = new Map<string, number>();
  rows: Array<Row>;
  x = 0;
  y = 0;
  /** The normal screen, kept while the alternate one shows. */
  #normal: { rows: Array<Row>; saved: Saved } | undefined;
  /** The size came with the output (`CSI 8 t`), so the frame's own doesn't set it. */
  pinned = false;
  cursorVisible = true;
  appCursor = false;
  bracketedPaste = false;
  /** Programs that asked to hold drawing (mode 2026). */
  held = false;
  title = "";
  /** What the terminal answers the program. */
  onReply: (data: string) => void = () => {};
  colors: { readonly foreground?: string; readonly background?: string } = {};

  #top = 0;
  #bottom: number;
  #wrapPending = false;
  #autowrap = true;
  #insert = false;
  #origin = false;
  #newline = false;
  #graphics: Array<boolean> = [false, false, false, false];
  #shift = 0;
  #slot = 0;
  #tabs: Uint8Array = new Uint8Array(0);
  /** The character just printed, which `CSI b` repeats. */
  #last = 0;
  #fg = 0;
  #bg = 0;
  #flags = 0;
  #link = "";
  #style = 0;
  #blank = 0;
  #saved: Saved;

  #state: State = State.Ground;
  #params = new Int32Array(32);
  #colon = new Uint8Array(32);
  #count = 0;
  #prefix = 0;
  #inter = 0;
  #string = new Uint8Array(MAX_STRING);
  #stringLength = 0;
  #stringEscape = false;
  #need = 0;
  #point = 0;
  #least = 0;

  constructor(public cols: number, public height: number, ledger = new Ledger()) {
    this.ledger = ledger;
    this.rows = Array.from({ length: height }, () => new Row(cols));
    this.#bottom = height - 1;
    this.#resetTabs();
    this.#saved = this.#snapshot();
  }

  get alternate(): boolean {
    return this.#normal !== undefined;
  }

  // Input

  write(bytes: Uint8Array): void {
    const end = bytes.length;
    let i = 0;
    while (i < end) {
      if (this.#state === State.Ground) {
        const b = bytes[i]!;
        if (this.#need > 0) {
          if ((b & 0xc0) === 0x80) {
            i += 1;
            this.#point = (this.#point << 6) | (b & 0x3f);
            if (--this.#need === 0) {
              const point = this.#point;
              this.#print(point < this.#least || point > 0x10ffff || (point >= 0xd800 && point < 0xe000) ? 0xfffd : point);
            }
          } else {
            this.#need = 0;
            this.#print(0xfffd);
          }
          continue;
        }
        if (b >= 0x20 && b < 0x7f) i = this.#ascii(bytes, i, end);
        else {
          i += 1;
          if (b < 0x20) this.#control(b);
          else if (b >= 0xc2 && b < 0xe0) this.#begin(1, b & 0x1f, 0x80);
          else if (b >= 0xe0 && b < 0xf0) this.#begin(2, b & 0x0f, 0x800);
          else if (b >= 0xf0 && b < 0xf5) this.#begin(3, b & 0x07, 0x10000);
          else if (b >= 0x80) this.#print(0xfffd);
        }
      } else i = this.#sequence(bytes, i, end);
    }
    if (BREAK === "utf8") this.#need = 0;
    if (BREAK === "escape") this.#state = State.Ground;
  }

  #begin(need: number, bits: number, least: number): void {
    this.#need = need;
    this.#point = bits;
    this.#least = least;
  }

  /** A run of printable ASCII, the bulk of any output, straight into its row. */
  #ascii(bytes: Uint8Array, at: number, end: number): number {
    if (this.#insert || this.#graphics[this.#shift] === true) {
      this.#print(bytes[at]!);
      return at + 1;
    }
    if (this.#wrapPending) this.#wrap();
    const row = this.rows[this.y]!;
    const { cp, st } = row;
    const style = this.#style;
    const { cols } = this;
    let { x } = this;
    if (cp[x] === TAIL) cp[x - 1] = 0;
    for (let b = bytes[at]!; b >= 0x20 && b < 0x7f; b = bytes[at]!) {
      cp[x] = b;
      st[x] = style;
      x += 1;
      at += 1;
      if (x === cols || at === end) break;
    }
    this.#last = cp[x - 1]!;
    row.dirty = true;
    if (x > row.used) row.used = x;
    if (x === cols) {
      this.x = cols - 1;
      this.#wrapPending = this.#autowrap;
    } else {
      if (cp[x] === TAIL) cp[x] = 0;
      this.x = x;
    }
    return at;
  }

  #print(point: number): void {
    if (point < 0xa0 && point >= 0x7f) return;
    if (point < 0x7f && point >= 0x5f && this.#graphics[this.#shift] === true) point = graphics.codePointAt(point - 0x5f)!;
    const width = widthOf(point);
    const joins = this.#joins(point, width);
    if (joins) return this.#join(point);
    if (this.#wrapPending) this.#wrap();
    if (width === 2 && this.x === this.cols - 1) {
      if (!this.#autowrap || this.cols < 2) return;
      // The last cell stays empty; whatever an earlier line left there is not part of this one.
      this.#split(this.rows[this.y]!, this.x);
      this.rows[this.y]!.wipe(this.x, this.cols, 0);
      this.#wrap();
    }
    const row = this.rows[this.y]!;
    const { cp, st } = row;
    const { x } = this;
    if (this.#insert) this.#shiftRight(row, x, width);
    if (cp[x] === TAIL) cp[x - 1] = 0;
    cp[x] = point;
    st[x] = this.#style;
    if (width === 2) {
      cp[x + 1] = TAIL;
      st[x + 1] = this.#style;
    }
    const next = x + width;
    if (next < this.cols && cp[next] === TAIL) cp[next] = 0;
    row.dirty = true;
    if (next > row.used) row.used = next;
    this.#last = point;
    if (next >= this.cols) {
      this.x = this.cols - 1;
      this.#wrapPending = this.#autowrap;
    } else this.x = next;
  }

  /** The cell before the cursor, where a mark joins. */
  #before(): number {
    const x = this.#wrapPending ? this.x : this.x - 1;
    return x > 0 && this.rows[this.y]!.cp[x] === TAIL ? x - 1 : x;
  }

  #joins(point: number, width: number): boolean {
    if (width === 0) return true;
    if (point < 0x2190) return false;
    const x = this.#before();
    if (x < 0) return false;
    const before = this.rows[this.y]!.cp[x]!;
    // A joined emoji (family, profession) or a skin tone extends the cell before it.
    if (before >= CLUSTER && before !== TAIL && this.clusters[before - CLUSTER]!.endsWith("\u200d")) return true;
    return point >= 0x1f3fb && point <= 0x1f3ff && before >= 0x261d;
  }

  #join(point: number): void {
    const x = this.#before();
    if (x < 0) return;
    const row = this.rows[this.y]!;
    const before = row.cp[x]!;
    if (before === 0 || before === TAIL) return;
    const text = this.cluster(before) + String.fromCodePoint(point);
    if (text.length > 32) return;
    let id = this.#clusterIds.get(text);
    if (id === undefined) {
      if (this.clusters.length > 100_000) return;
      id = CLUSTER + this.clusters.push(text) - 1;
      this.#clusterIds.set(text, id);
    }
    row.cp[x] = id;
    row.dirty = true;
    // The emoji form of a character that is otherwise one column wide.
    if (point === 0xfe0f && x + 1 < this.cols && row.cp[x + 1] !== TAIL && !this.#wrapPending) {
      this.#split(row, x + 1);
      row.cp[x + 1] = TAIL;
      row.st[x + 1] = row.st[x]!;
      row.used = Math.max(row.used, x + 2);
      if (x + 2 < this.cols) this.x = x + 2;
      else this.#wrapPending = true;
    }
  }

  /** The text of a cell. */
  readonly cluster = (id: number): string => (id >= CLUSTER ? this.clusters[id - CLUSTER]! : String.fromCodePoint(id === 0 ? 32 : id));

  #wrap(): void {
    this.#wrapPending = false;
    this.x = 0;
    this.#down(BREAK === "wrap" ? false : true);
  }

  /** To the next row, scrolling at the region's end. `wrapped` says whether that row now continues this one. */
  #down(wrapped?: boolean): void {
    if (this.y === this.#bottom) this.#scrollUp(1);
    else if (this.y < this.height - 1) this.y += 1;
    if (wrapped !== undefined) this.rows[this.y]!.wrapped = wrapped;
  }

  #scrollUp(count: number): void {
    const { rows } = this;
    const top = this.#top;
    const bottom = this.#bottom;
    count = Math.min(count, bottom - top + 1);
    for (let i = 0; i < count; i++) {
      const row = rows[top]!;
      if (top === 0 && this.#normal === undefined) this.#keep(row);
      for (let y = top; y < bottom; y++) rows[y] = rows[y + 1]!;
      row.clear(this.#blank);
      rows[bottom] = row;
    }
  }

  #scrollDown(count: number, top = this.#top): void {
    const { rows } = this;
    const bottom = this.#bottom;
    count = Math.min(count, bottom - top + 1);
    for (let i = 0; i < count; i++) {
      const row = rows[bottom]!;
      for (let y = bottom; y > top; y--) rows[y] = rows[y - 1]!;
      row.clear(this.#blank);
      rows[top] = row;
    }
  }

  /** Moves a row's cells to the ledger. */
  #keep(row: Row): void {
    const { ledger } = this;
    if (!row.wrapped || !ledger.joinable) ledger.begin();
    ledger.add(row.cp, row.st, 0, this.#extent(row), TAIL, this.cluster);
  }

  /** One past a row's last cell that shows anything. */
  #extent(row: Row): number {
    const { all } = this.styles;
    let to = row.used;
    while (to > 0 && row.cp[to - 1] === 0 && (row.st[to - 1] === 0 || (all[row.st[to - 1]!]!.bg === 0 && (all[row.st[to - 1]!]!.flags & 16) === 0))) to -= 1;
    return to;
  }

  #shiftRight(row: Row, x: number, count: number): void {
    const { cols } = this;
    this.#split(row, x);
    if (x + count < cols) {
      row.cp.copyWithin(x + count, x, cols - count);
      row.st.copyWithin(x + count, x, cols - count);
      if (row.cp[cols - 1] !== TAIL && widthOf(row.cp[cols - 1]!) === 2) row.cp[cols - 1] = 0;
    }
    row.used = cols;
    row.wipe(x, Math.min(cols, x + count), this.#blank);
    row.used = cols;
  }

  // Controls and sequences

  #control(b: number): void {
    if (b !== 0x1b) this.#last = 0;
    switch (b) {
      case 0x08:
        this.#wrapPending = false;
        if (this.x > 0) this.x -= 1;
        break;
      case 0x09:
        this.#tab(1);
        break;
      case 0x0a:
      case 0x0b:
      case 0x0c:
        this.#wrapPending = false;
        if (this.#newline) this.x = 0;
        this.#down(false);
        break;
      case 0x0d:
        this.#wrapPending = false;
        this.x = 0;
        break;
      case 0x0e:
        this.#shift = 1;
        break;
      case 0x0f:
        this.#shift = 0;
        break;
      case 0x1b:
        this.#state = State.Escape;
        break;
    }
  }

  #sequence(bytes: Uint8Array, i: number, end: number): number {
    switch (this.#state) {
      case State.Escape:
        this.#escape(bytes[i]!);
        return i + 1;
      case State.EscapeByte: {
        const b = bytes[i]!;
        this.#state = State.Ground;
        if (this.#slot >= 0) this.#graphics[this.#slot] = b === 0x30;
        else if (b === 0x38) for (const row of this.rows) {
          row.cp.fill(0x45);
          row.st.fill(0);
          row.used = this.cols;
          row.dirty = true;
        }
        return i + 1;
      }
      case State.Csi:
        for (; i < end; i++) {
          const b = bytes[i]!;
          if (b >= 0x30 && b < 0x3a) {
            const at = this.#count;
            if (at < 32) this.#params[at] = Math.min((this.#params[at]! < 0 ? 0 : this.#params[at]!) * 10 + b - 0x30, 0xffffff);
          } else if (b === 0x3b || b === 0x3a) {
            if (++this.#count < 32) {
              this.#params[this.#count] = -1;
              this.#colon[this.#count] = b === 0x3a ? 1 : 0;
            }
          } else if (b >= 0x3c && b < 0x40) this.#prefix = b;
          else if (b >= 0x20 && b < 0x30) this.#inter = b;
          else if (b >= 0x40 && b < 0x7f) {
            this.#state = State.Ground;
            this.#count = Math.min(this.#count + 1, 32);
            this.#csi(b);
            this.#last = 0;
            return i + 1;
          } else if (b === 0x1b) {
            this.#state = State.Escape;
            return i + 1;
          } else if (b === 0x18 || b === 0x1a) {
            this.#state = State.Ground;
            return i + 1;
          } else if (b < 0x20) this.#control(b);
        }
        return i;
      default:
        for (; i < end; i++) {
          const b = bytes[i]!;
          if (this.#stringEscape) {
            this.#stringEscape = false;
            this.#endString();
            if (b === 0x5c) return i + 1;
            this.#state = State.Escape;
            return i;
          }
          if (b === 0x1b) this.#stringEscape = true;
          else if (b === 0x07 && this.#state === State.Osc) {
            this.#endString();
            return i + 1;
          } else if (b === 0x18 || b === 0x1a) {
            this.#state = State.Ground;
            return i + 1;
          } else if (this.#stringLength < MAX_STRING) this.#string[this.#stringLength++] = b;
        }
        return i;
    }
  }

  #escape(b: number): void {
    this.#state = State.Ground;
    if (b !== 0x5b) this.#last = 0;
    switch (b) {
      case 0x5b: // [
        this.#state = State.Csi;
        this.#params[0] = -1;
        this.#colon[0] = 0;
        this.#count = 0;
        this.#prefix = 0;
        this.#inter = 0;
        break;
      case 0x5d: // ]
      case 0x50: // P
      case 0x58: // X
      case 0x5e: // ^
      case 0x5f: // _
        this.#state = b === 0x5d ? State.Osc : State.Text;
        this.#stringLength = 0;
        this.#stringEscape = false;
        break;
      case 0x28: // ( ) * +
      case 0x29:
      case 0x2a:
      case 0x2b:
        this.#state = State.EscapeByte;
        this.#slot = b - 0x28;
        break;
      case 0x23: // #
      case 0x20:
      case 0x25: // %
        this.#state = State.EscapeByte;
        this.#slot = b === 0x23 ? -1 : -2;
        break;
      case 0x37: // 7
        this.#saved = this.#snapshot();
        break;
      case 0x38: // 8
        this.#restore(this.#saved);
        break;
      case 0x44: // D
        this.#wrapPending = false;
        this.#down();
        break;
      case 0x45: // E
        this.#wrapPending = false;
        this.x = 0;
        this.#down();
        break;
      case 0x48: // H
        this.#tabs[this.x] = 1;
        break;
      case 0x4d: // M
        this.#wrapPending = false;
        if (this.y === this.#top) this.#scrollDown(1);
        else if (this.y > 0) this.y -= 1;
        break;
      case 0x63: // c
        this.reset();
        break;
      case 0x1b:
        this.#state = State.Escape;
        break;
      default:
        if (b < 0x20) this.#control(b);
    }
  }

  #endString(): void {
    const osc = this.#state === State.Osc;
    this.#state = State.Ground;
    if (!osc) return;
    const text = latin.decode(this.#string.subarray(0, this.#stringLength));
    const at = text.indexOf(";");
    const code = Number(at < 0 ? text : text.slice(0, at));
    const value = at < 0 ? "" : text.slice(at + 1);
    if (code === 0 || code === 2) this.title = value;
    else if (code === 8) {
      const from = value.indexOf(";");
      // A destination cut off at the limit is no destination.
      this.#link = from < 0 || this.#stringLength >= MAX_STRING ? "" : value.slice(from + 1);
      this.#restyle();
    } else if ((code === 10 || code === 11) && value === "?") {
      const color = code === 10 ? this.colors.foreground : this.colors.background;
      if (color !== undefined && /^#[0-9a-f]{6}$/i.test(color)) {
        const part = (from: number) => color.slice(from, from + 2).repeat(2);
        this.onReply(`\x1b]${code};rgb:${part(1)}/${part(3)}/${part(5)}\x1b\\`);
      }
    }
  }

  #arg(index: number, fallback: number): number {
    const value = index < this.#count ? this.#params[index]! : -1;
    return value < 0 ? fallback : value;
  }

  /** An argument that counts: absent and 0 both mean 1. */
  #times(index = 0): number {
    return Math.max(1, this.#arg(index, 1));
  }

  #csi(final: number): void {
    if (this.#inter !== 0) {
      if (this.#inter === 0x21 && final === 0x70) this.#softReset();
      else if (this.#inter === 0x24 && final === 0x70 && this.#prefix === 0x3f) this.#report(this.#arg(0, 0));
      return;
    }
    if (this.#prefix !== 0) {
      if (this.#prefix === 0x3f && (final === 0x68 || final === 0x6c)) {
        for (let i = 0; i < this.#count; i++) this.#mode(this.#arg(i, 0), final === 0x68);
      } else if (this.#prefix === 0x3f && (final === 0x4a || final === 0x4b)) this.#erase(final === 0x4a, this.#arg(0, 0));
      else if (this.#prefix === 0x3e && final === 0x63) this.onReply("\x1b[>0;276;0c");
      return;
    }
    const { rows } = this;
    const row = rows[this.y]!;
    switch (final) {
      case 0x40: // @
        this.#wrapPending = false;
        this.#shiftRight(row, this.x, Math.min(this.#times(), this.cols - this.x));
        break;
      case 0x41: // A
        this.#move(this.x, Math.max(this.y >= this.#top ? this.#top : 0, this.y - this.#times()));
        break;
      case 0x42: // B
      case 0x65: // e
        this.#move(this.x, Math.min(this.y <= this.#bottom ? this.#bottom : this.height - 1, this.y + this.#times()));
        break;
      case 0x43: // C
      case 0x61: // a
        this.#move(this.x + this.#times(), this.y);
        break;
      case 0x44: // D
        this.#move(this.x - this.#times(), this.y);
        break;
      case 0x45: // E
        this.#move(0, Math.min(this.y <= this.#bottom ? this.#bottom : this.height - 1, this.y + this.#times()));
        break;
      case 0x46: // F
        this.#move(0, Math.max(this.y >= this.#top ? this.#top : 0, this.y - this.#times()));
        break;
      case 0x47: // G
      case 0x60: // `
        this.#move(this.#times() - 1, this.y);
        break;
      case 0x48: // H
      case 0x66: // f
        this.#place(this.#times(1) - 1, this.#times() - 1);
        break;
      case 0x49: // I
        this.#tab(this.#times());
        break;
      case 0x4a: // J
        this.#erase(true, this.#arg(0, 0));
        break;
      case 0x4b: // K
        this.#erase(false, this.#arg(0, 0));
        break;
      case 0x4c: // L
        this.#wrapPending = false;
        if (this.y < this.#top || this.y > this.#bottom) break;
        this.x = 0;
        this.#scrollDown(this.#times(), this.y);
        break;
      case 0x4d: { // M
        this.#wrapPending = false;
        if (this.y < this.#top || this.y > this.#bottom) break;
        this.x = 0;
        // Deleted lines are gone: they never scrolled off the top.
        const count = Math.min(this.#times(), this.#bottom - this.y + 1);
        const gone = rows.splice(this.y, count);
        for (const line of gone) line.clear(this.#blank);
        rows.splice(this.#bottom - count + 1, 0, ...gone);
        break;
      }
      case 0x50: { // P
        this.#wrapPending = false;
        const count = Math.min(this.#times(), this.cols - this.x);
        this.#split(row, this.x);
        this.#split(row, this.x + count);
        row.cp.copyWithin(this.x, this.x + count);
        row.st.copyWithin(this.x, this.x + count);
        row.used = this.cols;
        row.wipe(this.cols - count, this.cols, this.#blank);
        break;
      }
      case 0x53: // S
        this.#scrollUp(this.#times());
        break;
      case 0x54: // T
        if (this.#count === 1) this.#scrollDown(this.#times());
        break;
      case 0x58: { // X
        this.#wrapPending = false;
        const to = Math.min(this.cols, this.x + this.#times());
        this.#split(row, this.x);
        this.#split(row, to);
        row.wipe(this.x, to, this.#blank);
        break;
      }
      case 0x5a: { // Z
        this.#wrapPending = false;
        for (let count = this.#times(); count > 0 && this.x > 0; count--) {
          do this.x -= 1;
          while (this.x > 0 && this.#tabs[this.x] === 0);
        }
        break;
      }
      case 0x62: // b
        if (this.#last !== 0) for (let count = Math.min(this.#times(), this.cols * this.height); count > 0; count--) this.#print(this.#last);
        break;
      case 0x63: // c
        this.onReply("\x1b[?1;2c");
        break;
      case 0x64: // d
        this.#place(this.x, this.#times() - 1);
        break;
      case 0x67: // g
        if (this.#arg(0, 0) === 0) this.#tabs[this.x] = 0;
        else if (this.#arg(0, 0) === 3) this.#tabs.fill(0);
        break;
      case 0x68: // h
      case 0x6c: // l
        for (let i = 0; i < this.#count; i++) {
          if (this.#params[i] === 4) this.#insert = final === 0x68;
          else if (this.#params[i] === 20) this.#newline = final === 0x68;
        }
        break;
      case 0x6d: // m
        this.#sgr();
        break;
      case 0x6e: // n
        if (this.#arg(0, 0) === 5) this.onReply("\x1b[0n");
        else if (this.#arg(0, 0) === 6) this.onReply(`\x1b[${this.y - (this.#origin ? this.#top : 0) + 1};${this.x + 1}R`);
        break;
      case 0x72: { // r
        const top = this.#times() - 1;
        const bottom = Math.min(this.height, Math.max(1, this.#arg(1, this.height) || this.height)) - 1;
        if (top < bottom) {
          this.#top = top;
          this.#bottom = bottom;
          this.#place(0, 0);
        }
        break;
      }
      case 0x73: // s
        this.#saved = this.#snapshot();
        break;
      case 0x74: // t
        if (this.#arg(0, 0) === 8 && this.#arg(1, 0) > 0 && this.#arg(2, 0) > 0) {
          this.pinned = true;
          this.resize(Math.min(this.#arg(2, 0), 1000), Math.min(this.#arg(1, 0), 500));
        }
        break;
      case 0x75: // u
        this.#restore(this.#saved);
        break;
    }
  }

  #move(x: number, y: number): void {
    this.#wrapPending = false;
    this.x = Math.max(0, Math.min(this.cols - 1, x));
    this.y = Math.max(0, Math.min(this.height - 1, y));
  }

  /** To a position, counted from the region's top in origin mode. */
  #place(x: number, y: number): void {
    if (this.#origin) this.#move(x, Math.min(this.#bottom, y + this.#top));
    else this.#move(x, y);
  }

  #tab(count: number): void {
    if (this.x === this.cols - 1) return;
    for (; count > 0 && this.x < this.cols - 1; count--) {
      do this.x += 1;
      while (this.x < this.cols - 1 && this.#tabs[this.x] === 0);
    }
  }

  #resetTabs(): void {
    this.#tabs = new Uint8Array(this.cols);
    for (let x = 0; x < this.cols; x += 8) this.#tabs[x] = 1;
  }

  /** Blanks both halves of a wide character that an edit at `x` would cut. */
  #split(row: Row, x: number): void {
    if (x <= 0 || x >= this.cols || row.cp[x] !== TAIL) return;
    row.cp[x - 1] = 0;
    row.cp[x] = 0;
  }

  #erase(display: boolean, how: number): void {
    const row = this.rows[this.y]!;
    const { cols } = this;
    // After the last column's character the cursor waits past the edge, and nothing right of it is left to erase.
    const x = this.#wrapPending ? cols : this.x;
    if (how === 0) {
      this.#split(row, x);
      row.wipe(x, cols, this.#blank);
      if (x === 0) row.wrapped = false;
    } else if (how === 1) {
      this.#split(row, x + 1);
      row.wipe(0, Math.min(cols, x + 1), this.#blank);
      if (display) {
        row.wrapped = false;
        if (x + 1 >= cols && this.y + 1 < this.height) this.rows[this.y + 1]!.wrapped = false;
      }
    } else if (how === 2) row.clear(this.#blank);
    if (!display) return;
    if (how === 3) {
      if (this.#normal === undefined) this.ledger.clear();
      return;
    }
    const [from, to] = how === 0 ? [this.y + 1, this.height] : how === 1 ? [0, this.y] : [0, this.height];
    for (let y = from; y < to; y++) this.rows[y]!.clear(this.#blank);
  }

  #restyle(): void {
    this.#style = this.styles.id(this.#fg, this.#bg, this.#flags, this.#link);
    this.#blank = this.#bg === 0 ? 0 : this.styles.id(0, this.#bg, 0, "");
  }

  #sgr(): void {
    const params = this.#params;
    const count = this.#count;
    for (let i = 0; i < count; i++) {
      const p = Math.max(0, params[i]!);
      const sub = i + 1 < count && this.#colon[i + 1] === 1;
      if (p === 0) this.#fg = this.#bg = this.#flags = 0;
      else if (p === 4 && sub) this.#flags = params[i + 1] === 0 ? this.#flags & ~8 : this.#flags | 8;
      else if (p <= 9 && p !== 5 && p !== 6) this.#flags |= [0, 1, 2, 4, 8, 0, 0, 16, 32, 64][p]!;
      else if (p === 21) this.#flags |= 8;
      else if (p === 22) this.#flags &= ~3;
      else if (p === 23) this.#flags &= ~4;
      else if (p === 24) this.#flags &= ~8;
      else if (p === 27) this.#flags &= ~16;
      else if (p === 28) this.#flags &= ~32;
      else if (p === 29) this.#flags &= ~64;
      else if (p >= 30 && p < 38) this.#fg = p - 29;
      else if (p === 39) this.#fg = 0;
      else if (p >= 40 && p < 48) this.#bg = p - 39;
      else if (p === 49) this.#bg = 0;
      else if (p >= 90 && p < 98) this.#fg = p - 81;
      else if (p >= 100 && p < 108) this.#bg = p - 91;
      else if (p === 38 || p === 48 || p === 58) {
        // `38;5;n` and `38;2;r;g;b`, or the same with colons, where a color space may come first.
        let last = i;
        while (last + 1 < count && this.#colon[last + 1] === 1) last += 1;
        const colons = last > i;
        const kind = params[i + 1];
        let color = -1;
        if (kind === 5 && i + 2 < count) color = (params[i + 2]! & 255) + 1;
        else if (kind === 2) {
          const from = colons && last - i >= 5 ? i + 3 : i + 2;
          if (from + 2 < count) color = 0x1000000 | ((params[from]! & 255) << 16) | ((params[from + 1]! & 255) << 8) | (params[from + 2]! & 255);
        }
        if (color >= 0 && p === 38) this.#fg = color;
        else if (color >= 0 && p === 48) this.#bg = color;
        i = colons ? last : i + (kind === 5 ? 2 : kind === 2 ? 4 : 0);
        continue;
      }
      while (i + 1 < count && this.#colon[i + 1] === 1) i += 1;
    }
    this.#restyle();
  }

  #mode(mode: number, on: boolean): void {
    switch (mode) {
      case 1:
        this.appCursor = on;
        break;
      case 6:
        this.#origin = on;
        this.#place(0, 0);
        break;
      case 7:
        this.#autowrap = on;
        if (!on) this.#wrapPending = false;
        break;
      case 25:
        this.cursorVisible = on;
        this.rows[this.y]!.dirty = true;
        break;
      case 47:
      case 1047:
        this.#swap(on);
        break;
      case 1048:
        if (on) this.#saved = this.#snapshot();
        else this.#restore(this.#saved);
        break;
      case 1049:
        if (on) this.#saved = this.#snapshot();
        this.#swap(on);
        if (!on) this.#restore(this.#saved);
        break;
      case 2004:
        this.bracketedPaste = on;
        break;
      case 2026:
        this.held = on;
        break;
    }
  }

  #report(mode: number): void {
    const known: Record<number, boolean> = { 1: this.appCursor, 6: this.#origin, 7: this.#autowrap, 25: this.cursorVisible, 1049: this.alternate, 2004: this.bracketedPaste, 2026: this.held };
    this.onReply(`\x1b[?${mode};${known[mode] === undefined ? 0 : known[mode] ? 1 : 2}$y`);
  }

  /** Shows the alternate screen, blank, or the normal one as it was left. */
  #swap(alternate: boolean): void {
    if (alternate === (this.#normal !== undefined)) return;
    if (alternate) {
      this.#normal = { rows: this.rows, saved: this.#saved };
      this.rows = Array.from({ length: this.height }, () => new Row(this.cols));
    } else {
      const normal = this.#normal!;
      this.#normal = undefined;
      this.rows = normal.rows;
      this.#saved = normal.saved;
      for (const row of this.rows) row.dirty = true;
      if (this.rows.length !== this.height || this.rows[0]!.cp.length !== this.cols) {
        const { cols, height } = this;
        [this.cols, this.height] = [this.rows[0]!.cp.length, this.rows.length];
        [this.x, this.y] = [Math.min(this.#saved.x, this.cols - 1), Math.min(this.#saved.y, this.height - 1)];
        this.#reflow(cols, height);
        this.#saved.x = this.x;
        this.#saved.y = this.y;
      }
    }
    this.#top = 0;
    this.#bottom = this.height - 1;
  }

  #snapshot(): Saved {
    return { x: this.x, y: this.y, style: this.#style, fg: this.#fg, bg: this.#bg, flags: this.#flags, origin: this.#origin, graphics: [...this.#graphics], shift: this.#shift };
  }

  #restore(saved: Saved): void {
    this.#move(saved.x, saved.y);
    this.#fg = saved.fg;
    this.#bg = saved.bg;
    this.#flags = saved.flags;
    this.#origin = saved.origin;
    this.#graphics = [...saved.graphics];
    this.#shift = saved.shift;
    this.#restyle();
  }

  #softReset(): void {
    this.#top = 0;
    this.#bottom = this.height - 1;
    this.#fg = this.#bg = this.#flags = 0;
    this.#insert = this.#origin = false;
    this.#autowrap = this.cursorVisible = true;
    this.appCursor = false;
    this.#graphics = [false, false, false, false];
    this.#shift = 0;
    this.#restyle();
    this.#saved = { ...this.#snapshot(), x: 0, y: 0 };
  }

  reset(): void {
    this.#swap(false);
    this.#softReset();
    this.bracketedPaste = this.held = this.#newline = false;
    this.#link = "";
    this.#restyle();
    this.#resetTabs();
    for (const row of this.rows) row.clear(0);
    this.#move(0, 0);
  }

  // Size

  resize(cols: number, height: number): void {
    if (cols === this.cols && height === this.height) return;
    this.#wrapPending = false;
    if (this.#normal === undefined) this.#reflow(cols, height);
    else {
      // A full-screen program draws again for its new size; the normal screen is fitted when it returns.
      const old = this.rows;
      this.rows = Array.from({ length: height }, (_, y) => {
        const row = new Row(cols);
        const from = old[y];
        if (from !== undefined) {
          row.cp.set(from.cp.subarray(0, cols));
          row.st.set(from.st.subarray(0, cols));
          row.used = Math.min(from.used, cols);
          if (row.cp[cols - 1] !== TAIL && cols < from.cp.length && from.cp[cols] === TAIL) row.cp[cols - 1] = 0;
        }
        return row;
      });
      this.cols = cols;
      this.height = height;
    }
    this.#move(this.x, this.y);
    this.#top = 0;
    this.#bottom = this.height - 1;
    this.#resetTabs();
  }

  /**
   * Fits the normal screen to a new size: its lines wrap again at the new
   * width, rows that no longer fit go to the ledger, and rows that now fit come
   * back from it.
   */
  #reflow(cols: number, height: number): void {
    const { ledger } = this;
    type Cells = { cp: Array<number>; st: Array<number> };
    const lines: Array<Cells> = [];
    let last = this.height - 1;
    while (last > this.y && this.#extent(this.rows[last]!) === 0) last -= 1;
    let cursorLine = 0;
    let cursorAt = 0;
    const fromLedger = (line: Line): Cells => {
      const cells: Cells = { cp: [], st: [] };
      let unit = 0;
      let run = 0;
      let style = 0;
      for (const char of line.text) {
        while (run < line.runs.length && line.runs[run]!.start <= unit) style = line.runs[run++]!.style;
        unit += char.length;
        const point = char.codePointAt(0)!;
        const width = widthOf(point);
        const before = cells.cp.length - (cells.cp[cells.cp.length - 1] === TAIL ? 2 : 1);
        if (before >= 0 && (width === 0 || (cells.cp[before]! >= CLUSTER && this.cluster(cells.cp[before]!).endsWith("\u200d")) || (point >= 0x1f3fb && point <= 0x1f3ff))) {
          const text = this.cluster(cells.cp[before]!) + char;
          let id = this.#clusterIds.get(text);
          if (id === undefined) {
            id = CLUSTER + this.clusters.push(text) - 1;
            this.#clusterIds.set(text, id);
          }
          cells.cp[before] = id;
          continue;
        }
        cells.cp.push(point);
        cells.st.push(style);
        if (width === 2) {
          cells.cp.push(TAIL);
          cells.st.push(style);
        }
      }
      return cells;
    };
    for (let y = 0; y <= last; y++) {
      const row = this.rows[y]!;
      if (!row.wrapped || (y === 0 && !ledger.joinable)) lines.push({ cp: [], st: [] });
      else if (y === 0) lines.push(fromLedger(ledger.pop()!));
      const line = lines[lines.length - 1]!;
      if (y === this.y) {
        cursorLine = lines.length - 1;
        cursorAt = line.cp.length + this.x;
      }
      const to = this.#extent(row);
      for (let x = 0; x < to; x++) {
        line.cp.push(row.cp[x]!);
        line.st.push(row.st[x]!);
      }
    }
    /** The rows one line takes at the new width, and where the cursor lands in them. */
    const fit = (line: Cells, cursor: number): { rows: Array<Row>; x: number; y: number } => {
      const rows = [new Row(cols)];
      let x = 0;
      let at = { x: 0, y: 0 };
      const { cp, st } = line;
      for (let i = 0; i < cp.length; i++) {
        const wide = cp[i + 1] === TAIL && cols > 1;
        if (cp[i] === TAIL) continue;
        if (x + (wide ? 2 : 1) > cols) {
          const row = new Row(cols);
          row.wrapped = true;
          rows.push(row);
          x = 0;
        }
        const row = rows[rows.length - 1]!;
        if (i === cursor || (wide && i + 1 === cursor)) at = { x, y: rows.length - 1 };
        row.cp[x] = cp[i]!;
        row.st[x] = st[i]!;
        x += 1;
        if (wide) {
          row.cp[x] = TAIL;
          row.st[x] = st[i]!;
          x += 1;
        }
        row.used = x;
      }
      if (cursor >= cp.length) {
        const past = x + cursor - cp.length;
        at = { x: Math.min(cols - 1, past), y: rows.length - 1 };
      }
      return { rows, ...at };
    };
    let rows: Array<Row> = [];
    let y = 0;
    let x = 0;
    lines.forEach((line, index) => {
      const fitted = fit(line, index === cursorLine ? cursorAt : -1);
      if (index === cursorLine) {
        y = rows.length + fitted.y;
        x = fitted.x;
      }
      rows.push(...fitted.rows);
    });
    while (rows.length < height && ledger.size > 0) {
      const fitted = fit(fromLedger(ledger.pop()!), -1).rows;
      rows = [...fitted, ...rows];
      y += fitted.length;
    }
    this.cols = cols;
    while (rows.length > height) {
      // Blank rows under the cursor go before rows with text above it do.
      if (rows.length - 1 > y && this.#extent(rows[rows.length - 1]!) === 0) {
        rows.pop();
        continue;
      }
      this.#keep(rows.shift()!);
      y -= 1;
    }
    while (rows.length < height) rows.push(new Row(cols));
    this.rows = rows;
    this.height = height;
    this.x = Math.max(0, x);
    this.y = Math.max(0, y);
  }

  // Reading

  /** A screen row's text, without the untouched cells at its end. */
  text(y: number): string {
    const row = this.rows[y]!;
    let text = "";
    for (let x = 0; x < this.#extent(row); x++) if (row.cp[x] !== TAIL) text += this.cluster(row.cp[x]!);
    return text;
  }

  /** The cells of a screen row up to its last visible one. */
  extent(y: number): number {
    return this.#extent(this.rows[y]!);
  }

  /** The number of the line the cursor is on, and its text and that of the lines above it on the screen, oldest first. */
  current(): { line: number; texts: Array<string> } {
    const joined = this.rows[0]!.wrapped && this.ledger.joinable && this.ledger.size > 0;
    const texts = [joined ? this.ledger.line(this.ledger.end - 1).text : ""];
    const first = this.ledger.end - (joined ? 1 : 0);
    for (let y = 0; y <= this.y || (y < this.height && this.rows[y]!.wrapped); y++) {
      if (y > 0 && !this.rows[y]!.wrapped) texts.push("");
      texts[texts.length - 1] += this.text(y);
    }
    return { line: first + texts.length - 1, texts };
  }
  /** The whole session as logical lines: the ledger, then the normal screen. */
  lines(): Array<string> {
    const out: Array<string> = [];
    for (let line = this.ledger.dropped; line < this.ledger.end; line++) out.push(this.ledger.line(line).text);
    this.rows.forEach((row, y) => {
      if (row.wrapped && out.length > 0 && (y > 0 || this.ledger.joinable)) out[out.length - 1] += this.text(y);
      else out.push(this.text(y));
    });
    return out;
  }
}
