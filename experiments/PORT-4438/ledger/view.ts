/**
 * The session as a page: everything it printed, as text at the reader's own
 * width, then its live screen.
 *
 * Only the lines near the viewport are in the document. They are ordinary
 * elements in an ordinary scroller, so touch scrolling, selection, copying and
 * a screen reader's reading all work as they do on any page. The live screen
 * keeps the session's columns while they fit; where they don't, as on a phone,
 * its rows wrap like the rest.
 */
import { isWebUrl, linksIn } from "@terminal-frame/src/protocol";
import { type Hit, type Line, rowsOf, Search } from "./ledger";
import type { Style } from "./styles";
import { TAIL, type Terminal } from "./vt";
import { cellsOf } from "./width";

const LINE = 17;
/** Chromium lays out nothing past 2^25 px; a taller session scrolls in proportion. */
const TALLEST = 24_000_000;

const css = `
[data-ledger]{position:absolute;inset:0;overflow-y:scroll;overflow-x:hidden;overflow-anchor:none;outline:none;font:13px/${LINE}px 'JetBrains Mono','Fira Code',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-ligatures:none;-webkit-text-size-adjust:none;text-size-adjust:none}
[data-ledger-past]{position:relative;overflow:hidden}
[data-ledger-near]{position:absolute;left:0;top:0}
[data-ledger-line]{white-space:break-spaces;word-break:break-all;overflow:hidden}
[data-ledger-now]{position:relative}
[data-ledger-now]>div{min-height:${LINE}px;white-space:pre}
[data-ledger-now=wrap]>div{white-space:break-spaces;word-break:break-all}
[data-ledger] i{font-style:inherit;display:inline-block;width:var(--cell);height:${LINE}px;vertical-align:top;overflow:hidden;white-space:pre}
[data-ledger] i.w{width:calc(2*var(--cell))}
[data-ledger] a{color:inherit;cursor:pointer;text-decoration:underline;text-decoration-style:dotted}
[data-ledger-cursor]{position:absolute;pointer-events:none;box-sizing:border-box;border:1px solid currentColor}
[data-ledger-cursor=on]{background:currentColor;opacity:.6}
[data-ledger-keys]{position:absolute;opacity:0;width:1ch;height:${LINE}px;padding:0;border:0;margin:0;resize:none;outline:0;white-space:pre;overflow:hidden;font:inherit}
[data-ledger-find]{position:absolute;top:0;right:12px;z-index:2;display:flex;gap:6px;align-items:center;padding:4px 8px;font:13px system-ui,sans-serif;background:inherit;border:1px solid currentColor}
[data-ledger-find][hidden]{display:none}
[data-ledger-find] input{font:inherit;width:14em;max-width:40vw;color:inherit;background:transparent;border:1px solid currentColor}
[data-ledger-find] button{font:inherit;color:inherit;background:transparent;border:1px solid currentColor;min-width:28px;min-height:24px}
[data-ledger-end]{position:absolute;right:16px;bottom:8px;z-index:1;font:13px system-ui,sans-serif;color:inherit;background:inherit;border:1px solid currentColor;padding:4px 10px}
[data-ledger-say]{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
::highlight(ledger-hit){background:#9e6a03;color:#fff}
::highlight(ledger-here){background:#f0883e;color:#000}
`;

const basic = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"];
const fallback = ["#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf", "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec"];

export interface ViewEvents {
  readonly onSize: (cols: number, rows: number) => void;
  /** A click on a link; `misleading` when its own text names another host. */
  readonly onLink: (event: MouseEvent, url: string, misleading: boolean) => void;
}

