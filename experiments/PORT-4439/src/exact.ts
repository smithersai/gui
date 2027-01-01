/**
 * Exact sheets: from a stylesheet string and the markup it will style, the rules that markup can match, in source order.
 *
 * Selection is by class. A rule stays when one of its selectors could match given the classes present, so states
 * (`:hover`, `:focus-visible`), media and container conditions survive untouched. The test is conservative: a class
 * inside a functional pseudo-class (`:not`, `:is`, `:where`, `:has`) is never treated as required, and a selector that
 * names no class is always kept. A rule may be kept needlessly; a rule that can match is never dropped, as long as the
 * markup passed in holds every class the page will show.
 */

type Style = { readonly kind: "style"; readonly text: string; readonly needs: ReadonlyArray<ReadonlyArray<string>> };
type Group = { readonly kind: "group"; readonly prelude: string; readonly children: ReadonlyArray<Node> };
type Keyframes = { readonly kind: "keyframes"; readonly text: string; readonly name: string };
type Verbatim = { readonly kind: "verbatim"; readonly text: string };
type Node = Style | Group | Keyframes | Verbatim;

export type CompiledSheet = {
  readonly nodes: ReadonlyArray<Node>;
  /** Every class a rule may require. */
  readonly classes: ReadonlySet<string>;
  readonly keyframes: ReadonlySet<string>;
};

/** The index just past the string that opens at `at`. */
const pastString = (css: string, at: number): number => {
  const quote = css[at];
  let index = at + 1;
  while (index < css.length && css[index] !== quote) index += css[index] === "\\" ? 2 : 1;
  return index + 1;
};

/** The index just past the comment that opens at `at`. */
const pastComment = (css: string, at: number): number => {
  const end = css.indexOf("*/", at + 2);
  return end < 0 ? css.length : end + 2;
};

/** Scans from `at` to the first character of `stops` outside strings, comments, parentheses and brackets. */
const scanTo = (css: string, at: number, stops: string): number => {
  let depth = 0;
  let index = at;
  while (index < css.length) {
    const character = css[index]!;
    if (character === "\\") index += 2;
    else if (character === "\"" || character === "'") index = pastString(css, index);
    else if (character === "/" && css[index + 1] === "*") index = pastComment(css, index);
    else if (depth === 0 && stops.includes(character)) return index;
    else {
      if (character === "(" || character === "[") depth++;
      else if ((character === ")" || character === "]") && depth > 0) depth--;
      index++;
    }
  }
  return css.length;
};

/** The index of the `}` that closes the block whose body starts at `at`. */
const blockEnd = (css: string, at: number): number => {
  let index = at;
  for (let depth = 1; index < css.length;) {
    index = scanTo(css, index, "{}");
    if (index >= css.length) break;
    if (css[index] === "{") depth++;
    else if (--depth === 0) return index;
    index++;
  }
  throw new SyntaxError("A block in the stylesheet never closes");
};

const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, " ");

const splitSelectors = (prelude: string): Array<string> => {
  const parts: Array<string> = [];
  for (let start = 0; start <= prelude.length;) {
    const end = scanTo(prelude, start, ",");
    parts.push(prelude.slice(start, end));
    start = end + 1;
  }
  return parts;
};

const isName = (character: string | undefined): boolean => character !== undefined && /[\w-]|[^\x00-\x7f]/.test(character);

/** The classes an element, or something around it, must carry for `selector` to match. */
export const requiredClasses = (selector: string): Array<string> => {
  const needs: Array<string> = [];
  for (let index = 0; index < selector.length;) {
    const character = selector[index]!;
    if (character === "\\") index += 2;
    else if (character === "\"" || character === "'") index = pastString(selector, index);
    else if (character === "(" || character === "[") index = scanTo(selector, index + 1, character === "(" ? ")" : "]") + 1;
    else if (character === ".") {
      let name = "";
      let escaped = false;
      for (index++; index < selector.length;) {
        if (selector[index] === "\\") {
          escaped = true;
          name += selector[index + 1] ?? "";
          index += 2;
        } else if (isName(selector[index])) name += selector[index++];
        else break;
      }
      // An escaped name can be spelled more than one way in markup, so it is not used to drop a rule.
      if (name && !escaped) needs.push(name);
    } else index++;
  }
  return needs;
};

