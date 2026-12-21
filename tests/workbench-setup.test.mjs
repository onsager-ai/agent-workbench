import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { Setup, cliErrorMessage, codexHookHash, codexHookKey, effectiveWorkers, mergeWorkers, shellQuote, shellSplit, validateWorkerShape, workerBundle } from "../skills/workbench-setup/scripts/workbench.mjs";

import { readOperatorConfig } from "../skills/workbench-setup/scripts/cli.mjs";
import { readDecisionConfig, readLegacyDecisionConfig } from "../skills/workbench-setup/scripts/decide.mjs";
import { readConfig } from "../skills/workbench-setup/scripts/config-source.mjs";
import { parse as parseToml } from "../skills/workbench-setup/vendor/smol-toml/index.js";

import { launcherName, runLauncher, windows, writeNodeTool } from "./fixtures/executables.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = path.join(ROOT, "skills/workbench-setup");
const ORCHESTRATION = path.join(ROOT, "skills/orchestrate-harnesses");
const BEGIN = Buffer.from("<!-- BEGIN agent-workbench -->");
const END = Buffer.from("<!-- END agent-workbench -->");
const IMPORT = Buffer.from("@~/.agents/AGENTS.md");
const NL = Buffer.from("\n");
const temporaries = [];
const migrationToken = () => crypto.randomBytes(24).toString("hex");
const decisionSettings = { endpoint: "https://api.example.invalid/v1/decision", model: "example-model" };

after(() => temporaries.forEach((directory) => {
  fs.chmodSync(directory, 0o700);
  fs.rmSync(directory, { recursive: true, force: true });
}));

const cat = (...parts) => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : part)));
// Byte-safe replace (all occurrences, or the first only).
const sub = (data, from, to, once = false) => {
  const text = data.toString("latin1");
  const search = Buffer.from(from).toString("latin1");
  const replacement = Buffer.from(to).toString("latin1");
  return Buffer.from(once ? text.replace(search, () => replacement) : text.replaceAll(search, replacement), "latin1");
};
const count = (data, needle) => data.toString("latin1").split(Buffer.from(needle).toString("latin1")).length - 1;

class Fixture {
  constructor() {
    this.temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workbench-setup-")));
    temporaries.push(this.temporary);
    this.configureHome(path.join(this.temporary, windows ? "selected home's %" : "selected"));
    this.nodeExecutable = process.execPath;
  }

  configureHome(home) {
    this.home = home;
    this.skill = path.join(home, ".agents/skills/workbench-setup");
    fs.cpSync(SKILL, this.skill, { recursive: true });
    this.script = path.join(this.skill, "scripts/workbench.mjs");
    this.shared = path.join(home, ".agents/AGENTS.md");
    this.codex = path.join(home, ".codex/AGENTS.md");
    this.claude = path.join(home, ".claude/CLAUDE.md");
    this.launcher = path.join(home, ".local/bin", launcherName("agent-workbench"));
    this.state = path.join(home, ".local/state/agent-workbench");
  }

  write(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }

  linkEntry(target, file) {
    if (windows) {
      // A directory junction tests link handling without file-symlink privileges.
      const directory = target + ".dir";
      fs.mkdirSync(directory);
      fs.symlinkSync(directory, file, "junction");
    } else fs.symlinkSync(target, file);
  }

  run(command, args = [], ok = true, env = {}) {
    assert.notEqual(this.home, os.homedir());
    const result = spawnSync(this.nodeExecutable, [this.script, "--home", this.home, command, ...args,
      ...(command === "status" && !args.includes("--json") ? ["--json"] : [])],
      { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: "", ...env } });
    assert.equal(result.status === 0, ok, result.stdout + result.stderr);
    return result;
  }

  // Only the selected disposable home is traversed; symlinks are never followed.
  snapshot({ identity = true } = {}) {
    const entries = {};
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        const relative = path.relative(this.home, file);
        if (entry.isSymbolicLink()) entries[relative] = ["link", fs.readlinkSync(file)];
        else if (entry.isDirectory()) walk(file);
        else if (entry.isFile()) {
          const info = fs.statSync(file, { bigint: true });
          entries[relative] = ["file", fs.readFileSync(file).toString("hex"), ...(identity ? [info.ino, info.mtimeNs] : [info.mode])];
        }
      }
    };
    walk(this.home);
    return entries;
  }

  private() {
    const data = fs.readFileSync(this.shared);
    return cat(data.subarray(0, data.indexOf(BEGIN)), data.subarray(data.indexOf(END) + END.length + 1));
  }

  nativeLock() {
    const lock = { version: 3, skills: {
      "workbench-setup": { source: "onsager-ai/agent-workbench", sourceType: "github", skillPath: "skills/workbench-setup/SKILL.md" },
      "host-ops": { source: "onsager-ai/agent-workbench", sourceType: "github", skillPath: "skills/host-ops/SKILL.md" },
      unrelated: { source: "another/project", sourceType: "github", skillPath: "skills/unrelated/SKILL.md" },
    } };
    this.write(path.join(this.home, ".agents/.skill-lock.json"), JSON.stringify(lock));
    this.write(path.join(this.home, ".agents/skills/host-ops/SKILL.md"), read(path.join(ROOT, "skills/host-ops/SKILL.md")));
  }

  personalCommit(commit = "0123456789abcdef0123456789abcdef01234567", sourceType = "github") {
    const lockPath = path.join(this.home, ".agents/.skill-lock.json");
    const lock = exists(lockPath) ? this.json(lockPath) : { version: 3, skills: {} };
    const personal = readConfig(this.userConfig, { optional: true })?.data.personal_skill
      ?? (exists(this.operatorConfig) ? this.json(this.operatorConfig).personalSkill : undefined)
      ?? "example-workbench";
    lock.skills[personal] = { source: "example/personal-skills", sourceType, commit, skillPath: `${personal}/SKILL.md` };
    this.write(lockPath, JSON.stringify(lock));
  }

  fakeCommand(body = "", { omit = [], file = path.join(this.home, "fake-skills.mjs") } = {}) {
    this.write(file, `import { cpSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
const liveHome = ${JSON.stringify(this.home)};
const staged = (file) => join(homedir(), relative(liveHome, file));
if (liveHome === homedir()) throw new Error("expected isolated home");
for (const name of process.argv.slice(3, -2)) {
  if (${JSON.stringify(omit)}.includes(name)) continue;
  const directory = staged(join(liveHome, ".agents", "skills", name));
  cpSync(join(liveHome, ".agents", "skills", name), directory, { recursive: true, force: false, errorOnExist: true });
  const manifest = join(directory, "SKILL.md");
  if (!existsSync(manifest)) writeFileSync(manifest, "---\\nname: " + name + "\\ndescription: fixture\\n---\\n");
}
${body}`);
    return [process.execPath, file].map(shellQuote).join(" ");
  }

  json(file) {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  }

  stateJson() {
    return this.json(path.join(this.state, "state.json"));
  }

  installOrchestration(override) {
    fs.cpSync(ORCHESTRATION, path.join(this.home, ".agents/skills/orchestrate-harnesses"), { recursive: true });
    fs.mkdirSync(path.join(this.home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(this.home, ".codex"), { recursive: true });
    if (override !== undefined) this.write(this.overridePath, JSON.stringify(override));
  }

  get userConfig() {
    return path.join(this.home, ".awb/config.yml");
  }

  get decisionKey() {
    return path.join(this.home, ".awb/decide.key");
  }

  get legacyDecide() {
    return path.join(this.home, ".config/agent-workbench/decide.json");
  }

  writeLegacyDecision(settings) {
    fs.mkdirSync(path.dirname(this.legacyDecide), { recursive: true });
    fs.writeFileSync(this.legacyDecide, JSON.stringify(settings, null, 2).replaceAll("\n", "\r\n") + "\r\n", { mode: 0o600 });
  }

  get overridePath() {
    return path.join(this.home, ".config/agent-workbench/workers.yml");
  }

  agent(name) {
    return path.join(this.home, ".claude/agents", name + ".md");
  }

  get hook() {
    return path.join(this.home, ".agents/skills/orchestrate-harnesses/scripts/policy-hook");
  }

  get claudeHandler() {
    const args = [windows ? this.hook + ".mjs" : this.hook, "--workers", path.join(this.state, "workers.json")];
    return windows ? { type: "command", command: process.execPath, args } :
      { type: "command", command: args.map(shellQuote).join(" ") };
  }

  get codexHookCommand() {
    const args = [windows ? this.hook + ".mjs" : this.hook, "--host", "codex", "--workers", path.join(this.state, "workers.json")];
    if (!windows) return args.map(shellQuote).join(" ");
    const invocation = "& " + [process.execPath, ...args].map((arg) => "'" + arg.replaceAll("'", "''") + "'").join(" ") +
      "; if ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1";
    const powershell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    return powershell + " -NoLogo -NoProfile -NonInteractive -EncodedCommand " + Buffer.from(invocation, "utf16le").toString("base64");
  }

  get codexHooksPath() {
    return path.join(this.home, ".codex/hooks.json");
  }

  get operatorConfig() {
    return path.join(this.home, ".config/agent-workbench/operator.json");
  }

  personalFile(name = "AGENTS.md") {
    if (!fs.existsSync(this.operatorConfig)) {
      this.write(this.operatorConfig, JSON.stringify({ personalSkill: "example-workbench" }));
    }
    return path.join(this.home, ".agents/skills/example-workbench", name);
  }
}

