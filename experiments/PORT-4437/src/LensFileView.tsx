/** @jsxImportSource react */
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";
import { Lens, type Mark, type Token } from "./lens";

/**
 * `Lens` for React, with the reading props of `@smthrs/repo-view`'s `CodeFileView`, so `RepoView` could render
 * either. React makes one element and never sees the rows.
 */
export interface LensFileViewProps {
  readonly name: string;
  readonly contents: string;
  readonly language: string | null;
  readonly theme: string;
  readonly line?: number | undefined;
  readonly lineEnd?: number | undefined;
  readonly recolor?: Readonly<Record<string, string>> | undefined;
  readonly className?: string | undefined;
  readonly marks?: ReadonlyArray<Mark> | undefined;
  readonly cursor?: { readonly line: number; readonly column: number } | undefined;
  /** A plain click on a token that ended no selection. */
  readonly onTokenSelect?: ((token: Token) => void) | undefined;
  /** An arrow key moved the cursor, or focus came by keyboard without one. `move` answers where it lands, from the tokens around it. */
  readonly onCursorMove?: ((token: Token) => void) | undefined;
  readonly move?: Move | undefined;
  readonly onColored?: ((exact: boolean) => void) | undefined;
  readonly onComplete?: (() => void) | undefined;
  readonly onSettled?: (() => void) | undefined;
  /** The view, for a host that anchors a hover card to a token. */
  readonly onView?: ((lens: Lens) => void) | undefined;
}

/** `moveCursor` of `@smthrs/repo-view`: the package's own rule over a list of symbols. */
export type Move = (symbols: ReadonlyArray<Token>, cursor: { readonly line: number; readonly column: number } | undefined, key: "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown", anchor?: number) => Token | undefined;

const ARROWS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);

export function LensFileView(props: LensFileViewProps & { readonly isSymbol?: (text: string) => boolean }) {
  const { name, contents, language, theme, line, lineEnd, marks, cursor, className, onCursorMove } = props;
  const host = useRef<HTMLDivElement>(null);
  const lens = useRef<Lens | null>(null);
  const pointed = useRef(false);
  const latest = useRef(props);
  latest.current = props;

  useLayoutEffect(() => {
    const { recolor, onColored, onComplete, onSettled, onView } = latest.current;
    const view = new Lens(host.current!, { text: contents, language, theme, line: latest.current.line, recolor, onColored, onComplete, onSettled });
    lens.current = view;
    onView?.(view);
    return () => view.close();
  }, [contents, language, theme]);
  useLayoutEffect(() => lens.current!.reveal(line, lineEnd), [contents, language, theme, line, lineEnd]);
  useEffect(() => lens.current!.setMarks(marks ?? []), [contents, language, theme, marks]);
  useEffect(() => lens.current!.setCursor(cursor), [contents, language, theme, cursor]);

  const step = (key: "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown") => {
    const { onCursorMove, move, isSymbol = () => true } = latest.current;
    const view = lens.current!;
    const symbolsOn = (at: number) => (at < 1 || at > view.file.lines ? [] : view.tokensOf(at).filter((token) => isSymbol(token.text)));
    const from = cursor?.line ?? line ?? 1;
    // The cursor's own line and the nearest one with a symbol each way hold every answer `move` can give.
    const nearest = (way: number) => {
      for (let at = from + way; Math.abs(at - from) <= 400; at += way) {
        const found = symbolsOn(at);
        if (found.length > 0) return found;
      }
      return [];
    };
    const next = move?.([...nearest(-1), ...symbolsOn(from), ...nearest(1)], cursor, key, line);
    if (next !== undefined) onCursorMove?.(next);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (onCursorMove === undefined || !ARROWS.has(event.key)) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    step(event.key as "ArrowDown");
  };
  // As in `CodeFileView`: focus by keyboard lands on the first symbol, focus by pointer waits for the click.
  const onFocus = () => {
    if (!pointed.current && onCursorMove !== undefined && cursor === undefined) step("ArrowRight");
    pointed.current = false;
  };

  return (
    <div
      ref={host}
      className={className}
      role="region"
      aria-label={name}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onPointerDown={() => void (pointed.current = true)}
      onClick={(event) => {
        if (latest.current.onTokenSelect === undefined || getSelection()?.isCollapsed === false) return;
        const token = lens.current!.tokenUnder(event.clientX, event.clientY);
        if (token !== undefined) latest.current.onTokenSelect(token);
      }}
    />
  );
}