const grouping = /^@(media|container|supports|layer|scope)\b/i;
const keyframesName = /^@(?:-webkit-)?keyframes\s+["']?([\w-]+)/i;

const parse = (css: string): Array<Node> => {
  const nodes: Array<Node> = [];
  for (let index = 0; index < css.length;) {
    if (/\s/.test(css[index]!)) { index++; continue; }
    if (css.startsWith("/*", index)) { index = pastComment(css, index); continue; }
    const end = scanTo(css, index, "{;}");
    if (css[end] === "}") throw new SyntaxError("The stylesheet closes a block it never opened");
    if (css[end] !== "{") {
      nodes.push({ kind: "verbatim", text: css.slice(index, end + 1).trim() });
      index = end + 1;
      continue;
    }
    const prelude = withoutComments(css.slice(index, end)).trim();
    const close = blockEnd(css, end + 1);
    const text = `${prelude} {${css.slice(end + 1, close)}}`;
    if (grouping.test(prelude)) nodes.push({ kind: "group", prelude, children: parse(css.slice(end + 1, close)) });
    else if (keyframesName.test(prelude)) nodes.push({ kind: "keyframes", text, name: keyframesName.exec(prelude)![1]! });
    else if (prelude.startsWith("@")) nodes.push({ kind: "verbatim", text });
    else nodes.push({ kind: "style", text, needs: splitSelectors(prelude).map(requiredClasses) });
    index = close + 1;
  }
  return nodes;
};

/** Parses a stylesheet once, for any number of selections. */
export const compileSheet = (css: string): CompiledSheet => {
  const nodes = parse(css);
  const classes = new Set<string>();
  const keyframes = new Set<string>();
  const visit = (node: Node): void => {
    if (node.kind === "style") for (const needs of node.needs) for (const name of needs) classes.add(name);
    else if (node.kind === "group") node.children.forEach(visit);
    else if (node.kind === "keyframes") keyframes.add(node.name);
  };
  nodes.forEach(visit);
  return { nodes, classes, keyframes };
};

const words = /[A-Za-z_-][\w-]*/g;

/**
 * The sheet's own class and keyframe names that appear anywhere in `markup`. It reads words, not attributes, so quoting
 * and attribute order cannot hide a class; text that happens to name one only keeps an extra rule.
 */
export const namesIn = (sheet: CompiledSheet, markup: string): Set<string> => {
  const found = new Set<string>();
  for (const [word] of markup.matchAll(words)) if (sheet.classes.has(word) || sheet.keyframes.has(word)) found.add(word);
  return found;
};

/** The rules of `sheet` that markup carrying `names` can match, as CSS text in source order. */
export const exactCss = (sheet: CompiledSheet, names: ReadonlySet<string>): string => {
  let kept = "";
  const select = (nodes: ReadonlyArray<Node>): Array<Node> => {
    const out: Array<Node> = [];
    for (const node of nodes) {
      if (node.kind === "style") {
        if (!node.needs.some((needs) => needs.every((name) => names.has(name)))) continue;
        kept += `${node.text}\n`;
        out.push(node);
      } else if (node.kind === "group") {
        const children = select(node.children);
        if (children.length > 0) out.push({ ...node, children });
      } else out.push(node);
    }
    return out;
  };
  const chosen = select(sheet.nodes);
  const mentioned = new Set(Array.from(kept.matchAll(words), ([word]) => word));
  const write = (node: Node): string => {
    if (node.kind === "group") return `${node.prelude} {\n${node.children.map(write).filter(Boolean).join("\n")}\n}`;
    if (node.kind === "keyframes" && !mentioned.has(node.name) && !names.has(node.name)) return "";
    return node.text;
  };
  return chosen.map(write).filter(Boolean).join("\n");
};

/** {@link exactCss} for markup, in one call. */
export const exactCssFor = (sheet: CompiledSheet, markup: string): string => exactCss(sheet, namesIn(sheet, markup));

/** The CSP source that admits exactly this text in an inline `<style>`, for a host whose `style-src` has no `'unsafe-inline'`. */
export const styleHash = async (css: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(css)));
  return `'sha256-${btoa(String.fromCharCode(...digest))}'`;
};
