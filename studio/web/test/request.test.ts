import { expect, test } from "bun:test";
import { compactReferences, requestSize } from "../diff.mjs";

test("a request shrinks past 240 characters and folds past 600", () => {
  expect(requestSize("😀".repeat(240))).toEqual({ long: false, folds: false });
  expect(requestSize("😀".repeat(241))).toEqual({ long: true, folds: false });
  expect(requestSize("😀".repeat(600))).toEqual({ long: true, folds: false });
  expect(requestSize("😀".repeat(601))).toEqual({ long: true, folds: true });
});

test("a request folds past six lines", () => {
  expect(requestSize(Array(6).fill("line").join("\n"))).toEqual({ long: false, folds: false });
  expect(requestSize("line\n".repeat(6))).toEqual({ long: false, folds: false });
  expect(requestSize(Array(7).fill("line").join("\n"))).toEqual({ long: false, folds: true });
});

test("only whole references are abbreviated and surrounding text stays literal", () => {
  for (const length of [40, 64]) {
    const base = "abcd1234" + "f".repeat(length - 8);
    const token = `[Source src/[id]/你好 world.ts:12 · orch:ard-1@${base}]`;
    const short = "[src/[id]/你好 world.ts:12 · orch:ard-1@abcd1234…]";
    expect(compactReferences(`🌳 ${token} and ${token}\nKeep @${base}.`))
      .toBe(`🌳 ${short} and ${short}\nKeep @${base}.`);
    expect(compactReferences(`Discuss orchard@${base}`)).toBeNull();
  }
});

test("any incomplete or ambiguous source reference leaves the entire request literal", () => {
  const base = "f".repeat(40);
  const token = `[Source src/slug.ts:1 · orchard@${base}]`;
  const broken = [
    ...["../", "src/\u202e", "src/\u200b", "src//", "src/ ", ".hidden/", "src\\", "[Source src/",
      "é".repeat(256)].map(path => token.replace("src/", path)),
    ...["0", "01", "9007199254740992", "1e3", "-2"].map(line => token.replace(":1", ":" + line)),
    token.replace("orchard", "orch ard"), token.replace(base, base.toUpperCase()),
    token.replace(base, base.slice(1)), token.replace(base, base + "f"), token.slice(0, -1),
  ];
  for (const part of broken) expect(compactReferences(`${token} ${part}`)).toBeNull();
});
