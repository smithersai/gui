/** @jsxImportSource react */
/**
 * One page, the same file through each view. `?view=` picks it:
 *   current   `CodeFileView` as the package ships it
 *   repo      the whole `RepoView` over the real tree, holding `CodeFileView`
 *   skipped   `CodeFileView`'s rendering with pierre's rows skipped while off screen (`content-visibility`), a one-rule change
 *   windowed  pierre's own `Virtualizer` around the same `File`
 *   editor    the package's CodeMirror view, `CodeEditor`, read-only
 *   lens      the experiment
 * `?hold` waits for `window.show()`, so a benchmark can start its clock after the page has loaded.
 */
import { File as PierreFile, Virtualizer, WorkerPoolContext } from "@pierre/diffs/react";
import { CodeEditor, CodeFileView, diffsThemeForMode, isSymbolText, languageForFile, moveCursor, RepoView, type RepoViewLocation, RepoViewStyles } from "@smthrs/repo-view";
import { SmithersUiStyles } from "@smthrs/ui";
import { type ReactNode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { useCodeViewWorkerPool } from "../../packages/ui/repo-view/src/workerPool";
import { type Lens, warm } from "../src/lens";
import "../src/lens.css";
import { LensFileView } from "../src/LensFileView";

const query = new URLSearchParams(location.search);
const view = query.get("view");
const name = query.get("file") ?? "small.tsx";
const line = query.has("line") ? Number(query.get("line")) : undefined;
const following = query.has("follow");
const theme = diffsThemeForMode("light") as string;
/** `CodeFileView` swaps the same two Night Owl Light colours for contrast; these are its tokens' values. */
const recolor = { "#4876D6": "var(--lane-1, var(--diffs-light))", "#C96765": "var(--danger, var(--diffs-light))" };

const page = window as unknown as Record<string, unknown>;
const tasks: Array<readonly [number, number]> = [];
new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) tasks.push([entry.startTime, entry.duration]);
}).observe({ type: "longtask", buffered: true });
page["tasks"] = tasks;

/** `CodeFileView` takes no host CSS, so this renders pierre as it does, plus one rule. */
function Skipped({ contents }: { readonly contents: string }) {
  const { manager, waiting } = useCodeViewWorkerPool(diffsThemeForMode("light"));
  const file = useMemo(() => ({ name, contents }), [contents]);
  const options = useMemo(() => ({
    theme: diffsThemeForMode("light"), themeType: "light" as const, disableFileHeader: true, overflow: "wrap" as const,
    unsafeCSS: "[data-line],[data-column-number]{content-visibility:auto;contain-intrinsic-block-size:auto 20px}",
  }), []);
  if (waiting) return null;
  return (
    <WorkerPoolContext.Provider value={manager}>
      <PierreFile key={String(manager !== undefined)} file={file} options={options} disableWorkerPool={manager === undefined} />
    </WorkerPoolContext.Provider>
  );
}

function Windowed({ contents }: { readonly contents: string }) {
  const { manager, waiting } = useCodeViewWorkerPool(diffsThemeForMode("light"));
  const file = useMemo(() => ({ name, contents }), [contents]);
  const options = useMemo(() => ({ theme: diffsThemeForMode("light"), themeType: "light" as const, disableFileHeader: true, overflow: "wrap" as const }), []);
  if (waiting) return null;
  return (
    <WorkerPoolContext.Provider value={manager}>
      <Virtualizer className="windowed" style={{ height: "100%", overflow: "auto" }}>
        <PierreFile key={String(manager !== undefined)} file={file} options={options} disableWorkerPool={manager === undefined} />
      </Virtualizer>
    </WorkerPoolContext.Provider>
  );
}

/** Following a symbol by keyboard: the cursor and its marks, held by the host as the app holds them. */
function Following({ render }: { readonly render: (props: object) => ReactNode }) {
  const [cursor, setCursor] = useState<{ line: number; column: number; text: string } | undefined>();
  page["cursor"] = cursor;
  const marks = useMemo(() => (cursor === undefined ? [] : [{ line: cursor.line, column: cursor.column, kind: "symbol" as const }]), [cursor]);
  return render(following ? { cursor, marks, onCursorMove: setCursor, onTokenSelect: setCursor } : {});
}

function Repo({ paths, contents }: { readonly paths: ReadonlyArray<string>; readonly contents: string }) {
  const [at, setAt] = useState<RepoViewLocation>({ kind: "blob", path: query.get("path") ?? "" });
  const tree = useMemo(() => ({ state: "ready" as const, paths }), [paths]);
  const file = useMemo(() => ({ state: "text" as const, contents, size: contents.length }), [contents]);
  return <RepoView name="smithers" tree={tree} location={at} file={file} href={(to) => `#${to.kind}/${to.path}`} onNavigate={setAt} />;
}

const read = (file: string): Promise<string> => fetch(`fixtures/${file}`).then((response) => response.text());
const files: ReadonlyArray<string> = JSON.parse(await read("files.json"));
const bar = document.querySelector<HTMLFormElement>("#bar")!;
bar.querySelector("select")!.append(...files.map((file) => new Option(file, file, false, file === name)));
bar.hidden = query.has("hold");
const output = bar.querySelector("output")!;

if (view !== null) {
  const contents = await read(name);
  const paths: ReadonlyArray<string> = view === "repo" ? JSON.parse(await read("tree.json")) : [];
  const root = createRoot(document.querySelector("#view")!);
  if (view === "lens" && query.has("warm")) warm();
  page["contents"] = contents;
  page["show"] = () => {
    const start = performance.now();
    page["start"] = start;
    const note = (label: string) => () => void (output.textContent += ` ${label} ${Math.round(performance.now() - start)} ms`);
    root.render(
      <>
        <SmithersUiStyles />
        <RepoViewStyles />
        {view === "current" ? <Following render={(props) => <CodeFileView name={name} contents={contents} line={line} mode="light" {...props} />} /> : null}
        {view === "skipped" ? <Skipped contents={contents} /> : null}
        {view === "editor" ? <CodeEditor aria-label={name} value={contents} readOnly onChange={() => undefined} /> : null}
        {view === "windowed" ? <Windowed contents={contents} /> : null}
        {view === "repo" ? <Repo paths={paths} contents={contents} /> : null}
        {view === "lens" ? (
          <Following
            render={(props) => (
              <LensFileView
                className="sui-code-view"
                name={name}
                contents={contents}
                language={languageForFile(name)}
                theme={theme}
                line={line}
                recolor={recolor}
                move={moveCursor}
                isSymbol={isSymbolText}
                onColored={note("coloured")}
                onComplete={note("complete")}
                onSettled={note("settled")}
                onView={(lens: Lens) => void (page["lens"] = lens)}
                {...props}
              />
            )}
          />
        ) : null}
      </>,
    );
  };
  page["loaded"] = true;
  if (!query.has("hold")) (page["show"] as () => void)();
}
