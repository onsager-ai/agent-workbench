import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/replay-policy-hook.mjs", import.meta.url));
const child = fileURLToPath(new URL("../scripts/replay-policy-hook-child.mjs", import.meta.url));
const skills = fileURLToPath(new URL("../skills/", import.meta.url));
const windows = process.platform === "win32";
const fixture = (command) => ({
  context: { host: "claude", role: "worker" },
  event: {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    cwd: "/recorded/workspace",
    session_id: "test-session",
    agent_id: "test-worker",
  },
});

function replay(input, exit = 0, env = process.env) {
  const result = spawnSync(process.execPath, [cli], { input, env, encoding: "utf8" });
  assert.equal(result.stderr, "");
  assert.equal(result.status, exit);
  return JSON.parse(result.stdout);
}

test("offline replay returns the real shell, Manager and T3 policy decisions", { skip: windows }, () => {
  assert.deepEqual(replay(JSON.stringify(fixture("pwd"))), { decision: "allow", ruleId: null });
  assert.deepEqual(replay(JSON.stringify(fixture("git switch main"))), { decision: "deny", ruleId: "protected-branch" });

  const manager = fixture("touch sample.txt");
  manager.context = { host: "codex", role: "manager", approved: false, workCount: 0 };
  manager.event.tool_name = "exec_command";
  delete manager.event.agent_id;
  manager.event.turn_id = "test-turn";
  assert.deepEqual(replay(JSON.stringify(manager)), { decision: "deny", ruleId: "codex-shell-approval" });
  manager.context.approved = true;
  assert.deepEqual(replay(JSON.stringify(manager)), { decision: "allow", ruleId: null });

  const observation = fixture("pwd");
  observation.event.tool_name = "mcp__t3_code__t3_thread_list";
  observation.event.tool_input = { limit: 26, settled: false };
  assert.deepEqual(replay(JSON.stringify(observation)), { decision: "deny", ruleId: "thread-observation" });
});

test("offline replay keeps fixture paths and inherited harness state outside the hook", { skip: windows }, (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "awb-replay-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const marker = path.join(outside, "tool-ran");
  const hostFile = path.join(outside, "existing-file");
  fs.writeFileSync(hostFile, "ambient");
  const env = { ...process.env, HOME: outside, AGENT_WORKBENCH_STATE_HOME: outside, T3CODE_HOME: outside };

  assert.deepEqual(replay(JSON.stringify(fixture(`touch "${marker}"`)), 0, env), { decision: "allow", ruleId: null });
  const upload = fixture(`awb share put "${hostFile}"`);
  upload.context = { host: "claude", role: "manager", approved: true, workCount: 0 };
  delete upload.event.agent_id;
  upload.event.turn_id = "test-turn";
  upload.event.cwd = outside;
  assert.deepEqual(replay(JSON.stringify(upload), 0, env), { decision: "deny", ruleId: "manager-share-path" });
  assert.deepEqual(fs.readdirSync(outside), ["existing-file"]);
});

test("offline replay distinguishes missing context, malformed input and unsupported calls", { skip: windows }, () => {
  assert.deepEqual(replay("{", 1), { error: "malformed" });
  assert.deepEqual(replay(JSON.stringify({ event: fixture("pwd").event }), 1), { error: "missing-context" });
  const missingCommand = fixture("pwd");
  delete missingCommand.event.tool_input.command;
  assert.deepEqual(replay(JSON.stringify(missingCommand), 1), { error: "malformed" });

  const otherCwd = fixture("pwd");
  otherCwd.event.tool_input.workdir = "/another/workspace";
  assert.deepEqual(replay(JSON.stringify(otherCwd), 1), { error: "unsupported" });
  const phase = fixture("pwd");
  phase.event.hook_event_name = "PostToolUse";
  assert.deepEqual(replay(JSON.stringify(phase), 1), { error: "unsupported" });
  const watch = fixture("pwd");
  watch.context = { host: "claude", role: "manager", approved: false, workCount: 0 };
  delete watch.event.agent_id;
  watch.event.turn_id = "test-turn";
  watch.event.tool_name = "watch_pull_request";
  watch.event.tool_input = { repository: "example/project", number: 1 };
  assert.deepEqual(replay(JSON.stringify(watch), 1), { error: "unsupported" });
});

test("offline child reports a swallowed hook error with a nonzero exit", { skip: windows }, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/awb-policy-replay-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const result = spawnSync(process.execPath, [
    "--permission", `--allow-fs-read=${root}`, `--allow-fs-read=${child}`, `--allow-fs-read=${skills}`, child,
  ], { cwd: workspace, env: { HOME: root }, input: "{", encoding: "utf8" });
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "");
  assert.equal(result.status, 2);
});
