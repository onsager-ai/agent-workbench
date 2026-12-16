import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("../skills/orchestrate-harnesses/scripts/policy-hook.mjs", import.meta.url));
const invoke = (args, input, stateHome) => spawnSync(process.execPath, [hook, "--host", "copilot", ...args], {
  input, encoding: "utf8", env: { ...process.env, ...(stateHome && { AGENT_WORKBENCH_STATE_HOME: stateHome }) },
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

test("Copilot records local Git advice and blocks protected history in both input formats", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "awb-copilot-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = spawnSync("git", ["init", "-b", "main", cwd], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const advisory = invoke([], JSON.stringify({ sessionId: "copilot-native-session", toolName: "bash",
    toolArgs: { command: "git switch main" }, cwd }), cwd);
  assert.equal(advisory.stdout, "");
  for (const [event, reason] of [
    [{ toolName: "powershell", toolArgs: JSON.stringify({ command: "git push origin HEAD:master" }) }, /task branch/],
    [{ hook_event_name: "PreToolUse", session_id: "copilot-compatible-session", tool_name: "Bash",
      tool_use_id: "unsupported-call-id", tool_input: { command: "git push --force origin feature" } }, /history rewrites/],
    [{ toolName: "bash", toolArgs: { command: "git reset --hard HEAD" } }, /discard work/],
  ]) {
    const result = invoke([], JSON.stringify({ ...event, cwd }), cwd);
    assert.equal(result.status, 0, result.stderr);
    const decision = JSON.parse(result.stdout);
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, reason);
  }
  const read = (stream) => {
    const log = path.join(cwd, "agent-workbench", stream);
    return fs.readdirSync(log).sort().flatMap((name) => fs.readFileSync(path.join(log, name), "utf8").trim().split("\n").map(JSON.parse));
  };
  const entries = read("denials");
  assert.deepEqual(entries.map(({ event_kind, host, rule, outcome }) => [event_kind, host, rule, outcome]), [
    ["rule", "copilot", "protected-branch", "override"], ["rule", "copilot", "protected-branch-push", "block"],
    ["rule", "copilot", "force-push", "block"], ["rule", "copilot", "protected-branch-reset", "block"],
  ]);
  const invocations = read("invocations");
  assert.deepEqual(invocations.map(({ event_kind, harness_session_id, call_id, outcome }) => [event_kind, harness_session_id, call_id, outcome]), [
    ["invocation", "copilot-native-session", null, "allow"], ["invocation", null, null, "block"],
    ["invocation", "copilot-compatible-session", null, "block"], ["invocation", null, null, "block"],
  ]);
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

test("the registered Copilot hook reserves trust and upgrade for the operator", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "awb-copilot-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const registration = invoke(["--print-config"]);
  assert.equal(registration.status, 0, registration.stderr);
  const { exec, args } = JSON.parse(registration.stdout).hooks.preToolUse[0];
  for (const [command, denied] of [
    ["awb trust", true], ["npx @onsager/awb upgrade --recover", true], ["agent-workbench.cmd trust -h", false],
  ]) {
    const result = spawnSync(exec, args, { encoding: "utf8", env: { ...process.env, AGENT_WORKBENCH_STATE_HOME: cwd },
      input: JSON.stringify({ toolName: "powershell", toolArgs: { command }, cwd }) });
    assert.equal(result.status, 0, result.stderr);
    if (denied) {
      const decision = JSON.parse(result.stdout);
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason, /separate operator terminal/);
    } else assert.equal(result.stdout, "", command);
  }
});

test("Copilot checks executable heredocs and trailing commands while leaving data to native permissions", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "awb-copilot-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = spawnSync("git", ["init", "-b", "feature", cwd], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const push = "git push origin HEAD:main";
  const data = (header) => `${header} <<'TEXT'\nIt's example data.\n${push}\nTEXT\n`;
  const cat = data("cat");
  const codex = data("codex exec -");
  for (const [command, denied] of [
    [cat, false], [codex, false], [`${cat}git status`, false], [codex + push, true], [cat + push, true],
    [`sh <<'SCRIPT'\n${push}\nSCRIPT`, true],
    ["for target in; do cd elsewhere; done; git status", false],
    ["for target in; do cd elsewhere; done; git push origin HEAD:topic", true],
  ]) {
    const result = invoke([], JSON.stringify({ toolName: "bash", toolArgs: { command }, cwd }), cwd);
    assert.equal(result.status, 0, result.stderr || command);
    if (denied) assert.match(JSON.parse(result.stdout).permissionDecisionReason, /task branch/, command);
    else assert.equal(result.stdout, "", command);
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
