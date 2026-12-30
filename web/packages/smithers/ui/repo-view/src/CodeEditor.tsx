/** @jsxImportSource react */
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { Annotation, type ChangeSet, Compartment, EditorState, StateEffect, StateField, type Text, Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, drawSelection, EditorView, keymap, lineNumbers, WidgetType } from "@codemirror/view";
import { type Collaborator, type FieldSelection, personLane } from "@smthrs/ui";
import { useLayoutEffect, useRef } from "react";

/**
 * A file's text, edited in CodeMirror, by several people at once when they
 * share it. Controlled: `value` is the text as everyone typed it, and each
 * edit the person makes comes out through `onChange` with the text it was
 * made on (`base`), so the host can merge it with edits that arrived
 * meanwhile. A `value` that changes from outside, someone else's typing,
 * goes in as one change that CodeMirror maps the person's selection and
 * scroll through, and never comes back out as an edit. Everyone else's
 * carets and selections show in their colors, flagged with their names, as
 * `ChatComposer`'s do, with `@smthrs/ui`'s styles on the page.
 */
export type CodeEditorProps = {
  /** The open file's identity. Change it when switching documents to reset selection and Undo history. */
  readonly fileId?: string;
  readonly value: string;
  /** The person changed the text: the new text, the text it was made on, and their selection after. */
  readonly onChange?: (value: string, edit: { readonly base: string; readonly selection: FieldSelection }) => void;
  /** The person moved their caret or selection. */
  readonly onSelectionChange?: (selection: FieldSelection) => void;
  /** Everyone else's carets. */
  readonly collaborators?: ReadonlyArray<Collaborator>;
  /** Shows the text without letting the person change it. */
  readonly readOnly?: boolean;
  /** The editor's accessible name, such as the file's path. */
  readonly "aria-label"?: string;
  readonly className?: string;
};

/** Marks a change that came in from `value`, so it never goes out as the person's edit. */
const outside = Annotation.define<boolean>();

const setCollaborators = StateEffect.define<ReadonlyArray<Collaborator>>();

/** A collaborator's caret: a line in their color, flagged with their name. */
class CaretWidget extends WidgetType {
  constructor(readonly person: Collaborator) {
    super();
  }
  override eq(other: CaretWidget) {
    return other.person.id === this.person.id && other.person.name === this.person.name;
  }
  toDOM() {
    const caret = document.createElement("span");
    caret.className = "sui-collaborator-caret";
    caret.dataset.slot = "collaborator-caret";
    caret.dataset.name = this.person.name;
    caret.dataset.lane = String(personLane(this.person.id));
    caret.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "sui-collaborator-name";
    name.textContent = this.person.name;
    caret.append(name);
    return caret;
  }
}

/** Everyone else's carets and selections as decorations, at their places in `state`'s text. */
const decorationsOf = (state: EditorState, collaborators: ReadonlyArray<Collaborator>): DecorationSet => {
  const clamp = (index: number) => Math.max(0, Math.min(state.doc.length, index));
  const ranges = collaborators.flatMap((person) => {
    const from = clamp(Math.min(person.anchor, person.head));
    const to = clamp(Math.max(person.anchor, person.head));
    const lane = String(personLane(person.id));
    const selection = from < to
      ? [Decoration.mark({ class: "sui-collaborator-selection", attributes: { "data-lane": lane } }).range(from, to)]
      : [];
    return [...selection, Decoration.widget({ widget: new CaretWidget(person), side: 1 }).range(clamp(person.head))];
  });
  return Decoration.set(ranges, true);
};

/** The carets: replaced when the host sends new ones, moved with the text between. */
const carets = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    for (const effect of transaction.effects) {
      if (effect.is(setCollaborators)) return decorationsOf(transaction.state, effect.value);
    }
    return value.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "13px", backgroundColor: "transparent" },
  ".cm-scroller": { fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)", lineHeight: "20px" },
  ".cm-gutters": { backgroundColor: "transparent", borderRight: "1px solid var(--border, #e5e0d6)", color: "var(--text-faint, #8a8579)" },
});

/** CodeMirror counts each line break as one character. The host counts both halves of CRLF. */
const editorText = (value: string): string => value.replace(/\r\n?/g, "\n");

