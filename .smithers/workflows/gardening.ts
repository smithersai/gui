import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const promptCheck = CiJob.make("gardening-prompt", {
  steps: [
    {
      name: "verify-prompt",
      run: "test -s .smithers/prompts/gardening.md && head -n 5 .smithers/prompts/gardening.md"
    }
  ]
})

const hygieneAndFactory = CiJob.make("hygiene-and-factory", {
  steps: [
    { name: "repo-hygiene", run: "node --test .smithers/checks/repo-hygiene.mjs" },
    {
      name: "workflow-helper-tests",
      run: "if command -v bun >/dev/null 2>&1; then bun test ./.smithers/tests/parsing.test.ts ./.smithers/tests/routing.test.ts; else echo 'bun not installed; skipping'; fi"
    },
    {
      name: "smthrs-factory-check",
      run: "if command -v smthrs >/dev/null 2>&1; then smthrs target //.smithers:factory-check; else npx --yes --package=@smthrs/cli@1.0.0-rc.23 smthrs target //.smithers:factory-check; fi",
      timeoutSeconds: 300
    }
  ]
})

const webCheck = CiJob.make("web-check", {
  steps: [
    { name: "install-web", run: "(cd web && pnpm install --frozen-lockfile)", timeoutSeconds: 300 },
    { name: "web-typecheck", run: "(cd web && pnpm -r run check)", timeoutSeconds: 300 },
    { name: "web-test", run: "(cd web && pnpm -r run test)", timeoutSeconds: 300 }
  ]
})

const smthrsCi = CiJob.make("smthrs-ci", {
  needs: ["hygiene-and-factory"],
  steps: [
    {
      name: "run-smthrs-ci",
      run: "if command -v zig >/dev/null 2>&1; then if command -v smthrs >/dev/null 2>&1; then smthrs ci //...; else npx --yes --package=@smthrs/cli@1.0.0-rc.23 smthrs ci //...; fi; else echo 'zig not installed on runner; skipping libsmithers ci'; fi",
      timeoutSeconds: 600
    }
  ]
})

export default Flow.make("gardening", {
  description: "Daily SmithersGUI gardening: verify prompt, repo hygiene, factory-check, workflow tests, smthrs ci, and web checks.",
  capabilities: ["sandbox:job"],
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String
  },
  success: Schema.Struct({
    promptCheck: CiJob.Result,
    hygieneAndFactory: CiJob.Result,
    webCheck: CiJob.Result,
    smthrsCi: CiJob.Result
  }),
  body: (run) =>
    Node.all({
      promptCheck: promptCheck.call(run),
      hygieneAndFactory: hygieneAndFactory.call(run),
      webCheck: webCheck.call(run),
      smthrsCi: smthrsCi.call(run)
    })
})
