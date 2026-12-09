import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "bin", "awb.mjs");

function repository(t, config) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "awb-rules-test-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const initialized = spawnSync("git", ["-C", directory, "init", "--quiet"], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  if (config !== undefined) fs.writeFileSync(path.join(directory, ".awb.yml"), config);
  const home = path.join(directory, "home");
  fs.cpSync(path.join(root, "skills", "workbench-setup"), path.join(home, ".agents", "skills", "workbench-setup"), { recursive: true });
  return { directory, home };
}

function run({ directory, home }, action = "worker.dispatch") {
  return spawnSync(process.execPath, [cli, "--home", home, "rules", "test", "--action", action, "--fixture", "demo", "--repo", directory], { encoding: "utf8" });
}

test("the CLI reports the original demo decision without facts", (t) => {
  const result = run(repository(t));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/), [
    "Action: worker.dispatch",
    "Decision: ask",
    "Rule: demo-worker-dispatch",
    "Rationale: user layer",
    "Origin: built-in demo user layer:1:1",
    "Dry run only: this result does not authorize or enforce an action.",
  ]);
});

test("the CLI reports a tightened decision and both origins", (t) => {
  const repo = repository(t, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: deny\n");
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Decision: deny/);
  assert.match(result.stdout, /Rationale: repository policy tightens ask to deny/);
  assert.ok(result.stdout.includes(`Origin: ${path.join(repo.directory, ".awb.yml")}:4:13`), result.stdout);
  assert.match(result.stdout, /Shadowed: ask from built-in demo user layer:1:1/);
  assert.match(result.stdout, /does not authorize or enforce/);
});

test("the CLI reports an unmatched exact action", (t) => {
  const result = run(repository(t), "worker.dispatch.extra");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Unmatched action: "worker\.dispatch\.extra"/);
});

test("invalid and loosening repository rules fail through the CLI", (t) => {
  const invalid = run(repository(t, "version: 1\nrules:\n  - id: not-in-demo\n    decide: deny\n"));
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /unknown rule id\r?\n/);
  assert.doesNotMatch(invalid.stderr, /not-in-demo/);

  const loosening = run(repository(t, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: allow\n"));
  assert.equal(loosening.status, 2);
  assert.match(loosening.stderr, /decision weaker than the upstream rule/);
});

test("the CLI reports a malformed config location without exposing the YAML source", (t) => {
  const repo = repository(t, 'version: 1\nrules: "\\UAWBPROBE"\n');
  const result = run(repo);
  assert.equal(result.status, 2);
  const file = path.join(repo.directory, ".awb.yml");
  assert.equal(result.stderr.split(/\r?\n/, 1)[0], `awb rules test: ${file}:2:9: invalid YAML`);
  assert.doesNotMatch(result.stderr, /AWBPROBE/);
});
