/**
 * The frame runtime: the package's protocol, spoken by the ledger terminal.
 *
 * It takes the place of `terminalFrameRuntime` through `TerminalFrame`'s own
 * `runtime` prop, so it runs in the same opaque-origin frame, under the same
 * policy, with no network, and says the same messages.
 */
import { initializeId, isPageKey, isRecord, isWebUrl, maxInputLength, nonceAttribute } from "@terminal-frame/src/protocol";
import { bytesFor } from "./keys";
import { View } from "./view";
import { Terminal } from "./vt";

const html = document.documentElement;
const screen = document.createElement("div");
screen.setAttribute("data-smithers-terminal", "");
document.body.appendChild(screen);
let connected = false;

const open = (port: MessagePort, options: Record<string, unknown>) => {
  const post = (method: string, params: Record<string, unknown>) => port.postMessage({ jsonrpc: "2.0", method, params });
  const term = new Terminal(80, 24);
  let readOnly = true;
  let speaking = false;
  let size = "";
  let tabMovesFocus = false;

  const send = (data: string) => {
    if (readOnly) return;
    for (let start = 0; start < data.length; ) {
      let end = Math.min(start + maxInputLength, data.length);
      // Never split a surrogate pair between messages.
      if (end < data.length && (data.charCodeAt(end - 1) & 0xfc00) === 0xd800) end -= 1;
      post("terminal/input", { data: data.slice(start, end) });
      start = end;
    }
  };

  // A label naming one host must not open another: the destination shows, and a second click confirms it.
  const strip = document.createElement("button");
  strip.type = "button";
  strip.setAttribute("data-smithers-terminal-link", "");
  strip.hidden = true;
  document.body.appendChild(strip);
  strip.addEventListener("click", (event) => {
    if (!event.isTrusted || event.detail > 1) return;
    post("terminal/link", { url: strip.textContent! });
    strip.hidden = true;
    view.focus();
  });

  const view = new View(screen, window, term, {
    onSize: (cols, rows) => {
      if (size === `${cols}x${rows}`) return;
      size = `${cols}x${rows}`;
      post("terminal/resize", { cols, rows });
    },
    onLink: (event, url, misleading) => {
      if (!event.isTrusted || !isWebUrl(url)) return;
      event.preventDefault();
      if (misleading) {
        strip.textContent = url;
        strip.hidden = false;
        strip.focus();
      } else post("terminal/link", { url });
    },
  });
  term.onReply = send;

  const apply = (next: Record<string, unknown>) => {
    if (next.theme === "light" || next.theme === "dark") html.setAttribute("data-theme", next.theme);
    if (isRecord(next.colors)) {
      const colors = next.colors as Record<string, string | undefined>;
      document.body.style.background = colors.background ?? "";
      document.body.style.color = colors.foreground ?? "";
      term.colors = { foreground: colors.foreground, background: colors.background };
      view.theme(colors);
    }
    if (typeof next.readOnly === "boolean") {
      readOnly = next.readOnly;
      view.keys.readOnly = readOnly;
      view.keys.tabIndex = readOnly ? -1 : 0;
    }
    if (typeof next.screenReaderMode === "boolean" && next.screenReaderMode !== speaking) view.speak((speaking = next.screenReaderMode));
  };

  const find = (event: KeyboardEvent) => (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f";
  window.addEventListener("keydown", (event) => {
    if (isPageKey(event)) {
      event.preventDefault();
      const { key, metaKey, ctrlKey, shiftKey, altKey } = event;
      post("terminal/key", { key, metaKey, ctrlKey, shiftKey, altKey });
    } else if (find(event)) {
      event.preventDefault();
      view.openSearch();
    } else if (event.target === view.keys) {
      if (event.isComposing) return;
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        if (!event.repeat) tabMovesFocus = !tabMovesFocus;
        return;
      }
      if (event.key === "Tab" && (readOnly || tabMovesFocus)) return;
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "c") return;
      const bytes = bytesFor(event, term.appCursor);
      if (bytes === undefined) return;
      event.preventDefault();
      send(bytes);
      view.follow();
    }
  }, true);
  view.keys.addEventListener("input", (event) => {
    if ((event as InputEvent).isComposing) return;
    send(view.keys.value);
    view.keys.value = "";
  });
  view.keys.addEventListener("compositionend", () => {
    send(view.keys.value);
    view.keys.value = "";
  });
  view.keys.addEventListener("paste", (event) => {
    event.preventDefault();
    const text = (event.clipboardData?.getData("text/plain") ?? "").replace(/\r?\n/g, "\r");
    send(term.bracketedPaste ? `\x1b[200~${text.replaceAll("\x1b", "")}\x1b[201~` : text);
  });
  for (const name of ["focus", "blur"]) view.keys.addEventListener(name, () => view.draw());

  apply(options);
  view.speak(speaking);
  // Output waits here, not in the port, so that a key pressed during a flood goes ahead of it.
  const waiting: Array<Uint8Array> = [];
  const turns = new MessageChannel();
  const work = () => {
    const until = performance.now() + 8;
    let done = 0;
    while (done < waiting.length && performance.now() < until) term.write(waiting[done++]!);
    waiting.splice(0, done);
    if (waiting.length > 0) turns.port2.postMessage(0);
    view.wrote();
  };
  turns.port1.onmessage = work;
  port.onmessage = (event: MessageEvent) => {
    const message: unknown = event.data;
    if (!isRecord(message) || !isRecord(message.params)) return;
    if (message.method === "terminal/output" && message.params.bytes instanceof Uint8Array) {
      if (waiting.push(message.params.bytes) === 1) turns.port2.postMessage(0);
    } else if (message.method === "terminal/options") apply(message.params);
    else if (message.method === "terminal/focus") view.focus();
  };

  // What the bench reads from inside the frame.
  Object.assign(window, {
    bench: {
      find: (query: string) => view.search(query),
      drawn: () => view.drawn,
      rows: () => term.ledger.size + term.height,
      text: () => term.lines(),
      bytes: () => term.ledger.bytes(),
      toTop: () => (view.scroller.scrollTop = 0),
      toBottom: () => view.follow(),
      term,
      view,
    },
  });
};

window.addEventListener("message", (event: MessageEvent) => {
  if (connected || event.source !== parent) return;
  const data: unknown = event.data;
  if (!isRecord(data) || data.id !== initializeId || !isRecord(data.result) || event.ports.length !== 1) return;
  connected = true;
  open(event.ports[0]!, data.result);
});
parent.postMessage({ jsonrpc: "2.0", id: initializeId, method: "terminal/initialize", params: { nonce: html.getAttribute(nonceAttribute) ?? "" } }, "*");
