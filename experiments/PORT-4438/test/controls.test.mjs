/** The engine tests must fail for an engine that is wrong. Each `broken-*` build has one fault put in on purpose. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const run = (engine) => {
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { status, stdout } = spawnSync(process.execPath, ["--test", "--test-reporter=tap", fileURLToPath(new URL("engine.test.mjs", import.meta.url))], {
    env: { ...env, ENGINE: engine, STREAMS: "300" },
    encoding: "utf8",
    maxBuffer: 2 ** 28,
  });
  return { status, failed: [...stdout.matchAll(/^ {4}not ok \d+ - (.*)$/gm)].map((match) => match[1]) };
};

test("the engine as it is passes", () => assert.deepEqual(run("engine"), { status: 0, failed: [] }));
for (const engine of ["broken-utf8", "broken-escape", "broken-wrap", "broken-lost-line"]) {
  test(`${engine} is caught`, (t) => {
    const { status, failed } = run(engine);
    t.diagnostic(`${engine}: ${failed.length} failed: ${failed.join(" | ")}`);
    assert.notEqual(status, 0);
    assert.ok(failed.length > 0);
  });
}