function sourceOffset(doc: Text, value: string, position: number): number {
  // No scanning on cursor movement in files with uniform line endings.
  if (doc.length === value.length) return position;
  if (value.length - doc.length === doc.lines - 1) return position + doc.lineAt(position).number - 1;
  let offset = position;
  for (let i = value.indexOf("\r\n"); i >= 0 && i < offset; i = value.indexOf("\r\n", i + 2)) offset++;
  return offset;
}

/** Apply only the changed ranges so even a file with mixed endings keeps its untouched bytes. */
function applyEdits(doc: Text, base: string, changes: ChangeSet): string {
  const lineBreak = base.match(/\r\n?|\n/)?.[0] ?? "\n";
  let next = "";
  let start = 0;
  function append(part: string) {
    // Joining a lone CR to a lone LF must still leave two breaks in CodeMirror.
    if (next.endsWith("\r") && part.startsWith("\n")) next += "\n";
    next += part;
  }
  changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
    append(base.slice(start, sourceOffset(doc, base, from)));
    append(inserted.sliceString(0, inserted.length, lineBreak));
    start = sourceOffset(doc, base, to);
  });
  append(base.slice(start));
  return next;
}

/** The selection of `state`'s main range, as the host counts it. */
const selectionIn = (state: EditorState, value: string): FieldSelection => ({
  anchor: sourceOffset(state.doc, value, state.selection.main.anchor),
  head: sourceOffset(state.doc, value, state.selection.main.head),
});

const editorAttributes = (readOnly: boolean, label: string | undefined) => [
  EditorState.readOnly.of(readOnly),
  EditorView.editable.of(!readOnly),
  EditorView.contentAttributes.of({ "aria-label": label ?? "Code", "aria-multiline": "true" }),
];

/** Edits a file's text in CodeMirror, together with `collaborators`. */
export function CodeEditor({
  fileId,
  value,
  onChange,
  onSelectionChange,
  collaborators = [],
  readOnly = false,
  "aria-label": label,
  className,
}: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const source = useRef(value);
  const access = useRef(new Compartment());
  const latest = useRef({ onChange, onSelectionChange });

  // A suspended file switch leaves the current view editable. Publish its new callbacks only at commit.
  useLayoutEffect(() => {
    latest.current = { onChange, onSelectionChange };
  }, [onChange, onSelectionChange]);

  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          history(),
          drawSelection(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          theme,
          carets,
          access.current.of(editorAttributes(readOnly, label)),
          EditorView.updateListener.of((update) => {
            const typed = update.docChanged && !update.transactions.some((transaction) => transaction.annotation(outside));
            if (typed) {
              const base = source.current;
              source.current = applyEdits(update.startState.doc, base, update.changes);
              latest.current.onChange?.(source.current, {
                base,
                selection: selectionIn(update.state, source.current),
              });
            } else if (update.selectionSet && !update.docChanged) {
              latest.current.onSelectionChange?.(selectionIn(update.state, source.current));
            }
          }),
        ],
      }),
    });
    editor.current = view;
    return () => {
      editor.current = null;
      view.destroy();
    };
  }, [fileId]);

  useLayoutEffect(() => {
    const view = editor.current!;
    source.current = value;
    const next = editorText(value);
    const now = view.state.doc.toString();
    if (now !== next) {
      // One change between the common start and end, which CodeMirror maps the selection and scroll through.
      let from = 0;
      const shortest = Math.min(now.length, next.length);
      while (from < shortest && now[from] === next[from]) from++;
      let end = 0;
      while (end < shortest - from && now[now.length - 1 - end] === next[next.length - 1 - end]) end++;
      view.dispatch({
        changes: { from, to: now.length - end, insert: next.slice(from, next.length - end) },
        annotations: [outside.of(true), Transaction.addToHistory.of(false)],
      });
    }
    const offset = (index: number) => editorText(value.slice(0, Math.max(0, index))).length;
    const people = next.length !== value.length
      ? collaborators.map((person) => ({ ...person, anchor: offset(person.anchor), head: offset(person.head) }))
      : collaborators;
    view.dispatch({
      effects: [
        setCollaborators.of(people),
        access.current.reconfigure(editorAttributes(readOnly, label)),
      ],
    });
  }, [fileId, value, collaborators, readOnly, label]);

  return <div ref={host} data-slot="code-editor" className={className} />;
}