export class View {
  readonly scroller: HTMLDivElement;
  readonly keys: HTMLTextAreaElement;
  readonly #term: Terminal;
  readonly #document: Document;
  readonly #window: Window & typeof globalThis;
  readonly #events: ViewEvents;
  readonly #sheet: CSSStyleSheet;
  readonly #past: HTMLDivElement;
  readonly #near: HTMLDivElement;
  readonly #now: HTMLDivElement;
  readonly #cursor: HTMLDivElement;
  readonly #find: HTMLDivElement;
  readonly #query: HTMLInputElement;
  readonly #found: HTMLElement;
  readonly #toEnd: HTMLButtonElement;
  readonly #say: HTMLDivElement;
  #colors: Record<string, string | undefined> = {};
  #ruled = 0;
  #cell = 8;
  /** The columns text wraps at here. */
  #width = 80;
  #narrow = false;
  #frame = 0;
  #heldSince = 0;
  /** Whether the view follows the newest output. */
  #following = true;
  /** The first row shown, when it doesn't. */
  #row = 0;
  #scrolled = 0;
  #shown: { first: number; last: number; epoch: number; width: number } | undefined;
  #rowElements: Array<HTMLDivElement> = [];
  #search: Search | undefined;
  #at = -1;
  #here: Hit | undefined;
  #speaking = false;
  #spoken = 0;
  #sayTimer = 0;
  /** Frames drawn, for the bench. */
  drawn = 0;

  constructor(screen: HTMLElement, window: Window & typeof globalThis, term: Terminal, events: ViewEvents) {
    const { document } = window;
    this.#term = term;
    this.#document = document;
    this.#window = window;
    this.#events = events;
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    const looks = document.createElement("style");
    document.head.appendChild(looks);
    this.#sheet = looks.sheet!;

    const make = <K extends keyof HTMLElementTagNameMap>(tag: K, name: string, parent: HTMLElement) => {
      const element = document.createElement(tag);
      element.setAttribute(`data-ledger${name}`, "");
      parent.appendChild(element);
      return element;
    };
    this.scroller = make("div", "", screen);
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute("role", "region");
    this.scroller.setAttribute("aria-label", "Session output");
    this.#past = make("div", "-past", this.scroller);
    this.#near = make("div", "-near", this.#past);
    this.#now = make("div", "-now", this.scroller);
    this.#cursor = make("div", "-cursor", this.#now);
    this.#cursor.setAttribute("aria-hidden", "true");
    this.keys = make("textarea", "-keys", this.#now);
    this.keys.setAttribute("aria-label", "Terminal input");
    this.keys.autocapitalize = "off";
    this.keys.spellcheck = false;
    this.keys.setAttribute("autocorrect", "off");

    this.#toEnd = make("button", "-end", screen);
    this.#toEnd.type = "button";
    this.#toEnd.textContent = "Latest ↓";
    this.#toEnd.hidden = true;
    this.#toEnd.addEventListener("click", () => this.follow());

    this.#find = make("div", "-find", screen);
    this.#find.setAttribute("role", "search");
    this.#find.hidden = true;
    this.#query = document.createElement("input");
    this.#query.type = "search";
    this.#query.setAttribute("aria-label", "Search the session");
    this.#found = document.createElement("span");
    this.#found.setAttribute("role", "status");
    const button = (label: string, name: string, press: () => void) => {
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = label;
      element.setAttribute("aria-label", name);
      element.addEventListener("click", press);
      return element;
    };
    this.#find.append(this.#query, this.#found, button("↑", "Earlier match", () => this.go(1)), button("↓", "Later match", () => this.go(-1)), button("✕", "Close search", () => this.closeSearch()));
    this.#query.addEventListener("input", () => this.search(this.#query.value));
    this.#query.addEventListener("keydown", (event) => {
      if (event.key === "Enter") this.go(event.shiftKey ? -1 : 1);
      else if (event.key === "Escape") this.closeSearch();
    });
    this.#say = make("div", "-say", screen);
    this.#say.setAttribute("aria-live", "polite");

