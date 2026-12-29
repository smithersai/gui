import { expect, test } from "bun:test"
import { smithersUiCss, tokens } from "../src/index.ts"

const css = smithersUiCss()

function rule(selector: string) {
  const body = css.split(`\n.sui-${selector} {`)[1]?.split("}")[0]
  if (!body) throw new Error(`Missing rule for ${selector}`)
  return body
}

test.each(["input", "textarea", "select-trigger", "approval-note-input"])(
  "%s has a distinct field edge and a keyboard outline independent of its shadow",
  (name) => {
    expect(rule(name)).toContain(`border:1px solid ${tokens.textFaint};`)
    const focus = rule(`${name}:focus-visible`)
    expect(focus).toContain(`outline:2px solid ${tokens.ringBorder};`)
    expect(focus).toContain("outline-offset:2px;")
    expect(focus).toContain(`box-shadow:0 0 0 3px ${tokens.ring};`)
  }
)
