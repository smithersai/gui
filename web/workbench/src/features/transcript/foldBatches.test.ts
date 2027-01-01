import { expect, test } from "vitest"
import { EMPTY, foldAll } from "./fold"

type Row = Parameters<typeof foldAll>[1][number]
type Item = ReturnType<typeof foldAll>["changed"][number]

const alphabet = [
  { kind: "agent_message_chunk", item: "message", id: undefined },
  { kind: "agent_thought_chunk", item: "thought", id: undefined },
  { kind: "user_message_chunk", item: "prompt", id: undefined },
  { kind: "agent_message_chunk", item: "message", id: "a" },
  { kind: "agent_message_chunk", item: "message", id: "b" },
  { kind: "agent_thought_chunk", item: "thought", id: "a" },
  { kind: "session_info_update", item: null, id: undefined },
] as const
const chunks = ["α", " ", "\n", "🙂"]

type Letter = (typeof alphabet)[number]

function* words(prefix: Letter[] = []): Generator<Letter[]> {
  yield prefix
  if (prefix.length < chunks.length) {
    for (const symbol of alphabet) yield* words([...prefix, symbol])
  }
}

const event = (n: number, generation: number, kind: string, fields: Record<string, unknown>): Row => ({
  n, generation, seq: n - 1, at: 1000 + n, kind, update: { sessionUpdate: kind, ...fields },
})

// Partition the whole visible history by equivalence, without an open cursor or generated item keys.
// Two anonymous chunks belong together only if the entire interval between them is the same kind
// and generation. Named chunks can have unrelated visible items between them.
const model = (word: Letter[], rows: Row[]) => {
  const visible = word.map((symbol, i) => ({ symbol, row: rows[i]! })).filter(({ symbol }) => symbol.item !== null)
  return visible.flatMap(({ symbol, row }, i) => {
    const same = (other: (typeof visible)[number]) =>
      other.symbol.item === symbol.item && other.symbol.id === symbol.id && other.row.generation === row.generation
    const group = visible.filter((other, j) => same(other) && (
      symbol.id !== undefined || visible.slice(Math.min(i, j), Math.max(i, j) + 1).every(same)
    ))
    if (group[0]!.row !== row) return []
    const last = group.at(-1)!.row
    return [{
      last: last.n,
      open: symbol.id === undefined && last === visible.at(-1)?.row ? row.n : null,
      item: [row.n, row.generation, symbol.item, group.map(({ row }) => chunks[row.n - 1]).join(""), null, [], last.at],
    }]
  })
}

const display = (items: Iterable<Item>) => [...items]
  .sort((a, b) => a.order - b.order)
  .map(({ order, generation, kind, text, status, entries, at }) => [order, generation, kind, text, status, entries, at])

test("every two-batch delivery yields the same transcript and exactly one final update per touched item", () => {
  let cases = 0
  for (const word of words()) {
    // Generation 1 may end after any event, independently of the delivery boundary.
    for (let end = 1; end <= Math.max(1, word.length); end++) {
      const rows = word.map(({ kind, item, id }, i) => event(i + 1, i < end ? 1 : 2, kind,
        item === null ? { title: "Session" } : {
          ...(id === undefined ? {} : { messageId: id }),
          content: { type: "text", text: chunks[i] },
        },
      ))
      const groups = model(word, rows)
      for (let cut = 0; cut <= rows.length; cut++) {
        const first = foldAll(EMPTY, rows.slice(0, cut))
        const second = foldAll(first.state, rows.slice(cut))
        // Like the panel, upsert only the changed rows, keyed by item id.
        const panel = new Map([...first.changed, ...second.changed].map((item) => [item.id, item]))
        const context = JSON.stringify({ word, end, cut })
        const { open, items } = second.state
        expect({
          items: display(items.values()),
          open: open === null ? null : items.get(open)?.order,
          changed: display(second.changed),
        }, context).toEqual({
          items: groups.map((group) => group.item),
          open: groups.at(-1)?.open ?? null,
          changed: groups.filter((group) => group.last > cut).map((group) => group.item),
        })
        expect(panel, context).toEqual(second.state.items)
        cases++
      }
    }
  }
  expect(cases).toBe(52_445)
})

test("partial tool updates and replacement checklists keep their original positions across batches and reset on retry", () => {
  const initial = foldAll(EMPTY, [
    event(1, 1, "tool_call", { toolCallId: "x", title: "Read", status: "pending" }),
    event(2, 1, "plan", { entries: [{ content: "Read" }, { content: "Write" }] }),
    event(3, 1, "usage_update", { used: 7 }),
  ])
  const next = foldAll(initial.state, [
    event(4, 1, "tool_call_update", { toolCallId: "x", title: "Read file" }),
    event(5, 1, "plan", { entries: [] }),
    event(6, 1, "tool_call_update", { toolCallId: "x", status: "completed" }),
    event(7, 2, "tool_call_update", { toolCallId: "x", status: "pending" }),
    event(8, 2, "plan", { entries: [{ content: "Retry" }] }),
    event(9, 2, "usage_update", { used: 2 }),
  ])

  const prior = [
    [1, 1, "tool", "Read", "pending", [], 1001],
    [2, 1, "plan", "", null, [{ content: "Read", status: "pending" }, { content: "Write", status: "pending" }], 1002],
    [3, 1, "usage", "7 tokens", null, [], 1003],
  ]
  const changes = [
    [1, 1, "tool", "Read file", "completed", [], 1006],
    [2, 1, "plan", "", null, [], 1005],
    [7, 2, "tool", "", "pending", [], 1007],
    [8, 2, "plan", "", null, [{ content: "Retry", status: "pending" }], 1008],
    [9, 2, "usage", "2 tokens", null, [], 1009],
  ]
  expect(display(initial.state.items.values())).toEqual(prior)
  expect(display(next.changed)).toEqual(changes)
  expect(display(next.state.items.values())).toEqual([...changes.slice(0, 2), prior[2], ...changes.slice(2)])
})
