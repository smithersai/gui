/**
 * One file as one document the browser owns.
 *
 * The whole text is in the page as plain rows, once, and no node is replaced after that. So find in page, selection,
 * copy and a screen reader work on the whole file, as on any page, and a search or selection made while the file is
 * still loading survives. Two browser features make it quick at any size: a chunk off screen keeps its text but costs
 * no style or layout until it is needed (`content-visibility: auto`), and colour is painted over the text (`paint.ts`).
 *
 * Chromium leaves a skipped chunk out of the accessibility tree (measured on 159, README.md). So once the rows
 * are in, the view lays the rest out too, a few milliseconds at a time: `settled`, a screen reader has every line.
 */
import { canPaint, highlight, Ink, inkOf } from "./paint";
import type { FromWorker, ToWorker } from "./protocol";
import { type FileText, indexOf, isCut, readFile, rowOfLine, wrappedRows } from "./text";

/** How long one slice of adding rows may hold the main thread. */
const SLICE_MS = 5;
/** The code's line height, in CSS pixels; `lens.css` sets the same. */
export const ROW_HEIGHT = 20;

/** A 1-based position and the token there. */
export interface Token {
  readonly line: number;
  readonly column: number;
  readonly text: string;
}

export interface Mark {
  readonly line: number;
  readonly column: number;
  readonly end?: number | undefined;
  readonly kind: "symbol" | "error" | "warning" | "info";
}

export interface LensOptions {
  readonly text: string;
  /** Shiki's grammar id, or null for plain text. */
  readonly language: string | null;
  /** Shiki's theme id. */
  readonly theme: string;
  /** A 1-based line to open at. */
  readonly line?: number | undefined;
  /** Colours to swap, such as one the theme draws below the host's contrast. */
  readonly recolor?: Readonly<Record<string, string>> | undefined;
  /** The first screen has its colours, or needs none. */
  readonly onColored?: ((exact: boolean) => void) | undefined;
  /** Every row is in the page: find in page now covers the whole file. */
  readonly onComplete?: (() => void) | undefined;
  /** Every row is laid out: the accessibility tree now holds the whole file. */
  readonly onSettled?: (() => void) | undefined;
}

let worker: Worker | undefined;
let lastId = 0;
const views = new Map<number, Lens>();

const send = (message: ToWorker): void => {
  if (worker === undefined) {
    worker = new Worker(new URL("./tokenizer.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => views.get(data.id)?.receive(data);
  }
  worker.postMessage(message);
};

/** Starts the tokenizer before the first file, for a page that knows it will show one. */
export const warm = (): void => send({ type: "close", id: 0 });

const markInk = (kind: Mark["kind"]): Highlight =>
  highlight(`mark-${kind}`, kind === "symbol" ? "background-color:var(--lens-symbol)" : `text-decoration:underline wavy var(--lens-${kind})`, 1);
const cursorInk = (): Highlight => highlight("cursor", "background-color:var(--lens-cursor);color:var(--lens-cursor-text)", 2);

const pause = (): Promise<void> =>
  new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });

/** A moment the page has nothing else to do, or half a second from now. Safari has no idle callback. */
const idle = (): Promise<void> =>
  "requestIdleCallback" in globalThis ? new Promise((resolve) => requestIdleCallback(() => resolve(), { timeout: 500 })) : pause();

/** The nearest ancestor that scrolls, or null when the page does. */
const scrollerOf = (from: HTMLElement): HTMLElement | null => {
  for (let element = from.parentElement; element !== null; element = element.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(element).overflowY)) return element;
  }
  return null;
};

