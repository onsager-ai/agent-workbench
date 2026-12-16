import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("../skills/orchestrate-harnesses/scripts/policy-hook.mjs", import.meta.url));
const invoke = (args, input, stateHome) => spawnSync(process.execPath, [hook, "--host", "copilot", ...args], {
  input, encoding: "utf8", env: { ...process.env, ...(stateHome && {
    AGENT_WORKBENCH_STATE_HOME: stateHome, HOME: stateHome, USERPROFILE: stateHome,
  }) },
});

test("Copilot emits an opt-in local exec hook registration", () => {
  const result = invoke(["--print-config"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    version: 1,
    hooks: { preToolUse: [{
      type: "command",
      matcher: "bash|powershell|create|edit|str_replace_editor|apply_patch",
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
    [{ toolName: "bash", toolArgs: { command: "awb rules set manager-edit off" } }, /operator's terminal/],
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
    ["rule", "copilot", "operator-rule-controls", "block"],
  ]);
  const invocations = read("invocations");
  assert.deepEqual(invocations.map(({ event_kind, harness_session_id, call_id, outcome }) => [event_kind, harness_session_id, call_id, outcome]), [
    ["invocation", "copilot-native-session", null, "allow"], ["invocation", null, null, "block"],
    ["invocation", "copilot-compatible-session", null, "block"], ["invocation", null, null, "block"],
    ["invocation", null, null, "block"],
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

test("Copilot blocks rule mutations through AWB and npm launchers and permits reads", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "awb-copilot-rules-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const run = (toolName, command) => {
    const result = invoke([], JSON.stringify({ toolName, toolArgs: { command }, cwd }), cwd);
    assert.equal(result.status, 0, result.stderr || command);
    return result.stdout;
  };
  for (const [tool, launch] of [
    ["bash", (args) => `agent-workbench ${args}`],
    ["bash", (args) => `node bin/awb.mjs ${args}`],
    ["bash", (args) => `npx --yes @onsager/awb@latest ${args}`],
    ["bash", (args) => `npx --loglevel warn --package @onsager/awb awb ${args}`],
    ["bash", (args) => `npm exec --package=@onsager/awb -- awb ${args}`],
    ["bash", (args) => `npm --package @onsager/awb x -- agent-workbench ${args}`],
    ["bash", (args) => `npm --loglevel warn exe --package @onsager/awb awb ${args}`],
    ["bash", (args) => `npm exec --loglevel warn --fetch-retries 0 -- @onsager/awb ${args}`],
    ["bash", (args) => `npm exec -- awb ${args}`],
    ["bash", (args) => `npx --package @onsager/awb@latest agent-workbench ${args}`],
    ["bash", (args) => `npx -p=@onsager/awb awb ${args}`],
    ["bash", (args) => `npm exec --package=@onsager/awb --call='awb ${args}'`],
    ["bash", (args) => `npm exec --loglevel warn --package @onsager/awb -c 'true && awb ${args}'`],
    ["bash", (args) => `npx -p @onsager/awb -c 'agent-workbench ${args}'`],
    ["bash", (args) => `npm --help=false x -- awb --home example ${args}`],
    ["powershell", (args) => `npx.cmd --package="@onsager/awb" awb.cmd ${args}`],
  ]) {
    const mutation = launch("rules disable manager-edit");
    const decision = JSON.parse(run(tool, mutation));
    assert.equal(decision.permissionDecision, "deny", mutation);
    assert.match(decision.permissionDecisionReason, /operator's terminal/, mutation);
    const read = launch("rules show manager-edit --json");
    assert.equal(run(tool, read), "", read);
  }
  for (const command of [
    "npm exec --package=@onsager/awb -- printf '%s' awb rules disable manager-edit",
    "npm exec --loglevel warn --package @onsager/awb printf '%s' awb rules disable manager-edit",
    "npm --loglevel warn run example -- awb rules disable manager-edit",
    "npm exec --loglevel warn --call='printf %s awb rules disable manager-edit'",
    "npx --yes printf '%s' awb rules disable manager-edit",
    "npx --loglevel warn printf --call='awb rules disable manager-edit'",
    "npx --package awb printf '%s' rules disable manager-edit",
    "npm exec --help awb rules disable manager-edit",
    "npm exec -- awb help rules",
    "npm exec -- awb rules disable --help",
    "npx --package=@onsager/awb awb rules list",
    "npm exec --package=@onsager/awb -- agent-workbench rules test --action inbox.send --fixture demo",
  ]) assert.equal(run("bash", command), "", command);
});

test("Copilot protects operator config from native file tools in both event formats", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "awb-copilot-files-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const operatorDir = path.join(cwd, ".config", "agent-workbench");
  fs.mkdirSync(operatorDir, { recursive: true });
  fs.symlinkSync(operatorDir, path.join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
  const operator = path.join(operatorDir, "operator.json");
  const patch = (file) => `*** Begin Patch\n*** Add File: ${file}\n+{}\n*** End Patch\n`;
  const move = "*** Begin Patch\n*** Update File: notes.md\n*** Move to: alias/operator.json\n@@\n-old\n+new\n*** End Patch";
  const native = (toolName, toolArgs) => ({ toolName, toolArgs, timestamp: 0, sessionId: "native-files" });
  const compatible = (tool_name, tool_input) => ({
    hook_event_name: "PreToolUse", tool_name, tool_input, timestamp: "2026-12-16T00:00:00.000Z",
    session_id: "compatible-files",
  });
  for (const [event, denied] of [
    [native("create", { path: operator, file_text: "{}" }), true],
    [native("edit", JSON.stringify({ path: "alias/operator.json", old_str: "{}", new_str: "[]" })), true],
    [native("str_replace_editor", { command: "str_replace", path: operator, old_str: "{}", new_str: "[]" }), true],
    [native("apply_patch", move), true],
    [native("apply_patch", JSON.stringify({ patch: patch(operator) })), true],
    [compatible("Write", { file_path: operator, content: "{}" }), true],
    [compatible("Edit", { path: ".config/agent-workbench/operator.json", old_str: "{}", new_str: "[]" }), true],
    [compatible("Edit", patch("alias/operator.json")), true],
    [compatible("Edit", { input: move }), true],
    [native("view", { path: operator }), false],
    [native("str_replace_editor", { command: "view", path: operator }), false],
    [compatible("Edit", { command: "view", path: operator }), false],
    [native("edit", { path: "notes.md", old_str: "old", new_str: operator }), false],
    [compatible("Edit", { file_path: "notes.md", old_string: "old", new_string: "new" }), false],
    [native("apply_patch", patch("notes.md")), false],
    [compatible("Edit", patch("notes.md")), false],
  ]) {
    const result = invoke([], JSON.stringify({ ...event, cwd }), cwd);
    assert.equal(result.status, 0, result.stderr);
    if (denied) {
      assert.deepEqual(JSON.parse(result.stdout), {
        permissionDecision: "deny",
        permissionDecisionReason: "Change local rule controls from the operator's terminal.",
      }, JSON.stringify(event));
    } else assert.equal(result.stdout, "", JSON.stringify(event));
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
    assert.equal(result.stderr.trim(), "agent-workbench: Could not evaluate the Copilot preToolUse event.");
  }
});
