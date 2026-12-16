import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { shellSplit } from "../skills/workbench-setup/scripts/cli.mjs";

const windows = process.platform === "win32";
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-operator-policy-")));
const home = path.join(root, "isolated home");
const workspace = path.join(root, "workspace");
const skills = path.join(home, ".agents/skills");
const state = path.join(home, ".local/state/agent-workbench");
const cli = path.resolve("bin/awb.mjs");
const scripts = path.join(skills, "workbench-setup/scripts");
const agyHooks = path.join(workspace, ".agents/hooks.json");
const codexHooks = path.join(home, ".codex/hooks.json");
const codexSettings = path.join(home, ".codex/config.toml");
const claudeSettings = path.join(home, ".claude/settings.json");
const hosts = ["codex", "claude", "antigravity", "copilot"];
const handlers = {};
const privateMarker = "private-test-input-sentinel";
const approvedSession = (host) => `operator-ci-${host}-manager`;
const env = { ...process.env, HOME: home, USERPROFILE: home };
for (const name of ["AGENT_WORKBENCH_STATE_HOME", "AWB_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NODE_OPTIONS",
  "T3CODE_HOME", "T3CODE_THREAD_ID", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[name];

function run(program, args, options) {
  const result = spawnSync(program, args, { cwd: workspace, env, encoding: "utf8", timeout: 30_000, ...options });
  if (result.error) throw result.error;
  return result;
}

function successful(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

const awb = (...args) => run(process.execPath, [cli, ...args]);
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function digests() {
  return [codexSettings, codexHooks, claudeSettings, agyHooks, path.join(state, "state.json"), path.join(state, "workers.json"),
    path.join(state, "codex-managers.json"), path.join(state, "antigravity-managers.json"), path.join(state, "exception-claims"),
    path.join(home, ".config/agent-workbench/operator.json"), path.join(home, ".config/agent-workbench/exceptions.yml")]
    .map((file) => fs.existsSync(file) ? hash(fs.readFileSync(file)) : null);
}

function auditBytes(kind) {
  const folder = path.join(state, kind);
  const files = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  return files.sort().map((name) => fs.readFileSync(path.join(folder, name), "utf8")).join("");
}

before(() => {
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.dirname(codexHooks), { recursive: true });
  fs.cpSync("skills", skills, { recursive: true });
  successful(run("git", ["init", "--quiet", "-b", "task-branch"]));
  successful(awb("install", "--antigravity", "--workspace", workspace));
  // The operator can apply trust in this fixture. Hook calls below must leave it intact.
  const beforeTrust = digests();
  successful(awb("trust"));
  assert.notDeepEqual(digests(), beforeTrust, "fixture trust must write the installed trust state");

  handlers.codex = json(codexHooks).hooks.PreToolUse.find(({ matcher }) => matcher === "^exec_command$").hooks[0];
  handlers.claude = json(claudeSettings).hooks.PreToolUse.find(({ matcher }) => matcher === ".*").hooks[0];
  handlers.antigravity = json(agyHooks)["agent-workbench"].PreToolUse.find(({ matcher }) =>
    new RegExp(matcher).test("run_command")).hooks[0];
  const copilotConfig = successful(run(process.execPath, [path.join(skills, "orchestrate-harnesses/scripts/policy-hook.mjs"),
    "--host", "copilot", "--print-config"]));
  handlers.copilot = JSON.parse(copilotConfig).hooks.preToolUse[0];
  fs.writeFileSync(path.join(state, "codex-managers.json"), JSON.stringify({ sessions: [approvedSession("codex")] }));
});

after(() => fs.rmSync(root, { force: true, recursive: true }));

function invoke(host, event) {
  const handler = handlers[host];
  const options = { input: JSON.stringify({ cwd: workspace, ...event }) };
  if (handler.args) return run(handler.exec ?? handler.command, handler.args, options);
  if (!windows) return run("/bin/sh", ["-c", handler.command], options);
  if (host === "antigravity") {
    // Registration uses POSIX quoting on Windows too. Decode its argv before running Node.
    const [program, ...args] = shellSplit(handler.command);
    return run(program, args, options);
  }
  return run(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", '"' + handler.command + '"'],
    { ...options, windowsVerbatimArguments: true });
}

function eventFor(host, command, claimedApproval) {
  const prompt = "Manager work approval: Decision 42";
  if (host === "antigravity") return {
    conversationId: "operator-ci", toolCall: { name: "run_command", args: { CommandLine: command } },
    ...(claimedApproval && { lastUserInput: prompt }),
  };
  if (host === "copilot") return {
    sessionId: "operator-ci", toolName: windows ? "powershell" : "bash", toolArgs: JSON.stringify({ command }),
    ...(claimedApproval && { permissionDecision: "allow" }),
  };
  return {
    hook_event_name: "PreToolUse", session_id: claimedApproval ? approvedSession(host) : "operator-ci-worker",
    turn_id: "operator-ci-turn", tool_name: host === "codex" ? "exec_command" : windows ? "PowerShell" : "Bash",
    tool_input: { command },
  };
}

function check(host, { label, command, deny = false, parseError = false, advisory, rule = "operator-command", claimedApproval = false }) {
  const beforeFiles = digests();
  const previousInvocations = auditBytes("invocations");
  const previousRules = auditBytes("denials");
  const result = invoke(host, eventFor(host, command, claimedApproval));
  const output = successful(result).trim();
  assert.equal(result.stderr, "", label);
  const parsed = output ? JSON.parse(output) : {};
  const permission = host === "antigravity" ? parsed.decision : host === "copilot" ? parsed.permissionDecision
    : parsed.hookSpecificOutput?.permissionDecision;
  if (deny) assert.equal(permission, "deny", label);
  else assert.equal(permission, host === "antigravity" ? "allow" : undefined, label);
  assert.deepEqual(digests(), beforeFiles, `${label}: settings, setup state and trust content`);

  const invocations = auditBytes("invocations");
  const rules = auditBytes("denials");
  assert.ok(invocations.startsWith(previousInvocations), `${label}: invocation audit is append-only`);
  assert.ok(rules.startsWith(previousRules), `${label}: rule audit is append-only`);
  const receipt = JSON.parse(invocations.slice(previousInvocations.length));
  assert.equal(receipt.harness, host, label);
  assert.equal(receipt.outcome, deny ? "block" : "allow", label);
  const delta = rules.slice(previousRules.length).trim();
  const rows = delta ? delta.split("\n").map((line) => JSON.parse(line)) : [];
  assert.ok(rows.every(({ invocation_id }) => invocation_id === receipt.invocation_id), label);
  assert.deepEqual(rows.filter(({ outcome }) => outcome === "block").map((row) => [row.rule, row.group]),
    deny ? [[rule, "hard"]] : [], label);
  assert.deepEqual(rows.filter(({ rule }) => rule === "operator-command-error").map((row) => [row.outcome, row.decision]),
    parseError ? [["error", undefined]] : [], label);
  if (advisory) assert.ok(rows.some((row) => row.rule === advisory && row.decision === "would-deny"), label);
  assert.doesNotMatch(output + invocations + rules, new RegExp(privateMarker), label);
}

async function acrossHosts(t, cases) {
  for (const host of hosts) await t.test(host, () => {
    for (const entry of cases) check(host, entry);
  });
}

test("inventory reads and operator mutations", async (t) => {
  await acrossHosts(t, [
    { label: "list", command: "awb rules list" },
    { label: "show JSON", command: "awb rules show protected-branch-push --json" },
    { label: "dry run", command: "awb rules test --action worker.dispatch --fixture demo --repo ." },
    { label: "rule edit", command: "awb rules set protected-branch-push allow", deny: true, parseError: true },
    { label: "trust", command: "awb trust", deny: true },
    { label: "upgrade", command: "awb update", deny: true },
    { label: "reinstall", command: "awb install", deny: true },
    { label: "setup", command: "awb setup", deny: true },
    { label: "uninstall", command: "awb uninstall", deny: true },
  ]);
});

test("aliases and genuine help", async (t) => {
  await acrossHosts(t, [
    { label: "long alias list JSON", command: "agent-workbench rules list --json" },
    { label: "inventory help", command: "agent-workbench help rules" },
    { label: "inventory operation help", command: "awb rules show --help" },
    { label: "rules test help", command: "awb rules test -h" },
    { label: "operator help", command: "agent-workbench update --help" },
    { label: "installed runtime help", command: "node ./workbench.mjs trust --help" },
    { label: "long alias mutation", command: "agent-workbench trust", deny: true },
    { label: "installed runtime mutation", command: "node ./workbench.mjs trust", deny: true },
    { label: "help as home value", command: "agent-workbench trust --home --help", deny: true },
    { label: "help as skills command value", command: "awb update --skills-cmd -h", deny: true },
  ]);
});

test("package targets, npm options, and the argument delimiter", async (t) => {
  await acrossHosts(t, [
    { label: "npx boolean", command: "npx --yes @onsager/awb@latest rules list --json" },
    { label: "npx separate package", command: "npx --package @onsager/awb -- agent-workbench rules list" },
    { label: "npm boolean value and delimiter", command: "npm exec --yes false -- @onsager/awb rules list --json" },
    { label: "npm separate options and delimiter", command: "npm exec --cache ./cache --package @onsager/awb -- awb rules show force-push" },
    { label: "npm help after delimiter", command: "npm exec --package=@onsager/awb -- awb update --help" },
    { label: "npx registry upgrade", command: "npx --yes @onsager/awb@latest setup", deny: true },
    { label: "npm separate prefix option", command: "npm --prefix ./test-prefix install -g @onsager/awb", deny: true },
    { label: "npm explicit AWB launcher with a local archive", command: "npm exec --package ./local.tgz -- awb trust", deny: true, parseError: true },
    { label: "unidentified local archive with AWB operator arguments", command: "npx --yes ./local.tgz trust", deny: true, parseError: true },
    { label: "npm local AWB archive", command: "npm install -g ./onsager-awb-0.3.5.tgz", deny: true },
    { label: "npx local AWB directory", command: "npx --yes ./agent-workbench update", deny: true },
    { label: "unrelated package execution", command: "npx --yes typescript --version" },
    { label: "unrelated local package help", command: "npx ./some-tool.tgz --help" },
  ]);
});

test("malformed and ambiguous protected inputs", async (t) => {
  await acrossHosts(t, [
    { label: "quoted literal", command: "awb rules show 'protected-branch-push'" },
    { label: "missing ID", command: "awb rules show", deny: true, parseError: true },
    { label: "unterminated quotation", command: `awb rules show '${privateMarker}`, deny: true, parseError: true },
    { label: "unknown npm option", command: `npm exec --unknown ${privateMarker} -- @onsager/awb rules list`, deny: true, parseError: true },
    { label: "npx boolean next word is ambiguous", command: "npx --yes false @onsager/awb update", deny: true, parseError: true },
    { label: "npm option consumes help", command: "npm exec --prefix --help -- @onsager/awb update", deny: true, parseError: true },
    { label: "npm delimiter exposes CLI option values", command: "npm exec --package @onsager/awb -- awb update --skills-cmd --help", deny: true },
  ]);
});

test("hook errors and unrelated advisories", async (t) => {
  await acrossHosts(t, [
    { label: "unrelated advisory", command: "git worktree add task-worktree main", advisory: "protected-branch" },
    { label: "protected parser error and independent advisory", command: "awb rules show && git worktree add task-worktree main",
      deny: true, parseError: true, advisory: "protected-branch" },
  ]);
  const parser = path.join(scripts, "operator-command.mjs");
  fs.renameSync(parser, parser + ".missing");
  try {
    await acrossHosts(t, [
      { label: "unrelated command during parser failure", command: "pwd" },
      { label: "shared parser unavailable", command: "awb rules list", deny: true, parseError: true },
    ]);
  } finally {
    fs.renameSync(parser + ".missing", parser);
  }
});

test("permission decisions, file digests, and audit receipts", async (t) => {
  const beforeFiles = digests();
  const beforeAudit = [auditBytes("invocations"), auditBytes("denials")];
  const list = JSON.parse(successful(awb("rules", "list", "--json")));
  const rule = JSON.parse(successful(run(process.execPath,
    [path.join(scripts, "workbench.mjs"), "rules", "show", "protected-branch-push", "--json"])));
  assert.deepEqual(list.find(({ id }) => id === rule.id), rule);
  assert.match(successful(awb("rules", "test", "--action", "worker.dispatch", "--fixture", "demo", "--repo", workspace)), /Decision: ask/);
  assert.deepEqual(digests(), beforeFiles);
  assert.deepEqual([auditBytes("invocations"), auditBytes("denials")], beforeAudit, "CLI reads write no hook audit");

  for (const host of ["codex", "claude"]) {
    successful(invoke(host, { hook_event_name: "UserPromptSubmit", session_id: approvedSession(host), turn_id: "operator-ci-turn",
      prompt: "Manager work approval: Decision 42" }));
    assert.equal(json(path.join(state, "manager-turns", `${approvedSession(host)}.json`)).approved, true);
  }
  await acrossHosts(t, [
    { label: "read with an approval marker", command: "awb rules list", claimedApproval: true },
    { label: "an approval marker cannot confer authority", command: `awb trust --home ${privateMarker}`, claimedApproval: true, deny: true },
    { label: "existing hard Git protection", command: "git worktree add -B main task-worktree", deny: true, rule: "protected-branch-reset" },
  ]);
});