export class Lens {
  readonly file: FileText;
  private readonly id = ++lastId;
  private readonly chunks: Array<HTMLElement> = [];
  private readonly numbers = new Map<Element, number>();
  private readonly filled: Uint8Array;
  private readonly near = new Set<number>();
  private readonly painted = new Map<number, { readonly exact: boolean; readonly tokens: Uint32Array }>();
  private readonly ink = new Map<number, Ink>();
  private readonly marks = new Ink();
  private readonly caret = new Ink();
  private colors: ReadonlyArray<string> = [];
  private readonly observer: IntersectionObserver;
  private readonly host: HTMLElement;
  private readonly options: LensOptions;
  private marked: Array<HTMLElement> = [];
  private closed = false;
  private width = 0;
  /** Counts the passes of `settle`, so that a later one ends an earlier one. */
  private pass = 0;
  private readonly resized: ResizeObserver;
  private announced = false;
  private ready!: () => void;
  private readonly inked = new Promise<void>((resolve) => { this.ready = resolve; });

  constructor(host: HTMLElement, options: LensOptions) {
    this.host = host;
    this.options = options;
    this.file = readFile(options.text);
    const count = this.file.chunkRows.length - 1;
    this.filled = new Uint8Array(count);
    host.classList.add("lens");
    if (canPaint()) {
      cursorInk();
      for (const kind of ["symbol", "error", "warning", "info"] as const) markInk(kind);
    }
    host.style.setProperty("--lens-digits", String(Math.max(3, String(this.file.lines).length)));

    const scroller = scrollerOf(host);
    const columns = this.columns();
    const shells = document.createDocumentFragment();
    for (let chunk = 0; chunk < count; chunk++) {
      const shell = document.createElement("div");
      shell.className = "lens-chunk";
      shell.style.containIntrinsicBlockSize = `auto ${wrappedRows(this.file, chunk, columns) * ROW_HEIGHT}px`;
      this.chunks.push(shell);
      this.numbers.set(shell, chunk);
      shells.append(shell);
    }

    // The first screen's rows go in with this frame; the rest follow in slices.
    const start = options.line === undefined ? 0 : indexOf(this.file.chunkRows, rowOfLine(this.file, options.line - 1));
    for (let chunk = start, rows = 0; chunk < count && rows * ROW_HEIGHT < 2 * innerHeight; chunk++) {
      this.fill(chunk);
      rows += this.file.chunkRows[chunk + 1]! - this.file.chunkRows[chunk]!;
    }
    if (start > 0) this.fill(start - 1);
    host.replaceChildren(shells);
    host.addEventListener("copy", this.copy);

    this.observer = new IntersectionObserver(this.observe, { root: scroller, rootMargin: "50% 0px" });
    for (const shell of this.chunks) this.observer.observe(shell);
    this.width = host.clientWidth;
    this.resized = new ResizeObserver(this.resize);
    this.resized.observe(host);
    views.set(this.id, this);
    if (options.language !== null && canPaint()) {
      const starts = this.file.chunkRows.map((row) => this.file.rowStarts[row]!);
      const plain = Uint8Array.from(this.chunks, (_, chunk) => (isCut(this.file, chunk) ? 1 : 0));
      send({ type: "open", id: this.id, text: options.text, language: options.language, theme: options.theme, chunkStarts: starts, plain });
    } else {
      this.ready();
      this.announce(true);
    }
    void this.fillRest();
  }

  close(): void {
    this.closed = true;
    this.observer.disconnect();
    this.resized.disconnect();
    this.host.removeEventListener("copy", this.copy);
    for (const ink of [...this.ink.values(), this.marks, this.caret]) ink.clear();
    views.delete(this.id);
    if (this.options.language !== null && canPaint()) send({ type: "close", id: this.id });
  }

  /** Marks the lines from `line` to `lineEnd`, 1-based, and brings the first to the middle of the scroller. */
  reveal(line: number | undefined, lineEnd = line): void {
    for (const row of this.marked) row.removeAttribute("aria-current");
    this.marked = [];
    if (line === undefined || line < 1 || line > this.file.lines) return;
    for (let at = line; at <= Math.min(Math.max(line, lineEnd ?? line), this.file.lines); at++) {
      const row = this.rowElement(rowOfLine(this.file, at - 1));
      row.setAttribute("aria-current", "location");
      this.marked.push(row);
    }
    // The first scroll lays out chunks whose height was an estimate; the second lands on what they came to.
    for (let pass = 0; pass < 2; pass++) this.marked[0]!.scrollIntoView({ block: "center" });
  }

