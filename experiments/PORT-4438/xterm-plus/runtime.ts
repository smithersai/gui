/**
 * The best the current stack can do: the package's own frame runtime and
 * xterm.js, with nothing taken away, plus
 *
 * - scrollback deep enough for the whole session instead of 1,000 rows;
 * - the session's own size, from `CSI 8 ; rows ; cols t`, instead of the
 *   frame's, so a watcher's screen matches the owner's;
 * - characters as wide as the host's tmux takes them to be, through xterm.js's
 *   own `unicode.register`, so a row with an emoji keeps its columns;
 * - a burst larger than xterm.js's 50 MB write buffer waits instead of being
 *   thrown away;
 * - a finger scrolls, which xterm.js 6 leaves out;
 * - search behind Ctrl+F, newest first, a few ms at a time. `@xterm/addon-search`
 *   reads the whole buffer in one go, which holds up the page; the bench still
 *   runs it, as `findAll` and `findOne`, to show the difference.
 *
 * It wraps `startTerminalFrame`; it changes none of its source.
 */
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { type ITerminalOptions, Terminal } from "@xterm/xterm";
import { startTerminalFrame } from "@terminal-frame/src/frame";

import { after, type Before, joins, widthOf } from "../ledger/width";

declare const SCROLLBACK: number;

