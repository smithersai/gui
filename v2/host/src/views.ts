/**
 * Surfaces with an identity.
 *
 * There are no tabs. A view has a key, so opening the same thing again brings back the same view with
 * its state. A view that is put away stays in the store and stays in the conversation where it was
 * opened. The host allows one view beside the conversation and one over it, so nothing piles up.
 */
import { newId, type Store, type Tx } from "./store.ts"
import { type Args, type Place, Refusal, type View, type ViewKind } from "./wire.ts"

export class Views {
  constructor(readonly store: Store) {}

  open(v: { space: string; kind: ViewKind; title: string; key: string; data: Args; place?: Place }): string {
    const found = this.store.all("view").find(([, x]) => x.space === v.space && x.key === v.key), place = v.place ?? "side"
    return this.store.change((tx) => {
      if (found) { this.#room(tx, v.space, found[0], place); tx.edit("view", found[0], { place, title: v.title, at: Date.now(), ...(Bun.deepEquals(found[1].data, v.data) ? {} : { data: v.data, rev: found[1].rev + 1 }) }); this.#shown(tx, v.space, found[0], v.title); return found[0] }
      const id = newId("v")
      this.#room(tx, v.space, id, place)
      tx.put("view", id, { space: v.space, kind: v.kind, title: v.title, key: v.key, place, rev: 1, at: Date.now(), data: v.data })
      this.#shown(tx, v.space, id, v.title)
      return id
    })
  }
  place(id: string, place: Place): void {
    const v = this.get(id)
    if (v.place === place) return
    this.store.change((tx) => { this.#room(tx, v.space, id, place); tx.edit("view", id, { place, at: Date.now() }) })
  }
  /** Changes what a view shows. `rev` rises, so an answer about the old content is refused. */
  update(id: string, data: Args, title?: string): void {
    const v = this.get(id)
    if (!Bun.deepEquals(v.data, data) || (title !== undefined && title !== v.title)) this.store.change((tx) => tx.edit("view", id, { data, rev: v.rev + 1, ...(title === undefined ? {} : { title }) }))
  }
  get(id: string): View { const v = this.store.get("view", id); if (!v) throw new Refusal("missing", "That view does not exist."); return v }
  visible(space: string): [string, View][] { return this.store.all("view").filter(([, v]) => v.space === space && v.place !== "hidden").sort((a, b) => b[1].at - a[1].at) }

  /** Beside and over the conversation there is room for one view each. */
  #room(tx: Tx, space: string, id: string, place: Place): void {
    if (place !== "side" && place !== "full") return
    for (const [other, v] of this.store.all("view")) if (other !== id && v.space === space && v.place === place) tx.edit("view", other, { place: "hidden" })
  }
  readonly #placed = new Set<string>()
  /** The conversation keeps one mark for each view, where it was opened first. */
  #shown(tx: Tx, space: string, id: string, title: string): void {
    if (this.#placed.has(id) || this.store.db.query("SELECT 1 FROM item WHERE scope = ? AND json_extract(json, '$.ref') = ? LIMIT 1").get(space, id)) { this.#placed.add(id); return }
    this.#placed.add(id); this.store.add(tx, { scope: space, kind: "view", ref: id }, title)
  }
}
