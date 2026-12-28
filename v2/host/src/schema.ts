/** The small part of JSON Schema that operations use. One description serves the check, the UI and every model. */
import { type Args, type Json, Refusal } from "./wire.ts"

export type Schema =
  | { type: "string"; description?: string; enum?: readonly string[]; maxLength?: number }
  | { type: "integer" | "number"; description?: string; minimum?: number; maximum?: number }
  | { type: "boolean"; description?: string }
  | { type: "array"; description?: string; items: Schema; maxItems?: number }
  | Fields
export type Fields = { type: "object"; description?: string; properties: Record<string, Schema>; required?: readonly string[]; additionalProperties?: boolean }

/** Refuses a value that does not fit, and says where. */
export function check(x: Json | undefined, s: Schema, at = ""): void {
  const no = (text: string): never => { throw new Refusal("args", `${at || "The request"} ${text}.`) }
  switch (s.type) {
    case "string": {
      if (typeof x !== "string") return no("must be text")
      if (s.enum && !s.enum.includes(x)) no(`must be one of ${s.enum.join(", ")}`)
      if (x.length > (s.maxLength ?? 200_000)) no("is too long")
      return
    }
    case "integer": case "number": {
      if (typeof x !== "number" || !Number.isFinite(x) || (s.type === "integer" && !Number.isInteger(x))) return no(s.type === "integer" ? "must be a whole number" : "must be a number")
      if (x < (s.minimum ?? -Infinity) || x > (s.maximum ?? Infinity)) no(`must be from ${s.minimum ?? "any"} to ${s.maximum ?? "any"}`)
      return
    }
    case "boolean": if (typeof x !== "boolean") no("must be true or false"); return
    case "array": {
      if (!Array.isArray(x)) return no("must be a list")
      if (x.length > (s.maxItems ?? 1000)) no("is too long")
      x.forEach((v, i) => check(v, s.items, `${at || "item"} ${i + 1}`))
      return
    }
    case "object": {
      if (typeof x !== "object" || x === null || Array.isArray(x)) return no("must be an object")
      const o = x as Args
      for (const k of s.required ?? []) if (o[k] === undefined) no(`needs ${k}`)
      for (const [k, v] of Object.entries(o)) {
        const f = Object.hasOwn(s.properties, k) ? s.properties[k] : undefined
        if (f) { if (v !== undefined) check(v, f, k) } else if (s.additionalProperties !== true) no(`does not know ${k}`)
      }
    }
  }
}
/** Reads words as the types that a schema wants, for commands that a person types. */
export function read(words: Record<string, string>, s: Fields): Args {
  return Object.fromEntries(Object.entries(words).map(([k, v]) => {
    const f = Object.hasOwn(s.properties, k) ? s.properties[k] : undefined
    if (f?.type === "string" || f === undefined) return [k, v]
    try { return [k, JSON.parse(v) as Json] } catch { return [k, v] }
  }))
}
export const text = (description: string, more: { enum?: readonly string[]; maxLength?: number } = {}): Schema => ({ type: "string", description, ...more })
export const fields = (properties: Record<string, Schema>, required: readonly string[] = []): Fields => ({ type: "object", properties, required, additionalProperties: false })
