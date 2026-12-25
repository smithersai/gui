/** What the page and the tokenizer's worker say to each other. */

export type ToWorker =
  | {
    readonly type: "open";
    readonly id: number;
    readonly text: string;
    readonly language: string;
    readonly theme: string;
    /** Where each chunk starts in `text`, plus its length at the end. */
    readonly chunkStarts: Uint32Array;
    /** 1 for a chunk that stays plain. */
    readonly plain: Uint8Array;
  }
  /** The chunks on or near the screen, nearest first. It replaces the last list. */
  | { readonly type: "want"; readonly id: number; readonly chunks: ReadonlyArray<number> }
  | { readonly type: "close"; readonly id: number };

/** The grammar and theme are loaded: send the wanted chunks. */
export interface Ready {
  readonly type: "ready";
  readonly id: number;
  /** Every colour the theme can give. */
  readonly colors: ReadonlyArray<string>;
  readonly background: string;
}

export interface Painted {
  readonly type: "painted";
  readonly id: number;
  readonly chunk: number;
  /** False while the colours come from a guess at the grammar's state above the chunk. */
  readonly exact: boolean;
  /** `start, end, colour` for each token, offsets from the chunk's start. Colour 0 is the theme's own foreground. */
  readonly tokens: Uint32Array;
  /** Colours by number: those of `Ready`, then any it did not name. */
  readonly colors: ReadonlyArray<string>;
}

/** Shiki has no such grammar, so the file stays in one colour. */
export interface Plain {
  readonly type: "plain";
  readonly id: number;
}

export type FromWorker = Painted | Plain | Ready;
