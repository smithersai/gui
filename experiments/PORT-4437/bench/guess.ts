/**
 * How often the first colours after a jump are already right: `bun bench/guess.ts <file>...` tokenizes each file
 * from the top, then guesses every chunk alone, and compares the colour of every visible character.
 */
import { createHighlighter, createJavaScriptRegexEngine } from "shiki";
import { getFiletypeFromFileName } from "@pierre/diffs";
import { basename } from "node:path";
import { guessFrom, readFile } from "../src/text";

const theme = "night-owl-light";
const shared = await createHighlighter({ themes: [theme], langs: [], engine: createJavaScriptRegexEngine() });

for (const path of process.argv.slice(2)) {
  const text = await Bun.file(path).text();
  const lang = getFiletypeFromFileName(basename(path)) as "typescript";
  await shared.loadLanguage(lang);
  const file = readFile(text);
  const colorsOf = (code: string): Array<string> => {
    const colors: Array<string> = new Array(code.length).fill("");
    for (const token of shared.codeToTokensBase(code, { lang, theme, tokenizeMaxLineLength: 1000 }).flat()) colors.fill(token.color ?? "", token.offset, token.offset + token.content.length);
    return colors;
  };
  const start = performance.now();
  const exact = colorsOf(text);
  const whole = performance.now() - start;
  const starts = [...file.chunkRows].map((row) => file.rowStarts[row]!);
  for (const reach of [0, 6_000, 32_768, 131_072]) {
    let same = 0;
    let all = 0;
    const costs: Array<number> = [];
    for (let chunk = 3; chunk < starts.length - 1; chunk++) {
      const from = reach === 0 ? starts[chunk]! : guessFrom(text, starts[chunk]!, reach);
      const began = performance.now();
      const guess = colorsOf(text.slice(from, starts[chunk + 1]));
      costs.push(performance.now() - began);
      for (let at = starts[chunk]!; at < starts[chunk + 1]!; at++) {
        if (/\s/.test(text[at]!)) continue;
        all++;
        if (guess[at - from] === exact[at]) same++;
      }
    }
    costs.sort((a, b) => a - b);
    console.log(JSON.stringify({ file: basename(path), wholeMs: Math.round(whole), reach, chunks: costs.length, rightPercent: +(100 * same / all).toFixed(2), medianMs: +costs[costs.length >> 1]!.toFixed(1), p95Ms: +costs[Math.floor(costs.length * 0.95)]!.toFixed(1) }));
  }
}
