import { expect, test } from "bun:test";
import { splitNames } from "../diff.mjs";

const plain = (text: string) => ({ text, code: false });
const name = (text: string) => ({ text, code: true });

test("names between backticks become code without their backticks", () => {
  expect(splitNames("Moved `claim` into `lease.ts`.")).toEqual([
    plain("Moved "), name("claim"), plain(" into "), name("lease.ts"), plain("."),
  ]);
  expect(splitNames("`claim`")).toEqual([name("claim")]);
  expect(splitNames("`a``b`")).toEqual([name("a"), name("b")]);
});

test("a backtick without a partner stays", () => {
  expect(splitNames("Renamed `claim` and `lease")).toEqual([
    plain("Renamed "), name("claim"), plain(" and `lease"),
  ]);
  for (const text of ["one ` alone", "an empty `` pair", "first ` line\nsecond ` line"]) {
    expect(splitNames(text)).toEqual([plain(text)]);
  }
});

test("other Markdown and HTML stay plain text", () => {
  const text = "# Title **bold** [link](x) <b>tag</b>";
  expect(splitNames(text)).toEqual([plain(text)]);
  expect(splitNames("`<img>`")).toEqual([name("<img>")]);
  expect(splitNames("")).toEqual([]);
});