  /** A language server's marks, painted like colours. */
  setMarks(marks: ReadonlyArray<Mark>): void {
    this.marks.clear();
    if (!canPaint()) return;
    for (const mark of marks) {
      const token = this.tokenAt(mark.line, mark.column);
      const end = mark.kind === "symbol" ? mark.column + (token?.text.length ?? 1) : (mark.end ?? mark.column + (token?.text.length ?? 1));
      this.paintSpan(this.marks, markInk(mark.kind), mark.line, mark.column, end);
    }
  }

  /** The keyboard's cursor: a symbol, kept in view. */
  setCursor(cursor: { readonly line: number; readonly column: number } | undefined): void {
    this.caret.clear();
    if (cursor === undefined || !canPaint()) return;
    const token = this.tokenAt(cursor.line, cursor.column);
    this.paintSpan(this.caret, cursorInk(), cursor.line, cursor.column, cursor.column + (token?.text.length ?? 1));
    this.rowElement(rowOfLine(this.file, cursor.line - 1)).scrollIntoView({ block: "nearest" });
  }

  /** The token under a point, from the text and not from an element per token. */
  tokenUnder(x: number, y: number): Token | undefined {
    const at = document.caretPositionFromPoint(x, y);
    if (at === null || !this.host.contains(at.offsetNode)) return undefined;
    const offset = this.offsetOf(at.offsetNode, at.offset);
    if (offset === undefined) return undefined;
    const line = this.file.rowLines[indexOf(this.file.rowStarts, offset)]!;
    return this.tokenAt(line + 1, offset - this.lineStart(line) + 1);
  }

  /** The coloured tokens of a 1-based line; none until its chunk has been coloured. */
  tokensOf(line: number): Array<Token> {
    const row = rowOfLine(this.file, line - 1);
    const chunk = indexOf(this.file.chunkRows, row);
    const tokens = this.painted.get(chunk)?.tokens;
    if (tokens === undefined) return [];
    const base = this.file.rowStarts[this.file.chunkRows[chunk]!]!;
    const start = this.file.rowStarts[row]!;
    const end = this.file.rowStarts[row + 1]!;
    const found: Array<Token> = [];
    for (let at = 0; at < tokens.length; at += 3) {
      const from = base + tokens[at]!;
      if (from >= end) break;
      if (from < start) continue;
      const raw = this.file.text.slice(from, base + tokens[at + 1]!);
      const text = raw.trimStart();
      found.push({ line, column: from - start + raw.length - text.length + 1, text: text.trimEnd() });
    }
    return found;
  }

  /** Where a line's first row sits on screen, for a host that anchors a card under a token. */
  rectOf(token: Token): DOMRect {
    const range = document.createRange();
    const node = this.rowElement(rowOfLine(this.file, token.line - 1)).firstChild!;
    range.setStart(node, token.column - 1);
    range.setEnd(node, Math.min(token.column - 1 + token.text.length, node.nodeValue!.length));
    return range.getBoundingClientRect();
  }

  receive(message: FromWorker): void {
    if (message.type === "plain") {
      this.ready();
      return this.announce(true);
    }
    this.colors = message.colors;
    if (message.type === "ready") {
      // A new highlight restyles every laid-out row, so all of them come at once and before the view settles.
      for (let index = 1; index < this.colors.length; index++) inkOf(this.colorOf(index));
      this.host.style.setProperty("--lens-ink", this.colorOf(0));
      this.host.style.backgroundColor = message.background;
      this.ready();
      return this.want();
    }
    if (!this.painted.get(message.chunk)?.exact) this.painted.set(message.chunk, message);
    if (this.near.has(message.chunk)) this.paint(message.chunk);
  }

