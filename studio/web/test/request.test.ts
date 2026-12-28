import { expect, test } from "bun:test";
import { requestSize } from "../diff.mjs";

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
