/**
 * Colours chunks, the visible ones first.
 *
 * A TextMate grammar carries its state from line to line, so the colours at line 20,000 depend on everything above.
 * The worker answers a jump at once with a guess, from the last line above that starts at the margin, then works
 * down from the nearest state it knows and corrects the chunk. It stops as soon as every wanted chunk is exact, so a
 * file costs what the reader looks at. It keeps one grammar state per chunk, never the tokens.
 */
import type { GrammarState, HighlighterCore, ThemedToken } from "shiki/core";
import { createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { bundledLanguages, type BundledLanguage } from "shiki/langs";
import { bundledThemes, type BundledTheme } from "shiki/themes";
import type { FromWorker, ToWorker } from "./protocol";
import { guessFrom } from "./text";

/** The longest line pierre colours; the same limit keeps the two views' colours equal. */
const MAX_LINE = 1_000;
/** Within this many chunks of the last known state, working down to a chunk is as quick as guessing it. */
const NEAR = 2;

interface Open {
  readonly text: string;
  readonly language: string;
  readonly theme: string;
  readonly starts: Uint32Array;
  readonly plain: Uint8Array;
  readonly colors: Array<string>;
  readonly colorIds: Map<string, number>;
  /** The state at each chunk's start; index 0 is the start of the file. */
  readonly states: Array<GrammarState | undefined>;
  /** Chunks `0..known` have a state. */
  known: number;
  want: ReadonlyArray<number>;
  readonly guessed: Set<number>;
  readonly exact: Set<number>;
}

const post = (message: FromWorker, transfer: Array<Transferable> = []): void =>
  (self as unknown as { postMessage(message: FromWorker, transfer: Array<Transferable>): void }).postMessage(message, transfer);

const files = new Map<number, Open>();
/** Files whose grammar is still loading. */
const opening = new Set<number>();
let highlighter: Promise<HighlighterCore> | undefined;

const ready = async (language: string, theme: string): Promise<HighlighterCore> => {
  highlighter ??= createHighlighterCore({ themes: [], langs: [], engine: createJavaScriptRegexEngine() });
  const [shared, grammar, colors] = await Promise.all([
    highlighter,
    bundledLanguages[language as BundledLanguage](),
    bundledThemes[theme as BundledTheme](),
  ]);
  await Promise.all([shared.loadLanguage(grammar.default), shared.loadTheme(colors.default)]);
  return shared;
};

const slice = (file: Open, chunk: number): string => file.text.slice(file.starts[chunk]!, file.starts[chunk + 1]!);

/** Tokenizes `code`, which a trailing newline must not turn into an extra empty line. */
const tokenize = (shared: HighlighterCore, file: Open, code: string, state: GrammarState | undefined) =>
  shared.codeToTokensBase(code.endsWith("\n") ? code.slice(0, -1) : code, {
    lang: file.language as BundledLanguage,
    theme: file.theme as BundledTheme,
    tokenizeMaxLineLength: MAX_LINE,
    ...(state === undefined ? {} : { grammarState: state }),
  });

/** Sends a chunk's tokens. `skip` drops the lines a guess read above it. */
const paint = (id: number, file: Open, chunk: number, exact: boolean, lines: ReadonlyArray<ReadonlyArray<ThemedToken>>, skip = 0): void => {
  const tokens: Array<number> = [];
  for (const line of lines) {
    for (const token of line) {
      const start = token.offset - skip;
      if (start < 0 || token.color === undefined || token.content.trim() === "") continue;
      const color = token.color === "" ? file.colors[0]! : token.color.toUpperCase();
      let index = file.colorIds.get(color);
      if (index === undefined) {
        index = file.colors.length;
        file.colors.push(color);
        file.colorIds.set(color, index);
      }
      tokens.push(start, start + token.content.length, index);
    }
  }
  const packed = Uint32Array.from(tokens);
  post({ type: "painted", id, chunk, exact, tokens: packed, colors: file.colors }, [packed.buffer]);
};

/** Tokenizes the chunk at the frontier exactly and records the state after it. */
const advance = (shared: HighlighterCore, id: number, file: Open): void => {
  const chunk = file.known;
  const state = file.states[chunk];
  if (file.plain[chunk] === 1) {
    file.states[chunk + 1] = state;
  } else {
    const lines = tokenize(shared, file, slice(file, chunk), state);
    file.states[chunk + 1] = shared.getLastGrammarState(lines);
    if (file.want.includes(chunk)) {
      file.exact.add(chunk);
      paint(id, file, chunk, true, lines);
    }
  }
  file.known = chunk + 1;
};

/** Does the most useful piece of work left for one file; answers whether it did any. */
const step = (shared: HighlighterCore, id: number, file: Open): boolean => {
  const open = file.want.filter((chunk) => file.plain[chunk] !== 1 && !file.exact.has(chunk));
  if (open.length === 0) return false;
  const known = open.find((chunk) => chunk < file.known);
  if (known !== undefined) {
    file.exact.add(known);
    paint(id, file, known, true, tokenize(shared, file, slice(file, known), file.states[known]));
    return true;
  }
  const next = open.find((chunk) => chunk > file.known + NEAR && !file.guessed.has(chunk));
  if (next !== undefined) {
    const from = guessFrom(file.text, file.starts[next]!);
    const code = file.text.slice(from, file.starts[next + 1]!);
    file.guessed.add(next);
    paint(id, file, next, false, tokenize(shared, file, code, undefined), file.starts[next]! - from);
    return true;
  }
  advance(shared, id, file);
  return true;
};

// One step per task, so a new list of wanted chunks is read before the next one.
const turn = new MessageChannel();
let running = false;
const run = (): void => {
  if (running) return;
  running = true;
  turn.port2.postMessage(null);
};
turn.port1.onmessage = async () => {
  running = false;
  for (const [id, file] of files) {
    const shared = await ready(file.language, file.theme);
    if (files.has(id) && step(shared, id, file)) return run();
  }
};

self.onmessage = ({ data }: MessageEvent<ToWorker>) => {
  if (data.type === "close") {
    opening.delete(data.id);
    files.delete(data.id);
    return;
  }
  if (data.type === "want") {
    const file = files.get(data.id);
    if (file === undefined) return;
    // The page keeps no colours for a chunk that left the screen, so one that comes back is painted again.
    for (const set of [file.exact, file.guessed]) for (const chunk of set) if (!data.chunks.includes(chunk)) set.delete(chunk);
    file.want = data.chunks;
    return run();
  }
  if (!(data.language in bundledLanguages)) return post({ type: "plain", id: data.id });
  opening.add(data.id);
  void ready(data.language, data.theme).then((shared) => {
    if (!opening.delete(data.id)) return;
    const theme = shared.getTheme(data.theme);
    const colors = [...new Set([theme.fg, ...theme.settings.map((rule) => rule.settings.foreground ?? theme.fg)].map((color) => color.toUpperCase()))];
    files.set(data.id, {
      text: data.text,
      language: data.language,
      theme: data.theme,
      starts: data.chunkStarts,
      plain: data.plain,
      colors,
      colorIds: new Map(colors.map((color, index) => [color, index])),
      states: [undefined],
      known: 0,
      want: [],
      guessed: new Set(),
      exact: new Set(),
    });
    post({ type: "ready", id: data.id, colors, background: theme.bg });
  });
};