  private tokenAt(line: number, column: number): Token | undefined {
    return this.tokensOf(line).find((token) => token.column <= column && column < token.column + token.text.length);
  }

  private lineStart(line: number): number {
    return this.file.rowStarts[rowOfLine(this.file, line)]!;
  }

  private columns(): number {
    const probe = document.createElement("div");
    probe.className = "lens-row";
    probe.textContent = "0".repeat(100);
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre;padding:0;inline-size:max-content";
    this.host.replaceChildren(probe);
    const width = probe.getBoundingClientRect().width / 100;
    const padding = 14 + (Math.max(3, String(this.file.lines).length) + 3) * width;
    return Math.max(20, Math.floor((this.host.clientWidth - padding) / (width || 7)));
  }

  /** Puts a chunk's rows in the page: one element and one text node each, never touched again. */
  private fill(chunk: number): void {
    if (this.filled[chunk] === 1) return;
    this.filled[chunk] = 1;
    const rows = document.createDocumentFragment();
    for (let row = this.file.chunkRows[chunk]!; row < this.file.chunkRows[chunk + 1]!; row++) {
      const element = document.createElement("div");
      element.className = "lens-row";
      // The rest of a cut line has no number of its own.
      const line = this.file.rowLines[row]!;
      if (line !== this.file.rowLines[row - 1]) element.dataset["line"] = String(line + 1);
      element.textContent = this.file.text.slice(this.file.rowStarts[row]!, this.file.rowStarts[row + 1]!);
      rows.append(element);
    }
    this.chunks[chunk]!.append(rows);
  }

  /** Runs `work` for every chunk in slices with a `wait` before each; answers false if the view closed or `stale` came true. */
  private async inSlices(wait: () => Promise<void>, work: (chunk: number) => void, stale = (): boolean => false): Promise<boolean> {
    for (let chunk = 0; chunk < this.chunks.length;) {
      await wait();
      if (this.closed || stale()) return false;
      const end = performance.now() + SLICE_MS;
      while (chunk < this.chunks.length && performance.now() < end) work(chunk++);
    }
    return true;
  }

  private async fillRest(): Promise<void> {
    if (!await this.inSlices(pause, (chunk) => this.fill(chunk))) return;
    this.host.dataset["complete"] = "";
    this.options.onComplete?.();
    await this.inked;
    await this.settle();
  }

  /** Lays out the chunks off screen, each once. The browser keeps the reader's place as heights become exact. */
  private async settle(): Promise<void> {
    const pass = ++this.pass;
    const whole = await this.inSlices(idle, (chunk) => {
      const shell = this.chunks[chunk]!;
      shell.style.contentVisibility = "visible";
      // Read back so the slice pays for this chunk's layout, and stops in time.
      void shell.offsetHeight;
    }, () => this.pass !== pass);
    if (!whole) return;
    this.host.dataset["settled"] = "";
    this.options.onSettled?.();
  }

  /** A new width wraps every row again: skip the chunks off screen as at first, then settle again. */
  private readonly resize = (): void => {
    if (this.host.clientWidth === this.width) return;
    this.width = this.host.clientWidth;
    delete this.host.dataset["settled"];
    this.pass++;
    for (const shell of this.chunks) shell.style.contentVisibility = "";
    if (this.host.dataset["complete"] !== undefined) void this.inked.then(() => this.settle());
  };

  private rowElement(row: number): HTMLElement {
    const chunk = indexOf(this.file.chunkRows, row);
    this.fill(chunk);
    return this.chunks[chunk]!.children[row - this.file.chunkRows[chunk]!] as HTMLElement;
  }

  private readonly observe = (entries: ReadonlyArray<IntersectionObserverEntry>): void => {
    for (const entry of entries) {
      const chunk = this.numbers.get(entry.target)!;
      if (entry.isIntersecting) {
        this.near.add(chunk);
        this.fill(chunk);
        if (this.painted.has(chunk)) this.paint(chunk);
      } else if (this.near.delete(chunk)) {
        this.ink.get(chunk)?.clear();
        this.ink.delete(chunk);
      }
    }
    this.want();
  };

