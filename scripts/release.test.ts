import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise the real entry point with an isolated PATH, home and module tree.
// Never use local signing identities, Alchemy credentials or the real deploy script.
function release(options: {
  dmg?: string;
  redirect?: string;
  flags?: string[];
  failKey?: string;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "gui-release-"));
  try {
    for (const dir of ["bin", "build", "scripts", "node_modules/alchemy"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    copyFileSync(join(import.meta.dir, "../alchemy.run.ts"), join(root, "alchemy.run.ts"));
    symlinkSync(process.execPath, join(root, "bin/bun"));
    writeFileSync(join(root, "bin/security"), "#!/bin/sh\necho 'Developer ID Application (fixture)'\n", { mode: 0o755 });
    writeFileSync(join(root, "node_modules/alchemy/index.js"), `
      export default () => ({ finalize() { console.log("fixture finalized") } });
    `);
    writeFileSync(join(root, "node_modules/alchemy/cloudflare.js"), `
      export function R2Bucket() {
        console.log("fixture bucket");
        return { put(key, body, opts) {
          if (key === process.env.FAIL_KEY) throw Object.assign(new Error("PRIVATE_PROVIDER_DETAIL"), { status: 403 });
          console.log("fixture put", key, body.toString(), opts.httpMetadata.contentType);
        }};
      }
    `);
    if (options.dmg !== undefined) writeFileSync(join(root, "build/SmithersGUI.dmg"), options.dmg);
    if (options.redirect !== undefined) {
      writeFileSync(join(root, "scripts/deploy-download-redirect.ts"), options.redirect);
    }

    const result = Bun.spawnSync([process.execPath, "./alchemy.run.ts", "--skip-build", ...(options.flags ?? [])], {
      cwd: root,
      env: {
        HOME: root, PATH: join(root, "bin"),
        APPLE_ID: "fixture", APPLE_TEAM_ID: "fixture", APPLE_APP_PASSWORD: "PRIVATE_FIXTURE",
        RELEASE_VERSION: "v42", FAIL_KEY: options.failKey ?? "",
      },
      timeout: 5000,
    });
    const logs = result.stdout.toString() + result.stderr.toString();
    expect(logs).not.toContain("PRIVATE_");
    return { code: result.exitCode, logs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const success = "process.exit(0)";
const fail = 'console.log("PRIVATE_STDOUT"); console.error("PRIVATE_STDERR"); process.exit(19)';

test("missing or empty DMG stops upload-only before provisioning", () => {
  for (const dmg of [undefined, ""]) {
    const { code, logs } = release({ dmg, redirect: success });
    expect(code).toBe(1);
    expect(logs).toContain("build/SmithersGUI.dmg");
    expect(logs).not.toContain("fixture bucket");
  }
});

test("a missing redirect script fails before either upload", () => {
  const { code, logs } = release({ dmg: "image" });
  expect(code).toBe(1);
  expect(logs).toContain("scripts/deploy-download-redirect.ts");
  expect(logs).not.toContain("fixture bucket");
});

test("a failed redirect identifies partial publication without echoing child output", () => {
  const { code, logs } = release({ dmg: "image", redirect: fail });
  expect(code).toBe(1);
  expect(logs).toContain("R2 upload complete");
  expect(logs).toContain("redirect failed (exit 19)");
  expect(logs).not.toContain("redirect updated");
  expect(logs).not.toContain("Download URL");
  expect(logs).toContain("fixture finalized");
});

test("a terminated redirect fails even with upload disabled", () => {
  const { code, logs } = release({ flags: ["--no-upload"], redirect: 'process.kill(process.pid, "SIGTERM")' });
  expect(code).toBe(1);
  expect(logs).toContain("redirect failed (SIGTERM)");
  expect(logs).not.toContain("R2 upload complete");
});

test("a failed first write reports a bounded provider status and stops", () => {
  const { code, logs } = release({ dmg: "image", redirect: fail, failKey: "SmithersGUI.dmg" });
  expect(code).toBe(1);
  expect(logs).toContain("R2 current upload failed (HTTP 403, 0/2 writes confirmed)");
  expect(logs).not.toContain("fixture put");
  expect(logs).not.toContain("redirect failed");
});

test("a failed versioned upload reports the completed write and stops before redirect", () => {
  const { code, logs } = release({ dmg: "image", redirect: fail, failKey: "releases/v42/SmithersGUI.dmg" });
  expect(code).toBe(1);
  expect(logs).toContain("R2 versioned upload failed");
  expect(logs).toContain("1/2");
  expect(logs).not.toContain("redirect failed");
});

test("successful upload-only publishes both objects, refreshes the redirect and finalizes", () => {
  const { code, logs } = release({ dmg: "image", redirect: success });
  expect(code).toBe(0);
  expect(logs).toContain("fixture put SmithersGUI.dmg image application/x-apple-diskimage");
  expect(logs).toContain("fixture put releases/v42/SmithersGUI.dmg image application/x-apple-diskimage");
  expect(logs).toContain("redirect updated");
  expect(logs).toContain("fixture finalized");
});

test("only explicit opt-outs skip their respective stages", () => {
  const upload = release({ dmg: "image", flags: ["--no-vercel"] });
  expect(upload.code).toBe(0);
  expect(upload.logs).toContain("R2 upload complete");
  expect(upload.logs).toContain("skipped (--no-vercel)");
  const redirect = release({ redirect: success, flags: ["--no-upload"] });
  expect(redirect.code).toBe(0);
  expect(redirect.logs).not.toContain("fixture put");
  expect(redirect.logs).toContain("skipped (--no-upload)");
  expect(redirect.logs).toContain("redirect updated");
});
