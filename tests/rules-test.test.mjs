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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "awb-rules-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  if (config !== undefined) fs.writeFileSync(path.join(directory, ".awb.yml"), config);
  return directory;
}

function run(repo, action = "worker.dispatch") {
  return spawnSync(process.execPath, [cli, "rules", "test", "--action", action, "--fixture", "demo", "--repo", repo], { encoding: "utf8" });
}

test("the CLI reports a tightened decision and both origins", (t) => {
  const repo = repository(t, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: deny\n");
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Decision: deny/);
  assert.match(result.stdout, /Rationale: repository policy tightens ask to deny/);
  assert.match(result.stdout, new RegExp(`Origin: ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.awb\\.yml:4:13`));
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
  assert.match(invalid.stderr, /unknown rule id not-in-demo/);

  const loosening = run(repository(t, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: allow\n"));
  assert.equal(loosening.status, 2);
  assert.match(loosening.stderr, /loosens user decision ask/);
});
