import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compileSheet, exactCssFor, requiredClasses, styleHash } from "../src/exact.ts";

const exact = (css: string, markup: string) => exactCssFor(compileSheet(css), markup);

describe("which rules stay", () => {
  test("a rule stays only when every class one of its selectors needs is present", () => {
    const css = ".a { x:1 }\n.a .b { x:2 }\n.b, .c { x:3 }\n.a.d { x:4 }";
    expect(exact(css, "<i class=\"a\">")).toBe(".a { x:1 }");
    expect(exact(css, "<i class='a'><i class=b>")).toBe(".a { x:1 }\n.a .b { x:2 }\n.b, .c { x:3 }");
  });

  test("states, conditions and rules without a class stay, in source order", () => {
    const css = "* { x:0 }\n.a:hover { x:1 }\n@media (max-width:1px) { .a { x:2 } .z { x:3 } }\n@container (min-width:1px) { .z { x:4 } }\n:root { --x:5 }";
    expect(exact(css, "a")).toBe("* { x:0 }\n.a:hover { x:1 }\n@media (max-width:1px) {\n.a { x:2 }\n}\n:root { --x:5 }");
  });

  test("a class inside a functional pseudo-class is never required", () => {
    expect(requiredClasses(".a:not(.b):is(.c, .d):has(> .e) .f")).toEqual(["a", "f"]);
    expect(exact(".a:not(.b) { x:1 }", "a")).toBe(".a:not(.b) { x:1 }");
  });

  test("class-like text in strings, attributes, numbers and escapes is not a class to require", () => {
    expect(requiredClasses(".a[href='.b'][data-x=\".c\"]")).toEqual(["a"]);
    expect(requiredClasses(".a .w\\:b")).toEqual(["a"]);
  });

  test("keyframes stay when a kept rule, or the markup, names them", () => {
    const css = ".a { animation:spin 1s }\n@keyframes spin { to { x:1 } }\n@keyframes fade { to { x:2 } }";
    expect(exact(css, "a")).toContain("@keyframes spin");
    expect(exact(css, "a")).not.toContain("fade");
    expect(exact(css, "<i style='animation:fade 1s'>")).toContain("@keyframes fade");
  });
});

describe("reading a stylesheet", () => {
  test("braces, commas and semicolons in strings and comments do not end anything", () => {
    const css = "/* } .x { */ .a { content:\"}\\\"{;\" }\n.b[title=\"a,b{\"] { x:1 }\n@import url(\"x;y.css\");";
    expect(exact(css, "a b")).toBe(".a { content:\"}\\\"{;\" }\n.b[title=\"a,b{\"] { x:1 }\n@import url(\"x;y.css\");");
  });

  test("unbalanced blocks are refused rather than guessed at", () => {
    expect(() => compileSheet(".a { x:1")).toThrow(SyntaxError);
    expect(() => compileSheet(".a { x:1 } }")).toThrow(SyntaxError);
  });
});

test("the policy hash is the base64 SHA-256 of the UTF-8 text", async () => {
  const css = ".a::before { content:\"→\" }";
  expect(await styleHash(css)).toBe(`'sha256-${createHash("sha256").update(css, "utf8").digest("base64")}'`);
});
