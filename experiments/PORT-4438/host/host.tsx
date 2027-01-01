/** @jsxRuntime automatic @jsxImportSource react */
/**
 * The page. It mounts the package's own `TerminalFrame`, unmodified, and picks
 * what runs inside the frame with its public `runtime` prop, so each side gets
 * the same sandbox, the same CSP, the same protocol and the same bytes.
 */
import { TerminalFrame, type TerminalFrameHandle, type TerminalFrameWriter } from "@smthrs/terminal-frame";
import { createRef, useState } from "react";
import { createRoot } from "react-dom/client";

declare const LEDGER_RUNTIME: string;
declare const XTERM_PLUS_RUNTIME: string;
declare const BROKEN_RUNTIMES: Record<string, string>;

export interface Mount {
  readonly runtime: string;
  readonly width?: number | string;
  readonly height?: number | string;
  readonly readOnly?: boolean;
  readonly screenReaderMode?: boolean;
  readonly theme?: "light" | "dark";
}

const runtimes: Record<string, string | undefined> = {
  today: undefined,
  "xterm-plus": XTERM_PLUS_RUNTIME,
  ledger: LEDGER_RUNTIME,
  ...BROKEN_RUNTIMES,
};

/**
 * What the page keeps of a session so a frame that comes back can be given it
 * again: the bytes, in order. A frame unmounts whenever it is 200 px off screen.
 */
class Journal {
  readonly chunks: Array<Uint8Array> = [];
  bytes = 0;
  readonly sinks = new Set<TerminalFrameWriter>();
  constructor(readonly keep: boolean) {}
  push(bytes: Uint8Array) {
    if (this.keep) this.chunks.push(bytes);
    this.bytes += bytes.length;
    // The frame takes what it is sent, so it gets a copy.
    for (const sink of this.sinks) sink.output(bytes.slice());
  }
  attach(sink: TerminalFrameWriter) {
    for (const chunk of this.chunks) sink.output(chunk.slice());
    this.sinks.add(sink);
    return () => void this.sinks.delete(sink);
  }
}

const log = { inputs: [] as Array<string>, sizes: [] as Array<[number, number]>, keys: 0, links: [] as Array<string>, connections: 0 };
const handle = createRef<TerminalFrameHandle>();
let journal = new Journal(false);
let wake: Array<(data: string) => void> = [];

const waitInput = (match: (all: string) => boolean): Promise<void> =>
  new Promise((resolve) => {
    let seen = "";
    const listen = (data: string) => {
      seen += data;
      if (!match(seen)) return;
      wake = wake.filter((other) => other !== listen);
      resolve();
    };
    wake.push(listen);
  });

const encoder = new TextEncoder();
/** A cursor position request: every engine answers once it has worked through all the bytes before it. */
const settled = () => {
  const answer = waitInput((all) => /\x1b\[\d+;\d+R/.test(all));
  for (const sink of journal.sinks) sink.output(encoder.encode("\x1b[6n"));
  return answer;
};

let setMounted: (mount: Mount | undefined) => void = () => {};
let setSpace: (space: number) => void = () => {};

function Page() {
  const [mount, set] = useState<Mount>();
  const [space, setAbove] = useState(0);
  setMounted = set;
  setSpace = setAbove;
  return (
    <>
      <div id="space" style={{ height: space }} />
      {mount === undefined ? null : (
        <TerminalFrame
          key={mount.runtime}
          ref={handle}
          title="Session"
          theme={mount.theme ?? "dark"}
          {...(runtimes[mount.runtime] === undefined ? {} : { runtime: runtimes[mount.runtime] })}
          readOnly={mount.readOnly ?? false}
          screenReaderMode={mount.screenReaderMode ?? false}
          style={{ height: mount.height ?? 560, width: mount.width ?? 900 }}
          stream={(write) => {
            log.connections += 1;
            return journal.attach(write);
          }}
          onInput={(data) => {
            log.inputs.push(data);
            for (const listen of [...wake]) listen(data);
          }}
          onResize={(cols, rows) => log.sizes.push([cols, rows])}
          onKey={() => (log.keys += 1)}
          onLink={(url) => log.links.push(url)}
        />
      )}
    </>
  );
}

const slices = (bytes: Uint8Array, size: number) => {
  const out: Array<Uint8Array> = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.slice(at, at + size));
  return out;
};

const lab = {
  log,
  runtimes: Object.keys(runtimes),
  focus: () => handle.current?.focus(),
  mount: async (mount: Mount, keep = false) => {
    journal = new Journal(keep);
    const before = log.connections;
    setMounted(mount);
    while (log.connections === before) await new Promise((resolve) => setTimeout(resolve, 5));
  },
  options: (mount: Mount) => setMounted(mount),
  unmount: () => setMounted(undefined),
  /** Pushes the frame this far down the page, as other content does. */
  space: (space: number) => setSpace(space),
  load: async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer()),
  /** Writes text or bytes and resolves once the engine has worked through them. */
  write: async (data: string | Uint8Array, size = 65536) => {
    for (const chunk of slices(typeof data === "string" ? encoder.encode(data) : data, size)) journal.push(chunk);
    await settled();
  },
  /** Writes without waiting; `perTick` bytes every `tickMs`, or all at once. */
  pour: async (data: Uint8Array, options: { size?: number; perTick?: number; tickMs?: number } = {}) => {
    const all = slices(data, options.size ?? 65536);
    if (options.perTick === undefined) {
      for (const chunk of all) journal.push(chunk);
      return;
    }
    const start = performance.now();
    let sent = 0;
    for (const chunk of all) {
      const due = start + (sent / options.perTick) * (options.tickMs ?? 10);
      while (performance.now() < due) await new Promise((resolve) => setTimeout(resolve, 1));
      journal.push(chunk);
      sent += chunk.length;
    }
  },
  settled,
  waitInput: (text: string) => waitInput((all) => all.includes(text)),
};
declare global {
  interface Window {
    lab: typeof lab;
  }
}
window.lab = lab;
createRoot(document.getElementById("app")!).render(<Page />);

// demo.html shows three of these pages side by side, each playing a recording into one runtime.
const query = new URLSearchParams(location.search);
const [runtime, stream] = [query.get("runtime"), query.get("stream")];
if (runtime !== null && stream !== null) {
  document.body.style.margin = "0";
  void (async () => {
    const bytes = await lab.load(`/rec/${stream}`);
    await lab.mount({ runtime, width: "100%", height: "100vh" }, runtime !== "today");
    await lab.pour(bytes, { size: 4096, perTick: 20_000 });
  })();
}