const exists = (file) => fs.existsSync(file) || fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const isLink = (file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
const mode = (file) => fs.statSync(file).mode & 0o777;
const read = (file) => fs.readFileSync(file);
const hex = (data) => crypto.createHash("sha256").update(data).digest("hex");

describe("workbench setup", () => {
  test("Manager turn cap mode accepts only block or advisory in installed worker profiles", () => {
    for (const mode of ["block", "advisory"]) {
      assert.doesNotThrow(() => validateWorkerShape({ policy: { manager_turn_cap_mode: mode } }, { profile: true }));
    }
    assert.throws(() => validateWorkerShape({ policy: { manager_turn_cap_mode: "warn" } }, { profile: true }),
      /policy\.manager_turn_cap_mode must be block or advisory/);
  });

  test("update gives targeted guidance for the mixed-version stop_classifier error only", () => {
    const error = new Error("unknown keys in policy: stop_classifier; remove or correct those keys in workers.yml, then rerun the command");
    const message = cliErrorMessage(error, "update");
    assert.ok(message.startsWith(error.message));
    assert.match(message, /mixed versions; run awb install/);
    assert.match(message, /settings do not need to be deleted/);
    assert.equal(cliErrorMessage(error, "workers"), error.message);
    assert.equal(cliErrorMessage(new Error("invalid YAML in workers.yml"), "update"), "invalid YAML in workers.yml");
    assert.equal(cliErrorMessage(new Error("unknown keys in policy: stop_classifier, context"), "update"), "unknown keys in policy: stop_classifier, context");
  });

  test("instruction-only Antigravity opt-in and updates do not register workspace hooks", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace with spaces");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    f.run("install", ["--antigravity"]);
    f.run("install");
    assert.ok(!exists(path.join(workspace, ".agents/hooks.json")));
    f.nativeLock();
    f.run("update", ["--skills-cmd", f.fakeCommand()]);
    assert.ok(!exists(path.join(workspace, ".agents/hooks.json")));
  });

  test("thread observation limits only merge toward stricter valid values", () => {
    const base = { policy: { thread_limits: { list_limit: 25, read_limit: 20, run_limit: 3 } } };
    assert.deepEqual(mergeWorkers(base, { policy: { thread_limits: { list_limit: 8, read_limit: 12, run_limit: 1 } } }).policy.thread_limits,
      { list_limit: 8, read_limit: 12, run_limit: 1 });
    assert.deepEqual(mergeWorkers(base, { policy: { thread_limits: { list_limit: 40, read_limit: 0, run_limit: "bad" } } }).policy.thread_limits,
      base.policy.thread_limits);
    const strict = { policy: { thread_limits: { list_limit: 6, read_limit: 9, run_limit: 2 } } };
    assert.deepEqual(mergeWorkers(strict, { policy: { thread_limits: { list_limit: 25, read_limit: "bad", run_limit: 8 } } }).policy.thread_limits,
      strict.policy.thread_limits);
  });

  const legacyAntigravityMatcher = "^(run_command|mcp_t3-code_(delegate_task|t3_thread_send)|invoke_subagent|define_subagent|swarm|run_workflow)$";
  const managerAntigravityMatcher = "^(run_command|write_to_file|replace_file_content|multi_replace_file_content|generate_image|" +
    "view_file|list_dir|find_by_name|grep_search|read_url_content|" +
    "mcp_t3-code_(delegate_task|t3_thread_(list|read|send|launch|configure)|create_threads|schedule_task|watch_pull_request|(t3_)?preview_.+)|" +
    "invoke_subagent|define_subagent|swarm|run_workflow)$";
  const addedAntigravityTools = ["write_file", "edit_file", "create_file", "delete_file", "file_delete", "client_edit_file",
    "schedule", "manage_task", "manage_subagents"];
  const previousAntigravityMatcher = `^(${addedAntigravityTools.join("|")}|${managerAntigravityMatcher.slice(2)}`;
  const environmentLinkAntigravityMatcher = `${previousAntigravityMatcher.slice(0, -2)}|(?:mcp_t3-code_)?t3_environment_(?:un)?link)$`;
  const sendAntigravityMatcher = `${environmentLinkAntigravityMatcher.slice(0, -2)}|t3_thread_send)$`;
  const askAntigravityMatcher = `${sendAntigravityMatcher.slice(0, -2)}|ask_question)$`;
  const deferredAntigravityMatcher = `${askAntigravityMatcher.slice(0, -2)}|mcp_t3-code_tool_call|call_mcp_tool)$`;
  const secretAntigravityMatcher = `${askAntigravityMatcher.slice(0, -2)}|(?:mcp_t3-code_)?request_secret|mcp_t3-code_tool_call|call_mcp_tool)$`;
  const runScheduleAntigravityMatcher = `${secretAntigravityMatcher.slice(0, -2)}|mcp_t3-code_run_scheduled_task_now)$`;
  const antigravityMatcher = `${secretAntigravityMatcher.slice(0, -2)}|mcp_t3-code_(?:run_scheduled_task_now|delete_scheduled_task))$`;
  const antigravityGroup = (f) => ({ enabled: true, PreToolUse: [{ matcher: antigravityMatcher, hooks: [{ type: "command",
    command: [path.resolve(process.execPath), path.resolve(f.hook), "--host", "antigravity", "--workers", path.join(f.state, "workers.json")].map(shellQuote).join(" "),
  }] }] });

  test("explicit Antigravity workspace hook records ownership and removes only its unchanged group", () => {
    const f = new Fixture();
    f.configureHome(path.join(f.temporary, "selected home 'quotes'"));
    const workspace = path.join(f.temporary, "workspace with spaces and 'quotes'");
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    f.write(hooksFile, JSON.stringify({ foreign: { enabled: true, PreToolUse: [{ matcher: "other", hooks: [{ type: "command", command: "foreign" }] }] } }));
    f.run("install", ["--antigravity", "--workspace", workspace]);
    const expectedGroup = antigravityGroup(f);
    const matcher = new RegExp(f.json(hooksFile)["agent-workbench"].PreToolUse[0].matcher);
    for (const tool of ["run_command", "mcp_t3-code_delegate_task", "mcp_t3-code_t3_thread_send", "mcp_t3-code_t3_thread_list", "mcp_t3-code_t3_thread_read", "t3_thread_send", "ask_question",
      "mcp_t3-code_tool_call", "call_mcp_tool", "request_secret", "mcp_t3-code_request_secret",
      "write_to_file", "replace_file_content", "multi_replace_file_content", "generate_image", "view_file", "list_dir", "find_by_name", "grep_search",
      "read_url_content", "mcp_t3-code_t3_thread_launch", "mcp_t3-code_t3_thread_configure", "mcp_t3-code_create_threads",
      "mcp_t3-code_schedule_task", "mcp_t3-code_run_scheduled_task_now", "mcp_t3-code_delete_scheduled_task", "mcp_t3-code_watch_pull_request",
      "mcp_t3-code_preview_open", "mcp_t3-code_t3_preview_close",
      "invoke_subagent", "define_subagent", "swarm", "run_workflow", ...addedAntigravityTools,
      "mcp_t3-code_t3_environment_link", "mcp_t3-code_t3_environment_unlink", "t3_environment_link", "t3_environment_unlink"]) assert.match(tool, matcher);
    for (const tool of ["other_run_command", "mcp_t3-code_delegate_task_extra", "mcp_t3-code_pull_request_read",
      "mcp_other_preview_open", "read_file", "list_directory", "search_directory", "find_file",
      "mcp_t3-code_t3_environment_links", "t3_environment_links", "mcp_other_tool_call"]) assert.doesNotMatch(tool, matcher);
    assert.deepEqual(f.json(hooksFile), {
      foreign: { enabled: true, PreToolUse: [{ matcher: "other", hooks: [{ type: "command", command: "foreign" }] }] },
      "agent-workbench": expectedGroup,
    });
    assert.ok(!exists(path.join(f.state, "antigravity-managers.json")));
    const ownershipDir = path.join(f.state, "antigravity-workspaces");
    const records = fs.readdirSync(ownershipDir);
    assert.equal(records.length, 1);
    const ownershipFile = path.join(ownershipDir, records[0]);
    const ownership = f.json(ownershipFile);
    assert.deepEqual(ownership, { schema: 1, workspace, group: expectedGroup });
    if (!windows) assert.equal(mode(ownershipFile), 0o600);
    f.run("install", ["--antigravity", "--workspace", workspace]);
    assert.deepEqual(f.json(hooksFile)["agent-workbench"], expectedGroup);
    fs.unlinkSync(f.hook);
    f.run("uninstall", ["--antigravity", "--workspace", workspace]);
    assert.deepEqual(f.json(hooksFile), {
      foreign: { enabled: true, PreToolUse: [{ matcher: "other", hooks: [{ type: "command", command: "foreign" }] }] },
    });
    assert.ok(!exists(ownershipFile));
  });

  for (const matcher of ["run_command", legacyAntigravityMatcher, managerAntigravityMatcher, previousAntigravityMatcher,
    environmentLinkAntigravityMatcher, sendAntigravityMatcher, askAntigravityMatcher, deferredAntigravityMatcher, secretAntigravityMatcher,
    runScheduleAntigravityMatcher]) {
    test(`explicit install upgrades an unchanged owned Antigravity hook with matcher ${matcher}`, () => {
      const f = new Fixture();
      const workspace = path.join(f.temporary, "workspace");
      const hooksFile = path.join(workspace, ".agents/hooks.json");
      const workspaceHash = crypto.createHash("sha256").update(workspace).digest("hex");
      const ownershipFile = path.join(f.state, "antigravity-workspaces", `${workspaceHash}.json`);
      f.installOrchestration();
      const command = [path.resolve(process.execPath), path.resolve(f.hook), "--host", "antigravity",
        ...(matcher === "run_command" ? [] : ["--workers", path.join(f.state, "workers.json")])].map(shellQuote).join(" ");
      const group = { enabled: true, PreToolUse: [{ matcher, hooks: [{ type: "command", command }] }] };
      const other = { enabled: true };
      const record = { schema: 1, workspace, group };
      f.write(ownershipFile, JSON.stringify(record));
      f.write(hooksFile, JSON.stringify({ other, "agent-workbench": { ...group, enabled: false } }));
      assert.match(f.run("install", ["--antigravity", "--workspace", workspace], false).stderr, /conflicts with its ownership record/);
      assert.equal(f.json(hooksFile)["agent-workbench"].enabled, false);
      assert.deepEqual(f.json(ownershipFile), record);

      f.write(hooksFile, JSON.stringify({ other, "agent-workbench": group }));
      f.run("install", ["--antigravity", "--workspace", workspace]);
      const updated = antigravityGroup(f);
      assert.deepEqual(f.json(hooksFile), { other, "agent-workbench": updated });
      assert.deepEqual(f.json(ownershipFile), { ...record, group: updated });
      f.run("uninstall", ["--antigravity", "--workspace", workspace]);
      assert.deepEqual(f.json(hooksFile), { other });
      assert.ok(!exists(ownershipFile));
    });
  }

  test("plain install and update refresh registered Antigravity workspaces", () => {
    for (const command of ["install", "update"]) {
      const f = new Fixture();
      const workspace = path.join(f.temporary, `workspace-${command}`);
      fs.mkdirSync(workspace);
      f.installOrchestration();
      f.run("install", ["--antigravity", "--workspace", workspace]);
      const ownershipDir = path.join(f.state, "antigravity-workspaces");
      const ownershipFile = path.join(ownershipDir, fs.readdirSync(ownershipDir)[0]);
      const ownership = f.json(ownershipFile);
      const current = ownership.group;
      const previous = { ...current, PreToolUse: [{ ...current.PreToolUse[0], matcher: previousAntigravityMatcher }] };
      f.write(ownershipFile, JSON.stringify({ ...ownership, group: previous }));
      f.write(path.join(workspace, ".agents/hooks.json"), JSON.stringify({ "agent-workbench": previous }));
      if (command === "update") {
        f.nativeLock();
        f.run("update", ["--skills-cmd", f.fakeCommand()]);
      } else f.run("install");
      assert.deepEqual(f.json(path.join(workspace, ".agents/hooks.json"))["agent-workbench"], current);
      assert.deepEqual(f.json(ownershipFile).group, current);
    }
  });

  test("workspace refresh skips missing paths, current hooks, and ownership or hook conflicts", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    f.run("install", ["--antigravity", "--workspace", workspace]);
    const ownershipDir = path.join(f.state, "antigravity-workspaces");
    const ownershipFile = path.join(ownershipDir, fs.readdirSync(ownershipDir)[0]);
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    const currentHooks = read(hooksFile);
    const currentOwnership = read(ownershipFile);
    f.run("install");
    assert.deepEqual(read(hooksFile), currentHooks);
    assert.deepEqual(read(ownershipFile), currentOwnership);

    const changed = { ...f.json(hooksFile)["agent-workbench"], enabled: false };
    f.write(hooksFile, JSON.stringify({ "agent-workbench": changed }));
    const conflictedHooks = read(hooksFile);
    const result = f.run("install");
    assert.match(result.stderr, /conflicts with its ownership record/);
    assert.deepEqual(read(hooksFile), conflictedHooks);
    assert.deepEqual(read(ownershipFile), currentOwnership);

    f.write(hooksFile, JSON.stringify({ "agent-workbench": f.json(ownershipFile).group }));
    fs.rmSync(workspace, { recursive: true });
    const missing = f.run("install");
    assert.match(missing.stderr, /workspace is missing; skipped/);
    assert.equal(exists(workspace), false);
  });

  test("explicit workspace conflict is reported once during install refresh", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    f.run("install", ["--antigravity", "--workspace", workspace]);
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    const changed = { ...f.json(hooksFile)["agent-workbench"], enabled: false };
    f.write(hooksFile, JSON.stringify({ "agent-workbench": changed }));
    const result = f.run("install", ["--antigravity", "--workspace", workspace], false);
    assert.match(result.stderr, /conflicts with its ownership record/);
    assert.doesNotMatch(result.stderr, /could not refresh Antigravity workspace record/);
  });

  test("refresh rejects an ownership record renamed to an unregistered workspace", () => {
    const f = new Fixture();
    const workspaceA = path.join(f.temporary, "workspace-a");
    const workspaceB = path.join(f.temporary, "workspace-b");
    fs.mkdirSync(workspaceA);
    fs.mkdirSync(workspaceB);
    f.installOrchestration();
    f.run("install", ["--antigravity", "--workspace", workspaceA]);
    const ownershipDir = path.join(f.state, "antigravity-workspaces");
    const recordFile = path.join(ownershipDir, fs.readdirSync(ownershipDir)[0]);
    const record = f.json(recordFile);
    f.write(recordFile, JSON.stringify({ ...record, workspace: workspaceB }));
    const result = f.run("install");
    const hashB = crypto.createHash("sha256").update(workspaceB).digest("hex");
    assert.match(result.stderr, /could not refresh Antigravity workspace record/);
    assert.ok(!exists(path.join(workspaceB, ".agents/hooks.json")));
    assert.ok(!exists(path.join(ownershipDir, `${hashB}.json`)));
  });

  test("refresh warns and preserves a legacy registration when its policy adapter is unavailable", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    f.run("install", ["--antigravity", "--workspace", workspace]);
    const ownershipDir = path.join(f.state, "antigravity-workspaces");
    const ownershipFile = path.join(ownershipDir, fs.readdirSync(ownershipDir)[0]);
    const ownership = f.json(ownershipFile);
    const legacy = { ...ownership.group, PreToolUse: [{ ...ownership.group.PreToolUse[0], matcher: legacyAntigravityMatcher }] };
    f.write(ownershipFile, JSON.stringify({ ...ownership, group: legacy }));
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    f.write(hooksFile, JSON.stringify({ "agent-workbench": legacy }));
    const hooksBefore = read(hooksFile);
    const ownershipBefore = read(ownershipFile);
    if (windows) fs.unlinkSync(f.hook);
    else fs.chmodSync(f.hook, 0o600);
    const result = f.run("install");
    assert.equal(result.status, 0);
    assert.match(result.stderr, /policy adapter is not installed or executable/);
    assert.deepEqual(read(hooksFile), hooksBefore);
    assert.deepEqual(read(ownershipFile), ownershipBefore);
  });

  test("refresh warns and skips a symlinked ownership record", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    f.run("install", ["--antigravity", "--workspace", workspace]);
    const ownershipDir = path.join(f.state, "antigravity-workspaces");
    const name = fs.readdirSync(ownershipDir)[0];
    const ownershipFile = path.join(ownershipDir, name);
    const target = path.join(f.temporary, "ownership-target.json");
    fs.renameSync(ownershipFile, target);
    f.linkEntry(target, ownershipFile);
    const hooksBefore = read(path.join(workspace, ".agents/hooks.json"));
    const result = f.run("install");
    assert.match(result.stderr, /could not refresh Antigravity workspace record .*unexpected file type or symlink/);
    assert.deepEqual(read(path.join(workspace, ".agents/hooks.json")), hooksBefore);
  });

  test("workspace refresh leaves an unowned agent-workbench hook untouched", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    f.run("install", ["--antigravity", "--workspace", workspace]);
    const ownershipDir = path.join(f.state, "antigravity-workspaces");
    const ownershipFile = path.join(ownershipDir, fs.readdirSync(ownershipDir)[0]);
    const owned = f.json(ownershipFile);
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    const hooks = { ...owned.group, enabled: false };
    f.write(ownershipFile, "{}");
    f.write(hooksFile, JSON.stringify({ "agent-workbench": hooks }));
    const before = read(hooksFile);
    const result = f.run("install");
    assert.match(result.stderr, /invalid Antigravity workspace ownership record/);
    assert.deepEqual(read(hooksFile), before);
  });

  test("identical preexisting Antigravity hook is never adopted or removed", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    const foreign = antigravityGroup(f);
    f.write(hooksFile, JSON.stringify({ "agent-workbench": foreign, other: { enabled: true } }));
    assert.match(f.run("install", ["--antigravity", "--workspace", workspace], false).stderr, /unowned agent-workbench group/);
    assert.deepEqual(f.json(hooksFile), { "agent-workbench": foreign, other: { enabled: true } });
    f.run("uninstall", ["--antigravity", "--workspace", workspace]);
    assert.deepEqual(f.json(hooksFile), { "agent-workbench": foreign, other: { enabled: true } });
    assert.ok(!exists(path.join(f.state, "antigravity-workspaces")));
  });

  test("changed Antigravity hook is retained until restored to its ownership record", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    fs.mkdirSync(workspace);
    f.installOrchestration();
    f.run("install", ["--antigravity", "--workspace", workspace]);
    const ownershipFile = path.join(f.state, "antigravity-workspaces", fs.readdirSync(path.join(f.state, "antigravity-workspaces"))[0]);
    const ownership = f.json(ownershipFile);
    const changed = { ...ownership.group, enabled: false };
    f.write(hooksFile, JSON.stringify({ "agent-workbench": changed, other: { enabled: true } }));
    const before = read(hooksFile);
    assert.match(f.run("uninstall", ["--antigravity", "--workspace", workspace], false).stderr, /hook was changed/);
    assert.deepEqual(read(hooksFile), before);
    assert.deepEqual(f.json(ownershipFile), ownership);
    assert.match(f.run("install", ["--antigravity", "--workspace", workspace], false).stderr, /conflicts with its ownership record/);
    assert.deepEqual(read(hooksFile), before);
    f.write(hooksFile, JSON.stringify({ "agent-workbench": ownership.group, other: { enabled: true } }));
    f.run("uninstall", ["--antigravity", "--workspace", workspace]);
    assert.deepEqual(f.json(hooksFile), { other: { enabled: true } });
    assert.ok(!exists(ownershipFile));
  });

  test("workspace hook registration conflicts on unsafe config or missing adapter", () => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    fs.mkdirSync(workspace);
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    f.installOrchestration();
    f.write(hooksFile, "{broken");
    assert.match(f.run("install", ["--antigravity", "--workspace", workspace], false).stderr, /invalid Antigravity hooks/);
    fs.rmSync(hooksFile);
    const adapter = read(f.hook);
    if (windows) fs.unlinkSync(f.hook);
    else fs.chmodSync(f.hook, 0o600);
    assert.match(f.run("install", ["--antigravity", "--workspace", workspace], false).stderr, /not installed or executable/);
    if (windows) f.write(f.hook, adapter);
    else fs.chmodSync(f.hook, 0o700);
    f.write(hooksFile, JSON.stringify({ "agent-workbench": { enabled: true, PreToolUse: [] } }));
    assert.match(f.run("install", ["--antigravity", "--workspace", workspace], false).stderr, /unowned agent-workbench group/);
    assert.deepEqual(f.json(hooksFile), { "agent-workbench": { enabled: true, PreToolUse: [] } });
  });

  test("Antigravity target is opt-in, preserves content and removes only its owned include", () => {
    const f = new Fixture();
    const gemini = path.join(f.home, ".gemini/AGENTS.md");
    f.write(gemini, "# Existing guidance\n\nKeep this text.\n");
    f.run("install");
    assert.deepEqual(read(gemini), Buffer.from("# Existing guidance\n\nKeep this text.\n"));
    f.run("install", ["--antigravity"]);
    const include = Buffer.from("@[Work instructions](~/.agents/AGENTS.md)\n");
    assert.deepEqual(read(gemini), Buffer.concat([Buffer.from("# Existing guidance\n\nKeep this text.\n"), include]));
    f.run("install", ["--antigravity"]);
    assert.deepEqual(read(gemini), Buffer.concat([Buffer.from("# Existing guidance\n\nKeep this text.\n"), include]));
    f.run("uninstall");
    assert.deepEqual(read(gemini), Buffer.from("# Existing guidance\n\nKeep this text.\n"));
  });

  test("Antigravity removes its separator when original content has no newline", () => {
    const f = new Fixture();
    const gemini = path.join(f.home, ".gemini/AGENTS.md");
    const original = Buffer.from("Existing guidance without a newline");
    f.write(gemini, original);
    f.run("install", ["--antigravity"]);
    assert.equal(f.stateJson().antigravity_import.separator, true);
    f.run("uninstall");
    assert.deepEqual(read(gemini), original);
  });

  test("Antigravity uninstall removes an instruction file it created", () => {
    const f = new Fixture();
    const gemini = path.join(f.home, ".gemini/AGENTS.md");
    f.run("install", ["--antigravity"]);
    assert.ok(exists(gemini));
    f.run("uninstall");
    assert.ok(!exists(gemini));
  });

  test("default install does not inspect or change a Gemini instruction symlink", () => {
    const f = new Fixture();
    const gemini = path.join(f.home, ".gemini/AGENTS.md");
    const external = path.join(f.temporary, "outside-gemini.md");
    f.write(external, "leave alone");
    fs.mkdirSync(path.dirname(gemini), { recursive: true });
    f.linkEntry(external, gemini);
    const target = fs.readlinkSync(gemini);
    f.run("install");
    assert.equal(fs.readlinkSync(gemini), target);
    assert.deepEqual(read(external), Buffer.from("leave alone"));
  });

  test("Antigravity leaves an identical pre-existing include unowned", () => {
    const f = new Fixture();
    const gemini = path.join(f.home, ".gemini/AGENTS.md");
    const original = Buffer.from("# Existing\r\n@[Work instructions](~/.agents/AGENTS.md)\r\nMore content\r\n");
    f.write(gemini, original);
    f.run("install", ["--antigravity"]);
    assert.equal(f.stateJson().antigravity_import.owned, false);
    f.run("uninstall");
    assert.deepEqual(read(gemini), original);
  });

  test("fresh install, status and launcher", () => {
    const f = new Fixture();
    const help = spawnSync(process.execPath, [f.script, "help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /trust\s+Trust installed Codex policy hooks/);
    const invalid = spawnSync(process.execPath, [f.script, "unknown"], { encoding: "utf8" });
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /^usage: awb [^\n]+\nawb: error: /);
    assert.equal(f.run("status", [], false).stderr, `awb: not installed in ${f.home}; run awb setup (or npx @onsager/awb setup) with the selected home\n`);
    assert.match(spawnSync(process.execPath, [f.script, "status", "--help"], { encoding: "utf8" }).stdout, /--json/);
    f.run("install");
    assert.equal(f.private().length, 0);
    assert.equal(isLink(f.codex), !windows);
    assert.deepEqual(read(f.codex), read(f.shared));
    assert.deepEqual(read(f.claude), cat(IMPORT, NL));
    const env = { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter) };
    for (const name of ["agent-workbench", "awb"]) {
      const launcher = path.join(path.dirname(f.launcher), launcherName(name));
      const shareHelp = runLauncher(launcher, ["help", "share"], { encoding: "utf8", env });
      assert.equal(shareHelp.status, 0, shareHelp.stderr);
      assert.match(shareHelp.stdout, /Usage: awb share put/);

      const share = runLauncher(launcher, ["share", "get", "invalid"], { encoding: "utf8", env });
      assert.equal(share.status, 1, share.stdout + share.stderr);
      assert.equal(share.stdout, "");
      assert.match(share.stderr, /awb share: .*share\.json|awb share: share requires POSIX/);

      const unknown = "unknown & !AWB_TEST_LAUNCHER!";
      const badCommand = runLauncher(launcher, [unknown], { encoding: "utf8", env });
      assert.equal(badCommand.status, 2, badCommand.stdout + badCommand.stderr);
      assert.equal(badCommand.stdout, "");
      assert.ok(badCommand.stderr.includes(`invalid choice: '${unknown}'`), badCommand.stderr);
    }
    const result = runLauncher(f.launcher, ["status", "--json"], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).private_bytes, 0);
    const readable = runLauncher(f.launcher, ["status"], { encoding: "utf8", env });
    assert.equal(readable.status, 0, readable.stderr);
    assert.match(readable.stdout, /^AWB version: /m);
    assert.match(readable.stdout, /^Hostname: /m);
    assert.match(readable.stdout, /^OS: /m);
    assert.match(readable.stdout, /^Codex home: /m);
    assert.match(readable.stdout, /^Claude home: /m);
    assert.match(readable.stdout, /^\d+ ok$/m);
    assert.doesNotMatch(readable.stdout, /^ok  /m);
    const verbose = runLauncher(f.launcher, ["status", "--verbose"], { encoding: "utf8", env });
    assert.equal(verbose.status, 0, verbose.stderr);
    assert.match(verbose.stdout, /^ok  Setup: v.+ is current$/m);
    assert.deepEqual(JSON.parse(result.stdout).personal_package, { present: false, applied_files: [] });
    assert.match(read(f.launcher).toString(), windows ? /^@echo off\r\n/ : /^#!\/bin\/sh\n/);
    if (!windows) {
      assert.equal(mode(f.state), 0o700);
      for (const name of fs.readdirSync(path.join(f.state, "backups"))) assert.equal(mode(path.join(f.state, "backups", name)), 0o600);
      assert.equal(mode(f.launcher), 0o700);
    }
  });

  test("thermal logger is opt-in through the installed launcher and preserves logs", { skip: process.platform !== "linux" }, () => {
    const f = new Fixture();
    const sysfs = path.join(f.temporary, "sys");
    const zone = path.join(sysfs, "class/thermal/thermal_zone0");
    f.write(path.join(zone, "type"), "x86_pkg_temp\n");
    f.write(path.join(zone, "temp"), "52000\n");
    const bin = path.join(f.temporary, "bin");
    const systemctl = path.join(bin, "systemctl");
    const calls = path.join(f.temporary, "systemctl.log");
    f.write(systemctl, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$SYSTEMCTL_LOG"\n[ "$2" != is-active ] || echo active\n');
    fs.chmodSync(systemctl, 0o700);
    const env = {
      PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
      THERMAL_SYSFS: sysfs, XDG_STATE_HOME: "", SYSTEMCTL_LOG: calls,
    };
    const legacyLauncher = path.join(f.home, ".local/bin/thermal");
    const unit = "host-ops-thermal.service";
    const service = path.join(f.home, ".config/systemd/user", unit);
    const log = path.join(f.home, ".local/state/thermal-guard/temps.log");
    f.write(log, "previous reading\n");

    const legacyThermal = path.join(f.home, ".agents/skills/host-ops/scripts/thermal");
    f.write(legacyThermal, '#!/bin/sh\nprintf "legacy %s\\n" "$*" >> "$SYSTEMCTL_LOG"\n');
    fs.chmodSync(legacyThermal, 0o700);
    f.run("install", [], true, env);
    f.nativeLock();
    f.run("update", ["--skills-cmd", f.fakeCommand()], true, env);
    assert.ok(!exists(calls));
    assert.ok(!exists(service));

    const ops = (...args) => {
      const result = runLauncher(f.launcher, ["ops", "thermal", ...args], { encoding: "utf8", env: { ...process.env, ...env } });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    assert.match(ops("now"), /52C sensor=/);
    assert.equal(ops("gate", "--", "printf", "%s", "--json"), "--json");
    assert.match(ops("install"), /thermal service installed/);
    assert.ok(!exists(legacyLauncher));
    assert.ok(read(service).includes('ExecStart=/bin/sh "%h/.agents/skills/workbench-setup/scripts/thermal" watch\n'));
    assert.match(ops("status"), /temperature=52C\nservice=active\nlast_log_age=\d+s/);
    assert.match(ops("uninstall"), /thermal guard uninstalled/);
    assert.ok(!exists(service));
    assert.equal(read(log).toString(), "previous reading\n");
    assert.deepEqual(read(calls).toString().trim().split("\n"), [
      "--user show-environment",
      "--user daemon-reload",
      `--user enable --now ${unit}`,
      "--user show-environment",
      `--user is-active ${unit}`,
      `--user disable --now ${unit}`,
      "--user daemon-reload",
    ]);
  });

  test("first install keeps existing bytes and is idempotent", () => {
    const f = new Fixture();
    const personal = cat("private π rules", Buffer.from([0x80]));
    f.write(f.shared, "existing shared\n");
    f.write(f.codex, personal);
    f.write(f.claude, "existing Claude text");
    f.run("install");
    assert.deepEqual(f.private(), cat("existing shared\n", personal));
    assert.deepEqual(read(f.claude), cat("existing Claude text\n", IMPORT, NL));
    const before = f.snapshot();
    assert.match(f.run("install").stdout, /no-op/);
    assert.deepEqual(f.snapshot(), before);
    const backup = f.json(path.join(f.state, "backups/codex.json"));
    assert.deepEqual(Buffer.from(backup.base64, "base64"), personal);
  });

  test("personal instructions install, idempotence and uninstall", () => {
    const f = new Fixture();
    const personal = f.personalFile();
    f.write(personal, "Personal π rules\n");
    f.write(f.shared, cat("private after", Buffer.from([0x80])));
    f.run("install");
    const expected = cat("<!-- BEGIN agent-workbench personal -->\n", read(personal), "<!-- END agent-workbench personal -->\n");
    assert.ok(read(f.shared).includes(cat(END, NL, expected)));
    fs.writeFileSync(f.shared, cat("private before\n", read(f.shared)));
    if (windows) {
      assert.match(f.run("install").stdout, /^installed$/m);
      assert.deepEqual(read(f.codex), read(f.shared));
    }
    const before = f.snapshot();
    assert.match(f.run("install").stdout, /no-op/);
    assert.deepEqual(f.snapshot(), before);
    const status = JSON.parse(f.run("status").stdout);
    assert.deepEqual(status.personal_package, { present: true, applied_files: ["AGENTS.md"] });
    assert.equal(status.private_bytes, cat("private before\nprivate after", Buffer.from([0x80])).length);
    f.run("uninstall");
    assert.deepEqual(read(f.shared), cat("private before\nprivate after", Buffer.from([0x80])));
    assert.deepEqual(read(f.codex), read(f.shared));
  });

  test("personal provenance records the selected canonical skill tree and detects offline drift", () => {
    const f = new Fixture();
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const teamFragment = "policy: {}\n";
    f.write(f.personalFile(), "rules\n");
    f.write(f.personalFile("workers.d/team.yml"), teamFragment);
    f.personalCommit(commit);
    f.run("install");
    const record = f.stateJson().personal;
    const files = {
      "AGENTS.md": hex(Buffer.from("rules\n")),
      "workers.d/team.yml": hex(Buffer.from(teamFragment)),
    };
    const manifest = `AGENTS.md\t${files["AGENTS.md"]}\nworkers.d/team.yml\t${files["workers.d/team.yml"]}\n`;
    assert.deepEqual(record.files, files);
    assert.equal(record.schema, 1);
    assert.equal(record.commit, commit);
    assert.equal(record.manifest_sha256, hex(Buffer.from(manifest)));
    assert.match(record.installed_at, /^\d{4}-\d\d-\d\dT.*Z$/);
    const initialStatus = spawnSync(process.execPath, [path.join(ROOT, "bin", "awb.mjs"), "--home", f.home, "status", "--json"], {
      encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: "" },
    });
    assert.equal(initialStatus.status, 0, initialStatus.stderr);
    assert.deepEqual(JSON.parse(initialStatus.stdout).personal, { commit, manifest_sha256: record.manifest_sha256, local_match: true });
    const status = () => JSON.parse(f.run("status").stdout);

    fs.unlinkSync(f.personalFile("workers.d/team.yml"));
    assert.equal(status().personal.local_match, false);
    f.write(f.personalFile("workers.d/team.yml"), teamFragment);
    f.write(f.personalFile("extra.txt"), "extra\n");
    assert.equal(status().personal.local_match, false);
    fs.unlinkSync(f.personalFile("extra.txt"));
    assert.equal(status().personal.local_match, true);

    f.write(f.personalFile(), "local edit\n");
    f.run("install");
    assert.deepEqual(f.stateJson().personal, record, "same-commit install keeps the original baseline");
    assert.equal(status().personal.local_match, false);

    f.personalCommit("abcdef0123456789abcdef0123456789abcdef01");
    f.run("install");
    assert.equal(f.stateJson().personal.commit, "abcdef0123456789abcdef0123456789abcdef01");
    assert.equal(status().personal.local_match, true);
  });

  test("personal provenance is additive, supports custom names, and tolerates missing or invalid lock evidence", () => {
    const legacy = new Fixture();
    legacy.run("install");
    assert.equal(Object.hasOwn(legacy.stateJson(), "personal"), false);
    assert.deepEqual(JSON.parse(legacy.run("status").stdout).personal, {
      commit: null, manifest_sha256: null, local_match: null,
    });

    const custom = new Fixture();
    custom.write(custom.operatorConfig, JSON.stringify({ personalSkill: "custom-profile" }));
    const root = path.join(custom.home, ".agents/skills/custom-profile");
    custom.write(path.join(root, "AGENTS.md"), "custom\n");
    custom.personalCommit("0123456789abcdef0123456789abcdef01234567");
    custom.run("install");
    assert.equal(custom.stateJson().personal.commit, "0123456789abcdef0123456789abcdef01234567");
    assert.equal(JSON.parse(custom.run("status").stdout).personal.local_match, true);

    for (const [sourceType, commit] of [["local", "0123456789abcdef0123456789abcdef01234567"], ["github", "not-a-commit"]]) {
      const invalid = new Fixture();
      invalid.write(invalid.personalFile(), "rules\n");
      invalid.personalCommit(commit, sourceType);
      invalid.run("install");
      assert.equal(Object.hasOwn(invalid.stateJson(), "personal"), false);
      assert.deepEqual(JSON.parse(invalid.run("status").stdout).personal, {
        commit: null, manifest_sha256: null, local_match: null,
      });
    }
  });

  test("personal provenance follows selected package and native lock identity", () => {
    const f = new Fixture();
    f.write(f.personalFile(), "first\n");
    f.personalCommit();
    f.run("install");
    const original = f.stateJson().personal;
    f.write(f.userConfig, "version: 3\npersonal_skill: second-profile\n");
    f.write(path.join(f.home, ".agents/skills/second-profile/AGENTS.md"), "second\n");
    f.personalCommit();
    f.run("install");
    assert.notEqual(f.stateJson().personal.manifest_sha256, original.manifest_sha256);
    assert.equal(f.stateJson().personal_identity.name, "second-profile");

    const changed = f.stateJson().personal;
    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    lock.skills["second-profile"].skillPath = "alternate/SKILL.md";
    f.write(lockPath, JSON.stringify(lock));
    f.write(path.join(f.home, ".agents/skills/second-profile/AGENTS.md"), "third\n");
    f.run("install");
    assert.notEqual(f.stateJson().personal.manifest_sha256, changed.manifest_sha256);

    const pathBaseline = f.stateJson().personal;
    const updatedLock = f.json(lockPath);
    updatedLock.skills["second-profile"].source = "another/personal-skills";
    f.write(lockPath, JSON.stringify(updatedLock));
    f.write(path.join(f.home, ".agents/skills/second-profile/AGENTS.md"), "fourth\n");
    f.run("install");
    assert.notEqual(f.stateJson().personal.manifest_sha256, pathBaseline.manifest_sha256);
  });

  test("disabled personal skill stays unavailable and unsupported tree entries do not block install", (t) => {
    const f = new Fixture();
    f.write(f.personalFile(), "rules\n");
    f.personalCommit();
    fs.unlinkSync(f.operatorConfig);
    f.run("install");
    assert.equal(Object.hasOwn(f.stateJson(), "personal"), false);
    assert.deepEqual(JSON.parse(f.run("status").stdout).personal, {
      commit: null, manifest_sha256: null, local_match: null,
    });

    const linked = new Fixture();
    linked.write(linked.personalFile(), "rules\n");
    linked.personalCommit();
    const outside = path.join(linked.temporary, "outside.txt");
    linked.write(outside, "external\n");
    try {
      fs.symlinkSync(outside, linked.personalFile("linked.txt"));
    } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) {
        t.skip(`symlinks unavailable: ${error.code}`);
        return;
      }
      throw error;
    }
    linked.run("install");
    assert.equal(Object.hasOwn(linked.stateJson(), "personal"), false);
    assert.equal(JSON.parse(linked.run("status").stdout).personal.local_match, null);
  });

  test("removing the selected package clears previously applied provenance", () => {
    const f = new Fixture();
    f.write(f.personalFile(), "rules\n");
    f.personalCommit();
    f.run("install");
    assert.ok(f.stateJson().personal);
    fs.rmSync(path.join(f.home, ".agents/skills/example-workbench"), { recursive: true });
    f.run("install");
    assert.equal(Object.hasOwn(f.stateJson(), "personal"), false);
    assert.equal(Object.hasOwn(f.stateJson(), "personal_identity"), false);
  });

  test("failed new-commit install preserves the previous personal baseline", (t) => {
    const f = new Fixture();
    f.write(f.personalFile(), "rules\n");
    f.personalCommit();
    f.run("install");
    const baseline = f.stateJson().personal;
    const shared = read(f.shared);
    f.write(f.personalFile(), "new package bytes\n");
    f.personalCommit("abcdef0123456789abcdef0123456789abcdef01");
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (source, target) => {
      if (target === path.join(f.state, "state.json")) throw new Error("fixture: cannot publish state");
      return rename(source, target);
    });
    assert.throws(() => new Setup(f.home).install(), /cannot publish state/);
    assert.deepEqual(f.stateJson().personal, baseline);
    assert.deepEqual(read(f.shared), shared);
  });

  test("the selected home configures personal policy and stale selectors do not restore it", () => {
    const f = new Fixture();
    f.installOrchestration();
    const personal = path.join(f.home, ".agents/skills/custom-profile");
    f.write(f.operatorConfig, JSON.stringify({ personalSkill: "custom-profile" }));
    f.write(path.join(personal, "workers.yml"), "defaults: {timeout_s: 800}\n");
    f.run("install", [], true, { XDG_CONFIG_HOME: path.join(f.temporary, "different-config") });
    const workers = path.join(f.state, "workers.json");
    const bundle = f.json(workers);
    assert.equal(bundle.base.defaults.timeout_s, 800);
    assert.deepEqual(bundle.personalPolicyPaths, ["workers.yml", "workers.d", "automations.yml", "automations.d"]
      .map((name) => path.join(personal, name)));
    f.write(f.userConfig, "version: 3\n");
    f.run("install");
    assert.notEqual(f.json(workers).base.defaults.timeout_s, 800);
    assert.deepEqual(f.json(workers).personalPolicyPaths, []);
    assert.equal(f.json(f.operatorConfig).personalSkill, "custom-profile");
  });

  test("refresh requires a selector on legacy installations with only automation policy", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const personal = path.join(f.home, ".agents/skills/example-workbench");
    f.write(path.join(personal, "automations.d/example.yml"), "jobs: []\n");
    const workers = path.join(f.state, "workers.json");
    const legacy = f.json(workers);
    delete legacy.personalPolicyPaths;
    const bytes = JSON.stringify(legacy);
    f.write(workers, bytes);
    const state = f.stateJson();
    assert.deepEqual(state.personal_files, []);
    f.write(path.join(f.state, "state.json"), JSON.stringify({ ...state, workers_hash: hex(bytes) }));

    const before = f.snapshot();
    for (const command of ["workers", "install", "update", "status"]) {
      assert.match(f.run(command, [], false).stderr, /set personal_skill/);
    }
    assert.deepEqual(f.snapshot(), before);
    f.write(f.operatorConfig, JSON.stringify({ personalSkill: "example-workbench" }));
    f.run("install");
    assert.ok(f.json(workers).personalPolicyPaths.includes(path.join(personal, "automations.d")));
  });

  test("personal block removed with file or package", () => {
    for (const removePackage of [false, true]) {
      const f = new Fixture();
      const personal = f.personalFile();
      f.write(personal, "personal rules");
      f.run("install");
      if (removePackage) fs.rmSync(path.dirname(personal), { recursive: true });
      else fs.unlinkSync(personal);
      f.run("install");
      assert.ok(!read(f.shared).includes("agent-workbench personal"));
      assert.equal(f.stateJson().personal_block, null);
    }
  });

  test("personal instruction update preserves private positions", () => {
    const f = new Fixture();
    f.run("install");
    fs.writeFileSync(f.shared, cat(Buffer.from([0x62, 0x80, 0x0a]), read(f.shared), Buffer.from([0x61, 0x81])));
    const personal = f.personalFile();
    f.write(personal, "first rules\n");
    f.run("install");
    fs.writeFileSync(personal, "new rules\n");
    f.run("install");
    const data = read(f.shared);
    assert.ok(data.subarray(0, 3 + BEGIN.length).equals(cat(Buffer.from([0x62, 0x80, 0x0a]), BEGIN)));
    assert.ok(data.subarray(data.length - 2).equals(Buffer.from([0x61, 0x81])));
    assert.ok(data.includes(cat(END, "\n<!-- BEGIN agent-workbench personal -->\nnew rules\n")));
    assert.ok(!data.includes("first rules"));
  });

  test("personal instruction symlink refused", () => {
    const f = new Fixture();
    const personal = f.personalFile();
    f.write(path.join(f.home, "foreign-instructions"), "rules");
    fs.mkdirSync(path.dirname(personal), { recursive: true });
    f.linkEntry(path.join(f.home, "foreign-instructions"), personal);
    const before = f.snapshot();
    assert.match(f.run("install", [], false).stderr, /symlink/);
    assert.deepEqual(f.snapshot(), before);
  });

  test("personal managed markers and edits conflict", () => {
    const f = new Fixture();
    const personal = f.personalFile();
    f.write(personal, "personal rules\n");
    f.run("install");
    const original = read(f.shared);
    const variants = [
      sub(original, "personal rules", "edited rules"),
      cat(original, "<!-- BEGIN agent-workbench personal -->\n"),
      sub(original, "<!-- END agent-workbench personal -->", ""),
      sub(sub(original, cat(END, NL), ""), "personal rules", cat(END, "\npersonal rules")),
    ];
    for (const data of variants) {
      fs.writeFileSync(f.shared, data);
      for (const command of ["install", "status", "uninstall"]) {
        const before = f.snapshot();
        f.run(command, [], false);
        assert.deepEqual(f.snapshot(), before);
      }
    }
    fs.writeFileSync(f.shared, original);
    fs.writeFileSync(personal, BEGIN);
    assert.match(f.run("install", [], false).stderr, /managed markers/);
  });

  test("preexisting import is not owned or duplicated", () => {
    const f = new Fixture();
    const data = cat("private\n", IMPORT, NL);
    f.write(f.claude, data);
    f.run("install");
    f.run("install");
    f.run("uninstall");
    assert.deepEqual(read(f.claude), data);
  });

  test("preexisting equivalent import forms are reused", () => {
    const forms = ["@~/.agents/AGENTS.md", "@../.agents/AGENTS.md", "@./../.agents/AGENTS.md", null];
    forms.forEach((form, index) => {
      const f = new Fixture();
      f.configureHome(path.join(f.temporary, `equivalent-${index}`));
      const importLine = form ?? "@" + f.shared;
      const original = Buffer.from(`Claude café before\n${importLine}\nAfter 雪`);
      f.write(f.claude, original);
      f.run("install");
      assert.deepEqual(read(f.claude), original);
      assert.equal(f.stateJson().claude_import.owned, false);
      const beforeReinstall = read(f.claude);
      assert.match(f.run("install").stdout, /no-op/);
      assert.deepEqual(read(f.claude), beforeReinstall);
      f.run("status");
      f.run("uninstall");
      assert.deepEqual(read(f.claude), original);
    });
  });

  test("mixed equivalent import duplicates refuse without writes", () => {
    const cases = [["@~/.agents/AGENTS.md", "@../.agents/AGENTS.md"], ["@../.agents/AGENTS.md", null]];
    cases.forEach(([first, second], index) => {
      const f = new Fixture();
      f.configureHome(path.join(f.temporary, `duplicate-${index}`));
      const absolute = "@" + f.shared;
      f.write(f.claude, `Before é\n${first}\n${second ?? absolute}\nAfter`);
      const before = f.snapshot();
      assert.match(f.run("install", [], false).stderr, /duplicate Claude imports/);
      assert.deepEqual(f.snapshot(), before);
      assert.ok(!exists(path.join(f.state, "state.json")));
    });
  });

  test("foreign import is preserved and owned import is appended once", () => {
    const f = new Fixture();
    const original = Buffer.from("Personal café\n@../other/AGENTS.md\nAfter 雪");
    f.write(f.claude, original);
    f.run("install");
    const expected = cat(original, NL, IMPORT, NL);
    assert.deepEqual(read(f.claude), expected);
    f.run("install");
    assert.deepEqual(read(f.claude), expected);
    assert.equal(count(read(f.claude), IMPORT), 1);
    f.run("uninstall");
    assert.deepEqual(read(f.claude), original);
  });

  test("personal Claude edit survives owned import uninstall", () => {
    const f = new Fixture();
    f.run("install");
    fs.writeFileSync(f.claude, cat(read(f.claude), "personal edit π\n"));
    f.run("uninstall");
    assert.deepEqual(read(f.claude), Buffer.from("personal edit π\n"));
  });

  test("foreign link refuses without writes", () => {
    const f = new Fixture();
    const target = path.join(f.home, "foreign");
    f.write(target, "foreign");
    fs.mkdirSync(path.dirname(f.codex));
    f.linkEntry(target, f.codex);
    const before = f.snapshot();
    assert.match(f.run("install", [], false).stderr, /symlink|foreign Codex link/);
    assert.deepEqual(f.snapshot(), before);
    assert.ok(!exists(f.state));
  });

  test("foreign command refuses without writes", () => {
    const f = new Fixture();
    f.write(f.launcher, "foreign command");
    const before = f.snapshot();
    f.run("install", [], false);
    assert.deepEqual(f.snapshot(), before);
    assert.ok(!exists(f.state));
  });

  test("install completes when another process creates awb before the exclusive write", (t) => {
    const f = new Fixture();
    const setup = new Setup(f.home);
    const foreign = "#!/bin/sh\nexit 42\n";
    const link = fs.linkSync;
    t.mock.method(fs, "linkSync", (source, target) => {
      if (target === setup.awbLauncher) fs.writeFileSync(target, foreign, { mode: 0o755, flag: "wx" });
      return link(source, target);
    });
    setup.install();
    assert.equal(fs.readFileSync(setup.awbLauncher, "utf8"), foreign);
    assert.equal(f.stateJson().awb_launcher_hash, null);
    fs.accessSync(f.launcher, fs.constants.X_OK);
  });

  test("install rechecks launcher ownership after planning the update", (t) => {
    const f = new Fixture();
    f.run("install");
    const setup = new Setup(f.home);
    const foreign = "#!/bin/sh\nexit 42\n";
    const updated = Buffer.concat([setup.launcherBytes(), Buffer.from("# updated\n")]);
    t.mock.method(setup, "launcherBytes", () => {
      fs.writeFileSync(setup.awbLauncher, foreign);
      return updated;
    });
    setup.install();
    assert.equal(fs.readFileSync(setup.awbLauncher, "utf8"), foreign);
    assert.equal(f.stateJson().awb_launcher_hash, null);
  });

  test("uninstall rechecks launcher ownership just before removal", (t) => {
    const f = new Fixture();
    f.run("install");
    const setup = new Setup(f.home);
    const foreign = "#!/bin/sh\nexit 42\n";
    const unlink = fs.unlinkSync;
    t.mock.method(fs, "unlinkSync", (target) => {
      if (target === f.launcher) fs.writeFileSync(setup.awbLauncher, foreign);
      return unlink(target);
    });
    setup.uninstall();
    assert.equal(fs.readFileSync(setup.awbLauncher, "utf8"), foreign);
    assert.equal(exists(f.launcher), false);
    assert.equal(exists(setup.statePath), false);
  });

  test("symlink parent refuses", () => {
    const f = new Fixture();
    const directory = path.join(f.home, "elsewhere");
    fs.mkdirSync(directory);
    fs.symlinkSync(directory, path.join(f.home, ".claude"), windows ? "junction" : "dir");
    const before = f.snapshot();
    f.run("install", [], false);
    assert.deepEqual(f.snapshot(), before);
  });

  test("override masking is reported", () => {
    const f = new Fixture();
    f.run("install");
    f.write(path.join(f.home, ".codex/AGENTS.override.md"), "override");
    const before = f.snapshot();
    assert.match(f.run("status", [], false).stderr, /masks/);
    f.run("install", [], false);
    assert.deepEqual(f.snapshot(), before);
  });

  test("invalid markers refuse without writes", () => {
    for (const data of [BEGIN, END, cat(END, BEGIN), cat(BEGIN, BEGIN, END)]) {
      const f = new Fixture();
      f.write(f.shared, data);
      const before = f.snapshot();
      f.run("install", [], false);
      assert.deepEqual(f.snapshot(), before);
    }
  });

  test("manual managed drift refuses install and uninstall", () => {
    const f = new Fixture();
    f.run("install");
    const original = read(f.shared);
    const drifted = sub(original, cat(BEGIN, NL), cat(BEGIN, "\nmanual drift\n"), true);
    assert.notDeepEqual(original, drifted);
    fs.writeFileSync(f.shared, drifted);
    const before = f.snapshot();
    for (const command of ["status", "install", "uninstall"]) assert.match(f.run(command, [], false).stderr, /drift/);
    assert.deepEqual(f.snapshot(), before);
  });

  test("lock contention", () => {
    const f = new Fixture();
    f.run("install");
    const lock = path.join(f.state, "lock.d");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
    assert.match(f.run("install", [], false).stderr, /holds the lock/);
    assert.ok(exists(lock));
  });

  test("stale lock from a dead process is replaced", () => {
    const f = new Fixture();
    f.run("install");
    const dead = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(dead.status, 0);
    const lock = path.join(f.state, "lock.d");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "pid"), String(dead.pid));
    assert.match(f.run("install").stdout, /no-op/);
    assert.ok(!exists(lock));
    assert.deepEqual(fs.readdirSync(f.state).filter((name) => name.startsWith("lock.d")), []);
  });

  test("a lock without a pid is held until it is old", () => {
    const f = new Fixture();
    f.run("install");
    const lock = path.join(f.state, "lock.d");
    fs.mkdirSync(lock);
    assert.match(f.run("install", [], false).stderr, /holds the lock/);
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    assert.match(f.run("install").stdout, /no-op/);
  });

  test("parent directories keep default modes and only the state directory is private", { skip: windows }, () => {
    const f = new Fixture();
    f.run("install");
    const expected = 0o777 & ~process.umask();
    assert.equal(mode(path.dirname(f.state)), expected);
    assert.equal(mode(f.state), 0o700);
    assert.equal(mode(path.join(f.state, "backups")), 0o700);
  });

  test("shell splitting uses ASCII whitespace only", () => {
    assert.deepEqual(shellSplit("a\u00a0b  c\t'd e'\n\"f g\""), ["a\u00a0b", "c", "d e", "f g"]);
  });

  test("a partial native refresh leaves the active hook, lock and trust intact even if Skills exits zero", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    f.run("trust");
    f.nativeLock();
    const { codexSettings, nativePolicyHook } = new Setup(f.home);
    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    lock.skills["orchestrate-harnesses"] = {
      source: "onsager-ai/agent-workbench", sourceType: "github", skillPath: "skills/orchestrate-harnesses/SKILL.md",
    };
    f.write(lockPath, JSON.stringify(lock));
    f.write(f.personalFile(), "Personal instructions\n");
    f.personalCommit();
    const lockBytes = read(lockPath);
    if (!windows) fs.chmodSync(lockPath, 0o640);
    const lockMode = mode(lockPath);
    const hookMode = mode(nativePolicyHook);
    const trust = read(codexSettings);
    const hook = read(nativePolicyHook);
    const note = path.join(path.dirname(nativePolicyHook), "local-notes.txt");
    f.write(note, "local hook notes\n");
    const commit = "a".repeat(40);
    const writeHook = `
import assert from "node:assert/strict";
import fs from "node:fs";
const hook = ${JSON.stringify(nativePolicyHook)};
const lock = ${JSON.stringify(lockPath)};
fs.appendFileSync(staged(hook), "\\n\\n");
const native = JSON.parse(fs.readFileSync(staged(lock), "utf8"));
native.skills["orchestrate-harnesses"].commit = ${JSON.stringify(commit)};
fs.writeFileSync(staged(lock), JSON.stringify(native));
assert.equal(fs.readFileSync(hook, "base64"), ${JSON.stringify(hook.toString("base64"))});
assert.equal(fs.readFileSync(lock, "base64"), ${JSON.stringify(lockBytes.toString("base64"))});
console.log("native updater wrote the first skill and lock");
`;
    const command = f.fakeCommand(writeHook);
    const partial = f.fakeCommand(writeHook, { omit: ["example-workbench"], file: path.join(f.temporary, "partial-skills.mjs") });
    const failedCommand = f.fakeCommand(writeHook + "process.exitCode = 7;\n", {
      omit: ["example-workbench"], file: path.join(f.temporary, "failed-skills.mjs"),
    });
    const before = f.snapshot();
    for (const [updater, message] of [[partial, /native Skills did not refresh example-workbench/],
      [failedCommand, /native skills update failed \(7\).*unchanged/]]) {
      const failed = f.run("update", ["--skills-cmd", updater], false);
      assert.match(failed.stderr, message);
      assert.match(failed.stdout, /native updater wrote the first skill and lock/);
      assert.deepEqual(f.snapshot(), before);
    }
    assert.equal(mode(lockPath), lockMode);
    assert.equal(mode(nativePolicyHook), hookMode);
    assert.equal(JSON.parse(f.run("status").stdout).hook_runtime.state, "current");

    f.run("update", ["--skills-cmd", command]);
    assert.equal(f.json(lockPath).skills["orchestrate-harnesses"].commit, commit);
    assert.equal(mode(lockPath), lockMode);
    assert.equal(mode(nativePolicyHook), hookMode);
    assert.notDeepEqual(read(nativePolicyHook), hook);
    assert.equal(read(note).toString(), "local hook notes\n");
    assert.deepEqual(read(codexSettings), trust);
    const report = JSON.parse(f.run("status").stdout);
    assert.equal(report.hook_runtime.state, "current");
    assert.ok(Object.values(report.codex_trust).every((entry) => entry === "trusted"));
  });

  test("update rejects a missing lock or an unusable native skill path before spawning Skills", () => {
    const f = new Fixture();
    f.run("install");
    const command = f.fakeCommand('console.log("native updater invoked");');
    const args = ["--skills-cmd", command];
    assert.match(f.run("update", args, false).stderr, /native skills lock is missing/);
    f.nativeLock();
    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    for (const skillPath of [undefined, 42, "", "../workbench-setup/SKILL.md"]) {
      lock.skills["workbench-setup"].skillPath = skillPath;
      f.write(lockPath, JSON.stringify(lock));
      const before = f.snapshot();
      const result = f.run("update", args, false);
      assert.match(result.stderr, /invalid native skills lock entry for workbench-setup/);
      assert.doesNotMatch(result.stdout, /native updater invoked/);
      assert.deepEqual(f.snapshot(), before);
    }
  });

  test("update refuses to publish a symlink left by the updater", () => {
    const f = new Fixture();
    f.run("install");
    f.nativeLock();
    const outside = path.join(f.temporary, "outside");
    const privateFile = path.join(outside, "private.txt");
    f.write(privateFile, "private bytes");
    const nested = path.join(f.skill, "new");
    const command = f.fakeCommand(`
import fs from "node:fs";
fs.symlinkSync(${JSON.stringify(outside)}, staged(${JSON.stringify(nested)}), ${JSON.stringify(windows ? "junction" : "dir")});
`);
    const before = f.snapshot();
    const result = f.run("update", ["--skills-cmd", command], false);
    assert.match(result.stderr, /unexpected file type or symlink/);
    assert.deepEqual(f.snapshot(), before);
    assert.equal(read(privateFile).toString(), "private bytes");
  });

  test("status detects lost execute permission on the registered POSIX hook wrapper", { skip: windows }, () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const current = JSON.parse(f.run("status").stdout);
    const hook = current.hook_runtime.files.find(({ path }) => path === f.hook);
    assert.equal(current.hook_runtime.state, "current");
    assert.equal(hook.executable, true);
    const originalMode = mode(f.hook);
    fs.chmodSync(f.hook, originalMode & ~0o111);
    const damaged = JSON.parse(f.run("status").stdout);
    assert.equal(damaged.setup_state, "partial");
    assert.equal(damaged.hook_runtime.state, "not-executable");
    assert.deepEqual(damaged.hook_runtime.files.find(({ path }) => path === f.hook), { ...hook, executable: false });
    fs.chmodSync(f.hook, originalMode);
    assert.equal(JSON.parse(f.run("status").stdout).hook_runtime.state, "current");
  });

  test("alternate home never defaults to real npx", () => {
    const f = new Fixture();
    f.run("install");
    f.nativeLock();
    const before = f.snapshot();
    assert.match(f.run("update", [], false).stderr, /real-user npx was not invoked/);
    assert.deepEqual(f.snapshot(), before);
  });

  test("update runs fresh code under the setup lock and rolls back when the install fails", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    f.run("trust");
    f.nativeLock();
    const log = path.join(f.temporary, "calls.json");
    const marker = path.join(f.temporary, "fresh-process");
    const template = path.join(f.skill, "assets/AGENTS.md");
    const stateFile = path.join(f.state, "state.json");
    const freshCode = `{
      if (process.argv.includes("install")) {
        const concurrent = spawnSync(process.execPath, [process.argv[1], "--home", ${JSON.stringify(f.home)}, "trust"], { encoding: "utf8" });
        if (concurrent.status !== 1 || !concurrent.stderr.includes("another awb operation holds the lock")) {
          throw new Error("fixture: concurrent trust acquired the setup lock");
        }
        fs.writeFileSync(${JSON.stringify(marker)}, "fresh");
        if (process.env.AWB_TEST_FAIL_INSTALL) {
          const rename = fs.renameSync;
          fs.renameSync = (source, target) => {
            if (target === ${JSON.stringify(stateFile)}) throw new Error("fixture: cannot publish state");
            return rename(source, target);
          };
        }
      }
      process.exitCode = await main();
      if (process.argv.includes("install") && process.env.AWB_TEST_FAIL_INSTALL && process.exitCode === 1) process.exitCode = 7;
    }`;
    const command = f.fakeCommand(
      'import fs from "node:fs";\n' +
      `fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n` +
      `fs.writeFileSync(staged(${JSON.stringify(template)}), "new public template\\n");\n` +
      `let s = fs.readFileSync(staged(${JSON.stringify(f.script)}), "utf8");\n` +
      `s = s.replace("process.exitCode = await main();", ${JSON.stringify(freshCode)});\n` +
      `fs.writeFileSync(staged(${JSON.stringify(f.script)}), s);\n`);
    const before = f.snapshot({ identity: false });
    const args = ["--skills-cmd", command];
    const failed = f.run("update", args, false, { AWB_TEST_FAIL_INSTALL: "1" });
    assert.equal(failed.status, 7, failed.stderr);
    assert.match(failed.stderr, /fixture: cannot publish state/);
    assert.deepEqual(f.snapshot({ identity: false }), before);
    f.run("update", args);
    assert.deepEqual(f.json(log), ["update", "host-ops", "workbench-setup", "-g", "-y"]);
    assert.equal(read(marker).toString(), "fresh");
    assert.ok(read(f.shared).includes("new public template"));
  });

  test("update verifies an unchanged pinned skill without replacing its lock entry or local files", () => {
    const f = new Fixture();
    f.run("install");
    f.nativeLock();
    const lockFile = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockFile);
    const entry = lock.skills["workbench-setup"];
    const pinnedRef = "a".repeat(40);
    Object.assign(entry, { ref: pinnedRef, commit: pinnedRef, skillFolderHash: "b".repeat(40), installMode: "copy" });
    f.write(lockFile, JSON.stringify(lock));
    const localFile = path.join(f.skill, "local-note.txt");
    f.write(localFile, "local note\n");
    const command = f.fakeCommand(`
import assert from "node:assert/strict";
import fs from "node:fs";
const file = staged(${JSON.stringify(lockFile)});
const lock = JSON.parse(fs.readFileSync(file, "utf8"));
assert.deepEqual(Object.keys(lock.skills), ["host-ops", "workbench-setup"]);
assert.deepEqual(lock.skills["workbench-setup"], ${JSON.stringify(entry)});
lock.skills["workbench-setup"].updatedAt = "fresh native check";
fs.writeFileSync(file, JSON.stringify(lock));
fs.unlinkSync(staged(${JSON.stringify(localFile)}));
`);
    const before = f.snapshot();
    f.run("update", ["--skills-cmd", command]);
    assert.deepEqual(f.snapshot(), before);
  });

  test("update blocks a stale Claude copy and allows a placement linked to the canonical skill", () => {
    const f = new Fixture();
    f.run("install");
    f.nativeLock();
    const placement = path.join(f.home, ".claude/skills/workbench-setup");
    const manifest = path.join(placement, "SKILL.md");
    f.write(manifest, "user-owned copy\n");
    const template = path.join(f.skill, "assets/AGENTS.md");
    const command = f.fakeCommand(`import fs from "node:fs";
fs.writeFileSync(staged(${JSON.stringify(template)}), "new template\\n");
`);
    const args = ["--skills-cmd", command];
    const before = f.snapshot();
    const failed = f.run("update", args, false);
    assert.match(failed.stderr, /skill placement does not point to the canonical directory/);
    assert.ok(failed.stderr.includes(placement));
    assert.deepEqual(f.snapshot(), before);

    fs.renameSync(placement, placement + ".saved");
    fs.symlinkSync(f.skill, placement, windows ? "junction" : "dir");
    f.run("update", args);
    assert.equal(read(path.join(placement, "assets/AGENTS.md")).toString(), "new template\n");
    assert.equal(read(path.join(placement + ".saved", "SKILL.md")).toString(), "user-owned copy\n");
  });

  test("update verifies an unchanged well-known personal skill using its native digest", () => {
    const f = new Fixture();
    f.write(f.personalFile("SKILL.md"), "personal skill\n");
    f.run("install");
    f.nativeLock();
    const lockFile = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockFile);
    const digest = `sha256:${"a".repeat(64)}`;
    const source = "https://example.invalid/skills";
    lock.skills["example-workbench"] = { source, sourceType: "well-known", sourceBaseUrl: source, wellKnownDigest: digest };
    f.write(lockFile, JSON.stringify(lock));
    const command = f.fakeCommand(`
import assert from "node:assert/strict";
import fs from "node:fs";
const file = staged(${JSON.stringify(lockFile)});
const lock = JSON.parse(fs.readFileSync(file, "utf8"));
const entry = lock.skills["example-workbench"];
assert.equal(entry.sourceBaseUrl, ${JSON.stringify(source)});
assert.notEqual(entry.wellKnownDigest, ${JSON.stringify(digest)});
entry.wellKnownDigest = ${JSON.stringify(digest)};
fs.writeFileSync(file, JSON.stringify(lock));
`);
    const before = f.snapshot();
    f.run("update", ["--skills-cmd", command]);
    assert.deepEqual(f.snapshot(), before);
  });

  for (const repaired of [true, false]) {
    test(`update ${repaired ? "repairs invalid" : "restores the previous"} personal config`, () => {
      const f = new Fixture();
      f.installOrchestration();
      f.run("install");
      f.nativeLock();
      const lockPath = path.join(f.home, ".agents/.skill-lock.json");
      const lock = f.json(lockPath);
      lock.skills["example-workbench"] = { source: "private/personal", sourceType: "git",
        sourceUrl: "https://example.invalid/private/personal.git", skillPath: "SKILL.md" };
      fs.writeFileSync(lockPath, JSON.stringify(lock));
      const log = path.join(f.temporary, "calls.json");
      const personal = f.personalFile("workers.yml");
      f.write(personal, repaired ? "defaults: {unknown: true}\n" : "defaults: {timeout_s: 900}\n");
      if (!repaired) f.run("install");
      f.run("trust");
      const template = path.join(f.skill, "assets/AGENTS.md");
      const stagedConfig = repaired ? "defaults: {timeout_s: 800}\n" : "defaults: {unknown: true}\n";
      const command = f.fakeCommand(
        'import fs from "node:fs";\n' +
        `fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n` +
        `fs.writeFileSync(staged(${JSON.stringify(personal)}), ${JSON.stringify(stagedConfig)});\n` +
        `fs.appendFileSync(staged(${JSON.stringify(template)}), "\\nnew public template\\n");\n` +
        `const file = staged(${JSON.stringify(lockPath)});\n` +
        `const lock = JSON.parse(fs.readFileSync(file, "utf8"));\n` +
        `lock.skills["example-workbench"].commit = "a".repeat(40);\n` +
        `fs.writeFileSync(file, JSON.stringify(lock));\n`);
      const before = f.snapshot({ identity: false });
      const result = f.run("update", ["--skills-cmd", command], repaired);
      assert.deepEqual(f.json(log), ["update", "example-workbench", "host-ops", "workbench-setup", "-g", "-y"]);
      if (repaired) {
        assert.equal(f.json(path.join(f.state, "workers.json")).base.defaults.timeout_s, 800);
      } else {
        assert.match(result.stderr, /unknown keys in defaults: unknown/);
        assert.match(result.stderr, /previous skills and lock restored/);
        assert.deepEqual(f.snapshot({ identity: false }), before);
      }
    });
  }

  test("update drops owned lock entries whose skill was deleted locally", () => {
    const f = new Fixture();
    f.run("install");
    f.nativeLock();
    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    lock.skills["thermal-guard"] = { source: "onsager-ai/agent-workbench", sourceType: "github", skillPath: "skills/thermal-guard/SKILL.md" };
    fs.writeFileSync(lockPath, JSON.stringify(lock));
    const log = path.join(f.home, "calls.json");
    const command = f.fakeCommand(`import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n`);
    assert.match(f.run("update", ["--skills-cmd", command]).stdout, /dropped stale skills lock entries: thermal-guard/);
    assert.deepEqual(f.json(log), ["update", "host-ops", "workbench-setup", "-g", "-y"]);
    assert.deepEqual(Object.keys(f.json(lockPath).skills).sort(), ["host-ops", "unrelated", "workbench-setup"]);
  });

  test("install retires only verified public skill copies and is idempotent", () => {
    const f = new Fixture();
    f.nativeLock();
    const content = "---\nname: retired\ndescription: fixture\n---\npristine\n";
    const hash = crypto.createHash("sha256").update("SKILL.md\0" + Buffer.byteLength(content) + "\0" + content).digest("hex");
    let script = fs.readFileSync(f.script, "utf8");
    script = script.replace("24414d23c4dd200e8075a4dd3e7de42bdc68ccac82a3c4b46de8cb793eda1cec", hash);
    script = script.replace("99d6b31441c6e25a1a3492674a78ced3ef1a49a1b184a79793a5d90c260e6588", hash);
    fs.writeFileSync(f.script, script);

    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    for (const [name, source] of [["review-storybook", "onsager-ai/agent-workbench"],
      ["app-build-publish", "onsager-ai/agent-workbench"], ["foreign-skill", "another/project"]]) {
      lock.skills[name] = { source, sourceType: "github", skillPath: `skills/${name}/SKILL.md`, retained: "metadata" };
    }
    fs.writeFileSync(lockPath, JSON.stringify(lock));
    const review = path.join(f.home, ".agents/skills/review-storybook");
    const app = path.join(f.home, ".agents/skills/app-build-publish");
    f.write(path.join(review, "SKILL.md"), content);
    f.write(path.join(app, "SKILL.md"), content);
    f.write(path.join(app, "user-notes.md"), "edited copy\n");
    const foreign = path.join(f.home, ".agents/skills/foreign-skill");
    f.write(path.join(foreign, "SKILL.md"), content);
    const externalSkill = path.join(f.home, "external-skill-copy");
    f.write(path.join(externalSkill, "SKILL.md"), content);
    const codexSkills = path.join(f.home, ".codex/skills");
    fs.mkdirSync(codexSkills, { recursive: true });
    fs.symlinkSync(externalSkill, path.join(codexSkills, "app-build-publish"), windows ? "junction" : undefined);
    const claudeSkills = path.join(f.home, ".claude/skills");
    fs.mkdirSync(claudeSkills, { recursive: true });
    fs.symlinkSync(review, path.join(claudeSkills, "review-storybook"), windows ? "junction" : undefined);

    f.run("install");
    assert.equal(fs.existsSync(review), false);
    assert.equal(fs.existsSync(path.join(claudeSkills, "review-storybook")), false);
    assert.equal(fs.existsSync(path.join(app, "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(app, "user-notes.md")), true);
    assert.equal(fs.lstatSync(path.join(codexSkills, "app-build-publish")).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(externalSkill, "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(foreign, "SKILL.md")), true);
    let after = f.json(lockPath);
    assert.equal(after.skills["review-storybook"], undefined);
    assert.equal(after.skills["app-build-publish"].retained, "metadata");
    assert.equal(after.skills["foreign-skill"].source, "another/project");
    const snapshot = f.snapshot();
    f.run("install");
    assert.deepEqual(f.snapshot(), snapshot);
  });

  test("install retires a pristine released Storybook skill copy", () => {
    const f = new Fixture();
    f.nativeLock();
    // Exact historical skill bytes from v0.2.73; public mainline history has one Storybook tree through #363.
    const content = read(path.join(ROOT, "tests/fixtures/review-storybook-v0.2.73-SKILL.md"));
    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    lock.skills["review-storybook"] = { source: "onsager-ai/agent-workbench", sourceType: "github", skillPath: "skills/review-storybook/SKILL.md", ref: "723f20d967e234f43f2c446f00d2974cf18dbb0d" };
    f.write(lockPath, JSON.stringify(lock));
    const retired = path.join(f.home, ".agents/skills/review-storybook");
    f.write(path.join(retired, "SKILL.md"), content);

    f.run("install");
    assert.equal(fs.existsSync(retired), false);
    assert.equal(f.json(lockPath).skills["review-storybook"], undefined);
  });

  test("install preserves retired skill copies with line-ending edits or added empty directories", () => {
    const f = new Fixture();
    f.nativeLock();
    const content = "---\nname: retired\ndescription: fixture\n---\npristine\n";
    const hash = crypto.createHash("sha256").update("SKILL.md\0" + Buffer.byteLength(content) + "\0" + content).digest("hex");
    let script = fs.readFileSync(f.script, "utf8");
    script = script.replace("24414d23c4dd200e8075a4dd3e7de42bdc68ccac82a3c4b46de8cb793eda1cec", hash);
    script = script.replace("99d6b31441c6e25a1a3492674a78ced3ef1a49a1b184a79793a5d90c260e6588", hash);
    fs.writeFileSync(f.script, script);
    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    for (const name of ["review-storybook", "app-build-publish"]) {
      lock.skills[name] = { source: "onsager-ai/agent-workbench", sourceType: "github", skillPath: `skills/${name}/SKILL.md` };
    }
    fs.writeFileSync(lockPath, JSON.stringify(lock));
    const lineEdited = path.join(f.home, ".agents/skills/review-storybook");
    const dirEdited = path.join(f.home, ".agents/skills/app-build-publish");
    f.write(path.join(lineEdited, "SKILL.md"), content.replaceAll("\n", "\r\n"));
    f.write(path.join(dirEdited, "SKILL.md"), content);
    fs.mkdirSync(path.join(dirEdited, "user-empty-directory"));

    f.run("install");
    assert.equal(fs.existsSync(path.join(lineEdited, "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(dirEdited, "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(dirEdited, "user-empty-directory")), true);
    assert.ok(f.json(lockPath).skills["review-storybook"]);
    assert.ok(f.json(lockPath).skills["app-build-publish"]);
  });

  test("update excludes retired skills from native refresh and removes pristine copies on success", () => {
    const f = new Fixture();
    f.nativeLock();
    f.run("install");
    const content = "---\nname: retired\ndescription: fixture\n---\npristine\n";
    const hash = crypto.createHash("sha256").update("SKILL.md\0" + Buffer.byteLength(content) + "\0" + content).digest("hex");
    let script = fs.readFileSync(f.script, "utf8");
    script = script.replace("24414d23c4dd200e8075a4dd3e7de42bdc68ccac82a3c4b46de8cb793eda1cec", hash);
    fs.writeFileSync(f.script, script);
    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    lock.skills["review-storybook"] = { source: "onsager-ai/agent-workbench", sourceType: "github", skillPath: "skills/review-storybook/SKILL.md" };
    f.write(lockPath, JSON.stringify(lock));
    const retired = path.join(f.home, ".agents/skills/review-storybook");
    f.write(path.join(retired, "SKILL.md"), content);
    const log = path.join(f.temporary, "skills-update.json");
    const command = f.fakeCommand(`import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n`);

    f.run("update", ["--skills-cmd", command]);
    assert.equal(fs.existsSync(retired), false);
    assert.equal(f.json(lockPath).skills["review-storybook"], undefined);
    assert.deepEqual(f.json(log), ["update", "host-ops", "workbench-setup", "-g", "-y"]);
    const snapshot = f.snapshot();
    f.run("update", ["--skills-cmd", command]);
    assert.deepEqual(f.snapshot(), snapshot);
  });

  test("version matches the package release", () => {
    const f = new Fixture();
    const release = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8")).version;
    assert.equal(f.run("--version").stdout.trim(), release);
    assert.equal(f.run("version").stdout.trim(), release);
  });

  test("status reports the installed and available releases separately from state versions", () => {
    const f = new Fixture();
    f.run("install");
    const release = f.run("version").stdout.trim();
    const { release: installedRelease, ...legacyState } = f.stateJson();
    assert.equal(installedRelease, release);
    const statePath = path.join(f.state, "state.json");
    const status = () => JSON.parse(f.run("status").stdout);
    const fresh = status();
    assert.equal(fresh.installed_version, "1");
    assert.equal(fresh.available_version, "1");
    assert.equal(fresh.installed_release, release);
    assert.equal(fresh.available_release, release);
    assert.equal(fresh.setup_state, "current");

    const olderRelease = "0.0.1";
    f.write(statePath, JSON.stringify({ ...legacyState, release: olderRelease }));
    assert.equal(status().installed_release, olderRelease);
    assert.equal(status().setup_state, "stale");
    f.write(statePath, JSON.stringify(legacyState));
    assert.equal(status().installed_release, null);
    assert.equal(status().available_release, release);
    f.run("install");
    assert.equal(status().installed_release, release);
  });

  test("ordinary setup and status work without the optional roster skill", () => {
    const f = new Fixture();
    f.run("install");
    assert.equal(exists(path.join(f.home, ".agents/skills/orchestrate-harnesses")), false);
    assert.deepEqual(JSON.parse(f.run("status").stdout).roster, { state: "unavailable", diagnostic: "orchestration not installed" });
    for (const [command, args] of [["sync", []], ["mode", ["legacy"]]]) {
      assert.match(f.run(command, args, false).stderr, /orchestrate-harnesses is not installed/);
    }
  });

  test("standalone status omits roster diagnostics and reads launcher metadata without running npm", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const release = f.run("version").stdout.trim();
    const bin = path.join(f.temporary, "mock-bin");
    fs.mkdirSync(bin);
    const marker = path.join(f.temporary, "npm-called");
    const npmPath = `${bin}${path.delimiter}${process.env.PATH}`;
    writeNodeTool(bin, "npm", `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "called");\n`);
    const runStatus = (args = []) => spawnSync(process.execPath, [f.script, "--home", f.home, "status", ...args], {
      encoding: "utf8", env: { ...process.env, PATH: npmPath, XDG_CONFIG_HOME: "", AGENT_WORKBENCH_STATE_HOME: "", XDG_STATE_HOME: "" },
    });

    const human = runStatus();
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /^AWB executable: /m);
    assert.doesNotMatch(human.stdout, /Lane roster|Roster root|Roster shadow observation|run awb sync/);
    assert.doesNotMatch(human.stdout, /^ok  Setup:/m);
    const verbose = runStatus(["--verbose"]);
    assert.equal(verbose.status, 0, verbose.stderr);
    assert.doesNotMatch(verbose.stdout, /Lane roster|Roster root|Roster shadow observation|run awb sync/);
    assert.ok(verbose.stdout.split(/\r?\n/).includes(`ok  Setup: v${release} is current`));
    assert.match(verbose.stdout, /^ok  Claude hook UserPromptSubmit: applied$/m);
    assert.ok(!fs.existsSync(marker), "human status does not invoke npm");

    const machine = runStatus(["--json"]);
    assert.equal(machine.status, 0, machine.stderr);
    const report = JSON.parse(machine.stdout);
    assert.deepEqual(Object.keys(report).sort(), [
      "agents", "available_release", "available_template_hash", "available_version", "claude", "codex",
      "codex_hook_identity", "codex_hooks", "codex_trust", "hook_runtime", "hooks", "installed_release", "installed_template_hash", "installed_version",
      "identity_mode", "identity_mode_state", "launcher", "native_settings", "personal", "personal_package",
      "policy_rule_dependency_warnings", "policy_rules_commit", "policy_rules_drift", "private_bytes", "resolved_workers",
      "roster", "roster_enrolment_warning", "roster_last_attempt_at", "roster_last_failure", "roster_last_success_at",
      "roster_root", "roster_shadow", "roster_stale", "roster_sync_status_state", "runtime", "setup_state", "shared",
      ...(windows ? ["codex_instructions"] : []),
    ].sort());
    assert.deepEqual(report.roster, { state: "missing" });
    assert.equal(report.identity_mode_state, "default");
    assert.equal(report.roster_shadow.log_byte_coverage.state, "missing");
    assert.ok(!fs.existsSync(marker), "JSON status does not make a network lookup");

    const internalSetup = spawnSync(process.execPath, [f.script, "--home", f.home, "install", "--from-setup"], {
      encoding: "utf8", env: { ...process.env, PATH: npmPath, XDG_CONFIG_HOME: "" },
    });
    assert.equal(internalSetup.status, 0, internalSetup.stderr);
    assert.ok(!fs.existsSync(marker), "internal setup status skips the npm lookup");
  });

  test("status reports roster shadow observation separately from log byte coverage", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const stateHome = path.join(f.temporary, "roster-state");
    const log = path.join(stateHome, "agent-workbench", "roster-shadow.jsonl");
    const env = { AGENT_WORKBENCH_STATE_HOME: stateHome };
    const row = JSON.stringify({ field: "caller_role", lane: "example", generation: 1, unavailable: false, agreement: true }) + "\n";
    const human = () => {
      const result = spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status"], {
        encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: "", ...env },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result.stdout;
    };
    const machine = () => JSON.parse(f.run("status", [], true, env).stdout).roster_shadow;

    f.run("mode", ["shadow"], true, env);
    const waiting = human();
    assert.match(waiting, /^action needed  Lane roster: shadow \(valid\); missing.*run awb sync$/m);
    assert.match(waiting, /^unverified  Roster shadow observation: .*log byte coverage missing$/m);

    f.write(log, row);
    assert.match(human(), /^unverified  Roster shadow observation: .*recorded 1 agreements.*log byte coverage complete/m);
    const complete = machine();
    assert.equal(complete.observation.state, "unverified");
    assert.equal(complete.log_byte_coverage.state, "complete");

    f.write(log, row + "bad row\n");
    assert.match(human(), /^unverified  Roster shadow observation: .*log byte coverage partial.*1 invalid rows skipped/m);
    const partial = machine();
    assert.equal(partial.observation.state, "unverified");
    assert.equal(partial.log_byte_coverage.state, "partial");
    assert.equal(partial.log_byte_coverage.invalid_rows, 1);

    f.run("mode", ["legacy"], true, env);
    assert.match(human(), /^unverified  Roster shadow observation: .*recorded 1 agreements/m);
  });

  test("template update preserves private positions and bytes", () => {
    const f = new Fixture();
    f.run("install");
    fs.writeFileSync(f.shared, cat(Buffer.from([0x70, 0x80]), read(f.shared), "suffix"));
    f.write(path.join(f.skill, "assets/AGENTS.md"), "updated public\n");
    const status = f.run("status", [], false);
    assert.match(status.stdout, /instruction update is available; run awb install/);
    f.run("install");
    const data = read(f.shared);
    assert.ok(data.subarray(0, 2 + BEGIN.length).equals(cat(Buffer.from([0x70, 0x80]), BEGIN)));
    assert.ok(data.subarray(data.length - 6).equals(Buffer.from("suffix")));
    assert.deepEqual(f.private(), cat(Buffer.from([0x70, 0x80]), "suffix"));
  });

  test("CRLF-managed delimiters leave private line endings and bytes intact", () => {
    const f = new Fixture();
    f.run("install");
    const stateFile = path.join(f.state, "state.json");
    const state = f.stateJson();
    const prefix = Buffer.from([0xff, 0x0d, 0x0a]);
    const suffix = Buffer.from("one\r\ntwo\nthree");
    state.block_text = state.block_text.replace(/\r?\n/g, "\r\n");
    state.block_hash = hex(state.block_text);
    f.write(stateFile, JSON.stringify(state));
    f.write(f.shared, cat(prefix, state.block_text, suffix));
    assert.equal(JSON.parse(f.run("status").stdout).private_bytes, prefix.length + suffix.length);
    f.run("install");
    f.run("uninstall");
    assert.deepEqual(read(f.shared), cat(prefix, suffix));
    assert.deepEqual(read(f.codex), cat(prefix, suffix));
  });

  test("Windows refreshes a managed Codex copy and refuses to reimport it after an edited copy is retained", { skip: !windows }, () => {
    const f = new Fixture();
    f.run("install");
    assert.equal(f.stateJson().codex_hash, hex(read(f.codex)));
    fs.unlinkSync(f.codex);
    assert.equal(JSON.parse(f.run("status", [], false).stdout).codex_instructions, "missing");
    f.write(path.join(f.skill, "assets/AGENTS.md"), "Updated instructions\r\n");
    f.run("install");
    assert.deepEqual(read(f.codex), read(f.shared));
    const edited = cat(read(f.codex), "local Codex edit\r\n", Buffer.from([0x80]));
    f.write(f.codex, edited);
    const before = f.snapshot();
    assert.equal(JSON.parse(f.run("status", [], false).stdout).codex_instructions, "edited");
    assert.match(f.run("install", [], false).stderr, /instruction copy was edited/);
    assert.deepEqual(f.snapshot(), before);
    assert.match(f.run("uninstall").stdout, /Retained edited Codex instructions/);
    assert.deepEqual(read(f.codex), edited);
    assert.equal(exists(path.join(f.state, "state.json")), false);
    assert.equal(exists(f.launcher), false);
    const uninstalled = f.snapshot();
    assert.match(f.run("install", [], false).stderr, /unmanaged workbench markers in Codex instructions/);
    assert.deepEqual(f.snapshot(), uninstalled);
  });

  test("uninstall preserves new private and Claude edits", () => {
    const f = new Fixture();
    f.write(f.codex, "original without newline");
    f.write(f.claude, "prior Claude");
    f.run("install");
    fs.writeFileSync(f.shared, cat(read(f.shared), "\nnew private edits", Buffer.from([0x80])));
    fs.writeFileSync(f.claude, cat(read(f.claude), "later Claude\n"));
    const expected = f.private();
    f.run("uninstall");
    assert.ok(!isLink(f.codex));
    assert.deepEqual(read(f.codex), expected);
    assert.deepEqual(read(f.shared), expected);
    assert.ok(read(f.claude).includes("later Claude\n"));
    assert.ok(!read(f.claude).includes(IMPORT));
    assert.ok(!exists(f.launcher));
    assert.ok(exists(path.join(f.state, "backups/codex.json")));
    f.run("uninstall");
  });

  test("uninstall removes only empty instruction files created by setup", () => {
    for (const prior of ["absent", "empty", "legacy state"]) {
      const f = new Fixture();
      const files = [f.shared, f.codex, f.claude];
      if (prior === "empty") files.forEach((file) => f.write(file, ""));
      f.run("install");
      const awb = path.join(path.dirname(f.launcher), launcherName("awb"));
      if (prior === "legacy state") {
        const state = f.stateJson();
        delete state.created;
        delete state.awb_launcher_hash;
        fs.unlinkSync(awb);
        f.write(path.join(f.state, "state.json"), JSON.stringify(state));
        f.run("install");
        fs.writeFileSync(awb, "a replacement command");
      }
      f.run("uninstall");
      for (const file of files) {
        if (prior === "absent") assert.equal(exists(file), false);
        else {
          assert.ok(fs.lstatSync(file).isFile());
          assert.equal(read(file).length, 0);
        }
      }
      if (prior === "legacy state") assert.equal(read(awb).toString(), "a replacement command");
    }
  });

  test("uninstall foreign replaced link is preserved", () => {
    const f = new Fixture();
    f.run("install");
    fs.unlinkSync(f.codex);
    f.linkEntry(path.join(f.home, ".codex", "different"), f.codex);
    const before = f.snapshot();
    f.run("uninstall", [], false);
    assert.deepEqual(f.snapshot(), before);
  });

  test("uninstall replaced command is preserved", () => {
    const f = new Fixture();
    f.run("install");
    fs.writeFileSync(f.launcher, "new foreign command");
    const before = f.snapshot();
    f.run("uninstall", [], false);
    assert.deepEqual(f.snapshot(), before);
  });

  test("reinstall after uninstall does not duplicate personal text", () => {
    const f = new Fixture();
    f.write(f.codex, "personal");
    f.write(f.claude, "Claude without newline");
    f.run("install");
    f.run("uninstall");
    assert.deepEqual(read(f.claude), Buffer.from("Claude without newline"));
    f.run("install");
    assert.deepEqual(f.private(), Buffer.from("personal"));
  });

  test("invalid state refuses without changes", () => {
    const f = new Fixture();
    f.run("install");
    f.write(path.join(f.state, "state.json"), '{"schema": 99}');
    const before = f.snapshot();
    assert.match(f.run("install", [], false).stderr, /invalid setup state/);
    assert.deepEqual(f.snapshot(), before);
  });

  test("update missing ownership refuses before command", () => {
    const f = new Fixture();
    f.run("install");
    f.write(path.join(f.home, ".agents/.skill-lock.json"), '{"version": 3, "skills": {}}');
    const marker = path.join(f.home, "should-not-run");
    const command = f.fakeCommand(`import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "");\n`);
    const before = f.snapshot();
    f.run("update", ["--skills-cmd", command], false);
    assert.ok(!exists(marker));
    assert.deepEqual(f.snapshot(), before);
  });

  test("write failure rolls back current entries", (t) => {
    const f = new Fixture();
    f.write(f.codex, "prior Codex");
    f.write(f.claude, "prior Claude");
    // CLAUDE.md is published after the shared and Codex instructions.
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (source, target) => {
      if (target === f.claude) throw new Error("fixture: cannot publish Claude instructions");
      return rename(source, target);
    });
    assert.throws(() => new Setup(f.home).install(), /cannot publish Claude instructions/);
    assert.ok(!exists(f.shared));
    assert.ok(!isLink(f.codex));
    assert.deepEqual(read(f.codex), Buffer.from("prior Codex"));
    assert.deepEqual(read(f.claude), Buffer.from("prior Claude"));
    assert.ok(!exists(f.launcher));
    assert.ok(!exists(path.join(f.state, "state.json")));
  });

  test("pre-Node Python launcher is owned and migrated", { skip: windows }, () => {
    const f = new Fixture();
    f.run("install");
    const old = Buffer.from("#!/usr/bin/env python3\n# Managed by agent-workbench; ownership is recorded in state.json.\n" +
      `import os, sys\nscript = '${f.skill}/scripts/workbench.py'\nhome = '${f.home}'\n` +
      "os.execv(sys.executable, [sys.executable, script, '--home', home, *sys.argv[1:]])\n");
    fs.writeFileSync(f.launcher, old, { mode: 0o700 });
    const statePath = path.join(f.state, "state.json");
    const state = f.json(statePath);
    state.launcher_hash = hex(old);
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    f.run("status");
    assert.match(f.run("install").stdout, /^installed/);
    assert.match(read(f.launcher).toString(), /^#!\/bin\/sh\n/);
    assert.notEqual(f.stateJson().launcher_hash, hex(old));
    assert.match(f.run("install").stdout, /no-op/);
    // A launcher that differs from the recorded bytes is still foreign.
    fs.writeFileSync(f.launcher, cat(old, "# edited\n"));
    f.run("install", [], false);
  });

  test("python shim hands off to the Node script", { skip: windows || spawnSync("python3", ["--version"]).status !== 0 }, () => {
    const f = new Fixture();
    const result = spawnSync("python3", [path.join(f.skill, "scripts/workbench.py"), "--home", f.home, "install"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /installed/);
    assert.ok(exists(f.launcher));
  });

  test("personal worker layering and validation", () => {
    const f = new Fixture();
    f.installOrchestration({ defaults: { timeout_s: 900 } });
    const personal = f.personalFile("workers.yml");
    f.write(personal, "defaults: {timeout_s: 800, effort: high}\n");
    const workers = JSON.parse(f.run("workers").stdout);
    assert.equal(workers.defaults.timeout_s, 900);
    assert.equal(workers.defaults.effort, "high");
    f.run("install");
    assert.deepEqual(JSON.parse(f.run("status").stdout).personal_package, { present: true, applied_files: ["workers.yml"] });
    f.write(f.userConfig, "version: 3\npersonal_skill: example-workbench\n");
    assert.equal(JSON.parse(f.run("workers").stdout).defaults.timeout_s, 800);
    f.write(personal, "defaults: {unknown: true}\n");
    const before = f.snapshot();
    assert.match(f.run("install", [], false).stderr, /unknown keys/);
    assert.deepEqual(f.snapshot(), before);
    fs.unlinkSync(personal);
    const target = path.join(f.home, "foreign-workers");
    if (windows) fs.mkdirSync(target);
    fs.symlinkSync(target, personal, windows ? "junction" : "file");
    assert.match(f.run("workers", [], false).stderr, /symlink/);
  });

  test("personal worker fragments resolve in filename order like a monolithic file", () => {
    const f = new Fixture();
    f.installOrchestration();
    const personal = f.personalFile("workers.yml");
    const first = f.personalFile("workers.d/a.yml");
    const last = f.personalFile("workers.d/z.yml");
    const installed = path.join(f.state, "workers.json");
    const entry = (id) => {
      const thread = `example-thread-${id}`;
      return {
        schedules: [{ thread, name: "Daily check", schedule: { type: "fixed_time", timeOfDay: "09:00" } }],
        manager_threads: [thread],
        manager_model_pairs: [{ thread, model: "example/model" }],
      };
    };
    const base = entry("base");
    const a = entry("a");
    const z = entry("z");
    const policy = Object.fromEntries(Object.keys(base).map((key) => [key, [...base[key], ...a[key], ...z[key]]]));
    f.write(personal, JSON.stringify({ policy: base }));
    f.write(last, JSON.stringify({ policy: z }));
    f.write(first, JSON.stringify({ version: 2, policy: a }));
    f.write(f.personalFile("workers.d/ignored.yaml"), "invalid: true");
    f.write(f.personalFile("workers.d/nested.yml/ignored.yml"), "invalid: true");
    f.run("install");
    const assembled = read(installed);
    const effective = JSON.parse(f.run("workers").stdout);
    for (const [key, entries] of Object.entries(policy)) {
      assert.deepEqual(effective.policy[key], entries);
      assert.deepEqual(f.json(installed).base.policy[key], entries);
    }
    assert.deepEqual(JSON.parse(f.run("status").stdout).personal_package.applied_files,
      ["workers.yml", "workers.d/a.yml", "workers.d/z.yml"]);

    fs.unlinkSync(first);
    fs.unlinkSync(last);
    f.write(personal, JSON.stringify({ policy }));
    f.run("install");
    assert.deepEqual(read(installed), assembled);

    f.write(first, JSON.stringify({ policy: a }));
    f.write(personal, JSON.stringify({ policy: { manager_threads: base.manager_threads } }));
    assert.deepEqual(JSON.parse(f.run("workers").stdout).policy.schedules, a.schedules);
    fs.unlinkSync(personal);
    assert.deepEqual(JSON.parse(f.run("workers").stdout).policy.manager_threads, a.manager_threads);
    f.write(f.userConfig, JSON.stringify({ personal_skill: "example-workbench", policy: { manager_threads: [] } }));
    assert.deepEqual(JSON.parse(f.run("workers").stdout).policy.manager_threads, []);
  });

  test("personal worker fragments reject forbidden keys and invalid list entries", () => {
    const f = new Fixture();
    f.installOrchestration();
    const fragment = f.personalFile("workers.d/example.yml");
    const setup = new Setup(f.home);
    for (const [config, expected] of [
      [{ profiles: {}, policy: {} }, /unknown keys.*profiles/],
      [{ tiers: {}, policy: {} }, /unknown keys.*tiers/],
      [{ routing: {}, policy: {} }, /unknown keys.*routing/],
      [{ policy: { manager_models: [] } }, /unknown keys.*manager_models/],
      [{ policy: { chief_pm: {} } }, /unknown keys.*chief_pm/],
      [{ policy: { inbox_intake: false } }, /unknown keys.*inbox_intake/],
      [{ policy: { manager_result_checkpoint: "ostrom" } }, /unknown keys.*manager_result_checkpoint/],
      [{ policy: { max_auto_rework: 1 } }, /unknown keys.*max_auto_rework/],
      [{ policy: { manager_threads: "example-thread" } }, /manager_threads must be a list/],
      [{ policy: { manager_model_pairs: [{}] } }, /must contain nonblank thread and model IDs/],
      [{ policy: { schedules: [{ thread: "example-thread" }] } }, /name must be a nonblank string/],
      [{ version: 1, policy: {} }, /version must be 2/],
      [{ version: 2 }, /fragment policy must be a mapping/],
    ]) {
      f.write(fragment, JSON.stringify(config));
      assert.throws(() => setup.workersBundle(), (error) => {
        assert.ok(error.message.includes(fragment), error.message);
        assert.match(error.message, expected);
        return true;
      });
    }
  });

  test("inbox intake uses distinct addresses from the base worker policy", () => {
    const f = new Fixture();
    f.installOrchestration();
    const setup = new Setup(f.home);
    const chief = { environment: "example-env", thread: "example-chief" };
    const intake = { coordinator: { environment: "example-env", thread: "example-coordinator" } };
    const load = (config) => {
      f.write(f.overridePath, JSON.stringify(config));
      return setup.workersBundle();
    };
    assert.equal(load({}).base.policy.inbox_intake, undefined);
    assert.equal(load({ policy: { inbox_intake: false } }).base.policy.inbox_intake, false);
    assert.deepEqual(load({ policy: { chief_pm: chief, inbox_intake: intake } }).base.policy.inbox_intake, intake);
    assert.throws(() => load({ policy: { inbox_intake: intake } }), /requires a policy.chief_pm address/);
    assert.throws(() => load({ policy: { chief_pm: chief, inbox_intake: { coordinator: chief } } }), /distinct/);
    assert.throws(() => load({ policy: { inbox_intake: true } }), /inbox_intake.*mapping/);
    assert.throws(() => load({ policy: { inbox_intake: { coordinator: { ...intake.coordinator, thread: "two words" } } } }), /exact nonblank/);
    assert.throws(() => load({ policy: { inbox_intake: { coordinator: { ...intake.coordinator, thread: "-flag" } } } }), /exact nonblank/);
    assert.throws(() => load({ profiles: { example: { policy: { inbox_intake: false } } } }), /belongs in the base policy/);
    const routing = { chief: { allowed_senders: [intake.coordinator] }, failover: { audit: true } };
    assert.deepEqual(load({ policy: { chief_pm: chief }, routing }).base.routing, routing);
    assert.deepEqual(load({ routing: { chief: ["haiku"] } }).base.routing.chief, ["haiku"]);
    assert.throws(() => load({ routing }), /routing.chief requires policy.chief_pm/);
    assert.throws(() => load({ profiles: { example: { routing } } }), /belongs in base routing/);
    for (const allowed_senders of [[intake.coordinator, intake.coordinator], [{ ...intake.coordinator, thread: "a b" }],
      [{ ...intake.coordinator, thread: "a".repeat(257) }],
      Array.from({ length: 33 }, (_, index) => ({ environment: "env", thread: `caller-${index}` }))]) {
      assert.throws(() => load({ policy: { chief_pm: chief }, routing: { chief: { allowed_senders } } }), /allowed_senders/);
    }
    assert.throws(() => load({ policy: { chief_pm: chief }, routing: { ...routing, failover: { audit: "true" } } }), /failover.audit/);
  });

  test("install and status report missing tools for configured inbox rules", () => {
    const f = new Fixture();
    const noTool = path.join(f.temporary, "no-tool");
    const withTool = path.join(f.temporary, "with-tool");
    fs.mkdirSync(noTool);
    fs.mkdirSync(withTool);
    fs.writeFileSync(path.join(withTool, windows ? "ostrom.cmd" : "ostrom"), "", { mode: 0o700 });
    const env = { PATH: noTool, PATHEXT: ".CMD" };
    const status = (environment = env) => JSON.parse(f.run("status", [], true, environment).stdout);
    const install = (environment = env) => f.run("install", [], true, environment);
    assert.doesNotMatch(install().stderr, /ostrom/i);
    assert.deepEqual(status().policy_rule_dependency_warnings, []);

    f.installOrchestration();
    const configure = (config) => f.write(f.userConfig, JSON.stringify(config));
    configure({ policy: { manager_result_checkpoint: true } });
    assert.throws(() => new Setup(f.home).workersBundle(), /manager_result_checkpoint must be false or ostrom/);
    configure({ profiles: { example: { policy: { manager_result_checkpoint: "ostrom" } } } });
    assert.throws(() => new Setup(f.home).workersBundle(), /manager_result_checkpoint belongs in the base policy/);

    const chief = { environment: "example-env", thread: "example-chief" };
    const intake = { coordinator: { environment: "example-env", thread: "example-coordinator" } };
    const warning = (rule) => ({ action: "inbox.send", rule: `policy.${rule}`, tool: "ostrom" });
    configure({ policy: { chief_pm: chief, manager_result_checkpoint: false } });
    assert.doesNotMatch(install().stderr, /ostrom/i);
    assert.deepEqual(status().policy_rule_dependency_warnings, []);

    configure({ policy: { chief_pm: chief, inbox_intake: intake } });
    assert.match(install().stderr, /inbox\.send \(policy\.inbox_intake\) references ostrom/);
    assert.deepEqual(status().policy_rule_dependency_warnings, [warning("inbox_intake")]);

    configure({ policy: { chief_pm: chief, manager_result_checkpoint: "ostrom" } });
    assert.match(install().stderr, /inbox\.send \(policy\.manager_result_checkpoint\) references ostrom/);
    assert.deepEqual(status().policy_rule_dependency_warnings, [warning("manager_result_checkpoint")]);
    const humanStatus = spawnSync(process.execPath, [f.script, "--home", f.home, "status"], {
      encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: "", ...env },
    });
    assert.equal(humanStatus.status, 0, humanStatus.stdout + humanStatus.stderr);
    assert.match(humanStatus.stdout, /warning +Policy rule dependency: inbox\.send \(policy\.manager_result_checkpoint\) references ostrom/);

    const withOstrom = { ...env, PATH: withTool };
    assert.doesNotMatch(install(withOstrom).stderr, /ostrom/i);
    assert.deepEqual(status(withOstrom).policy_rule_dependency_warnings, []);
  });

  test("install compiles the distributed base rules and reports unavailable release provenance", () => {
    const f = new Fixture();
    f.installOrchestration();
    const setup = new Setup(f.home);
    const workers = path.join(f.state, "workers.json");
    const base = fs.readFileSync(setup.models, "utf8").replaceAll("\r\n", "\n")
      .replace(/^  rules:\n(?:^    .*\n)+/m, "");
    f.write(setup.models, base);
    const rule = {
      id: "schedule-worker-confirm", action: "schedule.write",
      when: { senderRole: "worker", scheduleOperation: ["create", "update"] },
      decide: "ask", reason: "Confirm a Worker schedule change.",
    };
    const setRules = (rules) => f.write(setup.models, base.replace(/^policy:$/m, `policy:\n  rules: ${JSON.stringify(rules)}`));
    const status = () => JSON.parse(f.run("status").stdout);

    f.run("install");
    assert.equal(f.json(workers).base.policy.rules, undefined);
    setRules([rule]);
    f.run("install", ["--antigravity", "--workspace", f.temporary]);
    assert.deepEqual(f.json(workers).base.policy.rules, [rule]);
    assert.deepEqual(f.json(workers).profiles.codex.policy.rules, [rule]);
    assert.deepEqual(JSON.parse(f.run("workers").stdout).policy.rules, [rule]);
    assert.equal(status().policy_rules_drift, "unknown");

    f.write(f.overridePath, JSON.stringify({ policy: { max_auto_rework: 0 } }));
    assert.equal(status().policy_rules_drift, "unknown");
    assert.match(status().resolved_workers, /^outdated/);
    f.run("install");
    const installed = f.json(workers);
    setRules([{ ...rule, when: {} }]);
    assert.match(f.run("install", [], false).stderr, /policy\.rules.*nonempty mapping/);
    assert.deepEqual(f.json(workers), installed);
  });

  test("verified rule references follow successful installs and report rules-only drift offline", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.nativeLock();
    const { models } = new Setup(f.home);
    const workers = path.join(f.state, "workers.json");
    const lockFile = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockFile);
    const skill = lock.skills["orchestrate-harnesses"] = {
      source: "onsager-ai/agent-workbench", sourceType: "github",
      skillPath: "skills/orchestrate-harnesses/SKILL.md", ref: "a".repeat(40), skillFolderHash: "c".repeat(40),
    };
    const base = fs.readFileSync(models, "utf8").replaceAll("\r\n", "\n")
      .replace(/^  rules:\n(?:^    .*\n)+/m, "");
    const rule = {
      id: "schedule-worker-confirm", action: "schedule.write",
      when: { senderRole: "worker" }, decide: "ask", reason: "Confirm a Worker schedule change.",
    };
    const nextRule = { ...rule, decide: "deny" };
    const rulesYaml = (rule) => base.replace(/^policy:$/m, `policy:\n  rules: ${JSON.stringify([rule])}`);
    const firstCommit = skill.ref;
    const nextCommit = "b".repeat(40);
    const remote = { [firstCommit]: rulesYaml(rule), [nextCommit]: rulesYaml(nextRule) };
    const urls = (commit) => `https://raw.githubusercontent.com/onsager-ai/agent-workbench/${commit}/skills/orchestrate-harnesses/workers.yml`;
    const calls = path.join(f.temporary, "reference-fetches");
    const preload = path.join(f.temporary, "reference-fixture.mjs");
    f.write(preload, `
import fs from "node:fs";
const releases = ${JSON.stringify(Object.fromEntries(Object.entries(remote).map(([commit, yaml]) => [urls(commit), yaml])))};
globalThis.fetch = async (url) => {
  fs.appendFileSync(${JSON.stringify(calls)}, url + "\\n");
  return new Response(releases[url] ?? null, { status: Object.hasOwn(releases, url) ? 200 : 404 });
};
`);
    const env = { NODE_OPTIONS: `--import=${pathToFileURL(preload)}` };
    const run = (command, args = [], ok = true) => f.run(command, args, ok, env);
    const status = () => {
      const report = JSON.parse(run("status").stdout);
      return [report.policy_rules_commit, report.policy_rules_drift];
    };
    const setSource = (commit, yaml, exit = 0) => {
      skill.commit = commit;
      skill.skillFolderHash = crypto.createHash("sha1").update(yaml).digest("hex");
      return f.fakeCommand(`
import fs from "node:fs";
fs.writeFileSync(staged(${JSON.stringify(lockFile)}), ${JSON.stringify(JSON.stringify(lock))});
fs.writeFileSync(staged(${JSON.stringify(models)}), ${JSON.stringify(yaml)});
process.exitCode = ${exit};
`);
    };

    f.write(models, remote[firstCommit]);
    f.write(lockFile, JSON.stringify(lock));
    run("install");
    assert.deepEqual(status(), [null, "unknown"]);
    assert.equal(f.stateJson().policy_rules_reference, undefined);
    assert.ok(!fs.existsSync(calls));

    const missingCommit = "d".repeat(40);
    skill.commit = missingCommit;
    f.write(lockFile, JSON.stringify(lock));
    run("install");
    assert.deepEqual(status(), [missingCommit, "unknown"]);
    assert.equal(f.stateJson().policy_rules_reference, undefined);

    skill.commit = firstCommit;
    f.write(lockFile, JSON.stringify(lock));
    assert.deepEqual(status(), [firstCommit, "unknown"]);
    f.write(models, remote[nextCommit]);
    run("install");
    assert.deepEqual(status(), [firstCommit, "unknown"]);
    const skillsCmd = setSource(firstCommit, remote[firstCommit]);
    const setup = spawnSync(process.execPath, [path.join(ROOT, "bin/awb.mjs"), "--home", f.home,
      "setup", "--skills-cmd", skillsCmd], { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: "", ...env } });
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    assert.deepEqual(status(), [firstCommit, "match"]);
    assert.deepEqual(f.stateJson().policy_rules_reference, { commit: firstCommit, rules: [rule] });

    f.write(f.overridePath, JSON.stringify({ policy: { max_auto_rework: 0 } }));
    assert.deepEqual(status(), [firstCommit, "match"]);
    const compiled = f.json(workers);
    const edited = f.json(workers);
    edited.profiles.codex.policy.rules = [];
    f.write(workers, JSON.stringify(edited));
    assert.deepEqual(status(), [firstCommit, "drift"]);
    f.write(workers, JSON.stringify(compiled));
    f.write(models, remote[nextCommit]);
    assert.deepEqual(status(), [firstCommit, "drift"]);
    run("install");
    assert.deepEqual(status(), [firstCommit, "drift"]);
    const installCalls = [missingCommit, firstCommit, firstCommit].map(urls);
    assert.deepEqual(fs.readFileSync(calls, "utf8").trimEnd().split("\n"), installCalls);

    const savedReference = f.stateJson().policy_rules_reference;
    const failed = setSource(nextCommit, remote[nextCommit], 7);
    assert.match(run("update", ["--skills-cmd", failed], false).stderr, /native skills update failed/);
    assert.deepEqual(f.stateJson().policy_rules_reference, savedReference);
    assert.deepEqual(status(), [firstCommit, "drift"]);
    assert.deepEqual(fs.readFileSync(calls, "utf8").trimEnd().split("\n"), installCalls);

    const installed = f.json(workers);
    const invalidUpdate = setSource(nextCommit, rulesYaml({ ...nextRule, when: {} }));
    assert.match(run("update", ["--skills-cmd", invalidUpdate], false).stderr, /policy\.rules.*nonempty mapping/);
    assert.deepEqual(f.stateJson().policy_rules_reference, savedReference);
    assert.deepEqual(f.json(workers), installed);

    const updated = setSource(nextCommit, remote[nextCommit]);
    run("update", ["--skills-cmd", updated]);
    assert.deepEqual(status(), [nextCommit, "match"]);
    const rollback = setSource(firstCommit, remote[firstCommit]);
    run("update", ["--skills-cmd", rollback]);
    assert.deepEqual(f.stateJson().policy_rules_reference, savedReference);
    assert.deepEqual(status(), [firstCommit, "match"]);
  });

  test("policy rules cannot be supplied by a personal skill, fragments, or profiles", () => {
    const f = new Fixture();
    f.installOrchestration();
    const personal = f.personalFile("workers.yml");
    const setup = new Setup(f.home);
    const config = JSON.stringify({ policy: { rules: [] } });
    for (const file of [personal, f.personalFile("workers.d/rules.yml")]) {
      f.write(file, config);
      assert.throws(() => setup.workersBundle(), /policy\.rules belongs in the distributed base|unknown keys in fragment policy: rules/);
      fs.unlinkSync(file);
    }
    f.write(f.overridePath, JSON.stringify({ profiles: { codex: { policy: { rules: [] } } } }));
    assert.throws(() => setup.workersBundle(), /policy\.rules belongs in the distributed base/);
    fs.unlinkSync(f.overridePath);
    const base = fs.readFileSync(setup.models, "utf8");
    f.write(setup.models, base.replace(/^profiles:$/m, "profiles:\n  example: {policy: {rules: []}}"));
    assert.throws(() => setup.workersBundle(), /policy\.rules belongs in the distributed base/);
  });

  test("personal worker fragments reject duplicate identities and identify both files", () => {
    const f = new Fixture();
    f.installOrchestration();
    const personal = f.personalFile("workers.yml");
    const first = f.personalFile("workers.d/a.yml");
    const last = f.personalFile("workers.d/z.yml");
    const setup = new Setup(f.home);
    const thread = "example-thread";
    const pair = { thread, model: "example/model" };
    const schedule = { thread, name: "Daily check", task_id: "example-task", schedule: { type: "fixed_time", timeOfDay: "09:00" } };
    for (const [key, base, duplicate, identity] of [
      ["manager_threads", thread, thread, "thread"],
      ["manager_model_pairs", pair, pair, "thread and model"],
      ["schedules", schedule, { ...schedule, name: "Another check", thread: "another-thread" }, "task_id"],
      ["schedules", schedule, { ...schedule, task_id: "another-task" }, "thread and name"],
      ["schedules", schedule, { thread, name: schedule.name, schedule: schedule.schedule }, "thread and name"],
    ]) {
      f.write(personal, JSON.stringify({ policy: { [key]: [base] } }));
      f.write(last, JSON.stringify({ policy: { [key]: [duplicate] } }));
      const conflictWith = (previous) => (error) => {
        assert.ok(error.message.includes(`duplicate policy.${key} ${identity}`), error.message);
        assert.ok(error.message.includes(last), error.message);
        assert.ok(error.message.includes(previous), error.message);
        return true;
      };
      assert.throws(() => setup.workersBundle(), conflictWith(personal));
      fs.renameSync(personal, first);
      assert.throws(() => setup.workersBundle(), conflictWith(first));
      fs.unlinkSync(first);
    }
  });

  test("personal worker fragments refuse symlinks that escape the personal skill", (t) => {
    const f = new Fixture();
    f.installOrchestration();
    const outside = path.join(f.temporary, "outside.yml");
    const fragment = f.personalFile("workers.d/linked.yml");
    const setup = new Setup(f.home);
    f.write(outside, "policy: {}\n");
    fs.mkdirSync(path.dirname(fragment), { recursive: true });
    try {
      f.linkEntry(outside, fragment);
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
      t.skip(`symlinks unavailable: ${error.code}`);
      return;
    }
    assert.throws(() => setup.workersBundle(), /unexpected file type or symlink/);
    fs.rmSync(fragment, { recursive: true });
    fs.rmdirSync(path.dirname(fragment));
    const outsideDirectory = path.join(f.temporary, "outside");
    fs.mkdirSync(outsideDirectory);
    fs.symlinkSync(outsideDirectory, path.dirname(fragment), windows ? "junction" : "dir");
    assert.throws(() => setup.workersBundle(), /unexpected file type or symlink/);
  });

  test("install and update regenerate workers.json when a personal fragment changes", () => {
    const f = new Fixture();
    f.installOrchestration();
    const fragment = f.personalFile("workers.d/example.yml");
    const installed = path.join(f.state, "workers.json");
    const config = (thread) => JSON.stringify({ policy: { manager_threads: [thread] } });
    f.write(fragment, config("example-original"));
    f.run("install");
    assert.deepEqual(f.json(installed).base.policy.manager_threads, ["example-original"]);
    f.write(fragment, config("example-edited"));
    f.run("install");
    assert.deepEqual(f.json(installed).base.policy.manager_threads, ["example-edited"]);
    f.nativeLock();
    const lockPath = path.join(f.home, ".agents/.skill-lock.json");
    const lock = f.json(lockPath);
    lock.skills["example-workbench"] = { source: "private/personal", sourceType: "git",
      sourceUrl: "https://example.invalid/private/personal.git", skillPath: "SKILL.md" };
    f.write(lockPath, JSON.stringify(lock));
    const command = f.fakeCommand('import fs from "node:fs";\n' +
      `fs.writeFileSync(staged(${JSON.stringify(fragment)}), ${JSON.stringify(config("example-refreshed"))});\n`);
    f.run("update", ["--skills-cmd", command]);
    assert.deepEqual(f.json(installed).base.policy.manager_threads, ["example-refreshed"]);
  });

  test("status detects Worker fragments added, edited, and removed after install", () => {
    const f = new Fixture();
    f.installOrchestration();
    const fragment = f.personalFile("workers.d/example.yml");
    const config = (thread) => JSON.stringify({ policy: { manager_threads: [thread] } });
    const status = () => JSON.parse(f.run("status").stdout).resolved_workers;
    f.run("install");
    assert.equal(status(), "applied");
    for (const change of [
      () => f.write(fragment, config("example-added")),
      () => f.write(fragment, config("example-edited")),
      () => fs.unlinkSync(fragment),
      () => f.write(f.personalFile("workers.yml"), config("example-personal")),
    ]) {
      change();
      assert.equal(status(), "outdated (run awb install to regenerate)");
      const readable = spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status"], {
        encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: "" },
      });
      assert.equal(readable.status, 0, readable.stdout + readable.stderr);
      assert.match(readable.stdout, /^action needed  Resolved Worker configuration: outdated .*awb install/m);
      f.run("install");
      assert.equal(status(), "applied");
    }
  });

  test("status uses the same local exception states and ordering in text and JSON", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const stateRoot = path.join(f.temporary, "exception-state");
    const stateEnv = { AGENT_WORKBENCH_STATE_HOME: stateRoot };
    const json = (state = stateEnv) => JSON.parse(f.run("status", [], true, state).stdout);
    const human = () => {
      const result = spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status"], {
        encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: "", ...stateEnv },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result.stdout;
    };
    assert.equal(Object.hasOwn(json(), "policy_exceptions"), false);
    assert.doesNotMatch(human(), /Policy exception/);

    const expires_at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const common = { rule: "chief-inbox", host: os.hostname(), uses: 1, expires_at,
      approval: "https://github.com/example/project/pull/42#pullrequestreview-123" };
    const exceptions = [
      { ...common, id: "active" },
      { ...common, id: "exhausted" },
      { ...common, id: "host-scope", host: "other-host.invalid", thread: "mcp:launch:example" },
      { ...common, id: "thread-scope", thread: "mcp:launch:example" },
      { ...common, id: "expired", host: "other-host.invalid", expires_at: "2020-01-01T00:00:00Z" },
      { ...common, id: "broken-claims", expires_at: "2020-01-01T00:00:00Z" },
      { ...common, id: "bad-uses", uses: 0 },
    ];
    const file = path.join(path.dirname(f.overridePath), "exceptions.yml");
    f.write(file, JSON.stringify({ version: 1, exceptions }));
    const claims = path.join(stateRoot, "agent-workbench", "exception-claims", "v1");
    fs.mkdirSync(path.join(claims, "exhausted", "1"), { recursive: true });
    f.write(path.join(claims, "broken-claims"), "");
    const expected = [
      ["broken-claims", "invalid"], ["bad-uses", "invalid"], ["expired", "expired"],
      ["host-scope", "scope-mismatched"], ["thread-scope", "scope-mismatched"],
      ["exhausted", "exhausted"], ["active", "active"],
    ];
    const rows = json().policy_exceptions;
    assert.deepEqual(rows.map(({ id, status }) => [id, status]), expected);
    assert.equal(rows.find(({ id }) => id === "host-scope").reason, undefined);
    assert.equal(rows.find(({ id }) => id === "thread-scope").reason, "no thread context");
    assert.equal(rows.at(-2).remaining_uses, 0);
    assert.equal(rows.at(-1).remaining_uses, 1);
    const text = human();
    assert.deepEqual([...text.matchAll(/^Policy exception ([a-z-]+): ([a-z-]+)/gm)].map(([, id, status]) => [id, status]), expected);
    assert.match(text, /^Policy exception thread-scope: scope-mismatched \(no thread context\)/m);
    assert.doesNotMatch(text, /^Policy exception host-scope:.*\(no thread context\)/m);
    assert.doesNotMatch(text, /pullrequestreview/);
    assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ version: 1, exceptions }));
    assert.deepEqual(fs.readdirSync(path.join(claims, "exhausted")), ["1"]);

    f.write(f.overridePath, JSON.stringify({ policy: { manager_threads: ["example-pending"] } }));
    const pending = json();
    assert.equal(pending.resolved_workers, "outdated (run awb install to regenerate)");
    assert.deepEqual(pending.policy_exceptions, rows);

    assert.deepEqual(json({ AGENT_WORKBENCH_STATE_HOME: "relative-awb-state", XDG_STATE_HOME: stateRoot }).policy_exceptions, rows);
    const defaultClaim = path.join(f.home, ".local", "state", "agent-workbench", "exception-claims", "v1", "active", "1");
    fs.mkdirSync(defaultClaim, { recursive: true });
    const fallback = json({ AGENT_WORKBENCH_STATE_HOME: "relative-awb-state", XDG_STATE_HOME: "relative-state" });
    assert.equal(fallback.policy_exceptions.find(({ id }) => id === "active").status, "exhausted");
  });

  test("human status totals past-day denials and shows breakdown only when verbose", () => {
    const f = new Fixture();
    f.run("install");
    const now = Date.now();
    const stateRoot = path.join(f.temporary, "state-root");
    const directory = path.join(stateRoot, "agent-workbench", "denials");
    const entries = [
      { time: new Date(now - 23 * 60 * 60 * 1000).toISOString(), host: "codex", rule: "protect-main", lane: "lane-one", reason: "private reason", transcript: "private transcript" },
      { time: new Date(now - 2 * 60 * 60 * 1000).toISOString(), host: "codex", rule: "protect-main", lane: "lane-two", call_id: "call_example", awb_version: "1.2.3" },
      { time: new Date(now - 60 * 60 * 1000).toISOString(), host: "claude", rule: "protect-main", config: "private config" },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", rule: "waived-rule", decision: "exception-used", origin: "user", scope: "host" },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", rule: "observed-rule", decision: "would-deny", origin: "repository", scope: "repository" },
      { time: new Date(now - 60 * 1000).toISOString(), host: "claude", rule: "delegation-tier", decision: "would-deny", group: "default", outcome: "override" },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", decision: "repository-warning", scope: "repository", warning: "legacy path" },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", schema: "awb-hook/v1", event_kind: "invocation", outcome: "allow", rule: null },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", schema: "awb-hook/v1", event_kind: "invocation", outcome: "block", rule: null },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", schema: "awb-hook/v1", event_kind: "rule", outcome: "warn", rule: "new-warning" },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", schema: "awb-hook/v1", event_kind: "rule", outcome: "override", rule: "new-override" },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", schema: "awb-hook/v1", event_kind: "rule",
        outcome: "override", group: "hard", rule: "l3-approval", decision: "approval-used", decision_ref: "decision:45" },
      { time: new Date(now - 60 * 1000).toISOString(), host: "codex", schema: "awb-hook/v1", event_kind: "rule", outcome: "block", rule: "new-block" },
      { time: new Date(now - 25 * 60 * 60 * 1000).toISOString(), host: "codex", rule: "too-old" },
      { time: new Date(now + 60 * 1000).toISOString(), host: "codex", rule: "future" },
    ];
    const files = new Map();
    for (const entry of entries) {
      const date = entry.time.slice(0, 10);
      const file = path.join(directory, `${date}.jsonl`);
      files.set(file, [...(files.get(file) ?? []), JSON.stringify(entry)]);
    }
    for (const [file, lines] of files) f.write(file, lines.join("\n") + "\n");
    const env = { ...process.env, XDG_CONFIG_HOME: "", AGENT_WORKBENCH_STATE_HOME: stateRoot };
    const textStatus = spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status"], { encoding: "utf8", env });
    assert.equal(textStatus.status, 0, textStatus.stdout + textStatus.stderr);
    assert.match(textStatus.stdout, /Recent policy denials \(past 24h\): 4$/m);
    assert.doesNotMatch(textStatus.stdout, /protect-main:/);
    assert.doesNotMatch(textStatus.stdout, /too-old|future|private reason|private transcript|private config/);
    const verbose = spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status", "--verbose"], { encoding: "utf8", env });
    assert.equal(verbose.status, 0, verbose.stdout + verbose.stderr);
    assert.match(verbose.stdout, /protect-main: 3 \(denials; harnesses: claude, codex\)/);
    assert.match(verbose.stdout, /lane lane-one: 1 denial/);
    assert.match(verbose.stdout, /lane lane-two: 1 denial/);
    assert.match(verbose.stdout, /new-block: 1 \(denial; harnesses: codex\)/);
    assert.match(verbose.stdout, /unlabeled lane: 2 denials/);
    assert.doesNotMatch(verbose.stdout, /too-old|future|waived-rule|observed-rule|delegation-tier|new-warning|new-override|l3-approval|decision:45|private reason|private transcript|private config|call_example|1\.2\.3/);
    const json = JSON.parse(f.run("status", [], true, { AGENT_WORKBENCH_STATE_HOME: stateRoot }).stdout);
    assert.equal(Object.hasOwn(json, "recent_denials"), false);
  });

  test("status keeps a same-day legacy denial visible alongside more than 9 MiB of clean invocation rows", () => {
    const f = new Fixture();
    f.run("install");
    const stateRoot = path.join(f.temporary, "state-root");
    const state = path.join(stateRoot, "agent-workbench");
    const env = { ...process.env, XDG_CONFIG_HOME: "", AGENT_WORKBENCH_STATE_HOME: stateRoot };
    const hook = spawnSync(f.nodeExecutable, [path.join(ORCHESTRATION, "scripts/policy-hook.mjs"), "--host", "copilot"], {
      input: JSON.stringify({ toolName: "bash", toolArgs: { command: "git status" }, cwd: f.temporary }),
      encoding: "utf8", env,
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout, "");
    const invocations = path.join(state, "invocations");
    const [name] = fs.readdirSync(invocations);
    const file = path.join(invocations, name);
    const clean = fs.readFileSync(file, "utf8");
    const invocation = JSON.parse(clean);
    assert.equal(invocation.schema, "awb-hook/v1");
    assert.equal(invocation.event_kind, "invocation");
    assert.equal(invocation.outcome, "allow");
    assert.equal(name, `${invocation.time.slice(0, 10)}.jsonl`);
    const denials = path.join(state, "denials", name);
    assert.equal(fs.existsSync(denials), false);
    f.write(denials, JSON.stringify({ time: invocation.time, host: "claude", rule: "legacy-block" }) + "\n");

    const limit = 9 * 1024 * 1024;
    const copies = Math.ceil(limit / Buffer.byteLength(clean));
    fs.appendFileSync(file, Array.from({ length: copies }, (_, index) => JSON.stringify({
      ...invocation, invocation_id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    }) + "\n").join(""));
    assert.ok(fs.statSync(file).size > limit);
    const status = spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status", "--verbose"], { encoding: "utf8", env });
    assert.equal(status.status, 0, status.stdout + status.stderr);
    assert.match(status.stdout, /^Recent policy denials \(past 24h\): 1$/m);
    assert.match(status.stdout, /legacy-block: 1 \(denial; harnesses: claude\)/);
  });

  test("status distinguishes missing, malformed, and unreadable denial logs", () => {
    const f = new Fixture();
    f.run("install");
    const stateRoot = path.join(f.temporary, "state-root");
    const env = { ...process.env, XDG_CONFIG_HOME: "", AGENT_WORKBENCH_STATE_HOME: stateRoot };
    const status = () => spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status"], { encoding: "utf8", env });
    assert.equal(status().status, 0);
    assert.doesNotMatch(status().stdout, /Recent policy denial/);

    const directory = path.join(stateRoot, "agent-workbench", "denials");
    fs.mkdirSync(directory, { recursive: true });
    assert.match(status().stdout, /^Recent policy denials \(past 24h\): none$/m);
    const today = new Date().toISOString().slice(0, 10);
    f.write(path.join(directory, `${today}.jsonl`), [
      "not-json",
      JSON.stringify({ time: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }),
      JSON.stringify({ time: new Date().toISOString(), rule: "missing-host" }),
    ].join("\n") + "\n");
    const malformed = status();
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.match(malformed.stdout, /Recent policy denials \(past 24h\): 0 \(incomplete\)/);

    fs.unlinkSync(path.join(directory, `${today}.jsonl`));
    fs.mkdirSync(path.join(directory, `${today}.jsonl`));
    const unreadable = status();
    assert.equal(unreadable.status, 0, unreadable.stderr);
    assert.match(unreadable.stdout, /Recent policy denials \(past 24h\): 0 \(incomplete\)/);
  });

  test("status tail-reads oversized daily logs and skips symlinked logs", (t) => {
    const f = new Fixture();
    f.run("install");
    const stateRoot = path.join(f.temporary, "state-root");
    const directory = path.join(stateRoot, "agent-workbench", "denials");
    const today = new Date().toISOString().slice(0, 10);
    const env = { ...process.env, XDG_CONFIG_HOME: "", AGENT_WORKBENCH_STATE_HOME: stateRoot };
    const status = () => spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status"], { encoding: "utf8", env });
    const recent = { time: new Date().toISOString(), host: "codex", rule: "tail-rule" };
    f.write(path.join(directory, `${today}.jsonl`), JSON.stringify({
      time: new Date().toISOString(), host: "codex", rule: "discarded", padding: "x".repeat(9 * 1024 * 1024),
    }) + "\n" + JSON.stringify(recent) + "\n");
    const oversized = status();
    assert.equal(oversized.status, 0, oversized.stdout + oversized.stderr);
    assert.match(oversized.stdout, /Recent policy denials \(past 24h\): 1 \(incomplete\)/);

    fs.unlinkSync(path.join(directory, `${today}.jsonl`));
    const outside = path.join(f.temporary, "outside.jsonl");
    f.write(outside, JSON.stringify({ ...recent, rule: "must-not-be-read" }) + "\n");
    try {
      f.linkEntry(outside, path.join(directory, `${today}.jsonl`));
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
      t.skip(`symlinks unavailable: ${error.code}`);
      return;
    }
    const symlinked = status();
    assert.equal(symlinked.status, 0, symlinked.stdout + symlinked.stderr);
    assert.match(symlinked.stdout, /Recent policy denials \(past 24h\): 0 \(incomplete\)/);
    assert.doesNotMatch(symlinked.stdout, /must-not-be-read/);
  });

  test("status reports invalid Worker fragments in JSON", () => {
    const f = new Fixture();
    f.installOrchestration();
    const config = "policy: {manager_threads: [example-thread]}";
    f.run("install");
    f.write(f.personalFile("workers.d/a.yml"), config);
    const fragment = f.personalFile("workers.d/b.yml");
    for (const [contents, problem] of [["policy: [", /invalid YAML/], [config, /duplicate policy\.manager_threads/]]) {
      f.write(fragment, contents);
      const result = f.run("status", [], false);
      const { resolved_workers } = JSON.parse(result.stdout);
      assert.match(resolved_workers, /^invalid \(/);
      assert.match(resolved_workers, problem);
      assert.match(resolved_workers, /awb install/);
      assert.match(result.stderr, problem);
    }
  });

  test("agents are generated for Claude roles by default", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const names = (directory) => fs.readdirSync(directory).map((name) => path.basename(name, ".md")).sort();
    const writable = ["haiku", "opus", "sonnet"];
    const generated = ["haiku", "haiku-review", "opus", "sonnet", "sonnet-review"];
    assert.deepEqual(names(path.dirname(f.agent("x"))), generated);
    const text = fs.readFileSync(f.agent("haiku"), "utf8");
    const worker = fs.readFileSync(path.join(ORCHESTRATION, "references/worker.md"), "utf8");
    assert.ok(text.startsWith("---\nname: haiku\n"));
    assert.ok(text.includes('model: "claude-haiku-5-5"\neffort: "medium"\ndisallowedTools: AskUserQuestion\n---\n'));
    assert.ok(text.includes("Managed by agent-workbench"));
    for (const name of writable) {
      const agent = fs.readFileSync(f.agent(name), "utf8");
      assert.ok(agent.includes("disallowedTools: AskUserQuestion\n"));
      assert.doesNotMatch(agent, /^tools:/m);
      assert.ok(!agent.includes("autoCompactWindow:"));
    }
    const tools = [
      "Read", "Grep", "Glob", "mcp__t3-code__pull_request_read", "mcp__t3-code__pull_request_list",
      "mcp__t3-code__read_pull_request_guide", "mcp__t3-code__list_thread_pull_requests", "mcp__t3-code__ci_logs",
      "mcp__t3-code__read_issue", "mcp__t3-code__list_issues", "mcp__t3-code__list_thread_issues",
      "mcp__t3-code__t3_project_read", "mcp__t3-code__t3_project_list",
      "mcp__t3-code__t3_worktree_status", "mcp__t3-code__t3_worktree_list",
    ];
    const effective = JSON.parse(f.run("workers").stdout);
    for (const model of ["haiku", "sonnet"]) {
      const name = `${model}-review`;
      const agent = fs.readFileSync(f.agent(name), "utf8");
      assert.ok(agent.includes(`model: "claude-${model}-5-5"\neffort: "medium"\n`));
      assert.equal(agent.match(/^tools: .*$/m)?.[0], `tools: ${tools.join(", ")}`);
      assert.equal(agent.match(/^disallowedTools: .*$/m)?.[0], "disallowedTools: AskUserQuestion, Bash, Write, Edit, NotebookEdit, MultiEdit");
      assert.equal(effective.tiers[name].access, "read-only");
      assert.deepEqual(effective.tiers[name].isolation, ["shared"]);
    }
    assert.ok(text.endsWith(worker));
    assert.deepEqual(Object.keys(f.stateJson().agents).sort(), generated);
    assert.ok("haiku" in JSON.parse(f.run("status").stdout).agents);
    assert.match(f.run("install").stdout, /no-op/);
  });

  test("Claude agent access cannot conflict across profiles", () => {
    const f = new Fixture();
    f.installOrchestration({ profiles: { codex: { tiers: { haiku: { access: "read-only" } } } } });
    const before = f.snapshot();
    assert.match(f.run("install", [], false).stderr, /tier haiku has different model\/route\/effort\/access across profiles/);
    assert.deepEqual(f.snapshot(), before);
  });

  test("worker_window is added to every generated Claude subagent", () => {
    const f = new Fixture();
    f.installOrchestration({ policy: { context: { worker_window: 150000 } } });
    f.run("install");
    const names = fs.readdirSync(path.dirname(f.agent("x"))).filter((name) => name.endsWith(".md"));
    assert.equal(names.length, 5);
    for (const name of names) {
      const text = fs.readFileSync(path.join(path.dirname(f.agent("x")), name), "utf8");
      assert.ok(text.includes("autoCompactWindow: 150000\n"));
    }
  });

  // Run desiredAgents in-process against a fake `magpie` on PATH, capturing stderr warnings.
  function inspectCatalog(f, { stdout = "", runnable = true, installed = true } = {}) {
    const bin = path.join(f.temporary, "bin");
    fs.rmSync(bin, { recursive: true, force: true });
    fs.mkdirSync(bin);
    const calls = path.join(f.temporary, "magpie-calls");
    if (installed) {
      const body = runnable ? `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
process.stdout.write(${JSON.stringify(stdout)});
` : "process.exit(37);";
      writeNodeTool(bin, "magpie", body);
    }
    const originalPath = process.env.PATH;
    const originalError = console.error;
    const warnings = [];
    process.env.PATH = [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
    console.error = (...args) => warnings.push(args.join(" "));
    try {
      new Setup(f.home).desiredAgents();
    } finally {
      process.env.PATH = originalPath;
      console.error = originalError;
    }
    const invocations = exists(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
    return { warnings: warnings.join("\n"), invocations };
  }

  test("catalog validation warns for unknown model and effort", () => {
    const f = new Fixture();
    f.installOrchestration({ profile: "codex", profiles: { codex: { tiers: {
      luna: { claude_route: "unknown/model", effort: "max" },
      terra: { claude_route: "known/model", effort: "xhigh" } } } } });
    const { warnings, invocations } = inspectCatalog(f, { stdout: "  known/model  Known Model  low/medium/high/max\n" });
    assert.match(warnings, /luna tier model 'unknown\/model' is absent/);
    assert.match(warnings, /terra tier effort 'xhigh' is not listed/);
    assert.deepEqual(invocations, ["models claude"]);
  });

  test("catalog validation matches routing-prefixed entries", () => {
    const f = new Fixture();
    f.installOrchestration({ profile: "codex", profiles: { codex: { tiers: {
      luna: { claude_route: "gateway/gpt-6-luna" },
      terra: { claude_route: "gateway/gpt-6.1-terra" },
      sol: { claude_route: "gateway/gpt-6.2-sol" } } } } });
    const { warnings } = inspectCatalog(f, { stdout:
      "  Routing groups\n" +
      "  auto/claude-haiku-5-5       Claude Haiku 5.5 · Wokey  low/medium\n" +
      "  hub/wokey/claude-sonnet-5-5 Claude Sonnet 5.5 · Wokey  medium/high\n" +
      "  claude/claude-opus-5-5      Claude Opus 5.5  low/medium/high\n" +
      "  gateway/gpt-6-luna    GPT-6 Luna  medium/high/max\n" +
      "  gateway/gpt-6.1-terra GPT-6.1 Terra  medium/high\n" +
      "  gateway/gpt-6.2-sol   GPT-6.2 Sol  medium/high\n" });
    assert.ok(!warnings.includes("is absent"));
    assert.ok(!warnings.includes("is not listed"));
  });

  test("catalog validation matches both Codex prefixes in either direction", () => {
    const f = new Fixture();
    f.installOrchestration({ profile: "codex", profiles: { codex: { tiers: {
      luna: { claude_route: "codex/gpt-6-luna" },
      terra: { claude_route: "onsager/codex/gpt-6.1-terra" },
      sol: { claude_route: "onsager/codex/gpt-6.2-sol", effort: "xhigh" } } } } });
    const { warnings } = inspectCatalog(f, { stdout:
      "auto/claude-haiku-5-5  Claude Haiku 5.5  low/medium\n" +
      "hub/wokey/claude-sonnet-5-5  Claude Sonnet 5.5  medium/high\n" +
      "claude/claude-opus-5-5  Claude Opus 5.5  low/medium/high\n" +
      "onsager/codex/gpt-6-luna  GPT-6 Luna  medium/high\n" +
      "codex/gpt-6.1-terra  GPT-6.1 Terra  medium/high\n" +
      "codex/gpt-6.2-sol  GPT-6.2 Sol  medium/high\n" });
    assert.equal(warnings, "warning: sol tier effort 'xhigh' is not listed for 'onsager/codex/gpt-6.2-sol' by magpie models claude");
  });

  test("catalog validation rejects unrelated prefixes for Codex routes", () => {
    const f = new Fixture();
    f.installOrchestration({ profile: "codex", profiles: { codex: { tiers: {
      luna: { claude_route: "codex/gpt-6-luna" },
      sol: { claude_route: "onsager/codex/gpt-6-luna" } } } } });
    const { warnings } = inspectCatalog(f, { stdout: "other/codex/gpt-6-luna  GPT-6 Luna  medium/high\n" });
    assert.match(warnings, /luna tier model 'codex\/gpt-6-luna' is absent/);
    assert.match(warnings, /sol tier model 'onsager\/codex\/gpt-6-luna' is absent/);
  });

  test("the documented neutral override generates aliases and supports a pinned fallback", () => {
    const f = new Fixture();
    const snippet = read(path.join(ROOT, "tests/fixtures/neutral-workers.yml")).toString("utf8");
    f.installOrchestration();
    f.write(f.userConfig, snippet);
    f.run("install");
    const workers = JSON.parse(f.run("workers").stdout);
    assert.equal(workers.profile, "neutral");
    const aliases = { fast: "haiku", standard: "sonnet", expert: "opus" };
    for (const [name, alias] of Object.entries(aliases)) {
      assert.ok(fs.readFileSync(f.agent(name), "utf8").includes(`model: "${alias}"\neffort: "medium"\n`));
    }
    assert.deepEqual(Object.keys(f.stateJson().agents).sort(), ["expert", "fast", "haiku", "haiku-review", "opus", "sonnet", "sonnet-review", "standard"]);
    const { warnings } = inspectCatalog(f, { stdout: ["haiku", "sonnet", "opus"]
      .map((alias) => `auto/claude-${alias}-5-5  Claude ${alias}  low/medium`).join("\n") });
    assert.equal(warnings, "");
    f.write(f.userConfig, snippet
      .replace("    ladder:", "      standard-backup: {harness: claude, model: gateway/fallback}\n    ladder:")
      .replace("tiers: [standard]", "tiers: [standard, standard-backup]"));
    f.run("install");
    assert.deepEqual(JSON.parse(f.run("workers").stdout).ladder[1].tiers, ["standard", "standard-backup"]);
    assert.ok(fs.readFileSync(f.agent("standard-backup"), "utf8").includes('model: "gateway/fallback"\n'));
  });

  test("catalog validation skips when magpie is absent", () => {
    const f = new Fixture();
    f.installOrchestration();
    const { warnings, invocations } = inspectCatalog(f, { installed: false });
    assert.equal(warnings, "");
    assert.deepEqual(invocations, []);
  });

  test("catalog validation failure is non-fatal", () => {
    const f = new Fixture();
    f.installOrchestration();
    const { warnings } = inspectCatalog(f, { runnable: false });
    assert.match(warnings, /magpie catalog unavailable; tier validation skipped/);
  });

  test("the installer validates Manager model lists and resolves profile inheritance", () => {
    const f = new Fixture();
    f.installOrchestration();
    const manager_models = ["example/manager-model"];
    const configure = (value) => f.write(f.userConfig, JSON.stringify({ policy: { manager_models: value } }));
    configure(manager_models);
    f.run("install");
    const installed = () => f.json(path.join(f.state, "workers.json"));
    assert.deepEqual(installed().base.policy.manager_models, manager_models);
    assert.deepEqual(installed().profiles.codex.policy.manager_models, manager_models);

    f.write(f.userConfig, JSON.stringify({
      policy: { manager_models }, profiles: { codex: { policy: { manager_models: [] } } },
    }));
    f.run("install");
    assert.deepEqual(installed().base.policy.manager_models, manager_models);
    assert.deepEqual(installed().profiles.codex.policy.manager_models, []);

    for (const value of [null, {}, "example/manager-model", [null], [42], [""], [" \t"]]) {
      configure(value);
      assert.match(f.run("install", [], false).stderr, /policy\.manager_models must be a list of nonblank model strings/);
    }
  });

  test("the installer validates Manager thread lists and resolves profile inheritance", () => {
    const f = new Fixture();
    f.installOrchestration();
    const manager_threads = ["example-t3-thread"];
    const configure = (value) => f.write(f.userConfig, JSON.stringify({ policy: { manager_threads: value } }));
    configure(manager_threads);
    f.run("install");
    const installed = () => f.json(path.join(f.state, "workers.json"));
    assert.deepEqual(installed().base.policy.manager_threads, manager_threads);
    assert.deepEqual(installed().profiles.codex.policy.manager_threads, manager_threads);

    for (const value of [null, {}, "example-t3-thread", [null], [42], [""], [" \t"]]) {
      configure(value);
      assert.match(f.run("install", [], false).stderr, /policy\.manager_threads must be a list of nonblank T3 thread ID strings/);
    }
  });

  test("the installer defaults and validates observer thread lists and resolves profile inheritance", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const installed = () => f.json(path.join(f.state, "workers.json"));
    assert.deepEqual(installed().base.policy.observer_threads, []);
    assert.deepEqual(installed().profiles.codex.policy.observer_threads, []);

    const configure = (value, profiles) => f.write(f.userConfig, JSON.stringify({ policy: { observer_threads: value }, profiles }));
    const threads = ["example-observer-thread"];
    configure(threads);
    f.run("install");
    assert.deepEqual(installed().base.policy.observer_threads, threads);
    assert.deepEqual(installed().profiles.codex.policy.observer_threads, threads);

    configure(threads, { codex: { policy: { observer_threads: [] } } });
    f.run("install");
    assert.deepEqual(installed().profiles.codex.policy.observer_threads, []);

    for (const value of [null, {}, "example-observer-thread", [null], [42], [""], [" \t"]]) {
      configure(value);
      assert.match(f.run("install", [], false).stderr, /policy\.observer_threads must be a list of nonblank T3 thread ID strings/);
    }
  });

  test("the installer validates Manager model pairs and resolves profile inheritance", () => {
    const f = new Fixture();
    f.installOrchestration();
    const pair = { thread: "example-thread", model: "example/trial-model" };
    const configure = (value, profiles) => f.write(f.userConfig, JSON.stringify({
      policy: { manager_model_pairs: value }, profiles,
    }));
    configure([pair]);
    f.run("install");
    const installed = () => f.json(path.join(f.state, "workers.json"));
    assert.deepEqual(installed().base.policy.manager_model_pairs, [pair]);
    assert.deepEqual(installed().profiles.codex.policy.manager_model_pairs, [pair]);

    configure([pair], { codex: { policy: { manager_model_pairs: [] } } });
    f.run("install");
    assert.deepEqual(installed().base.policy.manager_model_pairs, [pair]);
    assert.deepEqual(installed().profiles.codex.policy.manager_model_pairs, []);

    for (const value of [null, pair, [null], [{ model: pair.model }],
      [{ ...pair, model: " " }], [{ ...pair, thread: " trial" }], [{ ...pair, extra: true }]]) {
      configure(value);
      assert.match(f.run("install", [], false).stderr, /policy\.manager_model_pairs/);
    }
  });

  test("the installer validates fixed one-shot jobs in the base policy", () => {
    const f = new Fixture();
    f.installOrchestration();
    const job = {
      id: "example-once", host: "example-host", parent_thread: "example-manager", cwd: "/tmp",
      argv: ["/usr/bin/true"], cpu_quota_percent: 25, timeout_s: 60, expires_at: "2999-12-01T00:00:00Z",
    };
    const configure = (config) => f.write(f.userConfig, JSON.stringify(config));
    configure({ policy: { one_shot_jobs: [job] } });
    f.run("install");
    const installed = f.json(path.join(f.state, "workers.json"));
    assert.deepEqual(installed.base.policy.one_shot_jobs, [job]);
    assert.deepEqual(installed.base.policy.one_shot_thermal_hosts, []);
    configure({ policy: { one_shot_jobs: [job], one_shot_thermal_hosts: [job.host] } });
    f.run("install");
    assert.deepEqual(f.json(path.join(f.state, "workers.json")).base.policy.one_shot_thermal_hosts, [job.host]);
    for (const config of [
      { profiles: { codex: { policy: { one_shot_thermal_hosts: [job.host] } } } },
      ...[null, job.host, ["example.host"]].map((one_shot_thermal_hosts) => ({ policy: { one_shot_thermal_hosts } })),
    ]) {
      configure(config);
      assert.match(f.run("install", [], false).stderr, /policy\.one_shot_thermal_hosts/);
    }
    for (const config of [
      { profiles: { codex: { policy: { one_shot_jobs: [job] } } } },
      ...[[job, job], [{ ...job, argv: ["relative"] }], [{ ...job, cwd: "relative" }],
        [{ ...job, timeout_s: 0 }], [{ ...job, expires_at: "invalid" }],
        [{ ...job, cpu_quota_percent: 101 }], [{ ...job, quota: 30 }]].map((one_shot_jobs) => ({ policy: { one_shot_jobs } })),
    ]) {
      configure(config);
      assert.match(f.run("install", [], false).stderr, /policy\.one_shot_jobs/);
    }
  });

  test("only valid T3 schedule entries are accepted by the installer", () => {
    const f = new Fixture();
    f.installOrchestration();
    const bundle = () => new Setup(f.home).workersBundle();
    assert.equal(bundle().base.policy.schedules, undefined);

    const interval = { name: "Hourly check", thread: "thread-1", schedule: { type: "interval", everyMs: 60000 } };
    const fixed = { name: "Daily check", thread: "thread-2",
      schedule: { type: "fixed_time", timeOfDay: "08:30", weekdays: [0, 6] } };
    const daily = { ...fixed, task_id: "task-1", fresh_session: true,
      schedule: { type: "fixed_time", timeOfDay: "09:00" } };
    const once = { name: "One-time check", thread: "thread-1",
      schedule: { type: "once", runAt: "2027-01-15T09:00:00Z" } };
    const onceWithOffset = { ...once, name: "Leap-day check",
      schedule: { ...once.schedule, runAt: "2028-02-29T09:00:00.123+05:30" } };
    const schedules = [interval, { ...fixed, fresh_session: false }, daily, once, onceWithOffset];
    const configure = (value) => f.write(f.userConfig, JSON.stringify({ policy: { schedules: value } }));
    configure(schedules);
    f.run("install");
    assert.deepEqual(f.json(path.join(f.state, "workers.json")).profiles.codex.policy.schedules, schedules);

    for (const value of [null, {}, [null], [{ ...interval, name: " " }], [{ ...interval, thread: 42 }],
      [{ ...interval, extra: true }], [{ name: "check", thread: "thread-1" }]]) {
      configure(value);
      assert.throws(() => bundle(), /policy\.schedules/, JSON.stringify(value));
    }
    for (const schedule of [
      { type: "interval" }, { type: "interval", everyMs: 59999 },
      { type: "interval", everyMs: "60000" }, { ...interval.schedule, timeOfDay: "09:00" },
      { type: "fixed_time" }, { ...fixed.schedule, timeOfDay: "24:00" },
      { ...fixed.schedule, weekdays: [7] }, { ...fixed.schedule, weekdays: "weekdays" },
      { type: "webhook" }, { ...once.schedule, everyMs: 60000 },
    ]) {
      configure([{ ...interval, schedule }]);
      assert.throws(() => bundle(), /policy\.schedules|everyMs/, JSON.stringify(schedule));
    }
    for (const everyMs of ["60000.5", "60000.0"]) {
      f.write(f.userConfig, `policy:
  schedules:
    - name: Hourly check
      thread: thread-1
      schedule:
        type: interval
        everyMs: ${everyMs}
`);
      assert.throws(() => bundle(), /everyMs must be an integer/, everyMs);
    }
    for (const runAt of [undefined, 42, "", "not a date", "2027-01-15", "2027-01-15T09:00:00",
      "2027-02-29T09:00:00Z", "2027-01-15T24:00:00Z", "2027-01-15T09:00:00+24:00", "2027-01-15T09:00:00Z\n"]) {
      configure([{ ...once, schedule: { ...once.schedule, runAt } }]);
      assert.throws(() => bundle(), /schedule\.runAt must be an ISO 8601 timestamp/, JSON.stringify(runAt));
    }
    for (const task_id of [null, 42, "", " "]) {
      configure([{ ...interval, task_id }]);
      assert.throws(() => bundle(), /task_id must be a nonblank string/);
    }
    for (const fresh_session of [null, 1, "true"]) {
      configure([{ ...interval, fresh_session }]);
      assert.throws(() => bundle(), /fresh_session must be a boolean/);
    }
    // Keep the YAML literal intact; a JavaScript numeric literal rounds before serialization.
    f.write(f.userConfig, JSON.stringify({ policy: { schedules: [interval] } }).replace("60000", "9007199254740993"));
    assert.throws(() => bundle(), /everyMs must be a safe integer/);
  });

  test("no agents without orchestration skill", () => {
    const f = new Fixture();
    const result = f.run("install");
    assert.match(result.stdout, /not installed/);
    assert.ok(!exists(path.dirname(f.agent("x"))));
  });

  test("codex profile routes only with override", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.write(f.userConfig, "profile: codex\n");
    f.run("install");
    const names = () => fs.readdirSync(path.dirname(f.agent("x"))).map((name) => path.basename(name, ".md")).sort();
    assert.deepEqual(names(), ["haiku", "haiku-review", "opus", "sonnet", "sonnet-review"]);
    const route = "gateway/gpt-6-luna";
    f.write(f.userConfig, JSON.stringify({ profile: "codex", profiles: { codex: { tiers: { luna: { claude_route: route } } } } }));
    f.run("install");
    const text = fs.readFileSync(f.agent("luna"), "utf8");
    assert.ok(text.includes(`model: "${route}"\neffort: "medium"\n`));
    assert.ok(text.includes("gpt-6-luna via configured gateway"));
    f.write(f.userConfig, JSON.stringify({ profile: "codex" }));
    f.run("install");
    assert.ok(!exists(f.agent("luna")));
    assert.ok(exists(f.agent("opus")));
    assert.ok(!("luna" in f.stateJson().agents));
  });

  test("foreign agent file conflicts and is preserved", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.write(f.agent("haiku"), "mine\n");
    f.write(f.agent("custom"), "custom\n");
    assert.match(f.run("install", [], false).stderr, /foreign Claude agent/);
    assert.deepEqual(read(f.agent("haiku")), Buffer.from("mine\n"));
    assert.ok(!exists(f.launcher));
    fs.unlinkSync(f.agent("haiku"));
    f.run("install");
    assert.deepEqual(read(f.agent("custom")), Buffer.from("custom\n"));
    f.run("uninstall");
    assert.deepEqual(read(f.agent("custom")), Buffer.from("custom\n"));
  });

  test("edited owned agent conflicts", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const edited = cat(read(f.agent("opus")), "personal\n");
    fs.writeFileSync(f.agent("opus"), edited);
    for (const command of ["install", "status", "uninstall"]) assert.match(f.run(command, [], false).stderr, /edited/);
    const jsonStatus = f.run("status", ["--json"], false);
    assert.match(jsonStatus.stdout, /\"agents_error\"/);
    assert.deepEqual(read(f.agent("opus")), edited);
    assert.ok(exists(f.launcher));
  });

  test("uninstall removes owned agents", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    f.write(f.agent("custom"), "custom\n");
    f.run("uninstall");
    assert.deepEqual(fs.readdirSync(path.dirname(f.agent("x"))), ["custom.md"]);
  });

  test("policy hooks install, status and uninstall preserve foreign entries", () => {
    const f = new Fixture();
    f.installOrchestration();
    const settingsPath = path.join(f.home, ".claude/settings.json");
    const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "personal-hook" }] };
    f.write(settingsPath, JSON.stringify({ model: "personal", hooks: { PreToolUse: [foreign], Stop: [{ hooks: [] }] }, env: { OTHER: "yes" } }));
    f.run("install");
    let settings = f.json(settingsPath);
    assert.deepEqual(Object.keys(settings), ["model", "hooks", "env", "autoCompactWindow"]);
    const entries = settings.hooks.PreToolUse;
    assert.deepEqual(entries[0], foreign);
    assert.deepEqual(entries.slice(1).map((entry) => entry.matcher),
      [".*"]);
    assert.deepEqual(settings.hooks.UserPromptSubmit, [{ hooks: [f.claudeHandler] }]);
    assert.deepEqual(settings.hooks.PostToolUse, [
      { matcher: "Agent|Task", hooks: [f.claudeHandler] },
      { matcher: "^mcp__t3[-_]code(?:_direct)?__t3_thread_send$", hooks: [f.claudeHandler] },
    ]);
    const stopEntry = settings.hooks.Stop.at(-1);
    assert.deepEqual(stopEntry, { hooks: [f.claudeHandler] });
    for (const entry of entries.slice(1)) {
      assert.deepEqual(entry.hooks, [f.claudeHandler]);
      if (!windows) fs.accessSync(f.hook, fs.constants.X_OK);
    }
    assert.deepEqual(f.stateJson().hooks, [
      ...entries.slice(1).map((entry) => ({ ...entry, key: `PreToolUse:${entry.matcher}` })),
      { ...settings.hooks.UserPromptSubmit[0], key: "UserPromptSubmit" },
      ...settings.hooks.PostToolUse.map((entry) => ({ ...entry, key: `PostToolUse:${entry.matcher}` })),
      { ...stopEntry, key: "Stop" },
    ]);
    assert.deepEqual(JSON.parse(f.run("status").stdout).hooks, {
      ".*": "applied", UserPromptSubmit: "applied",
      "PostToolUse:Agent|Task": "applied",
      "PostToolUse:^mcp__t3[-_]code(?:_direct)?__t3_thread_send$": "applied", Stop: "applied",
    });
    const postEntries = settings.hooks.PostToolUse;
    settings.hooks.PostToolUse = [];
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const missing = JSON.parse(f.run("status").stdout).hooks;
    assert.equal(missing["PostToolUse:Agent|Task"], "missing");
    assert.equal(missing["PostToolUse:^mcp__t3[-_]code(?:_direct)?__t3_thread_send$"], "missing");
    f.run("install");
    assert.deepEqual(f.json(settingsPath).hooks.PostToolUse, postEntries);
    const before = f.snapshot();
    assert.match(f.run("install").stdout, /no-op/);
    assert.deepEqual(f.snapshot(), before);
    f.run("uninstall");
    settings = f.json(settingsPath);
    assert.deepEqual(settings.hooks, { PreToolUse: [foreign], UserPromptSubmit: [], PostToolUse: [], Stop: [{ hooks: [] }] });
    assert.equal(settings.model, "personal");
    assert.deepEqual(settings.env, { OTHER: "yes" });
  });

  test("older Claude hook ownership upgrades on reinstall", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const settingsPath = path.join(f.home, ".claude/settings.json");
    const statePath = path.join(f.state, "state.json");
    const fresh = f.stateJson();
    const settings = f.json(settingsPath);
    const post = fresh.hooks.find((entry) => entry.key === "PostToolUse:Agent|Task");
    const older = fresh.hooks.filter((entry) => !entry.key.startsWith("PostToolUse:") && entry.key !== "UserPromptSubmit");
    const olderSettings = { ...settings.hooks };
    delete olderSettings.PostToolUse;
    delete olderSettings.UserPromptSubmit;
    const splitSettings = { ...settings.hooks, PostToolUse: settings.hooks.PostToolUse.filter((entry) => entry.matcher === post.matcher) };
    delete splitSettings.UserPromptSubmit;
    for (const split of [false, true]) {
      f.write(statePath, JSON.stringify({ ...fresh, hooks: older, ...(split ? { post_hooks: [post] } : {}) }));
      f.write(settingsPath, JSON.stringify({ ...settings, hooks: split ? splitSettings : olderSettings }));
      const status = JSON.parse(f.run("status").stdout).hooks;
      assert.equal(status[".*"], "applied");
      assert.equal(status.Stop, "applied");
      assert.equal(status["PostToolUse:Agent|Task"], split ? "applied" : undefined);
      assert.equal(status["PostToolUse:^mcp__t3[-_]code(?:_direct)?__t3_thread_send$"], undefined);
      f.run("install");
      const upgraded = f.stateJson();
      assert.deepEqual(upgraded.hooks, fresh.hooks);
      assert.ok(!Object.hasOwn(upgraded, "post_hooks"));
      assert.deepEqual(f.json(settingsPath).hooks, settings.hooks);
    }
  });

  test("policy hook runs through its shebang without the setup skill", { skip: windows }, () => {
    const f = new Fixture();
    f.installOrchestration();
    fs.rmSync(f.skill, { recursive: true });
    const result = spawnSync(f.hook, ["--workers", path.join(f.state, "workers.json")], {
      input: JSON.stringify({ tool_name: "Read", tool_input: {} }), encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  });

  test("policy hooks edited owned entry is kept and canonical reapplied", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const settingsPath = path.join(f.home, ".claude/settings.json");
    const settings = f.json(settingsPath);
    const canonical = settings.hooks.PreToolUse[0];
    const edited = JSON.parse(JSON.stringify(canonical));
    edited.hooks[0].command = "edited-hook";
    settings.hooks.PreToolUse[0] = edited;
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    assert.deepEqual(JSON.parse(f.run("status").stdout).hooks, {
      ".*": "missing", UserPromptSubmit: "applied",
      "PostToolUse:Agent|Task": "applied",
      "PostToolUse:^mcp__t3[-_]code(?:_direct)?__t3_thread_send$": "applied", Stop: "applied",
    });
    f.run("install");
    const reapplied = f.json(settingsPath).hooks.PreToolUse;
    assert.ok(reapplied.some((entry) => isDeepStrictEqual(entry, edited)));
    assert.ok(reapplied.some((entry) => isDeepStrictEqual(entry, canonical)));
    f.run("uninstall");
    assert.deepEqual(f.json(settingsPath).hooks.PreToolUse, [edited]);
  });

  test("policy hooks duplicated owned entry conflicts", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const settingsPath = path.join(f.home, ".claude/settings.json");
    const settings = f.json(settingsPath);
    for (const event of ["PreToolUse", "PostToolUse"]) {
      settings.hooks[event].push(settings.hooks[event][0]);
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      const data = read(settingsPath);
      assert.match(f.run("install", [], false).stderr, /duplicated/);
      assert.deepEqual(read(settingsPath), data);
      settings.hooks[event].pop();
    }
  });

  test("preexisting identical policy hook is not owned", () => {
    const f = new Fixture();
    f.installOrchestration();
    const settingsPath = path.join(f.home, ".claude/settings.json");
    const foreign = { matcher: "Bash", hooks: [f.claudeHandler] };
    f.write(settingsPath, JSON.stringify({ hooks: { PreToolUse: [foreign] } }));
    f.run("install");
    const saved = f.stateJson().hooks;
    assert.deepEqual(saved.map((entry) => entry.key), [
      "PreToolUse:.*", "UserPromptSubmit", "PostToolUse:Agent|Task",
      "PostToolUse:^mcp__t3[-_]code(?:_direct)?__t3_thread_send$", "Stop",
    ]);
    f.run("uninstall");
    const hooks = f.json(settingsPath).hooks;
    assert.deepEqual(hooks.PreToolUse, [foreign]);
    assert.deepEqual(hooks.Stop, []);
  });

  test("policy hooks removed when orchestration is removed", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    fs.rmSync(path.join(f.home, ".agents/skills/orchestrate-harnesses"), { recursive: true });
    f.run("install");
    assert.deepEqual(f.stateJson().hooks, []);
    assert.deepEqual(f.json(path.join(f.home, ".claude/settings.json")).hooks,
      { PreToolUse: [], UserPromptSubmit: [], PostToolUse: [], Stop: [] });
  });

  test("policy hooks invalid configuration conflicts without writes", () => {
    const f = new Fixture();
    f.installOrchestration();
    const settingsPath = path.join(f.home, ".claude/settings.json");
    const data = Buffer.from('{"hooks":{"PreToolUse":{}}}');
    f.write(settingsPath, data);
    assert.match(f.run("install", [], false).stderr, /invalid Claude hooks/);
    assert.deepEqual(read(settingsPath), data);
    assert.ok(!exists(path.join(f.state, "state.json")));
  });

  const codexHandler = (f) => ({ type: "command", command: f.codexHookCommand, timeout: 30 });
  const codexEnvironmentMatcher = "^mcp__t3_code(?:_direct)?__t3_environment_(?:un)?link$";
  const codexWakeMatchers = ["^mcp__t3_code(?:_direct)?__run_scheduled_task_now$", "^ScheduleWakeup$"];
  const codexDeleteMatcher = "^mcp__t3_code(?:_direct)?__delete_scheduled_task$";
  const CODEX_MATCHERS = ["Agent|spawn_agent", "Bash", "mcp__t3_code__delegate_task", "mcp__t3_code__t3_thread_send", "mcp__t3_code__t3_thread_launch", "mcp__t3_code__t3_thread_configure", "mcp__t3_code__schedule_task", "mcp__t3_code__create_threads", "mcp__t3_code__watch_pull_request", "mcp__t3_code__preview_.*", "mcp__t3_code__t3_preview_.*", "mcp__t3_code_direct__(preview_|t3_preview_).*", "^apply_patch$",
    "^mcp__t3_code_direct__(delegate_task|t3_thread_launch|t3_thread_configure|create_threads|schedule_task)$",
    "^mcp__t3_code_direct__watch_pull_request$", "^exec_command$", "^mcp__t3_code_direct__t3_thread_send$", "^mcp__t3_code__tool_call$",
    "^mcp__t3_code_direct__tool_call$", "mcp__t3_code__t3_thread_(list|read)", "^mcp__t3_code_direct__t3_thread_(list|read)$",
    "^(?:mcp__t3_code(?:_direct)?__)?request_secret$"];
  if (windows) CODEX_MATCHERS.push("^(PowerShell|powershell)$");
  CODEX_MATCHERS.push(codexEnvironmentMatcher, ...codexWakeMatchers, codexDeleteMatcher);
  const CODEX_LABELS = [...CODEX_MATCHERS, "Stop", "UserPromptSubmit"];
  const codexStatuses = (status) => Object.fromEntries(CODEX_LABELS.map((label) => [label, status]));
  const withoutCodexTrust = (text) => text.replace(/\n\[hooks\.state\.[\s\S]*$/, "");

  test("codex hooks install, status and uninstall preserve foreign entries", () => {
    const f = new Fixture();
    f.installOrchestration();
    const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "personal-hook" }] };
    const foreignPrompt = { hooks: [{ type: "command", command: "personal-prompt-hook" }] };
    f.write(f.codexHooksPath, JSON.stringify({ note: "keep", hooks: { PreToolUse: [foreign], SessionStart: [], UserPromptSubmit: [foreignPrompt] } }));
    f.run("install");
    let file = f.json(f.codexHooksPath);
    assert.deepEqual(Object.keys(file), ["note", "hooks"]);
    assert.deepEqual(Object.keys(file.hooks), ["PreToolUse", "SessionStart", "UserPromptSubmit", "Stop"]);
    assert.deepEqual(file.hooks.PreToolUse[0], foreign);
    assert.deepEqual(file.hooks.PreToolUse.slice(1).map((entry) => entry.matcher), CODEX_MATCHERS);
    for (const entry of file.hooks.PreToolUse.slice(1)) assert.deepEqual(entry.hooks, [codexHandler(f)]);
    assert.deepEqual(file.hooks.Stop, [{ hooks: [codexHandler(f)] }]);
    const prompt = { hooks: [codexHandler(f)] };
    assert.deepEqual(file.hooks.UserPromptSubmit, [foreignPrompt, prompt]);
    assert.deepEqual(f.stateJson().codex_hooks, [...file.hooks.PreToolUse.slice(1), file.hooks.Stop[0],
      { ...prompt, event: "UserPromptSubmit" }]);
    assert.deepEqual(f.stateJson().hooks.length, 5);
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_hooks, codexStatuses("applied"));
    const before = f.snapshot();
    assert.match(f.run("install").stdout, /no-op/);
    assert.deepEqual(f.snapshot(), before);
    f.run("uninstall");
    file = f.json(f.codexHooksPath);
    assert.deepEqual(file.hooks, { PreToolUse: [foreign], SessionStart: [], UserPromptSubmit: [foreignPrompt], Stop: [] });
    assert.equal(file.note, "keep");
  });

  test("new Codex tools match one owned hook each", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const matchers = f.json(f.codexHooksPath).hooks.PreToolUse.map(({ matcher }) => new RegExp(matcher));
    for (const name of ["Bash", "exec_command", "apply_patch", ...(windows ? ["PowerShell", "powershell"] : []), "mcp__t3_code_direct__preview_open",
      "mcp__t3_code_direct__t3_preview_list", "request_secret", "ScheduleWakeup", ...["delegate_task", "t3_thread_launch", "t3_thread_configure",
        "create_threads", "schedule_task", "run_scheduled_task_now", "delete_scheduled_task", "watch_pull_request", "t3_thread_send",
        "t3_environment_link", "t3_environment_unlink",
        "tool_call", "t3_thread_list", "t3_thread_read", "request_secret"]
        .flatMap((tool) => [`mcp__t3_code__${tool}`, `mcp__t3_code_direct__${tool}`])]) {
      assert.equal(matchers.filter((matcher) => matcher.test(name)).length, 1, name);
    }
    for (const name of ["mcp__t3_code__t3_environment_links", "mcp__t3_code_direct__t3_environment_links",
      "mcp__other__tool_call"]) {
      assert.equal(matchers.filter((matcher) => matcher.test(name)).length, 0, name);
    }
  });

  test("install keeps retired Codex matchers and the original handlers for existing owned matchers", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const hooks = f.json(f.codexHooksPath);
    const state = f.stateJson();
    const retired = { matcher: "Read|Grep|Glob", hooks: [codexHandler(f)] };
    hooks.hooks.PreToolUse.push(retired);
    state.codex_hooks.splice(CODEX_MATCHERS.length, 0, retired);
    for (const entry of [hooks.hooks.PreToolUse[0], hooks.hooks.Stop[0], hooks.hooks.UserPromptSubmit[0],
      ...state.codex_hooks.filter((entry) => !entry.matcher || entry.matcher === CODEX_MATCHERS[0])]) {
      entry.hooks[0].timeout = 45;
    }
    const before = Buffer.from(JSON.stringify(hooks));
    f.write(f.codexHooksPath, before);
    f.write(path.join(f.state, "state.json"), JSON.stringify(state));
    f.run("install");
    assert.deepEqual(read(f.codexHooksPath), before);
    assert.deepEqual(f.stateJson().codex_hooks, state.codex_hooks);
  });

  test("install appends new Codex tool hooks without shifting existing entries", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const file = f.json(f.codexHooksPath);
    const state = f.stateJson();
    const existing = file.hooks.PreToolUse;
    const appended = existing.pop();
    assert.equal(appended.matcher, codexDeleteMatcher);
    state.codex_hooks = state.codex_hooks.filter((entry) => entry.matcher !== codexDeleteMatcher);
    f.write(f.codexHooksPath, JSON.stringify(file));
    f.write(path.join(f.state, "state.json"), JSON.stringify(state));

    f.run("trust");
    f.run("install");

    assert.deepEqual(f.json(f.codexHooksPath).hooks.PreToolUse, [...existing, appended]);
    const { codex_trust: trust } = JSON.parse(f.run("status").stdout);
    for (const { matcher } of existing) assert.equal(trust[matcher], "trusted", matcher);
    assert.equal(trust[codexDeleteMatcher], "trusted");
    const config = path.join(f.home, ".codex/config.toml");
    const configBefore = read(config);
    const recordsBefore = f.stateJson().codex_trust;
    assert.equal(f.run("trust").stdout.trim(), "Codex hooks already trusted");
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, codexStatuses("trusted"));
    assert.deepEqual(f.stateJson().codex_trust, recordsBefore);
    assert.equal(f.stateJson().codex_trust.length, recordsBefore.length);
    assert.deepEqual(read(config).subarray(0, configBefore.length), configBefore);
  });

  test("codex hooks are skipped without a codex directory or orchestration", () => {
    const f = new Fixture();
    f.installOrchestration();
    fs.rmdirSync(path.join(f.home, ".codex"));
    f.run("install");
    assert.ok(!exists(f.codexHooksPath));
    assert.deepEqual(f.stateJson().codex_hooks, []);
    const g = new Fixture();
    g.configureHome(path.join(g.temporary, "plain"));
    fs.mkdirSync(path.join(g.home, ".codex"), { recursive: true });
    g.run("install");
    assert.ok(!exists(g.codexHooksPath));
  });

  test("codex hooks edited owned entry is kept, duplicates conflict, identical foreign is unowned", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const file = f.json(f.codexHooksPath);
    const canonical = file.hooks.PreToolUse[0];
    const edited = JSON.parse(JSON.stringify(canonical));
    edited.hooks[0].command = "edited-hook";
    file.hooks.PreToolUse[0] = edited;
    fs.writeFileSync(f.codexHooksPath, JSON.stringify(file));
    assert.equal(JSON.parse(f.run("status").stdout).codex_hooks["Agent|spawn_agent"], "missing");
    f.run("install");
    const reapplied = f.json(f.codexHooksPath).hooks.PreToolUse;
    assert.ok(reapplied.some((entry) => isDeepStrictEqual(entry, edited)));
    assert.ok(reapplied.some((entry) => isDeepStrictEqual(entry, canonical)));
    f.run("uninstall");
    assert.deepEqual(f.json(f.codexHooksPath).hooks.PreToolUse, [edited]);

    const g = new Fixture();
    g.configureHome(path.join(g.temporary, "duplicate"));
    g.installOrchestration();
    g.run("install");
    const dup = g.json(g.codexHooksPath);
    dup.hooks.PreToolUse.push(dup.hooks.PreToolUse[0]);
    fs.writeFileSync(g.codexHooksPath, JSON.stringify(dup));
    const data = read(g.codexHooksPath);
    assert.match(g.run("install", [], false).stderr, /duplicated/);
    assert.deepEqual(read(g.codexHooksPath), data);

    const h = new Fixture();
    h.configureHome(path.join(h.temporary, "identical"));
    h.installOrchestration();
    const same = { matcher: "Bash", hooks: [codexHandler(h)] };
    h.write(h.codexHooksPath, JSON.stringify({ hooks: { PreToolUse: [same] } }));
    h.run("install");
    assert.deepEqual(h.stateJson().codex_hooks.filter((entry) => "matcher" in entry).map((entry) => entry.matcher),
      CODEX_MATCHERS.filter((matcher) => matcher !== "Bash"));
    h.run("uninstall");
    assert.deepEqual(h.json(h.codexHooksPath).hooks.PreToolUse, [same]);
  });

  test("codex hooks are retained when orchestration is removed; invalid file conflicts", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const before = read(f.codexHooksPath);
    const owned = f.stateJson().codex_hooks;
    fs.rmSync(path.join(f.home, ".agents/skills/orchestrate-harnesses"), { recursive: true });
    f.run("install");
    assert.deepEqual(f.stateJson().codex_hooks, owned);
    assert.deepEqual(read(f.codexHooksPath), before);
    for (const [index, data] of ['{"hooks":{"PreToolUse":{}}}', '{"hooks":{"UserPromptSubmit":{}}}', "{broken", '{"hooks":null}'].entries()) {
      const g = new Fixture();
      g.configureHome(path.join(g.temporary, `invalid-${index}`));
      g.installOrchestration();
      g.write(g.codexHooksPath, data);
      assert.match(g.run("install", [], false).stderr, /invalid Codex hooks/);
      assert.deepEqual(read(g.codexHooksPath), Buffer.from(data));
      assert.ok(!exists(path.join(g.state, "state.json")));
    }
  });

  test("codex hook hash matches Codex 0.170.0 fingerprints", () => {
    // Declaration hashes from codex-rs core/tests/suite/hooks.rs (plugin hooks, timeout defaulting to 600).
    const command = "python3 -I -S ${PLUGIN_ROOT}/hooks/pre_tool_use_hook.py";
    assert.equal(codexHookHash("PreToolUse", "^Bash$", { type: "command", command }),
      "sha256:c9ee1aca1b5d8c72b99df6571c87d61350b09f7f4594ae30e7250a2027e9d76b");
    assert.equal(codexHookHash("PostToolUse", "^Bash$", { type: "command", command }),
      "sha256:9eef43ad6f26b1f9b94f318a50445f8bb62c363da08152a2966b73d308bf42ba");
    assert.equal(codexHookKey("/h/.codex/hooks.json", "PreToolUse", 2), "/h/.codex/hooks.json:pre_tool_use:2:0");
    assert.equal(codexHookKey("/h/.codex/hooks.json", "Stop", 0), "/h/.codex/hooks.json:stop:0:0");
    // Stop ignores the matcher, so the hash does not depend on it.
    assert.equal(codexHookHash("Stop", "x", { command: "c", timeout: 30 }), codexHookHash("Stop", null, { command: "c", timeout: 30 }));
  });

  test("codex trust validates the whole native hooks file and preserves legal foreign declarations", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const installed = f.json(f.codexHooksPath);
    for (const groups of [
      {},
      [{ hooks: false }],
      [{ matcher: 7, hooks: [] }],
      [{ hooks: [{ type: "command", command: "foreign", async: null }] }],
      [{ hooks: [{ type: "command", command: "foreign", commandWindows: "foreign", command_windows: "foreign" }] }],
      [{ hooks: [{ type: "mcp_tool", server: "foreign", tool: "test", input: { nested: [null] } }] }],
      [{ hooks: [{ type: "shell", command: "foreign" }] }],
    ]) {
      installed.hooks.SessionStart = groups;
      f.write(f.codexHooksPath, JSON.stringify(installed));
      const before = f.snapshot();
      const result = f.run("trust", [], false);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /invalid Codex hooks\.SessionStart/);
      assert.ok(result.stderr.split("\n").includes(`AWB Codex hooks with unknown trust status: ${CODEX_LABELS.join(", ")}`));
      assert.deepEqual(f.snapshot(), before);
    }

    const foreignGroups = [
      { matcher: null, foreignField: true },
      { hooks: [
        { type: "command", command: String.raw`echo "{\\}: \"SessionStart\": false"`, command_windows: "foreign-win", timeout: 12345,
          async: true, statusMessage: null, onFailure: "continue", additionalContextLimit: 0 },
        { type: "mcp_tool", server: "foreign", tool: "test", input: { nested: [false, { value: 1.5 }] },
          additionalContextLimit: 0 },
        { type: "prompt", prompt: "foreign" },
        { type: "agent" },
      ] },
    ];
    f.write(f.codexHooksPath, JSON.stringify({ description: "Other hooks", hooks: { SessionStart: foreignGroups } })
      .replace('"description":', '"description"\t\r:\n')
      .replace('"timeout":12345', '"timeout":18446744073709551615'));
    f.run("install");
    const before = read(f.codexHooksPath);
    assert.match(before.toString("utf8"), /"timeout": 18446744073709551615/);
    assert.equal(f.run("trust").stdout.trim(), "Codex hooks already trusted");
    assert.deepEqual(read(f.codexHooksPath), before);
    const { codex_trust: trust } = JSON.parse(f.run("status").stdout);
    assert.deepEqual(trust, codexStatuses("trusted"));
  });

  test("codex trust rejects duplicate native JSON keys without exposing their contents", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const installed = JSON.stringify(f.json(f.codexHooksPath));
    const withEvent = (event) => installed.replace('"hooks":{', '"hooks":{' + event + ",");
    const duplicateEvents = [
      '"SessionStart":false,"SessionStart":[]',
      String.raw`"SessionStart":false,"Session\u0053tart":[]`,
      String.raw`"SessionStart":[{"hooks":[{"type":"command","com\u006dand":"private-command","command":"foreign"}]}]`,
      String.raw`"SessionStart":[{"match\u0065r":"private-command","matcher":null}]`,
      String.raw`"SessionStart":[{"ho\u006fks":false,"hooks":[]}]`,
      String.raw`"SessionStart":[{"hooks":[{"type":"command","ty\u0070e":"prompt"}]}]`,
      String.raw`"SessionStart":[{"hooks":[{"type":"prompt"},{"type":"mcp_tool","server":"example","tool":"example","inpu\u0074":{},"input":{}}]}]`,
    ];
    for (const source of [
      installed.replace(/^\{/, String.raw`{"descriptio\u006e":"private-command","description":null,`),
      installed.replace(/^\{/, String.raw`{"ho\u006fks":{},`),
      ...duplicateEvents.map(withEvent),
    ]) {
      f.write(f.codexHooksPath, source);
      const before = f.snapshot();
      const result = f.run("trust", [], false);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /duplicate JSON object key in Codex hooks configuration/);
      assert.ok(result.stderr.split("\n").includes(`AWB Codex hooks with unknown trust status: ${CODEX_LABELS.join(", ")}`));
      assert.doesNotMatch(result.stderr, /SessionStart|private-command/);
      assert.deepEqual(f.snapshot(), before);
    }
  });

  test("codex install, trust, status and uninstall accept repeated ignored hook keys", () => {
    const f = new Fixture();
    f.installOrchestration();
    const declarations = [
      '"SessionStart":[{"extra":1,"extra":2,"hooks":[',
      '{"type":"prompt","command":"ignored","command":"also ignored"},',
      '{"type":"command","command":"example","input":1,"input":2},',
      '{"type":"mcp_tool","server":"example","tool":"example","input":{"type":null,"type":true}}',
      ']}],"Extension":null,"Extension":{"matcher":1,"matcher":2}',
    ].join("");
    const foreign = '{"hooks":{' + declarations + "}}";
    const expected = JSON.parse(foreign).hooks;
    f.write(f.codexHooksPath, foreign);
    f.run("install");
    const { SessionStart, Extension, ...owned } = f.json(f.codexHooksPath).hooks;
    assert.deepEqual({ SessionStart, Extension }, expected);

    const withOwned = JSON.stringify({ hooks: owned }).replace('"hooks":{', '"hooks":{' + declarations + ",");
    f.write(f.codexHooksPath, withOwned);
    f.run("trust");
    assert.equal(read(f.codexHooksPath).toString("utf8"), withOwned);
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, codexStatuses("trusted"));
    f.run("uninstall");
    assert.deepEqual(f.json(f.codexHooksPath).hooks, { ...expected, PreToolUse: [], Stop: [], UserPromptSubmit: [] });
  });

  test("codex trust skips Worker YAML and still checks installed hook ownership", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.write(f.userConfig, "version: 3\npersonal_skill: example-workbench\n");
    const legacy = path.join(f.home, ".agents/skills/example-workbench/workers.yml");
    f.write(legacy, "defaults: {timeout_s: 800}\n");
    f.run("install");

    const invalidWorkers = 'defaults: {token: "private-worker-token", command: "private-worker-command"\n';
    f.write(legacy, invalidWorkers);
    const original = read(f.codexHooksPath);
    const hooks = JSON.parse(original);
    hooks.hooks.PreToolUse[1].hooks[0].command = "private-foreign-hook";
    f.write(f.codexHooksPath, JSON.stringify(hooks));
    const before = f.snapshot();
    const failed = f.run("trust", [], false);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
    assert.match(failed.stderr, /owned Codex hook Bash is missing or changed/);
    assert.ok(failed.stderr.includes("AWB Codex hooks left untrusted:"));
    assert.doesNotMatch(failed.stderr, /private-worker-|private-foreign-hook/);
    assert.deepEqual(f.snapshot(), before);

    f.write(f.codexHooksPath, original);
    const invalidUser = 'version: 3\ndecide: {secret: "private-user-token"\n';
    f.write(f.userConfig, invalidUser);
    const trusted = f.run("trust");
    assert.equal(trusted.stdout.trim(), "Codex hooks already trusted");
    assert.equal(trusted.stderr, "");
    assert.deepEqual(read(f.codexHooksPath), original);
    assert.equal(read(legacy).toString("utf8"), invalidWorkers);
    assert.equal(read(f.userConfig).toString("utf8"), invalidUser);
    assert.equal(f.stateJson().codex_trust.length, CODEX_LABELS.length);
  });

  test("explicit noninteractive Codex trust is tracked, idempotent and removed on uninstall", () => {
    const f = new Fixture();
    f.installOrchestration();
    const config = path.join(f.home, ".codex/config.toml");
    const original = Buffer.from('model = "x"\n[profiles.example]\nmodel_context_window = 9007199254740993\n[projects."/tmp"]\ntrust_level = "trusted"');
    f.write(config, original);
    f.run("install");
    const hooks = f.json(f.codexHooksPath).hooks;
    const handler = hooks.PreToolUse[1].hooks[0];
    const key = `${f.codexHooksPath}:pre_tool_use:1:0`;
    assert.ok(read(config).toString("utf8").includes("hooks.state"));
    assert.equal(f.stateJson().codex_trust.length, CODEX_LABELS.length);
    assert.equal(f.run("trust").stdout.trim(), "Codex hooks already trusted");
    const toml = read(config).toString("utf8");
    assert.ok(toml.includes(`[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${codexHookHash("PreToolUse", "Bash", handler)}"\n`));
    assert.ok(toml.includes(JSON.stringify(`${f.codexHooksPath}:stop:0:0`)));
    assert.ok(toml.includes(JSON.stringify(`${f.codexHooksPath}:user_prompt_submit:0:0`)));
    assert.equal(f.stateJson().codex_trust.length, CODEX_LABELS.length);
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, codexStatuses("trusted"));
    const readable = spawnSync(process.execPath, [f.script, "--home", f.home, "status"], { encoding: "utf8" });
    assert.match(readable.stdout, /^\d+ ok$/m);
    assert.ok(!readable.stdout.includes("Codex hook trust:"));
    const verbose = spawnSync(process.execPath, [f.script, "--home", f.home, "status", "--verbose"], { encoding: "utf8" });
    assert.ok(verbose.stdout.split("\n").includes(`ok  Codex hook trust: ${CODEX_LABELS.length}/${CODEX_LABELS.length} trusted`));
    const before = f.snapshot();
    assert.equal(f.run("trust").stdout.trim(), "Codex hooks already trusted");
    assert.deepEqual(f.snapshot(), before);
    f.run("uninstall");
    assert.deepEqual(read(config), original);
  });

  test("uninstall removes Codex trust after adopting a setting without a final newline", () => {
    const f = new Fixture();
    f.installOrchestration();
    const config = path.join(f.home, ".codex/config.toml");
    const original = 'model = "x"\n';
    const key = "model_auto_compact_token_limit";
    f.write(config, original);
    f.run("install");

    const adopted = `${original}${key} = 370000`;
    f.write(config, adopted);
    f.write(f.userConfig, JSON.stringify({ policy: { context: { codex_compact_tokens: 370000 } } }));
    assert.match(f.run("install").stdout, /^Adopted managed codex setting "model_auto_compact_token_limit"$/m);
    assert.equal(withoutCodexTrust(read(config).toString()), adopted + "\n");
    f.run("trust");
    assert.ok(f.stateJson().codex_trust[0].text.startsWith("\n\n[hooks.state."));

    f.run("uninstall");
    assert.equal(read(config).toString(), original);
  });

  test("install automatically trusts Codex hooks", () => {
    const f = new Fixture();
    f.installOrchestration();
    const installed = f.run("install");
    assert.doesNotMatch(installed.stdout, /Run awb trust/);
    assert.ok(read(path.join(f.home, ".codex/config.toml")).includes("hooks.state"));
    assert.equal(f.stateJson().codex_trust.length, CODEX_LABELS.length);
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, codexStatuses("trusted"));
  });

  test("fresh home gets Claude compaction settings during the first install", () => {
    const f = new Fixture();
    f.installOrchestration();
    fs.rmdirSync(path.dirname(f.claude));
    fs.rmdirSync(path.dirname(f.codex));
    f.run("install");
    assert.equal(f.json(path.join(f.home, ".claude/settings.json")).autoCompactWindow, 300000);
    assert.equal(JSON.parse(f.run("status").stdout).native_settings.claude.autoCompactWindow, "applied");
  });

  test("codex trust preserves foreign registrations and native trust, and uninstall keeps edited tables", () => {
    const f = new Fixture();
    f.installOrchestration();
    const config = path.join(f.home, ".codex/config.toml");
    const foreign = { matcher: "Bash", hooks: [codexHandler(f)] };
    f.write(f.codexHooksPath, JSON.stringify({ hooks: { PreToolUse: [foreign] } }));
    const foreignKey = codexHookKey(f.codexHooksPath, "PreToolUse", 0);
    const table = (key, hash) => `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}\n`;
    const foreignTrust = table(foreignKey, "sha256:foreign");
    const nativeKey = codexHookKey(f.codexHooksPath, "PreToolUse", 1);
    const nativeTrust = table(nativeKey, codexHookHash("PreToolUse", "Agent|spawn_agent", codexHandler(f)));
    f.write(config, foreignTrust + "\n" + nativeTrust);
    f.run("install");
    const original = read(config);
    f.run("trust");
    assert.deepEqual(read(config).subarray(0, original.length), original);
    assert.equal(JSON.parse(f.run("status").stdout).codex_trust["Agent|spawn_agent"], "trusted");
    assert.equal(f.stateJson().codex_trust.length, CODEX_LABELS.length - 2);
    assert.equal(f.stateJson().codex_trust.some(({ key }) => [foreignKey, nativeKey].includes(key)), false);
    // Add an enablement preference without changing the recorded hash.
    const edited = read(config).toString("utf8").replace(/(pre_tool_use:2:0"\]\ntrusted_hash = "sha256:[0-9a-f]+"\n)/, "$1enabled = false\n");
    fs.writeFileSync(config, edited);
    f.run("uninstall");
    const left = read(config).toString("utf8");
    assert.ok(left.includes(foreignTrust));
    assert.ok(left.includes(nativeTrust));
    assert.match(left, /pre_tool_use:2:0"\]\ntrusted_hash = "sha256:[0-9a-f]+"\nenabled = false/);
    assert.ok(!left.includes("stop:0:0"));
    assert.deepEqual(f.json(f.codexHooksPath).hooks.PreToolUse, [foreign]);
  });

  test("install clears stale AWB trust after positional keys shift and preserves edited and foreign trust", () => {
    const f = new Fixture();
    f.installOrchestration();
    const config = path.join(f.home, ".codex/config.toml");
    const foreignTrust = '[hooks.state."other-hooks.json:stop:0:0"]\ntrusted_hash = "sha256:foreign"\n';
    f.write(config, foreignTrust);
    f.run("install");
    const installedConfig = read(config).toString("utf8");
    f.run("trust");
    const { codex_trust: records } = f.stateJson();
    const key = codexHookKey(f.codexHooksPath, "PreToolUse", 0);
    const original = records.find((record) => record.key === key).text;
    const edited = original + "enabled = false\n";
    f.write(config, read(config).toString("utf8").replace(original, () => edited));
    const installed = f.json(f.codexHooksPath);
    const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "foreign" }] };
    installed.hooks.PreToolUse.unshift(foreign);
    f.write(f.codexHooksPath, JSON.stringify(installed));

    f.run("install");
    const configAfterInstall = read(config).toString("utf8");
    assert.ok(configAfterInstall.includes(foreignTrust));
    assert.ok(configAfterInstall.includes(edited));
    assert.ok(!configAfterInstall.includes(records.find(({ key: recordKey }) => recordKey.endsWith(":pre_tool_use:1:0"))?.text ?? ""));
    const statuses = codexStatuses("untrusted");
    statuses.Stop = statuses.UserPromptSubmit = "trusted";
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, statuses);
    f.run("trust");
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, codexStatuses("trusted"));
    f.run("uninstall");
    assert.equal(read(config).toString("utf8"), foreignTrust + edited);
    assert.deepEqual(f.json(f.codexHooksPath).hooks.PreToolUse, [foreign]);
  });

  test("install clears stale Codex trust while removing an unterminated root setting", () => {
    const f = new Fixture();
    f.installOrchestration();
    const config = path.join(f.home, ".codex/config.toml");
    const original = 'model = "x"\n';
    const setWindow = (codex_window) => f.write(f.userConfig, JSON.stringify({ policy: { context: { codex_window } } }));
    f.write(config, original);
    setWindow(700000);
    f.run("install");
    f.write(config, read(config).toString().replace(/\n$/, ""));
    f.run("trust");
    const { codex_trust: records } = f.stateJson();
    assert.ok(records[0].text.startsWith("\n[hooks.state."));
    const retained = records.filter(({ key }) => /:(stop|user_prompt_submit):/.test(key));
    const installed = f.json(f.codexHooksPath);
    installed.hooks.PreToolUse.unshift({ matcher: "Bash", hooks: [{ type: "command", command: "foreign" }] });
    f.write(f.codexHooksPath, JSON.stringify(installed));

    setWindow(null);
    f.run("install");
    const root = original + "model_auto_compact_token_limit = 300000\n";
    const trust = f.stateJson().codex_trust;
    const configAfterInstall = read(config).toString();
    assert.ok(configAfterInstall.startsWith(root));
    assert.ok(configAfterInstall.includes(trust.find(({ key }) => key.endsWith(":stop:0:0"))?.text ?? ""));
    const trustStatuses = codexStatuses("untrusted");
    trustStatuses.Stop = trustStatuses.UserPromptSubmit = "trusted";
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, trustStatuses);

    setWindow(700000);
    f.run("install");
    const contextConfig = read(config).toString();
    assert.ok(contextConfig.startsWith(root + "model_context_window = 700000\n"));
    assert.ok(contextConfig.includes(trust.find(({ key }) => key.endsWith(":stop:0:0"))?.text ?? ""));
    f.run("uninstall");
    assert.equal(read(config).toString(), original);
  });

  test("Windows reinstall refreshes owned Codex commands after Node moves", { skip: !windows }, () => {
    const f = new Fixture();
    f.installOrchestration();
    const oldNode = path.join(f.temporary, "old Node's directory", "node.exe");
    fs.mkdirSync(path.dirname(oldNode));
    fs.copyFileSync(process.execPath, oldNode);
    f.nodeExecutable = oldNode;
    f.run("install");
    f.run("trust");
    const oldHooks = f.json(f.codexHooksPath);
    assert.notEqual(oldHooks.hooks.PreToolUse[0].hooks[0].command, f.codexHookCommand);
    const foreign = { hooks: oldHooks.hooks.Stop[0].hooks };
    oldHooks.hooks.SessionStart = [foreign];
    f.write(f.codexHooksPath, JSON.stringify(oldHooks));

    f.nodeExecutable = process.execPath;
    const before = f.snapshot();
    assert.match(f.run("trust", [], false).stderr, /unexpected handler; run awb install/);
    assert.deepEqual(f.snapshot(), before);
    f.run("install");
    const hooks = f.json(f.codexHooksPath).hooks;
    assert.deepEqual(hooks.SessionStart, [foreign]);
    assert.deepEqual(hooks.PreToolUse, oldHooks.hooks.PreToolUse.map(({ matcher }) => ({ matcher, hooks: [codexHandler(f)] })));
    assert.deepEqual(hooks.Stop, [{ hooks: [codexHandler(f)] }]);
    assert.deepEqual(hooks.UserPromptSubmit, [{ hooks: [codexHandler(f)] }]);
    assert.deepEqual(f.stateJson().codex_trust, []);
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, codexStatuses("untrusted"));
    f.run("trust");
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, codexStatuses("trusted"));
  });

  test("codex trust and status reject malformed foreign hook state without exposing it", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const config = path.join(f.home, ".codex/config.toml");
    const stateFile = path.join(f.state, "state.json");
    f.write(config, withoutCodexTrust(read(config).toString()));
    const resetState = f.stateJson();
    resetState.codex_trust = [];
    f.write(stateFile, JSON.stringify(resetState));
    const original = read(config);
    const foreign = "\n[hooks.state.private-state-key]\n";
    const message = /invalid Codex hooks\.state configuration/;
    for (const fragment of [
      '\nhooks = "private-state-value"\n',
      '\n[hooks]\nstate = "private-state-value"\n',
      '\n[hooks.state]\nprivate-state-key = 2026-01-01\n',
      '\n[hooks.state]\nprivate-state-key = ["private-state-value"]\n',
      foreign + 'enabled = "private-state-value"\n',
      foreign + "trusted_hash = false\n",
      foreign + "trusted_content_hash = 1\n",
    ]) {
      f.write(config, cat(original, fragment));
      const before = f.snapshot();
      const result = f.run("trust", [], false);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      assert.ok(result.stderr.split("\n").includes(`AWB Codex hooks with unknown trust status: ${CODEX_LABELS.join(", ")}`));
      assert.doesNotMatch(result.stderr, /private-state-(key|value)/);
      assert.deepEqual(f.snapshot(), before);
    }
    const result = f.run("status", [], false);
    const status = JSON.parse(result.stdout);
    assert.deepEqual(status.codex_trust, {});
    assert.match(status.codex_trust_error, message);
    assert.doesNotMatch(result.stdout + result.stderr, /private-state-(key|value)/);

    const valid = cat(original, foreign, 'enabled = false\ntrusted_content_hash = "sha256:foreign"\nextra = 1\n');
    f.write(config, valid);
    f.run("trust");
    assert.deepEqual(read(config).subarray(0, valid.length), valid);
    assert.deepEqual(JSON.parse(f.run("status").stdout).codex_trust, codexStatuses("trusted"));
  });

  test("codex trust fails atomically on conflicting state or missing, modified or duplicated hooks", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const config = path.join(f.home, ".codex/config.toml");
    const stateFile = path.join(f.state, "state.json");
    f.write(config, withoutCodexTrust(read(config).toString()));
    const resetState = f.stateJson();
    resetState.codex_trust = [];
    f.write(stateFile, JSON.stringify(resetState));
    const originalHooks = read(f.codexHooksPath);
    const originalState = read(stateFile);
    const key = codexHookKey(f.codexHooksPath, "PreToolUse", 1);
    const stopKey = codexHookKey(f.codexHooksPath, "Stop", 0);
    const stopHash = codexHookHash("Stop", null, codexHandler(f));
    const originalConfig = cat(read(config), `\n[hooks.state.${JSON.stringify(stopKey)}]\ntrusted_hash = "${stopHash}"\n`);
    const pending = CODEX_LABELS.filter((label) => label !== "Stop");
    function failsWithoutChanges(message, detail) {
      const before = f.snapshot();
      const result = f.run("trust", [], false);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      assert.ok(result.stderr.includes(detail));
      assert.deepEqual(f.snapshot(), before);
      return result.stderr;
    }
    for (const conflictKey of [key, ` ${key} `, `\u0085${key}\u0085`]) {
      const hash = codexHookHash("PreToolUse", "Bash", codexHandler(f));
      const canonical = conflictKey === key ? "" : `\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${hash}"\n`;
      f.write(config, cat(originalConfig, canonical, `\n[hooks.state.${JSON.stringify(conflictKey)}]\ntrusted_hash = "sha256:foreign"\n`));
      assert.equal(JSON.parse(f.run("status").stdout).codex_trust.Bash, "modified");
      const stderr = failsWithoutChanges(/foreign or changed Codex trust/, key);
      const expected = conflictKey === key ? pending : pending.filter((label) => label !== "Bash");
      assert.ok(stderr.split("\n").includes(`AWB Codex hooks left untrusted: ${expected.join(", ")}`));
      if (conflictKey !== key) assert.match(stderr, /^AWB Codex hooks with unknown trust status: Bash$/m);
      assert.doesNotMatch(stderr, /sha256:foreign/);
    }
    f.write(config, Buffer.concat([originalConfig, Buffer.from(`\n[hooks.state.${JSON.stringify(key)}]\nenabled = false\n`)]));
    failsWithoutChanges(/foreign or changed Codex trust/, key);
    f.write(config, "\n[hooks]\nstate = {}\n");
    failsWithoutChanges(/cannot append Codex trust/, config);
    f.write(config, cat(originalConfig, "\nprivate_option = [\"foreign-config-value\"\n"));
    const malformed = failsWithoutChanges(/invalid codex configuration/, config);
    assert.ok(malformed.split("\n").includes(`AWB Codex hooks with unknown trust status: ${CODEX_LABELS.join(", ")}`));
    assert.doesNotMatch(malformed, /foreign-config-value/);
    fs.unlinkSync(config);
    failsWithoutChanges(/Codex config is missing/, config);
    f.write(config, originalConfig);
    f.write(f.codexHooksPath, JSON.stringify({ ...JSON.parse(originalHooks), "private-config-key": "private-config-value" }));
    assert.doesNotMatch(failsWithoutChanges(/invalid Codex hook field/, f.codexHooksPath), /private-config-/);
    for (const [edit, message] of [
      [(list) => list.splice(1, 1), /missing or changed/],
      [(list) => { list[1].hooks[0].timeout += 1; }, /missing or changed/],
      [(list) => list.push(list[1]), /duplicated/],
    ]) {
      const hooks = JSON.parse(originalHooks);
      edit(hooks.hooks.PreToolUse);
      f.write(f.codexHooksPath, JSON.stringify(hooks));
      failsWithoutChanges(message, "Bash");
    }
    const hooks = JSON.parse(originalHooks);
    const state = JSON.parse(originalState);
    hooks.hooks.PreToolUse[1].hooks[0].command = "foreign-hook";
    state.codex_hooks[1] = hooks.hooks.PreToolUse[1];
    f.write(f.codexHooksPath, JSON.stringify(hooks));
    f.write(stateFile, JSON.stringify(state));
    assert.doesNotMatch(failsWithoutChanges(/unexpected handler/, key), /foreign-hook/);
    f.write(stateFile, "{ malformed-ownership");
    assert.doesNotMatch(failsWithoutChanges(/invalid setup state/, "trust status unknown"), /malformed-ownership/);
  });

  test("codex trust reports pending hooks after a write failure rolls back config", (t) => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const config = path.join(f.home, ".codex/config.toml");
    const stateFile = path.join(f.state, "state.json");
    f.write(config, withoutCodexTrust(read(config).toString()));
    const resetState = f.stateJson();
    resetState.codex_trust = [];
    f.write(stateFile, JSON.stringify(resetState));
    const stopKey = codexHookKey(f.codexHooksPath, "Stop", 0);
    const stopHash = codexHookHash("Stop", null, codexHandler(f));
    const originalConfig = cat(read(config), `\n[hooks.state.${JSON.stringify(stopKey)}]\ntrusted_hash = "${stopHash}"\n`);
    f.write(config, originalConfig);
    const originalState = read(stateFile);
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (source, target) => {
      if (target === stateFile) {
        assert.ok(read(config).includes("user_prompt_submit:0:0"));
        return rename(source, path.join(f.temporary, "missing-directory", "state.json"));
      }
      return rename(source, target);
    });
    const pending = CODEX_LABELS.filter((label) => label !== "Stop");
    assert.throws(() => new Setup(f.home).trust(), (error) => {
      assert.equal(error.cause?.code, "ENOENT");
      assert.ok(error.message.split("\n").includes(`AWB Codex hooks left untrusted: ${pending.join(", ")}`));
      return true;
    });
    assert.deepEqual(read(config), originalConfig);
    assert.deepEqual(read(stateFile), originalState);
  });

  test("null settings sections are reported as invalid configuration", () => {
    const cases = [
      ['{"hooks": null}', /invalid Claude hooks/],
      ['{"hooks": {"PreToolUse": null}}', /invalid Claude hooks/],
      ['{"hooks": {"Stop": null}}', /invalid Claude hooks/],
      ['{"env": null}', /invalid claude configuration/],
    ];
    cases.forEach(([data, message], index) => {
      const f = new Fixture();
      f.configureHome(path.join(f.temporary, `null-${index}`));
      f.installOrchestration();
      const file = path.join(f.home, ".claude/settings.json");
      f.write(file, data);
      assert.match(f.run("install", [], false).stderr, message);
      assert.deepEqual(read(file), Buffer.from(data));
      assert.ok(!exists(path.join(f.state, "state.json")));
    });
  });

  test("native apply, rewrite, conflict and uninstall", () => {
    const f = new Fixture();
    f.installOrchestration({ policy: { context: { codex_window: 900000, gateway_window: 400000, manager_window: 200000 } } });
    const claude = path.join(f.home, ".claude/settings.json");
    const codex = path.join(f.home, ".codex/config.toml");
    const original = Buffer.from('model = "magpie" # routing\nmodel_reasoning_effort = "high"\n\n[model_providers.magpie]\nname = "route"\n[projects."/tmp"]\ntrust_level = "trusted"\n');
    f.write(claude, '{"model":"magpie", "modelPicker":true, "env":{"OTHER":"x"}, "modelSettings":{"claude-opus-5-5":{"effortLevel":"high"}, "sonnet":{"effortLevel":"low"}}}');
    f.write(codex, original);
    f.run("install");
    let settings = f.json(claude);
    assert.deepEqual(settings.env, { OTHER: "x", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "400000" });
    assert.equal(settings.autoCompactWindow, 300000);
    assert.deepEqual(settings.modelSettings, {
      "claude-opus-5-5": { effortLevel: "high", autoCompactWindow: 200000 }, sonnet: { effortLevel: "low" },
    });
    assert.equal(settings.model, "magpie");
    const expected = sub(original, "[model_providers.magpie]",
      "model_auto_compact_token_limit = 300000\nmodel_context_window = 900000\n[model_providers.magpie]");
    assert.deepEqual(Buffer.from(withoutCodexTrust(read(codex).toString())), expected);
    const before = f.snapshot();
    assert.match(f.run("install").stdout, /no-op/);
    assert.deepEqual(f.snapshot(), before);
    delete settings.modelSettings["claude-opus-5-5"].autoCompactWindow;
    fs.writeFileSync(claude, JSON.stringify(settings));
    fs.writeFileSync(codex, original);
    let status = JSON.parse(f.run("status").stdout).native_settings;
    assert.equal(status.claude["modelSettings.claude-opus-5-5.autoCompactWindow"], "missing");
    f.run("install");
    assert.deepEqual(Buffer.from(withoutCodexTrust(read(codex).toString())), expected);
    settings = f.json(claude);
    settings.modelSettings["claude-opus-5-5"].autoCompactWindow = 420000;
    fs.writeFileSync(claude, JSON.stringify(settings));
    status = JSON.parse(f.run("status").stdout).native_settings;
    assert.equal(status.claude["modelSettings.claude-opus-5-5.autoCompactWindow"], "conflict");
    assert.match(f.run("install", [], false).stderr, /edited/);
    f.run("uninstall");
    settings = f.json(claude);
    assert.ok(!("autoCompactWindow" in settings));
    assert.deepEqual(settings.env, { OTHER: "x" });
    assert.deepEqual(settings.modelSettings, {
      "claude-opus-5-5": { effortLevel: "high", autoCompactWindow: 420000 }, sonnet: { effortLevel: "low" },
    });
    assert.deepEqual(read(codex), original);
  });

  test("Codex compaction override reconciles a matching live limit and preserves other edits", () => {
    const f = new Fixture();
    const max_tokens = 310000;
    const codex_compact_tokens = 370000;
    const codex_window = 700000;
    const key = "model_auto_compact_token_limit";
    const configuration = (limit) => `${key} = ${limit} # compaction\nmodel_context_window = ${codex_window}\n`;
    const claude = path.join(f.home, ".claude/settings.json");
    const codex = path.join(f.home, ".codex/config.toml");
    f.installOrchestration({ policy: { context: { max_tokens } } });
    f.run("install");
    assert.equal(f.stateJson().native.codex[key], max_tokens);

    f.write(f.userConfig, JSON.stringify({ policy: { context: { max_tokens, codex_compact_tokens, codex_window } } }));
    f.write(codex, configuration(375000));
    assert.match(f.run("install", [], false).stderr, /edited codex setting: model_auto_compact_token_limit/);
    assert.equal(withoutCodexTrust(read(codex).toString()), configuration(375000));
    assert.equal(f.stateJson().native.codex[key], max_tokens);

    const matching = configuration("+370_000");
    f.write(codex, matching);
    assert.equal(JSON.parse(f.run("status").stdout).native_settings.codex[key], "applied");
    assert.match(f.run("install").stdout, /^Adopted managed codex setting "model_auto_compact_token_limit"$/m);
    assert.equal(withoutCodexTrust(read(codex).toString()), matching);
    assert.equal(f.stateJson().native.codex[key], codex_compact_tokens);
    assert.equal(f.json(claude).autoCompactWindow, max_tokens);
    assert.match(f.run("install").stdout, /no-op/);

    f.write(f.userConfig, JSON.stringify({ policy: { context: { max_tokens, codex_compact_tokens: null, codex_window } } }));
    assert.doesNotMatch(f.run("install").stdout, /Adopted managed/);
    assert.equal(withoutCodexTrust(read(codex).toString()), configuration(max_tokens));
    assert.equal(f.stateJson().native.codex[key], max_tokens);
    assert.equal(f.json(claude).autoCompactWindow, max_tokens);
  });

  test("Codex native edits preserve assignments and table headers inside multiline values", () => {
    const f = new Fixture();
    const codex = path.join(f.home, ".codex/config.toml");
    const limit = "model_auto_compact_token_limit";
    const window = "model_context_window";
    const instructions = `Use these settings as examples.\r\n${limit} = 123\r\n[example.table]\r\n`;
    const before = `\uFEFFdeveloper_instructions = """\r\n${instructions}"""\r\n` +
      'values = [\r\n  ["one", "two"],\r\n]\r\n';
    const after = `\t[[profiles.example]]\r\n${limit} = 456\r\n`;
    const rootLimit = (value) => `  "model\\u005fauto_compact_token_limit" = ${value}  # compaction\r\n`;
    const setContext = (context) => f.write(f.userConfig, JSON.stringify({ policy: { context } }));
    const assertConfig = (rootLines, compact, size) => {
      const text = read(codex).toString("utf8");
      assert.equal(withoutCodexTrust(text), before + rootLines + after);
      const parsed = parseToml(text);
      assert.equal(parsed[limit], compact);
      assert.equal(parsed[window], size);
      assert.equal(parsed.developer_instructions, instructions);
      assert.equal(parsed.profiles.example[0][limit], 456);
    };

    f.installOrchestration();
    f.write(codex, before + after);
    f.run("install");
    assertConfig(`${limit} = 300000\r\n`, 300000, undefined);

    setContext({ codex_compact_tokens: 400000, codex_window: 800000 });
    const rootWindow = `'${window}' = 0xc_3500\r\n`;
    f.write(codex, before + rootLimit("+400_000") + rootWindow + after);
    assert.match(f.run("install").stdout, /^Adopted managed codex setting "model_auto_compact_token_limit"$/m);
    assertConfig(rootLimit("+400_000") + rootWindow, 400000, 800000);
    assert.deepEqual(f.stateJson().native.codex, { [limit]: 400000, [window]: 800000 });

    setContext({ codex_compact_tokens: null, codex_window: null });
    f.run("install");
    assertConfig(rootLimit("300000"), 300000, undefined);
    assert.deepEqual(f.stateJson().native.codex, { [limit]: 300000 });

    f.run("uninstall");
    assertConfig("  # compaction\r\n", undefined, undefined);
  });

  test("Codex native context requires TOML integers even when floats have the same value", () => {
    const f = new Fixture();
    const codex = path.join(f.home, ".codex/config.toml");
    const limit = "model_auto_compact_token_limit";
    const window = "model_context_window";
    const config = (compact, size) => `${limit} = ${compact}\n"${window}" = ${size} # context\n`;
    const setContext = (codex_compact_tokens, codex_window) => f.write(f.userConfig,
      JSON.stringify({ policy: { context: { codex_compact_tokens, codex_window } } }));
    const status = () => JSON.parse(f.run("status").stdout).native_settings.codex;
    f.installOrchestration();
    setContext(400000, 800000);
    const integers = config("+400_000", "0xc_3500");
    f.write(codex, integers);
    f.run("install");
    assert.deepEqual(status(), { [limit]: "applied", [window]: "applied" });
    assert.match(f.run("install").stdout, /no-op/);
    assert.equal(withoutCodexTrust(read(codex).toString()), integers);
    const owned = f.stateJson().native.codex;

    const assertConflict = (contents, key) => {
      f.write(codex, contents);
      assert.equal(status()[key], "conflict");
      const failed = f.run("install", [], false);
      assert.match(failed.stderr, new RegExp(`edited codex setting: ${key}`));
      assert.doesNotMatch(failed.stdout, /Adopted managed/);
      assert.equal(withoutCodexTrust(read(codex).toString()), contents);
      assert.deepEqual(f.stateJson().native.codex, owned);
    };
    assertConflict(config("400000.0", "0xc_3500"), limit);
    assertConflict(config("+400_000", "8e5"), window);
    setContext(410000, 820000);
    assertConflict(config("4.1e5", "0xc_3500"), limit);
    assertConflict(config("+400_000", "820000.0"), window);

    setContext(410000, Number.MAX_SAFE_INTEGER + 1);
    f.write(codex, integers);
    assert.match(f.run("install", [], false).stderr, /must be a safe integer/);
    assert.equal(withoutCodexTrust(read(codex).toString()), integers);
    assert.deepEqual(f.stateJson().native.codex, owned);

    const floats = config("400000.0", "8e5");
    f.write(codex, floats);
    f.run("uninstall");
    assert.equal(withoutCodexTrust(read(codex).toString()), floats);
  });

  test("install reports each adopted context setting once after publishing ownership", () => {
    const f = new Fixture();
    const claude = path.join(f.home, ".claude/settings.json");
    const codex = path.join(f.home, ".codex/config.toml");
    const hooks = path.join(f.home, ".codex/hooks.json");
    f.installOrchestration();
    const setContext = (context) => f.write(f.userConfig, JSON.stringify({ policy: { context } }));
    setContext({ max_tokens: 300000, codex_window: 700000, gateway_window: 800000, manager_window: 200000 });
    f.run("install");
    const oldState = f.stateJson().native;
    setContext({ max_tokens: 310000, codex_window: 710000, gateway_window: 810000, manager_window: 210000 });
    const settings = f.json(claude);
    settings.autoCompactWindow = 310000;
    settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = "810000";
    settings.modelSettings["claude-opus-5-5"].autoCompactWindow = 210000;
    const claudeBytes = JSON.stringify(settings);
    const codexText = "model_auto_compact_token_limit = 300000\nmodel_context_window = 710000 # manual edit\n";
    f.write(claude, claudeBytes);
    f.write(codex, codexText);

    const notes = ({ stdout, stderr }) => (stdout + stderr).split(/\r?\n/).filter((line) => line.startsWith("Adopted managed "));
    const status = f.run("status");
    assert.equal(JSON.parse(status.stdout).native_settings.codex.model_context_window, "applied");
    assert.deepEqual(notes(status), []);
    assert.deepEqual(f.stateJson().native, oldState);

    const hooksBytes = read(hooks);
    f.write(hooks, "{invalid");
    const failed = f.run("install", [], false);
    assert.match(failed.stderr, /invalid Codex hooks configuration/);
    assert.deepEqual(notes(failed), []);
    assert.deepEqual(f.stateJson().native, oldState);
    assert.equal(read(claude).toString(), claudeBytes);
    assert.equal(withoutCodexTrust(read(codex).toString()), codexText);
    f.write(hooks, hooksBytes);

    assert.deepEqual(notes(f.run("install")), [
      'Adopted managed claude setting "CLAUDE_CODE_MAX_CONTEXT_TOKENS"',
      'Adopted managed claude setting "autoCompactWindow"',
      'Adopted managed claude setting "modelSettings.claude-opus-5-5.autoCompactWindow"',
      'Adopted managed codex setting "model_context_window"',
    ]);
    assert.equal(read(claude).toString(), claudeBytes);
    assert.equal(withoutCodexTrust(read(codex).toString()), codexText.replace("300000", "310000"));
    assert.deepEqual(f.stateJson().native, {
      claude: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "810000", autoCompactWindow: 310000,
        "modelSettings.claude-opus-5-5.autoCompactWindow": 210000 },
      codex: { model_auto_compact_token_limit: 310000, model_context_window: 710000 },
    });
    const repeated = f.run("install");
    assert.match(repeated.stdout, /no-op/);
    assert.deepEqual(notes(repeated), []);

    setContext({ max_tokens: 310000, codex_window: 720000 });
    f.write(codex, read(codex).toString().replace("710000", "720000"));
    assert.deepEqual(notes(f.run("uninstall")), []);
    assert.equal(withoutCodexTrust(read(codex).toString()), "model_context_window = 720000 # manual edit\n");
    const uninstalled = f.json(claude);
    assert.equal(uninstalled.autoCompactWindow, undefined);
    assert.equal(uninstalled.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
    assert.equal(uninstalled.modelSettings["claude-opus-5-5"].autoCompactWindow, undefined);
  });

  test("explicit workspace install adopts native settings only after workspace registration succeeds", (t) => {
    const f = new Fixture();
    const workspace = path.join(f.temporary, "workspace");
    const hooksFile = path.join(workspace, ".agents/hooks.json");
    const ownershipDir = path.join(f.state, "antigravity-workspaces");
    const stateFile = path.join(f.state, "state.json");
    const claude = path.join(f.home, ".claude/settings.json");
    const codex = path.join(f.home, ".codex/config.toml");
    const key = "model_auto_compact_token_limit";
    const live = `${key} = 400000 # manual edit\n`;
    const args = ["--antigravity", "--workspace", workspace];
    f.installOrchestration();
    f.run("install");
    const priorState = read(stateFile);
    const priorClaude = read(claude);
    f.write(f.userConfig, JSON.stringify({ policy: { context: { max_tokens: 310000, codex_compact_tokens: 400000 } } }));
    f.write(codex, live);
    f.write(hooksFile, "{broken");

    const status = f.run("status");
    assert.equal(JSON.parse(status.stdout).native_settings.codex[key], "applied");
    assert.doesNotMatch(status.stdout, /Adopted managed/);
    const failed = f.run("install", args, false);
    assert.match(failed.stderr, /invalid Antigravity hooks configuration/);
    assert.doesNotMatch(failed.stdout, /Adopted managed/);
    assert.deepEqual(read(stateFile), priorState);
    assert.equal(withoutCodexTrust(read(codex).toString()), live);
    assert.equal(read(hooksFile).toString(), "{broken");

    const foreign = { other: { enabled: true } };
    const hooks = JSON.stringify(foreign);
    f.write(hooksFile, hooks);
    const rename = fs.renameSync;
    const failPublish = t.mock.method(fs, "renameSync", (source, target) => {
      if (path.dirname(target) === ownershipDir) throw new Error("fixture: cannot publish workspace ownership");
      return rename(source, target);
    });
    try {
      assert.throws(() => new Setup(f.home, { antigravity: true, explicitHome: true }).install({ workspace }),
        /cannot publish workspace ownership/);
    } finally {
      failPublish.mock.restore();
    }
    assert.deepEqual(read(stateFile), priorState);
    assert.deepEqual(read(claude), priorClaude);
    assert.equal(withoutCodexTrust(read(codex).toString()), live);
    assert.equal(read(hooksFile).toString(), hooks);
    assert.deepEqual(fs.readdirSync(ownershipDir), []);

    const retried = f.run("install", args);
    assert.equal(count(retried.stdout, `Adopted managed codex setting "${key}"`), 1);
    assert.equal(f.stateJson().native.codex[key], 400000);
    assert.equal(withoutCodexTrust(read(codex).toString()), live);
    assert.deepEqual(f.json(hooksFile), { ...foreign, "agent-workbench": antigravityGroup(f) });
    const repeated = f.run("install", args);
    assert.match(repeated.stdout, /no-op/);
    assert.doesNotMatch(repeated.stdout, /Adopted managed/);

    f.run("uninstall", args);
    assert.deepEqual(f.json(hooksFile), foreign);
    f.run("uninstall");
    assert.equal(read(codex).toString(), "# manual edit\n");
  });

  test("native preexisting values and invalid files", () => {
    const cases = [
      ["claude", '{"autoCompactWindow":300000}', true],
      ["claude", '{"autoCompactWindow":310000}', false],
      ["claude", '{"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":200000}}}', true],
      ["claude", '{"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":310000}}}', false],
      ["claude", '{"modelSettings":{"claude-opus-5-5":null}}', false],
      ["claude", '{"modelSettings":[]}', false],
      ["claude", "{invalid", false],
      ["codex", "model_auto_compact_token_limit = 300000\n", true],
      ["codex", "model_auto_compact_token_limit = 1\n", false],
      ["codex", "[broken", false],
    ];
    cases.forEach(([kind, data, succeeds], index) => {
      const f = new Fixture();
      f.configureHome(path.join(f.temporary, `native-${index}`));
      f.installOrchestration({ policy: { context: { manager_window: 200000 } } });
      const file = path.join(f.home, kind === "claude" ? ".claude/settings.json" : ".codex/config.toml");
      f.write(file, data);
      assert.doesNotMatch(f.run("install", [], succeeds).stdout, /Adopted managed/);
      if (succeeds) {
        f.run("uninstall");
        if (kind === "claude") {
          const original = JSON.parse(data);
          const current = f.json(file);
          assert.equal(current.autoCompactWindow, original.autoCompactWindow);
          assert.equal(current.modelSettings["claude-opus-5-5"].autoCompactWindow,
            original.modelSettings?.["claude-opus-5-5"].autoCompactWindow);
        } else assert.ok(!read(file).includes("model_auto_compact_token_limit"));
      } else {
        assert.deepEqual(read(file), Buffer.from(data));
      }
    });
  });

  test("install migrates only the owned legacy compaction environment variable", () => {
    const f = new Fixture();
    f.installOrchestration();
    const claude = path.join(f.home, ".claude/settings.json");
    const statePath = path.join(f.state, "state.json");
    const key = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
    f.run("install");
    const settings = f.json(claude);
    const state = f.stateJson();
    delete settings.autoCompactWindow;
    delete settings.modelSettings;
    settings.env = { OTHER: "x", [key]: "310000" };
    state.native.claude = { [key]: "300000" };
    f.write(claude, JSON.stringify(settings));
    f.write(statePath, JSON.stringify(state));
    assert.match(f.run("install", [], false).stderr, /edited .*CLAUDE_CODE_AUTO_COMPACT_WINDOW/);
    assert.deepEqual(f.json(claude), settings);
    settings.env[key] = "300000";
    f.write(claude, JSON.stringify(settings));
    f.run("install");
    assert.deepEqual(f.json(claude).env, { OTHER: "x" });
    assert.equal(f.json(claude).autoCompactWindow, 300000);
    assert.ok(!(key in f.stateJson().native.claude));
    f.run("uninstall");
    f.write(claude, JSON.stringify({ env: { [key]: "310000" } }));
    f.run("install");
    f.run("uninstall");
    assert.deepEqual(f.json(claude).env, { [key]: "310000" });
  });

  test("install and status warn about Worker tiers sharing a Manager model", () => {
    const f = new Fixture();
    const manager_models = ["claude-opus-5-5", "gateway/gpt-6.2-sol"];
    f.installOrchestration();
    f.write(f.userConfig, JSON.stringify({
      policy: { context: { manager_window: 110000, manager_models } },
      profiles: { codex: { tiers: { sol: { claude_route: "gateway/gpt-6.2-sol" } } } },
    }));
    const claude = path.join(f.home, ".claude/settings.json");
    for (const command of ["install", "status"]) {
      const warnings = f.run(command).stderr;
      assert.equal(warnings.match(/opus tier.*shares the Manager's 110000-token/g)?.length, 1);
      assert.equal(warnings.match(/sol tier.*shares the Manager's 110000-token/g)?.length, 1);
    }
    for (const model of manager_models) assert.equal(f.json(claude).modelSettings[model].autoCompactWindow, 110000);
    f.write(f.userConfig, JSON.stringify({ policy: { context: { manager_window: null } } }));
    for (const command of ["install", "status"]) assert.doesNotMatch(f.run(command).stderr, /shares the Manager/);
    for (const model of manager_models) assert.ok(!("autoCompactWindow" in f.json(claude).modelSettings[model]));
    assert.equal(f.json(claude).autoCompactWindow, 300000);
  });

  test("native missing directory and override validation", () => {
    const f = new Fixture();
    f.installOrchestration({ policy: { context: { max_tokens: 500000, gateway_window: null } } });
    fs.rmdirSync(path.join(f.home, ".codex"));
    f.run("install");
    assert.equal(f.json(path.join(f.home, ".claude/settings.json")).autoCompactWindow, 500000);
    assert.ok(!("codex" in f.stateJson().native));
  });

  test("profiles merge, delete, select and workers command", () => {
    const f = new Fixture();
    f.installOrchestration();
    const work = path.join(f.home, "work");
    fs.mkdirSync(work);
    const alias = path.join(f.home, "alias");
    fs.symlinkSync(work, alias, windows ? "junction" : "dir");
    f.write(f.overridePath, `defaults: {timeout_s: 900}
profiles:
  corporate:
    tiers:
      glm: {harness: claude, model: glm, effort: high}
      sonnet: null
    policy: {context: {max_tokens: 12345}}
    ladder:
      - {level: junior, tiers: [haiku]}
      - {level: senior, tiers: [opus]}
      - {level: expert, tiers: [glm], approval: required}
profile: codex
select:
  - {path: ~/work, profile: corporate}
  - {path: "~", profile: codex}
`);
    const resolved = JSON.parse(f.run("workers", ["--cwd", path.join(alias, "nested")]).stdout);
    assert.equal(resolved.profile, "corporate");
    assert.ok(!("sonnet" in resolved.tiers));
    assert.equal(resolved.tiers.glm.effort, "high");
    assert.equal(resolved.tiers.glm.timeout_s, 900);
    assert.equal(resolved.policy.context.gateway_window, null);
    assert.deepEqual(resolved.ladder.map((entry) => entry.level), ["junior", "senior", "expert"]);
    const fallback = JSON.parse(f.run("workers", ["--cwd", path.dirname(f.home)]).stdout);
    assert.equal(fallback.profile, "codex");
    assert.deepEqual(Object.keys(fallback.tiers).sort(), ["haiku", "haiku-review", "luna", "opus", "sol", "sonnet", "sonnet-review", "terra"]);
    f.run("install");
    assert.ok(exists(f.agent("glm")));
    assert.ok(!exists(f.agent("terra")));
    assert.ok(!exists(f.agent("luna")));
    const bundle = f.json(path.join(f.state, "workers.json"));
    assert.equal(bundle.profile, "codex");
    assert.equal(bundle.select[0].path, fs.realpathSync(work));
    assert.equal(bundle.profiles.corporate.policy.context.max_tokens, 12345);
    assert.equal(f.json(path.join(f.home, ".claude/settings.json")).autoCompactWindow, 300000);
    f.run("uninstall");
    assert.ok(!exists(path.join(f.state, "workers.json")));
    assert.ok(!exists(f.agent("glm")));
  });

  test("absolute XDG override and relative fallback", () => {
    const f = new Fixture();
    f.installOrchestration();
    const xdg = path.join(f.home, "xdg");
    const environment = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    const restore = () => Object.entries(environment).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    try {
      process.env.XDG_CONFIG_HOME = xdg;
      assert.equal(new Setup(f.home).override, f.overridePath);
      process.env.HOME = f.home;
      process.env.USERPROFILE = f.home;
      const setup = new Setup(f.home);
      assert.equal(setup.override, path.join(xdg, "agent-workbench/workers.yml"));
      f.write(setup.override, "profile: codex");
      assert.equal(effectiveWorkers(setup.workersBundle(), f.home).profile, "codex");
      restore();
      for (const value of ["", "relative"]) {
        process.env.XDG_CONFIG_HOME = value;
        assert.equal(new Setup(f.home).override, f.overridePath);
      }
    } finally {
      restore();
    }
  });

  test("cross-profile tier identity conflict without writes", () => {
    const f = new Fixture();
    f.installOrchestration({ profiles: { other: { tiers: { haiku: { effort: "high" } } } } });
    const before = f.snapshot();
    const result = f.run("install", [], false);
    assert.match(result.stderr, /haiku/);
    assert.match(result.stderr, /rename/);
    assert.deepEqual(f.snapshot(), before);
  });

  test("provider tiers and routing are resolved without generating native agents", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.write(f.overridePath, `tiers:
  remote: {provider: example-provider, model: example-model, access: read-only, options: {reasoning: high}}
  tagged: {provider: example-provider, model: another-model, harness: claude, isolation: [shared], stamp: Review only.}
  routed: {provider: example-provider, model: third-model, harness: codex, claude_route: example/route}
routing:
  independent review: [remote, tagged, routed, haiku]
profiles:
  selected:
    routing:
      independent review: [tagged, remote]
profile: selected
`);
    f.run("install");
    const resolved = JSON.parse(f.run("workers").stdout);
    const bundle = f.json(path.join(f.state, "workers.json"));
    assert.equal(resolved.profile, "selected");
    assert.deepEqual(resolved.routing["independent review"], ["tagged", "remote"]);
    assert.deepEqual(bundle.base.routing["independent review"], ["remote", "tagged", "routed", "haiku"]);
    assert.deepEqual(resolved.tiers.remote, bundle.profiles.selected.tiers.remote);
    assert.equal(resolved.tiers.remote.harness, undefined);
    assert.equal(resolved.tiers.remote.access, "read-only");
    assert.deepEqual(resolved.tiers.remote.options, { reasoning: "high" });
    for (const tier of ["remote", "tagged", "routed"]) assert.ok(!exists(f.agent(tier)), tier);
    assert.ok(exists(f.agent("haiku")));
  });

  test("install and workers reject invalid provider tier and routing fields", () => {
    const f = new Fixture();
    f.installOrchestration();
    for (const [text, error] of [
      ["tiers: {haiku: {access: read-only, isolation: [worktree]}}", /read-only tiers cannot list worktree/],
      ["routing: {research: [missing]}", /routing for research must be a list of configured tier names/],
      ['tiers: {haiku: {provider: " "}}', /provider must be a nonblank string/],
      ["tiers: {haiku: {provider: 12}}", /provider must be a nonblank string/],
      ["tiers: {haiku: {access: readonly}}", /access must be write or read-only/],
      ["tiers: {haiku: {isolation: [private]}}", /isolation must be a nonempty list of shared or worktree/],
      ["tiers: {haiku: {options: {reasoning: 1}}}", /options must be a mapping of strings or booleans/],
      ["tiers: {haiku: {stamp: false}}", /stamp must be a nonblank string/],
      ['tiers: {haiku: {access: read-only, stamp: ""}}', /stamp must be a nonblank string/],
      ['tiers: {haiku: {stamp: "  "}}', /stamp must be a nonblank string/],
    ]) {
      f.write(f.overridePath, text);
      const before = f.snapshot();
      assert.match(f.run("workers", [], false).stderr, error);
      assert.match(f.run("install", [], false).stderr, error);
      assert.deepEqual(f.snapshot(), before, text);
    }
  });

  test("invalid workers refuse without writes", () => {
    const invalid = [
      "version: 1", "roles: {}", "sol_weekly_brake_percent: 100", "tiers: []",
      "defaults: {timeout_s: false}", "policy: {context: {oops: 1}}",
      "policy: {context: {manager_window: 100000.0}}", "policy: {context: {manager_window: -1}}",
      "policy: {context: {codex_compact_tokens: 370000.0}}", "policy: {context: {codex_compact_tokens: 0}}",
      "policy: {context: {worker_window: 99999}}", "policy: {context: {worker_window: -1}}",
      "policy: {context: {worker_window: 1.5}}", 'policy: {context: {worker_window: "100000"}}',
      "policy: {context: {manager_models: opus}}", "policy: {context: {manager_models: [opus, 5]}}",
      "select: [{path: ~/work, profile: missing}]", "select: {}", "profile: missing",
      "profiles: {unused: {tiers: {luna: {effort: false}}}}",
      "profiles: {unused: {roles: {}}}", "tiers: {luna: {cli: codex}}",
      "ladder: [{level: L1, tiers: [terra]}]", "ladder: []", "[broken",
      "defaults: {timeout_s: 7200.0}", "version: 2.0", "policy: {max_auto_rework: 1.0}",
      'policy: {stop_classifier: {url: "ftp://localhost", model: x}}',
      'policy: {stop_classifier: {url: "http://localhost", model: ""}}',
      'policy: {stop_classifier: {url: "http://localhost", model: x, token: secret}}',
      "tiers: {no: null}", "tiers: {on: {harness: claude, model: x}}", "tiers: {null: null}",
      "profiles: {1: {tiers: {}}}", "profiles: null", "select: null",
    ];
    for (const text of invalid) {
      const f = new Fixture();
      f.installOrchestration();
      f.write(f.overridePath, text);
      const before = f.snapshot();
      f.run("install", [], false);
      assert.deepEqual(f.snapshot(), before, text);
    }
  });

  for (const command of ["install", "update"]) {
    for (const drift of ["edited", "missing"]) {
      test(`${command} regenerates ${drift} resolved workers without changing other owned files`, () => {
        const f = new Fixture();
        f.installOrchestration();
        f.nativeLock();
        const args = command === "update" ? ["--skills-cmd", f.fakeCommand()] : [];
        const file = path.join(f.state, "workers.json");
        f.run("install");
        const original = read(file);
        const hash = f.stateJson().workers_hash;
        assert.ok(hash);
        const originalFiles = f.snapshot();
        const edited = Buffer.from("hand-edited workers\n");
        if (drift === "edited") {
          fs.writeFileSync(file, edited);
          fs.chmodSync(file, 0o644);
        } else {
          fs.unlinkSync(file);
        }
        const beforeStatus = f.snapshot();
        const expected = `${drift} (install will regenerate)`;
        assert.equal(JSON.parse(f.run("status").stdout).resolved_workers, expected);
        const textStatus = spawnSync(f.nodeExecutable, [f.script, "--home", f.home, "status"], {
          encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: "" },
        });
        assert.equal(textStatus.status, 0, textStatus.stdout + textStatus.stderr);
        assert.ok(textStatus.stdout.includes(`Resolved Worker configuration: ${expected}`));
        assert.deepEqual(f.snapshot(), beforeStatus);

        const result = f.run(command, args);
        assert.deepEqual(read(file), original);
        assert.equal(f.stateJson().workers_hash, hash);
        assert.equal(JSON.parse(f.run("status").stdout).resolved_workers, "applied");
        const after = f.snapshot();
        const backups = fs.readdirSync(f.state).filter((name) => name.startsWith("workers.json.edited-"));
        assert.equal(backups.length, drift === "edited" ? 1 : 0);
        for (const name of backups) {
          assert.match(name, /^workers\.json\.edited-\d{4}-\d{2}-\d{2}T\d{2}[:-]\d{2}[:-]\d{2}\.\d{3}Z$/);
          const aside = path.join(f.state, name);
          assert.ok(result.stdout.includes(aside));
          assert.deepEqual(read(aside), edited);
          if (!windows) assert.equal(fs.statSync(aside).mode & 0o777, 0o600);
          delete after[path.relative(f.home, aside)];
        }
        const relative = path.relative(f.home, file);
        delete originalFiles[relative];
        delete after[relative];
        assert.deepEqual(after, originalFiles);
      });
    }
  }

  test("resolved workers recovery preserves a backup created during publication", (t) => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    const file = path.join(f.state, "workers.json");
    const edited = Buffer.from("hand-edited workers\n");
    f.write(file, edited);
    const before = f.snapshot();
    const link = fs.linkSync;
    let aside;
    t.mock.method(fs, "linkSync", (temporary, destination) => {
      aside = destination;
      // Identical bytes must not make the competing backup look like our write.
      fs.writeFileSync(aside, edited, { mode: 0o600, flag: "wx" });
      link(temporary, aside);
    });
    assert.throws(() => new Setup(f.home).install(), /backup already exists/);
    assert.ok(aside.startsWith(`${file}.edited-`));
    assert.deepEqual(read(file), edited);
    assert.deepEqual(read(aside), edited);
    const after = f.snapshot();
    delete after[path.relative(f.home, aside)];
    assert.deepEqual(after, before);
  });

  for (const drift of ["missing", "edited"]) {
    test(`${drift} resolved workers require the YAML source to regenerate`, () => {
      const f = new Fixture();
      f.installOrchestration();
      f.run("install");
      const file = path.join(f.state, "workers.json");
      fs.unlinkSync(new Setup(f.home).models);
      if (drift === "missing") fs.unlinkSync(file);
      else f.write(file, "edited workers");
      const before = f.snapshot();
      assert.equal(JSON.parse(f.run("status").stdout).resolved_workers, `${drift} (regeneration needs workers.yml restored)`);
      assert.match(f.run("install", [], false).stderr, /regeneration needs workers\.yml restored/);
      assert.deepEqual(f.snapshot(), before);
    });
  }

  test("resolved workers recovery still refuses edited owned agents", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.run("install");
    f.write(path.join(f.state, "workers.json"), "edited workers");
    f.write(f.agent("opus"), "edited agent");
    const before = f.snapshot();
    assert.match(f.run("install", [], false).stderr, /edited.*opus\.md/);
    assert.deepEqual(f.snapshot(), before);
  });

  test("missing resource and duplicate import status", () => {
    const f = new Fixture();
    f.run("install");
    const template = path.join(f.skill, "assets/AGENTS.md");
    fs.unlinkSync(template);
    assert.match(f.run("status", [], false).stderr, /missing canonical/);
    f.write(template, "public\n");
    fs.writeFileSync(f.claude, cat(read(f.claude), IMPORT, NL));
    assert.match(f.run("status", [], false).stderr, /duplicate/);
  });
});