    this.scroller.addEventListener("scroll", () => this.#onScroll(), { passive: true });
    this.scroller.addEventListener("click", (event) => {
      const link = (event.target as Element).closest("a");
      if (link !== null) events.onLink(event, link.dataset.url!, link.dataset.other !== undefined);
      else if (this.#window.getSelection()?.isCollapsed !== false && !this.keys.readOnly) this.focus();
    });
    this.#measure();
    void document.fonts?.ready.then(() => this.#measure());
    if (typeof window.ResizeObserver === "function") new window.ResizeObserver(() => this.#measure()).observe(this.scroller);
  }

  focus(): void {
    if (this.keys.readOnly) this.scroller.focus({ preventScroll: true });
    else this.keys.focus({ preventScroll: true });
  }

  // Size and color

  #measure(): void {
    const { document } = { document: this.#document };
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
    probe.textContent = "W".repeat(100);
    this.scroller.appendChild(probe);
    const cell = probe.getBoundingClientRect().width / 100;
    probe.remove();
    if (cell > 0) this.#cell = cell;
    const cols = Math.max(2, Math.floor((this.scroller.clientWidth + 0.01) / this.#cell));
    const rows = Math.max(1, Math.floor(this.scroller.clientHeight / LINE));
    this.fit = { cols, rows };
    if (!this.#term.pinned) this.#term.resize(cols, rows);
    this.#events.onSize(cols, rows);
    this.scroller.style.setProperty("--cell", `${this.#cell}px`);
    this.draw();
  }
  /** What the frame itself has room for. */
  fit = { cols: 80, rows: 24 };

  theme(colors: Record<string, string | undefined>): void {
    this.#colors = colors;
    while (this.#sheet.cssRules.length > 0) this.#sheet.deleteRule(0);
    this.#ruled = 0;
    this.draw();
  }

  #color(color: number): string {
    if (color > 0xffffff) return `#${(color & 0xffffff).toString(16).padStart(6, "0")}`;
    const index = color - 1;
    if (index < 16) return this.#colors[basic[index]!] ?? fallback[index]!;
    if (index >= 232) return `rgb(${[0, 0, 0].map(() => 8 + (index - 232) * 10).join()})`;
    const level = (part: number) => (part === 0 ? 0 : 55 + part * 40);
    const cube = index - 16;
    return `rgb(${level(Math.floor(cube / 36))},${level(Math.floor(cube / 6) % 6)},${level(cube % 6)})`;
  }

  /** One rule for each look, the first time it is needed. */
  #rules(): void {
    const { all } = this.#term.styles;
    for (; this.#ruled < all.length; this.#ruled++) {
      const { bg, flags, fg } = all[this.#ruled]!;
      let front = fg === 0 ? "" : this.#color((flags & 1) !== 0 && fg <= 8 ? fg + 8 : fg);
      let back = bg === 0 ? "" : this.#color(bg);
      if ((flags & 16) !== 0) [front, back] = [back || (this.#colors.background ?? "#000"), front || (this.#colors.foreground ?? "#fff")];
      const rule = [
        front && `color:${front}`,
        back && `background:${back}`,
        (flags & 1) !== 0 && "font-weight:bold",
        (flags & 2) !== 0 && "opacity:.7",
        (flags & 4) !== 0 && "font-style:italic",
        (flags & 72) !== 0 && `text-decoration:${(flags & 8) !== 0 ? "underline " : ""}${(flags & 64) !== 0 ? "line-through" : ""}`,
        (flags & 32) !== 0 && "visibility:hidden",
      ].filter(Boolean).join(";");
      this.#sheet.insertRule(`.s${this.#ruled}{${rule}}`, this.#sheet.cssRules.length);
    }
  }

  // Drawing

  #resting = true;
  #wroteAt = 0;
  /** Draws after output, and once more when it stops. */
  wrote(): void {
    this.#wroteAt = performance.now();
    if (this.#resting) {
      this.#resting = false;
      const rest = () => {
        const left = this.#wroteAt + 300 - performance.now();
        if (left > 0) return void this.#window.setTimeout(rest, left);
        this.#resting = true;
        this.draw();
      };
      this.#window.setTimeout(rest, 300);
    }
    this.draw();
  }

  /** Draws on the next frame, once however often it is asked. */
  draw(): void {
    if (this.#frame !== 0) return;
    this.#frame = this.#window.requestAnimationFrame(() => {
      this.#frame = 0;
      // A program that asked to hold drawing gets 150 ms, in case it never finishes.
      if (this.#term.held) {
        const now = performance.now();
        if (this.#heldSince === 0) this.#heldSince = now;
        if (now - this.#heldSince < 150) return this.draw();
      }
      this.#heldSince = 0;
      this.#render();
    });
  }

  #height(rows: number): number {
    return Math.min(rows * LINE, TALLEST);
  }

  #render(): void {
    const term = this.#term;
    const { ledger } = term;
    this.drawn += 1;
    this.#rules();
    this.#width = Math.min(this.fit.cols, term.cols);
    this.#narrow = this.fit.cols < term.cols;
    const past = term.alternate ? 0 : ledger.rows(this.#width);
    this.#past.style.height = `${this.#height(past)}px`;
    this.#past.hidden = term.alternate;
    this.#screen();
    const { scroller } = this;
    if (this.#following) {
      scroller.scrollTop = scroller.scrollHeight;
      this.#scrolled = scroller.scrollTop;
      this.#row = Math.max(0, past - Math.floor((scroller.clientHeight - this.#now.offsetHeight) / LINE));
    }
    this.#lines(past);
    this.#toEnd.hidden = this.#following;
    if (this.#search !== undefined && this.#search.stale) this.search(this.#query.value, false);
    if (this.#speaking) this.#announce();
  }

  /** The lines near the viewport, in place of those that were. */
  #lines(past: number): void {
    const { ledger } = this.#term;
    const { scroller } = this;
    const width = this.#width;
    const view = Math.ceil(scroller.clientHeight / LINE);
    const real = past * LINE;
    const tall = this.#height(past);
    const top = this.#following ? Math.max(0, past - view) : Math.min(this.#row, past);
    // At rest, enough is in the document for a screen reader to read back through; more follows as it scrolls.
    const margin = view * (this.#resting ? 10 : 1);
    if (past === 0 || (this.#following && !this.#resting && scroller.clientHeight <= this.#now.offsetHeight)) {
      // Following a screen that fills the view: nothing older shows.
      this.#near.replaceChildren();
      this.#shown = undefined;
      return;
    }
    const from = ledger.lineAt(Math.max(0, top - margin), width);
    const until = Math.min(past, top + view + margin);
    let row = from.row;
    let last = from.line;
    const rows: Array<number> = [];
    while (last < ledger.end && row < until) {
      const line = ledger.line(last);
      const count = rowsOf(line.cells, line.fancy, () => line.text, width);
      rows.push(count);
      row += count;
      last += 1;
    }
    const at = real <= tall ? from.row * LINE : Math.max(0, Math.min(tall, scroller.scrollTop) - (top - from.row) * LINE);
    this.#near.style.transform = `translateY(${at}px)`;
    this.#near.style.width = `${Math.ceil(width * this.#cell) + 1}px`;
    const shown = this.#shown;
    // The newest line may still grow, so it is drawn each time.
    if (shown !== undefined && shown.first === from.line && shown.last === last && shown.epoch === ledger.epoch && shown.width === width && last < ledger.end - 1) return;
    // A line that stays keeps its element, and with it a selection or a screen reader's place.
    const kept = new Map<number, HTMLElement>();
    if (shown?.epoch === ledger.epoch) for (const element of this.#near.children) kept.set(Number(element.getAttribute("data-ledger-line")), element as HTMLElement);
    for (const [number, element] of kept) if (number < from.line || number >= last || number === ledger.end - 1) element.remove();
    let after = this.#near.firstElementChild;
    for (let number = from.line; number < last; number++) {
      let element = kept.get(number);
      if (element !== undefined && element === after) after = element.nextElementSibling;
      else {
        element = this.#document.createElement("div");
        element.setAttribute("data-ledger-line", String(number));
        this.#fill(element, ledger.line(number));
        this.#near.insertBefore(element, after);
      }
      element.style.height = `${rows[number - from.line]! * LINE}px`;
    }
    this.#shown = { first: from.line, last, epoch: ledger.epoch, width };
    this.#mark();
  }

  /**
   * A line's text in its styles, with its links. `whole` is the line this is a
   * row of, and `from` where the row starts in it, so an address that wraps is
   * one link on every row it touches.
   */
  #fill(element: HTMLElement, { fancy, runs, text }: Line, whole = text, offset = 0): void {
    const { all } = this.#term.styles;
    const links = (whole.includes("://") ? linksIn(whole, Infinity) : [])
      .map(({ start, url }) => ({ from: Math.max(0, start - offset), to: Math.min(text.length, start + url.length - offset), url }))
      .filter(({ from, to }) => from < to);
    const cuts = new Set<number>([0, text.length]);
    for (const { start } of runs) cuts.add(start);
    for (const { from, to } of links) cuts.add(from).add(to);
    const edges = [...cuts].sort((a, b) => a - b);
    let run = -1;
    let link = 0;
    let anchor: HTMLElement | undefined;
    for (let i = 0; i + 1 < edges.length; i++) {
      const [from, to] = [edges[i]!, edges[i + 1]!];
      while (run + 1 < runs.length && runs[run + 1]!.start <= from) run += 1;
      while (link < links.length && links[link]!.to <= from) link += 1;
      const id = run < 0 ? 0 : runs[run]!.style;
      const style: Style = all[id]!;
      const shown = link < links.length && links[link]!.from <= from ? links[link]!.url : "";
      const url = style.link !== "" ? style.link : shown;
      let parent = element;
      if (url !== "" && isWebUrl(url)) {
        if (anchor?.dataset.url !== url) {
          anchor = this.#document.createElement("a");
          anchor.setAttribute("role", "link");
          anchor.dataset.url = url;
          anchor.title = url;
          element.appendChild(anchor);
        }
        if (shown !== "" && new URL(shown).host !== new URL(url).host) anchor.dataset.other = "";
        parent = anchor;
      } else anchor = undefined;
      if (id !== 0) {
        const span = this.#document.createElement("span");
        span.className = `s${id}`;
        parent.appendChild(span);
        parent = span;
      }
      this.#put(parent, text.slice(from, to), fancy);
    }
    if (text === "" && element.firstChild === null) element.appendChild(this.#document.createElement("br"));
  }

  /** Text, with a box of whole cells around each character a fallback font may draw at another width. */
  #put(parent: HTMLElement, text: string, fancy: boolean): void {
    if (!fancy) return void parent.append(text);
    let plain = "";
    for (const { cells, text: cell } of cellsOf(text)) {
      if (cells < 2 && cell.charCodeAt(0) < 0x1100) {
        plain += cell;
        continue;
      }
      if (plain !== "") parent.append(plain);
      plain = "";
      const box = this.#document.createElement("i");
      if (cells === 2) box.className = "w";
      box.textContent = cell;
      parent.append(box);
    }
    if (plain !== "") parent.append(plain);
  }

  /** The live screen, redrawing only the rows that changed. */
  #screen(): void {
    const term = this.#term;
    const now = this.#now;
    const mode = this.#narrow ? "wrap" : "";
    if (now.getAttribute("data-ledger-now") !== mode) {
      now.setAttribute("data-ledger-now", mode);
      for (const row of term.rows) row.dirty = true;
    }
    // Blank rows under the cursor say nothing where every row counts.
    let count = term.height;
    if (this.#narrow || !term.pinned) while (count > term.y + 1 && term.extent(count - 1) === 0) count -= 1;
    if (!this.#narrow && !term.pinned) count = term.height;
    while (this.#rowElements.length < count) {
      const row = this.#document.createElement("div");
      this.#rowElements.push(row);
      now.insertBefore(row, this.#cursor);
      term.rows[this.#rowElements.length - 1]!.dirty = true;
    }
    while (this.#rowElements.length > count) this.#rowElements.pop()!.remove();
    const rows = term.rows as Array<(typeof term.rows)[number] & { element?: HTMLDivElement }>;
    for (let y = 0, next = 0; y < count; y = next) {
      next = y + 1;
      while (next < count && rows[next]!.wrapped) next += 1;
      const group = rows.slice(y, next);
      if (group.every((row, i) => !row.dirty && row.element === this.#rowElements[y + i])) continue;
      const lines = group.map((_, i) => this.#line(y + i));
      const whole = lines.map(({ text }) => text).join("");
      let offset = 0;
      group.forEach((row, i) => {
        const element = (row.element = this.#rowElements[y + i]!);
        row.dirty = false;
        // Narrower than the session, a wrapped line is one element, broken again at this width.
        element.hidden = this.#narrow && i > 0;
        if (!this.#narrow || i === 0) element.replaceChildren();
        this.#fill(this.#narrow ? this.#rowElements[y]! : element, lines[i]!, whole, offset);
        offset += lines[i]!.text.length;
      });
    }
    const { style } = this.#cursor;
    this.#cursor.hidden = !term.cursorVisible;
    let y = Math.min(term.y, count - 1);
    let { x } = term;
    if (this.#narrow) for (; y > 0 && rows[y]!.wrapped; y--) x += term.extent(y - 1);
    const element = this.#rowElements[y];
    if (element === undefined) return;
    const left = (x % this.#width) * this.#cell;
    const top = element.offsetTop + Math.floor(x / this.#width) * LINE;
    style.left = this.keys.style.left = `${left}px`;
    style.top = this.keys.style.top = `${top}px`;
    style.width = `${this.#cell}px`;
    style.height = `${LINE}px`;
    this.#cursor.setAttribute("data-ledger-cursor", this.#document.activeElement === this.keys ? "on" : "");
  }

  #line(y: number): Line {
    const term = this.#term;
    const row = term.rows[y]!;
    const to = term.extent(y);
    const runs: Array<{ start: number; style: number }> = [];
    let text = "";
    let style = 0;
    let fancy = false;
    for (let x = 0; x < to; x++) {
      const cp = row.cp[x]!;
      if (cp === TAIL) continue;
      if (row.st[x] !== style) runs.push({ start: text.length, style: (style = row.st[x]!) });
      if (cp >= 0x300) fancy = true;
      text += term.cluster(cp);
    }
    return { text, runs, cells: to, fancy };
  }

  // Scrolling

  #onScroll(): void {
    const { scroller } = this;
    const { scrollTop } = scroller;
    if (scrollTop === this.#scrolled) return;
    const moved = scrollTop - this.#scrolled;
    this.#scrolled = scrollTop;
    this.#following = scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
    const past = this.#term.alternate ? 0 : this.#term.ledger.rows(this.#width);
    const real = past * LINE;
    const tall = this.#height(past);
    if (real <= tall) this.#row = Math.floor(scrollTop / LINE);
    else if (scrollTop <= 0) this.#row = 0;
    // A short move is that many rows; a long one lands in proportion.
    else if (Math.abs(moved) < scroller.clientHeight * 3) this.#row = Math.max(0, Math.min(past, this.#row + Math.round(moved / LINE)));
    else this.#row = Math.floor((scrollTop / tall) * past);
    this.draw();
  }

  follow(): void {
    this.#following = true;
    this.draw();
    this.focus();
  }

  /** Puts row `row` near the top third of the view. */
  #show(row: number): void {
    const { scroller } = this;
    const past = this.#term.ledger.rows(this.#width);
    this.#row = Math.max(0, row - Math.floor(scroller.clientHeight / LINE / 3));
    this.#following = false;
    const real = past * LINE;
    const tall = this.#height(past);
    this.#past.style.height = `${tall}px`;
    scroller.scrollTop = real <= tall ? this.#row * LINE : (this.#row / past) * tall;
    this.#scrolled = scroller.scrollTop;
    // The lines around it can wait until it is on screen.
    this.wrote();
  }

  // Search

  openSearch(): void {
    this.#find.hidden = false;
    this.#query.focus();
    this.#query.select();
  }

  closeSearch(): void {
    this.#find.hidden = true;
    this.#search = undefined;
    this.#here = undefined;
    this.#mark();
    this.focus();
  }

  /** Searches as the person types: newest first, a few ms at a time. Answers once every line is searched. */
  search(query: string, jump = true): Promise<number> {
    this.#at = -1;
    this.#here = undefined;
    if (query === "") {
      this.#search = undefined;
      this.#found.textContent = "";
      this.#mark();
      return Promise.resolve(0);
    }
    const search = (this.#search = new Search(this.#term.ledger, query));
    return new Promise((resolve) => {
      const step = () => {
        if (this.#search !== search) return resolve(-1);
        const done = search.step(6);
        if (jump && this.#at < 0 && search.count > 0) this.go(1);
        this.#count();
        if (done) resolve(search.count);
        else this.#window.setTimeout(step, 0);
      };
      step();
    });
  }

  #count(): void {
    const search = this.#search;
    if (search === undefined) return;
    this.#found.textContent = search.count === 0 ? (search.done ? "No matches" : "Searching…") : `${(this.#at + 1).toLocaleString()} of ${search.count.toLocaleString()}${search.done ? "" : "+"}`;
  }

  /** To the match `by` further back; the first is the newest. */
  go(by: number): void {
    const search = this.#search;
    if (search === undefined || search.count === 0) return;
    this.#at = (this.#at + by + search.count) % search.count;
    this.#here = search.hit(this.#at);
    this.#count();
    if (this.#here !== undefined) this.#show(this.#term.ledger.rowOf(this.#here.line, this.#width));
    this.#mark();
  }

  /** Marks the matches on the lines in the document. */
  #mark(): void {
    const { CSS, Highlight } = this.#window as unknown as { CSS?: { highlights?: Map<string, unknown> }; Highlight?: new (...ranges: Array<Range>) => unknown };
    if (CSS?.highlights === undefined || Highlight === undefined) return;
    const query = this.#search?.query.toLowerCase() ?? "";
    const all: Array<Range> = [];
    const here: Array<Range> = [];
    if (query !== "") {
      for (const line of this.#near.children) {
        const text = line.textContent!.toLowerCase();
        for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) {
          const range = this.#range(line, at, at + query.length);
          if (range === undefined) break;
          const current = this.#here !== undefined && this.#here.start === at && Number(line.getAttribute("data-ledger-line")) === this.#here.line;
          (current ? here : all).push(range);
        }
      }
    }
    CSS.highlights.set("ledger-hit", new Highlight(...all));
    CSS.highlights.set("ledger-here", new Highlight(...here));
  }

  #range(line: Element, from: number, to: number): Range | undefined {
    const range = this.#document.createRange();
    const walk = this.#document.createTreeWalker(line, 4);
    let at = 0;
    let started = false;
    for (let node = walk.nextNode() as Text | null; node !== null; node = walk.nextNode() as Text | null) {
      const end = at + node.length;
      if (!started && from < end) {
        range.setStart(node, from - at);
        started = true;
      }
      if (started && to <= end) {
        range.setEnd(node, to - at);
        return range;
      }
      at = end;
    }
    return undefined;
  }

  // Speech

  speak(on: boolean): void {
    this.#speaking = on;
    this.#spoken = this.#term.current().line;
  }

  /** New lines, read out at most once a second: their text when there are few, their number when there are many. */
  #announce(): void {
    if (this.#sayTimer !== 0 || this.#term.alternate) return;
    this.#sayTimer = this.#window.setTimeout(() => {
      this.#sayTimer = 0;
      const { ledger } = this.#term;
      const { line, texts } = this.#term.current();
      const first = line - texts.length + 1;
      const from = Math.max(Math.min(this.#spoken, line), ledger.dropped);
      this.#spoken = line;
      const count = line - from;
      if (count === 0) return;
      const last: Array<string> = [];
      // The newest that say something, and the line being written, which may be a question.
      for (let number = line; number >= from && number > line - 100 && last.length < (count > 20 ? 2 : 21); number--) {
        const text = (number >= first ? texts[number - first]! : ledger.line(number).text).trim();
        if (text !== "") last.unshift(text);
      }
      this.#say.textContent = (count > 20 ? [`${count.toLocaleString()} new lines`, ...last] : last).join("\n");
    }, 1000);
  }
}