const sizeMark = /\x1b\[8;(\d+);(\d+)t/;
const latin1 = new TextDecoder("latin1");
const encoder = new TextEncoder();
const BACKLOG = 8 * 1024 * 1024;

/** A character's properties, as xterm.js packs them: what the next one needs to know, its columns, and whether it joins the one before. */
const pack = (state: Before, width: number, joined: boolean) => (state << 3) | (width << 1) | (joined ? 1 : 0);
const hostWidths = {
  version: "tmux",
  wcwidth: (cp: number) => widthOf(cp) as 0 | 1 | 2,
  charProperties: (cp: number, before: number): number => {
    // Nearly all text: one column, joining nothing.
    if (cp < 0x300 && cp >= 0x20 && before >> 3 !== 2) return 2;
    const joined = before !== 0 && joins(cp, (before >> 3) as Before);
    return pack(after(cp, joined), joined ? (cp === 0xfe0f ? 2 : (before >> 1) & 3) : widthOf(cp), joined);
  },
};

class Plus extends Terminal {
  static last: Plus | undefined;
  readonly search = new SearchAddon({ highlightLimit: 1000 });
  pinned = false;
  /** Bytes handed over and not yet worked through. */
  pending = 0;
  #queue: Promise<void> = Promise.resolve();
  #handed = 0;
  #drained: (() => void) | undefined;
  constructor(options: ITerminalOptions) {
    super({ ...options, scrollback: SCROLLBACK, allowProposedApi: true });
    this.loadAddon(this.search);
    this.unicode.register(hostWidths);
    this.unicode.activeVersion = "tmux";
    Plus.last = this;
  }
  /** Draws the session's grid at the largest size, up to the usual one, that fits the frame whole. */
  shrink(): void {
    const box = this.element?.parentElement;
    if (box == null) return;
    this.options.fontSize = 13;
    const cell = (this as unknown as { _core: { _renderService: { dimensions: { css: { cell: { width: number; height: number } } } } } })._core._renderService.dimensions.css.cell;
    const scale = Math.min(1, (box.clientWidth - 14) / (cell.width * this.cols), box.clientHeight / (cell.height * this.rows));
    if (scale < 1) this.options.fontSize = Math.max(1, Math.floor(13 * scale * 10) / 10);
  }
  override write(given: string | Uint8Array, done?: () => void): void {
    let data = typeof given === "string" ? encoder.encode(given) : given;
    const size = data.length;
    this.pending += size;
    const finished = () => {
      this.pending -= size;
      done?.();
    };
    this.#queue = this.#queue.then(async () => {
      // A new size applies between the bytes before its mark and those after.
      for (let mark = sizeMark.exec(latin1.decode(data)); mark !== null; mark = sizeMark.exec(latin1.decode(data))) {
        const before = data.subarray(0, mark.index);
        await new Promise<void>((resolve) => super.write(before, resolve));
        this.pinned = true;
        this.resize(Number(mark[2]), Number(mark[1]));
        this.shrink();
        this.scrollToBottom();
        data = data.subarray(mark.index + mark[0].length);
      }
      // xterm.js throws away what it is given past 50 MB of backlog, so the rest waits here.
      this.#handed += data.length;
      super.write(data, () => {
        this.#handed -= data.length;
        finished();
        if (this.#handed < BACKLOG / 2) this.#drained?.();
      });
      if (this.#handed > BACKLOG) await new Promise<void>((resolve) => (this.#drained = resolve));
    });
  }
}

class PinnedFit extends FitAddon {
  #term: Plus | undefined;
  override activate(term: Terminal): void {
    super.activate(term);
    this.#term = term as Plus;
  }
  override fit(): void {
    if (this.#term?.pinned !== true) super.fit();
    else this.#term.shrink();
  }
}

startTerminalFrame(window, { Terminal: Plus, FitAddon: PinnedFit });

// A finger drags the rows, and they run on for a moment after it lifts.
let finger: { y: number; at: number; speed: number } | undefined;
let owed = 0;
const drag = (pixels: number) => {
  const term = Plus.last!;
  const row = term.element!.clientHeight / term.rows;
  owed += pixels;
  const rows = Math.trunc(owed / row);
  owed -= rows * row;
  if (rows !== 0) term.scrollLines(-rows);
};
document.body.style.touchAction = "none";
window.addEventListener("touchstart", (event) => {
  owed = 0;
  finger = event.touches.length === 1 ? { y: event.touches[0]!.clientY, at: event.timeStamp, speed: 0 } : undefined;
}, { passive: true });
window.addEventListener("touchmove", (event) => {
  if (finger === undefined) return;
  const { clientY } = event.touches[0]!;
  const moved = clientY - finger.y;
  finger = { y: clientY, at: event.timeStamp, speed: moved / Math.max(1, event.timeStamp - finger.at) };
  drag(moved);
}, { passive: true });
window.addEventListener("touchend", () => {
  let speed = finger?.speed ?? 0;
  finger = undefined;
  let last = performance.now();
  const glide = (now: number) => {
    if (finger !== undefined || Math.abs(speed) < 0.05) return;
    drag(speed * (now - last));
    speed *= 0.998 ** (now - last);
    last = now;
    requestAnimationFrame(glide);
  };
  requestAnimationFrame(glide);
}, { passive: true });

const box = document.createElement("input");
box.type = "search";
box.hidden = true;
box.setAttribute("aria-label", "Search output");
box.style.cssText = "position:absolute;top:4px;right:20px;z-index:2;font:13px ui-monospace,monospace";
document.body.appendChild(box);
const said = document.createElement("output");
said.style.cssText = "position:absolute;top:28px;right:20px;z-index:2;font:13px ui-monospace,monospace";
document.body.appendChild(said);

/** A match: the row its line starts on, the row after the line, and where in the line's text it is. */
interface Match {
  readonly from: number;
  readonly to: number;
  readonly at: number;
}
let matches: Array<Match> = [];
let current = 0;
let length = 0;
let latest = 0;
/** Selects a match and brings it to the middle of the screen. */
const reveal = ({ at, from, to }: Match) => {
  const term = Plus.last!;
  const buffer = term.buffer.active;
  let left = at;
  for (let y = from; y < to; y++) {
    const line = buffer.getLine(y)!;
    for (let x = 0; x < term.cols; x++) {
      const cell = line.getCell(x)!;
      if (cell.getWidth() === 0) continue;
      if (left <= 0) {
        term.select(x, y, length);
        term.scrollToLine(Math.max(0, y - (term.rows >> 1)));
        return;
      }
      left -= cell.getChars().length || 1;
    }
  }
};
const find = async (query: string): Promise<number> => {
  const mine = ++latest;
  const { active: buffer } = Plus.last!.buffer;
  const needle = query.toLowerCase();
  matches = [];
  current = 0;
  length = query.length;
  Plus.last!.clearSelection();
  said.textContent = "";
  if (needle === "") return 0;
  let started = performance.now();
  for (let to = buffer.length; to > 0; ) {
    let from = to - 1;
    while (from > 0 && buffer.getLine(from)!.isWrapped) from -= 1;
    let text = "";
    for (let y = from; y < to; y++) text += buffer.getLine(y)!.translateToString(y === to - 1);
    text = text.toLowerCase();
    for (let at = text.lastIndexOf(needle); at >= 0; at = at === 0 ? -1 : text.lastIndexOf(needle, at - 1)) {
      if (matches.push({ from, to, at }) === 1) reveal(matches[0]!);
    }
    to = from;
    if (performance.now() - started > 6) {
      said.textContent = `${matches.length}+`;
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (mine !== latest) return -1;
      started = performance.now();
    }
  }
  said.textContent = matches.length === 0 ? "No matches" : `${matches.length}`;
  return matches.length;
};
box.addEventListener("input", () => void find(box.value));
box.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && matches.length > 0) reveal(matches[(current = (current + (event.shiftKey ? matches.length - 1 : 1)) % matches.length)]!);
  if (event.key === "Escape") {
    box.hidden = true;
    void find("");
    Plus.last!.focus();
  }
});
window.addEventListener("keydown", (event) => {
  if (!event.ctrlKey || event.key !== "f") return;
  event.preventDefault();
  event.stopPropagation();
  box.hidden = false;
  box.focus();
}, true);

// What the bench reads from inside the frame.
Object.assign(window, {
  bench: {
    find,
    /** The published addon, marking every match, and without. */
    findAll: (query: string) => Plus.last!.search.findPrevious(query, { decorations: { matchOverviewRuler: "#d29922", activeMatchColorOverviewRuler: "#f0883e", matchBackground: "#5a4300", activeMatchBackground: "#9e6a03" } }),
    findOne: (query: string) => Plus.last!.search.findPrevious(query),
    rows: () => Plus.last!.buffer.active.length,
    line: (y: number) => Plus.last!.buffer.active.getLine(y)?.translateToString(true) ?? "",
    selected: () => Plus.last!.getSelection(),
    toTop: () => Plus.last!.scrollToTop(),
    toBottom: () => Plus.last!.scrollToBottom(),
    text: () => {
      const buffer = Plus.last!.buffer.active;
      const out: Array<string> = [];
      for (let y = 0; y < buffer.length; y++) {
        const line = buffer.getLine(y)!;
        const next = buffer.getLine(y + 1);
        const text = line.translateToString(next?.isWrapped !== true);
        if (line.isWrapped && out.length > 0) out[out.length - 1] += text;
        else out.push(text);
      }
      return out;
    },
  },
});