describe("user configuration migration", () => {
  const migrationRecord = (f) => path.join(f.state, "config-v3-migrated");

  test("install merges missing settings, deduplicates matching values, and leaves rollback copies", () => {
    const f = new Fixture();
    const token = migrationToken();
    f.installOrchestration({ defaults: { timeout_s: 900 }, profile: "codex" });
    f.write(f.personalFile("workers.yml"), "defaults: {effort: high}\n");
    f.writeLegacyDecision({ ...decisionSettings, api_key: token + "\r\n" });
    f.write(f.userConfig, "# Keep this comment\r\nversion: 3\r\ndefaults: {timeout_s: 900}\r\n");
    const repoFile = path.join(f.home, "project/.awb.yml");
    f.write(repoFile, "version: 1\n");
    const sources = [f.overridePath, f.operatorConfig, f.legacyDecide, f.personalFile("workers.yml"), repoFile];
    const before = sources.map((file) => hex(read(file)));

    const first = f.run("install");
    assert.match(first.stdout, /Migrated 3 legacy configuration file/);
    for (const file of sources.slice(0, 3)) assert.ok(first.stderr.includes(file));
    assert.ok(!(first.stdout + first.stderr).includes(token));
    assert.deepEqual(sources.map((file) => hex(read(file))), before);
    assert.match(read(f.userConfig).toString("utf8"), /Keep this comment/);
    const user = readConfig(f.userConfig).data;
    assert.deepEqual(user, { version: 3, defaults: { timeout_s: 900 }, profile: "codex",
      personal_skill: "example-workbench", decide: { ...decisionSettings, api_key_file: "decide.key" } });
    assert.ok(!read(f.userConfig).includes(token));
    assert.ok(readDecisionConfig(f.home).apiKey === token);
    assert.equal(JSON.parse(f.run("workers").stdout).defaults.timeout_s, 900);
    assert.ok(!read(path.join(f.state, "workers.json")).includes(token));
    assert.ok(exists(migrationRecord(f)));
    if (!windows) assert.equal(mode(f.decisionKey), 0o600);

    const published = [f.userConfig, f.decisionKey, migrationRecord(f)];
    const signature = () => published.map((file) => [hex(read(file)), fs.statSync(file, { bigint: true }).mtimeNs]);
    const after = signature();
    const repeat = f.run("install");
    assert.match(repeat.stdout, /no-op: already installed/);
    for (const file of sources.slice(0, 3)) assert.ok(!repeat.stderr.includes(file));
    assert.deepEqual(signature(), after);
  });

  test("conflicting settings and keys leave all existing files intact", () => {
    const f = new Fixture();
    const token = migrationToken();
    f.installOrchestration({ defaults: { timeout_s: 900 } });
    f.writeLegacyDecision({ ...decisionSettings, api_key: token });
    f.write(f.userConfig, "version: 3\ndefaults: {timeout_s: 800}\n");
    const sources = [f.overridePath, f.legacyDecide];
    const original = sources.map((file) => hex(read(file)));
    const conflict = f.run("install", [], false);
    assert.match(conflict.stderr, /conflicting setting defaults\.timeout_s/);
    assert.ok(conflict.stderr.includes(f.userConfig) && conflict.stderr.includes(f.overridePath));
    assert.ok(!exists(f.decisionKey) && !exists(migrationRecord(f)));
    assert.equal(read(f.userConfig).toString("utf8"), "version: 3\ndefaults: {timeout_s: 800}\n");

    f.write(f.userConfig, "version: 3\ndefaults: {timeout_s: 900}\n");
    fs.writeFileSync(f.decisionKey, migrationToken(), { mode: 0o600 });
    const oldKey = hex(read(f.decisionKey));
    const keyConflict = f.run("install", [], false);
    assert.match(keyConflict.stderr, /conflicting decision keys/);
    assert.ok(keyConflict.stderr.includes(f.decisionKey) && keyConflict.stderr.includes(f.legacyDecide));
    assert.ok(!keyConflict.stderr.includes(token));
    assert.equal(hex(read(f.decisionKey)), oldKey);
    assert.equal(read(f.userConfig).toString("utf8"), "version: 3\ndefaults: {timeout_s: 900}\n");
    assert.deepEqual(sources.map((file) => hex(read(file))), original);
    assert.ok(!exists(migrationRecord(f)));
  });

  test("an interrupted YAML publication reuses the private key and a published config needs key repair", (t) => {
    const f = new Fixture();
    const token = migrationToken();
    f.writeLegacyDecision({ ...decisionSettings, api_key: token });
    const link = fs.linkSync;
    const failingLink = t.mock.method(fs, "linkSync", (temporary, target) => {
      if (target === f.userConfig) {
        assert.ok(exists(f.decisionKey));
        if (!windows) assert.equal(mode(temporary), 0o600);
        throw new Error("fixture: interrupted YAML publication");
      }
      return link(temporary, target);
    });
    assert.throws(() => new Setup(f.home).install(), /interrupted YAML publication/);
    failingLink.mock.restore();
    assert.ok(!exists(f.userConfig) && !exists(migrationRecord(f)));
    fs.writeFileSync(f.decisionKey, token + "\r\n");
    const keyStamp = fs.statSync(f.decisionKey, { bigint: true }).mtimeNs;
    if (!windows) {
      fs.chmodSync(f.decisionKey, 0o644);
      assert.match(f.run("install", [], false).stderr, /mode 0600/);
      assert.ok(!exists(f.userConfig));
      fs.chmodSync(f.decisionKey, 0o600);
    }

    f.run("install");
    assert.equal(fs.statSync(f.decisionKey, { bigint: true }).mtimeNs, keyStamp);
    assert.ok(readDecisionConfig(f.home).apiKey === token);
    assert.ok(exists(migrationRecord(f)));
    // Even if a crash removed the completion record, a published config is authoritative.
    fs.unlinkSync(migrationRecord(f));
    fs.unlinkSync(f.decisionKey);
    const yaml = read(f.userConfig);
    assert.match(f.run("install", [], false).stderr, /could not open decision key/);
    assert.ok(!exists(f.decisionKey) && !exists(migrationRecord(f)));
    assert.deepEqual(read(f.userConfig), yaml);

    fs.writeFileSync(f.decisionKey, token, { mode: 0o600 });
    f.run("install");
    assert.deepEqual(read(f.userConfig), yaml);
    assert.ok(exists(migrationRecord(f)));
  });

  test("invalid or incomplete legacy credentials prevent Worker and operator publication", () => {
    for (const [overrides, error] of [
      [{ model: undefined }, /requires endpoint, model, and api_key/],
      [{ api_key: undefined }, /requires endpoint, model, and api_key/],
      [{ api_key: " \r\n" }, /key is empty/],
      [{ api_key: ["fixture", "line"].join("\n") }, /key must be on one line/],
      [{ endpoint: "https://api.example.invalid/?secret=example" }, /without credentials, query, or fragment/],
    ]) {
      const f = new Fixture();
      const token = migrationToken();
      f.write(f.overridePath, "defaults: {timeout_s: 900}\n");
      f.write(f.operatorConfig, '{"personalSkill":"example-workbench"}');
      f.writeLegacyDecision({ ...decisionSettings, api_key: token, ...overrides });
      const result = f.run("install", [], false);
      assert.match(result.stderr, error);
      assert.ok(result.stderr.includes(f.legacyDecide));
      assert.ok(!result.stderr.includes(token));
      assert.ok(!exists(f.userConfig) && !exists(f.decisionKey) && !exists(migrationRecord(f)));
    }
  });

  test("update migrates using the installed code and keeps generated state in its existing location", () => {
    const f = new Fixture();
    f.installOrchestration();
    f.nativeLock();
    f.run("install");
    f.write(f.overridePath, "defaults: {timeout_s: 900}\n");
    const result = f.run("update", ["--skills-cmd", f.fakeCommand()]);
    assert.match(result.stdout, /Migrated 1 legacy configuration file/);
    assert.equal(readConfig(f.userConfig).data.defaults.timeout_s, 900);
    assert.equal(f.json(path.join(f.state, "workers.json")).base.defaults.timeout_s, 900);
  });

  test("uninstall keeps authored settings and the key, and downgrade copies cannot refill deleted settings", () => {
    const f = new Fixture();
    const token = migrationToken();
    f.installOrchestration({ defaults: { timeout_s: 900 } });
    f.write(f.personalFile("workers.yml"), "defaults: {effort: high}\n");
    f.writeLegacyDecision({ ...decisionSettings, api_key: token });
    f.run("install");
    const authored = read(f.userConfig);
    const keyHash = hex(read(f.decisionKey));
    f.run("uninstall");
    assert.deepEqual(read(f.userConfig), authored);
    assert.equal(hex(read(f.decisionKey)), keyHash);
    assert.ok(exists(migrationRecord(f)));
    assert.ok(!exists(path.join(f.state, "workers.json")));

    // The legacy paths remain usable by the pre-migration readers on downgrade.
    const personal = path.join(f.home, ".agents/skills", readOperatorConfig(f.home).personalSkill, "workers.yml");
    const downgraded = workerBundle(new Setup(f.home).models, [], f.home, { personal, localOverride: f.overridePath });
    assert.equal(downgraded.base.defaults.timeout_s, 900);
    assert.equal(downgraded.base.defaults.effort, "high");
    assert.ok(readLegacyDecisionConfig(f.legacyDecide, f.home).apiKey === token);

    fs.unlinkSync(f.userConfig);
    f.run("install");
    assert.ok(!exists(f.userConfig));
    assert.equal(hex(read(f.decisionKey)), keyHash);
    assert.notEqual(f.json(path.join(f.state, "workers.json")).base.defaults.timeout_s, 900);
    assert.throws(() => readDecisionConfig(f.home), /configure decide.endpoint and decide.model/);
  });

  test("implicit home uses absolute AWB_HOME and XDG only selects the legacy Worker source", () => {
    const f = new Fixture();
    f.installOrchestration();
    const directory = path.join(f.temporary, "awb-config");
    const xdg = path.join(f.temporary, "old-xdg");
    const override = path.join(xdg, "agent-workbench/workers.yml");
    f.write(override, "defaults: {timeout_s: 900}\n");
    f.write(f.overridePath, "defaults: {timeout_s: 800}\n");
    const env = { ...process.env, HOME: f.home, USERPROFILE: f.home, AWB_HOME: directory,
      XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: "", CODEX_HOME: "", CLAUDE_CONFIG_DIR: "" };
    const run = (environment, ...args) => spawnSync(process.execPath, [path.join(ROOT, "bin/awb.mjs"), ...args],
      { encoding: "utf8", env: environment });
    assert.match(run({ ...env, AWB_HOME: "relative" }, "install").stderr, /AWB_HOME must be an absolute path/);
    const installed = run(env, "install");
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    assert.ok(installed.stderr.includes(override));
    assert.equal(readConfig(path.join(directory, "config.yml")).data.defaults.timeout_s, 900);
    assert.ok(!exists(f.userConfig));
    assert.ok(!exists(path.join(xdg, "agent-workbench/config.yml")));
    const explicit = run(env, "--home", f.home, "workers");
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.notEqual(JSON.parse(explicit.stdout).defaults.timeout_s, 900);
  });

  test("equivalent team layouts prefer config.yml, and conflicting layouts are left intact", () => {
    const f = new Fixture();
    f.installOrchestration();
    const legacy = f.personalFile("workers.yml");
    const authored = f.personalFile("config.yml");
    f.write(legacy, "version: 2\ndefaults: {timeout_s: 900}\n");
    f.write(authored, "version: 3\ndefaults: {timeout_s: 900}\n");
    const installed = f.run("install");
    assert.ok(installed.stderr.includes(legacy));
    assert.deepEqual(f.stateJson().personal_files, ["config.yml"]);
    f.write(legacy, "version: 2\ndefaults: {timeout_s: 800}\n");
    const before = f.snapshot();
    assert.match(f.run("install", [], false).stderr, /conflicting team configuration layouts/);
    assert.deepEqual(f.snapshot(), before);
  });
});
