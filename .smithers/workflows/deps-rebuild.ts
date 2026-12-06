import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const sdkAndPinDrift = CiJob.make("sdk-and-pin-drift", {
  steps: [
    {
      name: "inspect-zmux-and-zig-pins",
      run: "echo \"Pinned Zig: $(cat .zigversion)\"; grep -n 'zmux' libsmithers/build.zig.zon linux/build.zig.zon 2>/dev/null || true"
    },
    {
      name: "inspect-smithers-sdk-pin",
      run: "grep -nE 'smithers|commit|sha|sdk' web/workbench/dev/sdk.ts web/package.json 2>/dev/null | head -n 40 || true"
    },
    { name: "repo-hygiene", run: "node --test .smithers/checks/repo-hygiene.mjs" }
  ]
})

const smthrsCi = CiJob.make("smthrs-ci", {
  needs: ["sdk-and-pin-drift"],
  steps: [
    {
      name: "factory-check",
      run: "if command -v smthrs >/dev/null 2>&1; then smthrs target //.smithers:factory-check; else npx --yes --package=@smthrs/cli@1.0.0-rc.23 smthrs target //.smithers:factory-check; fi",
      timeoutSeconds: 300
    },
    {
      name: "ci-all",
      run: "if command -v zig >/dev/null 2>&1; then if command -v smthrs >/dev/null 2>&1; then smthrs ci //...; else npx --yes --package=@smthrs/cli@1.0.0-rc.23 smthrs ci //...; fi; else echo 'zig not installed on runner; running non-zig targets'; if command -v smthrs >/dev/null 2>&1; then smthrs ci //.smithers/...; else npx --yes --package=@smthrs/cli@1.0.0-rc.23 smthrs ci //.smithers/...; fi; fi",
      timeoutSeconds: 600
    }
  ]
})

const webVerify = CiJob.make("web-verify", {
  needs: ["sdk-and-pin-drift"],
  steps: [
    { name: "install-web", run: "(cd web && pnpm install --frozen-lockfile)", timeoutSeconds: 300 },
    { name: "web-check", run: "(cd web && pnpm -r run check)", timeoutSeconds: 300 },
    { name: "web-test", run: "(cd web && pnpm -r run test)", timeoutSeconds: 300 },
    { name: "web-build", run: "(cd web && pnpm -r run build)", timeoutSeconds: 300 }
  ]
})

export default Flow.make("deps-rebuild", {
  description: "Check zmux and Smithers SDK drift, run smthrs ci //..., and verify the web client build and tests.",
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
    sdkAndPinDrift: CiJob.Result,
    smthrsCi: CiJob.Result,
    webVerify: CiJob.Result
  }),
  body: (run) =>
    Node.all({
      sdkAndPinDrift: sdkAndPinDrift.call(run),
      smthrsCi: smthrsCi.call(run),
      webVerify: webVerify.call(run)
    })
})