  /** Asks for the colours the screen lacks, from its middle outwards. */
  private want(): void {
    if (this.options.language === null || !canPaint()) return;
    const missing = [...this.near].filter((chunk) => !this.painted.get(chunk)?.exact && !isCut(this.file, chunk));
    if (missing.length === 0) return this.announce(true);
    const middle = (Math.min(...this.near) + Math.max(...this.near)) / 2;
    missing.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle) || a - b);
    send({ type: "want", id: this.id, chunks: missing });
  }

  private paint(chunk: number): void {
    const { tokens, exact } = this.painted.get(chunk)!;
    this.ink.get(chunk)?.clear();
    const ink = new Ink();
    this.ink.set(chunk, ink);
    const { rowStarts, chunkRows } = this.file;
    let row = chunkRows[chunk]!;
    const base = rowStarts[row]!;
    const elements = this.chunks[chunk]!.children;
    for (let at = 0; at < tokens.length; at += 3) {
      if (tokens[at + 2] === 0) continue;
      const start = base + tokens[at]!;
      while (rowStarts[row + 1]! <= start) row++;
      const node = elements[row - chunkRows[chunk]!]!.firstChild!;
      ink.add(inkOf(this.colorOf(tokens[at + 2]!)), node, start - rowStarts[row]!, base + tokens[at + 1]! - rowStarts[row]!);
    }
    this.announce(exact);
  }

  private colorOf(index: number): string {
    const color = this.colors[index]!;
    return this.options.recolor?.[color.toUpperCase()] ?? color;
  }

  private announce(exact: boolean): void {
    if (this.announced) return;
    this.announced = true;
    this.host.dataset["colored"] = exact ? "exact" : "guess";
    this.options.onColored?.(exact);
  }

  private paintSpan(ink: Ink, to: Highlight, line: number, column: number, end: number): void {
    if (line < 1 || line > this.file.lines) return;
    const node = this.rowElement(rowOfLine(this.file, line - 1)).firstChild;
    const length = node?.nodeValue?.replace(/\r?\n$/, "").length ?? 0;
    if (column - 1 < length) ink.add(to, node!, column - 1, Math.min(end - 1, length));
  }

  /** A position in the page as an offset in the file; undefined outside the rows. */
  private offsetOf(node: Node, offset: number): number | undefined {
    const element = node instanceof Text ? node.parentElement : node instanceof HTMLElement ? node : null;
    const row = element?.closest<HTMLElement>(".lens-row");
    const shell = element?.closest<HTMLElement>(".lens-chunk");
    if (shell == null) {
      // The view itself, which select-all names by child index.
      return node === this.host ? this.file.rowStarts[this.file.chunkRows[Math.min(offset, this.chunks.length)]!] : undefined;
    }
    const first = this.file.chunkRows[this.numbers.get(shell)!]!;
    if (row == null) return this.file.rowStarts[first + offset];
    const start = first + Array.prototype.indexOf.call(shell.children, row);
    return node instanceof Text ? this.file.rowStarts[start]! + offset : this.file.rowStarts[start + (offset > 0 ? 1 : 0)];
  }

  /** Copies the file's own text: its line endings, and no break where a long line was cut. */
  private readonly copy = (event: ClipboardEvent): void => {
    const range = getSelection()?.rangeCount ? getSelection()!.getRangeAt(0) : undefined;
    if (range === undefined || range.collapsed) return;
    const start = this.offsetOf(range.startContainer, range.startOffset);
    let end = this.offsetOf(range.endContainer, range.endOffset);
    if (start === undefined || end === undefined) return;
    // Select all stops short of a final line break, which no line shows.
    if (start === 0 && /^\r?\n$/.test(this.file.text.slice(end))) end = this.file.text.length;
    event.clipboardData?.setData("text/plain", this.file.text.slice(start, end));
    event.preventDefault();
  };
}
