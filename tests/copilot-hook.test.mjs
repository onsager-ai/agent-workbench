import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("../skills/orchestrate-harnesses/scripts/policy-hook.mjs", import.meta.url));
const invoke = (args, input) => spawnSync(process.execPath, [hook, "--host", "copilot", ...args], {
  input, encoding: "utf8",
});

test("Copilot emits an opt-in local exec hook registration", () => {
  const result = invoke(["--print-config"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    version: 1,
    hooks: { preToolUse: [{
      type: "command",
      matcher: "bash|powershell",
      exec: process.execPath,
      args: [hook, "--host", "copilot"],
    }] },
  });
});

test("Copilot returns a denial for protected-branch shell calls in both input formats", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "awb-copilot-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = spawnSync("git", ["init", "-b", "main", cwd], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  for (const event of [
    { toolName: "bash", toolArgs: { command: "git switch main" } },
    { toolName: "powershell", toolArgs: JSON.stringify({ command: "git push origin HEAD:master" }) },
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git commit -m change" } },
  ]) {
    const result = invoke([], JSON.stringify({ ...event, cwd }));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      permissionDecision: "deny",
      permissionDecisionReason: "The local main branch is protected. Use a task branch, origin/main, " +
        "or git switch -c <task> origin/main.",
    });
  }
});

test("Copilot defers unrelated calls to native permissions without granting access", () => {
  for (const event of [
    { toolName: "bash", toolArgs: { command: "git status" } },
    { toolName: "view", toolArgs: { path: "README.md" } },
  ]) {
    const result = invoke([], JSON.stringify({ ...event, cwd: process.cwd() }));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  }
});

test("Copilot reports invalid shell payloads as command-hook errors without echoing input", () => {
  for (const input of [
    "invalid-input",
    JSON.stringify({ toolName: "bash", toolArgs: "invalid-input", cwd: process.cwd() }),
    JSON.stringify({ toolName: "bash", toolArgs: { command: null }, cwd: process.cwd() }),
  ]) {
    const result = invoke([], input);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "agent-workbench: Could not evaluate the Copilot preToolUse shell event.");
  }
});
