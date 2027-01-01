/**
 * Colour without markup: the CSS Custom Highlight API paints ranges of the page's text, so the text itself never
 * changes. One `Highlight` per colour serves every view on the page.
 */

const PREFIX = "lens-";
const highlights = new Map<string, Highlight>();
let sheet: CSSStyleSheet | undefined;

/** Whether this browser can paint ranges. Without it a file reads in one colour, and everything else works. */
export const canPaint = (): boolean => typeof Highlight === "function" && typeof CSS !== "undefined" && "highlights" in CSS;

/** The highlight painted with `declarations`, made on first use. A later one with a higher `priority` wins an overlap. */
export function highlight(name: string, declarations: string, priority = 0): Highlight {
  const key = PREFIX + name;
  let found = highlights.get(key);
  if (found === undefined) {
    if (sheet === undefined) {
      sheet = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }
    sheet.insertRule(`::highlight(${key}){${declarations}}`);
    found = new Highlight();
    found.priority = priority;
    CSS.highlights.set(key, found);
    highlights.set(key, found);
  }
  return found;
}

/** The highlight for one syntax colour. */
export const inkOf = (color: string): Highlight => highlight(`ink-${color.replace(/[^0-9a-z]/gi, "")}`, `color:${color}`);

/** Ranges and the highlights that hold them, so that taking them back needs no search. */
export class Ink {
  private readonly held: Array<readonly [Highlight, AbstractRange]> = [];

  add(to: Highlight, node: Node, start: number, end: number): void {
    const range = new StaticRange({ startContainer: node, startOffset: start, endContainer: node, endOffset: end });
    to.add(range);
    this.held.push([to, range]);
  }

  clear(): void {
    for (const [from, range] of this.held) from.delete(range);
    this.held.length = 0;
  }
}
