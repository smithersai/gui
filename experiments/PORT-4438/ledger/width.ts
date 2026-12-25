import { wideRanges, zeroRanges } from "./widths";

// A byte for each code point through the emoji and CJK planes.
const LIMIT = 0x40000;
const table = new Uint8Array(LIMIT);
table.fill(1);
for (const [ranges, width] of [[wideRanges, 2], [zeroRanges, 0]] as const) {
  for (let i = 0; i < ranges.length; i += 2) table.fill(width, Math.min(ranges[i]!, LIMIT), Math.min(ranges[i + 1]! + 1, LIMIT));
}

/** The cells a code point takes: 0, 1 or 2. */
export const widthOf = (cp: number): number => (cp < 0x300 ? 1 : cp < LIMIT ? table[cp]! : cp >= 0xe0000 && cp < 0xe01f0 ? 0 : 1);


/** What a code point's cell says about the next one. */
const NONE = 0, MARKABLE = 1, JOINER = 2;
export type Before = 0 | 1 | 2;
export const after = (cp: number, joined: boolean): Before => (cp === 0x200d ? JOINER : joined || cp >= 0x261d ? MARKABLE : NONE);

/**
 * Whether a code point goes in the cell before it, as in the tmux that lays the
 * session out: marks, whatever follows a joiner, and skin tones.
 */
export const joins = (cp: number, before: Before): boolean => widthOf(cp) === 0 || before === JOINER || (cp >= 0x1f3fb && cp <= 0x1f3ff && before === MARKABLE);

/** Each cell of a text and the columns it takes. U+FE0F asks for the emoji, which takes two. */
export const cellsOf = (text: string): Array<{ text: string; cells: number }> => {
  const out: Array<{ text: string; cells: number }> = [];
  let before: Before = NONE;
  for (const character of text) {
    const cp = character.codePointAt(0)!;
    const last = out[out.length - 1];
    const joined = last !== undefined && joins(cp, before);
    if (joined) {
      last.text += character;
      if (cp === 0xfe0f) last.cells = 2;
    } else out.push({ text: character, cells: widthOf(cp) });
    before = after(cp, joined);
  }
  return out;
};
