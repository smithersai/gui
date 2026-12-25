/** The looks a cell can have, each stored once and named by a number. */

export const enum Flag {
  Bold = 1,
  Dim = 2,
  Italic = 4,
  Underline = 8,
  Inverse = 16,
  Hidden = 32,
  Strike = 64,
}

/** A color: 0 for the default, 1 to 256 for the palette, `0x1000000 | rgb` for 24-bit. */
export interface Style {
  readonly fg: number;
  readonly bg: number;
  readonly flags: number;
  /** An OSC 8 destination, or "". */
  readonly link: string;
}

const LIMIT = 65536;

export class Styles {
  readonly all: Array<Style> = [{ fg: 0, bg: 0, flags: 0, link: "" }];
  readonly #ids = new Map<string, number>([["0,0,0,", 0]]);

  id(fg: number, bg: number, flags: number, link: string): number {
    if (this.all.length > LIMIT) {
      // Past any real session's needs: round 24-bit color, and drop what still doesn't fit.
      fg &= fg > 0xffffff ? 0x1f0f0f0 : 0xffff;
      bg &= bg > 0xffffff ? 0x1f0f0f0 : 0xffff;
    }
    const key = `${fg},${bg},${flags},${link}`;
    const known = this.#ids.get(key);
    if (known !== undefined) return known;
    if (this.all.length > LIMIT * 2) return 0;
    const id = this.all.push({ fg, bg, flags, link }) - 1;
    this.#ids.set(key, id);
    return id;
  }
}
