import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { referenceRoot, retiredIds } from "./js-reference.mjs";
import { launcherName, npmInvocation, prependPath, runLauncher } from "../tests/fixtures/executables.mjs";

const skills = ["host-ops", "manage-lane", "orchestrate-harnesses", "prompt-for-decisions", "workbench-setup"];
const NATIVE_SKILLS = "skills@1.10.1";

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, [command, ...args, result.stdout, result.stderr].join("\n"));
  return result.stdout;
}

function npm(command, args, options) {
  return run(...npmInvocation(command, args), options);
}

function globalSnapshot(home) {
  const snapshot = {};
  function record(relative, depth) {
    const target = path.join(home, relative);
    const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      snapshot[relative] = null;
      return;
    }
    snapshot[relative] = [stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.ino];
    if (stat.isDirectory() && depth > 0) {
      for (const name of fs.readdirSync(target).sort()) record(path.join(relative, name), depth - 1);
    }
  }
  for (const root of [".agents", ".codex", ".claude"]) record(root, 4);
  for (const file of ["AGENTS.md", "CLAUDE.md", ".codex/AGENTS.md", ".claude/CLAUDE.md"]) record(file, 0);
  return snapshot;
}

function copiedSkills(directory, found = new Set()) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) copiedSkills(target, found);
    else if (entry.name === "SKILL.md" && entry.isFile()) found.add(path.basename(directory));
  }
  return found;
}

function discoverSkills(env) {
  const output = npm("npx", ["--yes", NATIVE_SKILLS, "add", process.cwd(), "--list"], { env });
  process.stdout.write(output);
  for (const skill of skills) assert.ok(output.includes(skill), `skills CLI did not discover ${skill}`);
}

function verifyDelivery(tmp, env, tarball, version, nativeName) {
  const windows = process.platform === "win32";
  const prefix = path.join(tmp, "global prefix");
  const bin = windows ? prefix : path.join(prefix, "bin");
  const home = path.join(tmp, "global user");
  fs.mkdirSync(home);
  const isolated = { ...env, HOME: home, USERPROFILE: home, npm_config_ignore_scripts: "true" };
  for (const key of ["AWB_HOME", "AGENT_WORKBENCH_STATE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
    "XDG_CONFIG_HOME", "XDG_STATE_HOME", "T3CODE_HOME", "T3CODE_THREAD_ID"]) delete isolated[key];
  const before = globalSnapshot(home);
  npm("npm", ["install", "--global", "--prefix", prefix, "--offline", "--ignore-scripts",
    "--omit=optional", "--no-audit", "--no-fund", tarball], { cwd: tmp, env: isolated });
  const globalEnv = { ...isolated };
  prependPath(globalEnv, bin);
  const invoke = (alias, ...args) => {
    const result = runLauncher(path.join(bin, launcherName(alias)), args, { cwd: tmp, env: globalEnv, encoding: "utf8" });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.trim();
  };
  for (const alias of ["awb", "agent-workbench"]) assert.equal(invoke(alias, "--version"), version);
  assert.deepEqual(globalSnapshot(home), before, "npm delivery must leave harness settings unchanged");
  invoke("awb", "setup");
  const status = () => JSON.parse(invoke("agent-workbench", "status", "--json"));
  const current = status();
  assert.equal(current.setup_state, "applied", current.setup_error);
  assert.equal(current.runtime.package_version, version);
  const root = npm("npm", ["root", "--global", "--prefix", prefix], { cwd: tmp, env: isolated }).trim();
  const binary = path.join(root, "@onsager", "awb", "bin", "native", nativeName);
  assert.equal(fs.realpathSync.native(current.runtime.path), fs.realpathSync.native(binary));
  const registered = [".codex/hooks.json", ".codex/config.toml", ".claude/settings.json"];
  const snapshot = () => registered.map((name) => fs.readFileSync(path.join(home, name)));
  const original = snapshot();
  invoke("agent-workbench", "setup");
  invoke("awb", "update");
  assert.deepEqual(snapshot(), original);
  for (const name of ["awb", "agent-workbench"]) {
    for (const suffix of windows ? [".exe", ".cmd", ".ps1"] : [""]) {
      assert.ok(!fs.existsSync(path.join(home, ".local/bin", name + suffix)), "setup made a duplicate launcher");
    }
  }
  if (windows) {
    for (const alias of ["awb", "agent-workbench"]) {
      const selected = run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-Command ${alias}).Source`], { env: globalEnv }).trim();
      assert.equal(fs.realpathSync.native(selected), fs.realpathSync.native(path.join(bin, alias + ".ps1")));
      assert.equal(run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", `${alias} --version`],
        { env: globalEnv }).trim(), version);
    }
    // PowerShell can still reach a stale package when its cmd shims are absent.
    const manifest = path.join(root, "@onsager", "awb", "package.json");
    const bytes = fs.readFileSync(manifest);
    const shims = ["awb", "agent-workbench"].map((alias) => path.join(bin, alias + ".cmd"));
    for (const shim of shims) fs.renameSync(shim, shim + ".saved");
    try {
      fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(bytes), version: "99.0.0" }));
      const result = spawnSync(binary, ["status", "--json"], { cwd: tmp, env: globalEnv, encoding: "utf8" });
      assert.equal(result.status, 1, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.setup_state, "partial");
      for (const alias of ["awb", "agent-workbench"]) {
        const candidate = report.runtime.launchers[alias].powershell_path_candidates[0];
        assert.equal(candidate.kind, "conflict");
        assert.equal(candidate.package_version, "99.0.0");
      }
      assert.deepEqual(snapshot(), original);
    } finally {
      fs.writeFileSync(manifest, bytes);
      for (const shim of shims) fs.renameSync(shim + ".saved", shim);
    }
  }
  invoke("awb", "uninstall");
  assert.equal(invoke("agent-workbench", "--version"), version);

  const once = path.join(tmp, "one-shot");
  fs.mkdirSync(once);
  const cache = path.join(tmp, "one-shot-cache");
  const oneEnv = { ...isolated, HOME: once, USERPROFILE: once, npm_config_cache: cache };
  npm("npx", ["--offline", "--yes", "--ignore-scripts", "--package", tarball, "--", "awb", "setup"],
    { cwd: once, env: oneEnv });
  fs.rmSync(cache, { recursive: true, force: true });
  const durable = path.join(once, ".local/bin", windows ? "awb.exe" : "awb");
  const after = JSON.parse(run(durable, ["status", "--json"], { cwd: once, env: oneEnv }));
  assert.equal(after.setup_state, "applied", after.setup_error);
  assert.equal(after.installed_release, version);
  assert.ok(Object.keys(after.codex_trust).length > 0);
  assert.ok(Object.values(after.codex_trust).every((value) => value === "trusted"));
  assert.ok(!fs.readFileSync(path.join(once, ".codex/hooks.json"), "utf8").includes("_npx"));
}

function installedCli(tmp, tarball, env) {
  const project = path.join(tmp, "project");
  const home = path.join(tmp, "hook smoke's % home");
  fs.mkdirSync(project);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ private: true }));
  npm("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", path.resolve(tarball)],
    { cwd: project, env });
  const pkg = path.join(project, "node_modules", "@onsager", "awb");
  const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
  const entry = path.join(pkg, manifest.bin.awb);
  const options = { cwd: project, env };
  const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
  const launcher = path.join(project, "node_modules", ".bin", launcherName("awb"));
  const result = runLauncher(launcher, ["--version"], { ...options, encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, [launcher, result.stdout, result.stderr].join("\n"));
  assert.equal(result.stdout.trim(), version);
  assert.deepEqual(manifest.bin, { awb: "bin/native.mjs", "agent-workbench": "bin/native.mjs" });
  assert.equal(manifest.scripts, undefined);
  const list = (cli) => JSON.parse(run(process.execPath, [cli, "--home", home, "rules", "list", "--json"], options));
  const historical = list(path.join(referenceRoot(), "bin/awb.mjs"));
  const retained = historical.filter(({ id }) => !retiredIds.has(id));
  const inventory = list(entry);
  assert.ok(inventory.every(({ origin }) => origin === "policy::builtins"));
  const guard = inventory.find(({ id }) => id === "declarative-guard");
  assert.equal(guard.checks.length, 1);
  assert.equal(guard.checks[0].effectiveMode, "deny");
  const configured = inventory.find(({ id }) => id === "configured-rule");
  const missingBundle = {
    modeSource: "workers.json (base.policy)", effectiveMode: "unknown", cause: "Compiled workers.json is missing.",
  };
  assert.deepEqual(configured.checks, [{
    scope: "Observed tool calls, inbox sends and schedule writes",
    supportedMode: "deny", ...missingBundle,
    expectedEffect: "Blocks actions restricted by enforced configured policy.",
  }]);
  const inboxDelivery = inventory.find(({ id }) => id === "inbox-delivery");
  assert.deepEqual(inboxDelivery.checks, [{
    scope: "Inbox sends and queued-message delivery changes",
    supportedMode: "deny", effectiveMode: "deny",
    expectedEffect: "Blocks inbox delivery when the destination address or delivery mode cannot be verified.",
  }]);
  const nativeRules = inventory.filter((rule) => rule !== guard && rule !== configured && rule !== inboxDelivery);
  const inbox = nativeRules.find(({ id }) => id === "chief-inbox");
  assert.equal(inbox.checks.length, 2);
  assert.equal(inbox.checks[1].scope, "Inbox queue mode");
  assert.equal(inbox.checks[1].effectiveMode, "deny");
  // Polling advice now has an operator setting. This fresh home has no bundle yet.
  const polling = retained.find(({ id }) => id === "github-polling");
  assert.equal(polling.checks[0].effectiveMode, "advisory");
  Object.assign(polling.checks[0], missingBundle);
  // Preserve the order, descriptions and evidence fields of every retained check.
  assert.deepEqual(nativeRules.map((rule) => ({
    ...rule, origin: "policy-hook.mjs", checks: rule === inbox ? rule.checks.slice(0, 1) : rule.checks,
  })), retained, "native rule inventory differs from the reference");
  assert.match(run(process.execPath, [entry, "--home", home, "help", "share"], options), /Usage: awb share put/);
  for (const alias of ["awb", "agent-workbench"]) {
    const aliasPath = path.join(project, "node_modules", ".bin", launcherName(alias));
    const inventory = runLauncher(aliasPath, ["rules", "show", "operator-command", "--json"], { ...options, encoding: "utf8" });
    assert.equal(inventory.status, 0, inventory.stderr);
    assert.equal(JSON.parse(inventory.stdout).id, "operator-command");
    const help = runLauncher(aliasPath, ["rules", "--help"], { ...options, encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /rules list/);
  }
  const nativeName = `awb-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`;
  const native = path.join(pkg, "bin", "native", nativeName);
  const policyArgs = ["policy", "preview", path.resolve("crates/cli/fixtures/rules.yml"),
    path.resolve("crates/cli/fixtures/observations.json")];
  const policy = (command, args) => {
    const awbHome = path.join(tmp, `policy-${command}`);
    const opts = { encoding: "utf8", cwd: project, env: { ...env, AWB_HOME: awbHome } };
    const result = command === "native"
      ? spawnSync(native, args, opts)
      : runLauncher(path.join(project, "node_modules", ".bin", launcherName(command)), args, opts);
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const preview = policy("native", policyArgs);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).findings[0].outcome, "matched");
  const help = policy("native", ["policy", "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /awb policy preview/);
  const invalid = policy("native", ["policy", "invalid"]);
  assert.ok(invalid.status > 0);
  assert.match(invalid.stderr, /awb policy/);
  for (const alias of ["awb", "agent-workbench"]) {
    assert.match(policy(alias, ["--help"]).stdout, /^  policy +/m);
    assert.deepEqual(policy(alias, ["help", "policy"]), help);
    assert.deepEqual(policy(alias, policyArgs), preview);
    assert.deepEqual(policy(alias, ["policy", "invalid"]), invalid);
  }
  const saved = native + ".saved";
  fs.renameSync(native, saved);
  try {
    const missing = policy("awb", ["policy", "--help"]);
    assert.ok(missing.status > 0);
    assert.match(missing.stderr, /cannot run bundled Rust executable/);
  } finally {
    fs.renameSync(saved, native);
  }
  const npmRead = npm("npm", ["exec", "--offline", "--yes", "false", "--package", "@onsager/awb", "--",
    "awb", "rules", "show", "operator-command", "--json"], options);
  const npxRead = npm("npx", ["--offline", "--package", "@onsager/awb", "--",
    "agent-workbench", "rules", "show", "operator-command", "--json"], options);
  assert.deepEqual(JSON.parse(npmRead), JSON.parse(npxRead));
  assert.equal(JSON.parse(npmRead).id, "operator-command");
  assert.match(run(process.execPath, [entry, "--home", home, "triage", "report"], {
    ...options, env: { ...env, AGENT_WORKBENCH_STATE_HOME: path.join(home, ".local", "state") },
  }), /No drop candidates/);
  const authored = path.join(home, ".awb", "config.yml");
  fs.mkdirSync(path.dirname(authored));
  fs.writeFileSync(authored, "version: 3\ndecide: {endpoint: 'https://api.example.invalid/', model: example-model}\n");
  const decision = spawnSync(process.execPath, [entry, "--home", home, "decide"], {
    ...options, encoding: "utf8", input: '{"state":"example","question":"Choose"}',
  });
  assert.equal(decision.status, 1, decision.stderr);
  assert.match(decision.stderr, /could not open decision key/);
  fs.rmSync(path.dirname(authored), { recursive: true });
  verifyDelivery(tmp, env, path.resolve(tarball), version, nativeName);
  return { entry, home, project };
}

function referenceHookSmoke(home, env) {
  const project = home;
  for (const key of ["AGENT_WORKBENCH_STATE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "T3CODE_HOME", "T3CODE_THREAD_ID"]) {
    delete env[key];
  }
  fs.cpSync("skills", path.join(home, ".agents", "skills"), { recursive: true });
  fs.mkdirSync(path.join(home, ".codex"));
  const chief = { environment: "example-env", thread: "example-chief" };
  const coordinator = { environment: "example-env", thread: "example-coordinator" };
  const override = path.join(home, ".config", "agent-workbench", "workers.yml");
  fs.mkdirSync(path.dirname(override), { recursive: true });
  fs.writeFileSync(override, JSON.stringify({ policy: { chief_pm: chief, inbox_intake: { coordinator } } }));
  const awb = (...args) => run(process.execPath, [path.resolve("bin/awb.mjs"), ...args], { cwd: project, env });
  awb("install");
  run("git", ["init", "--quiet"], { cwd: project, env });
  assert.match(awb("rules", "test", "--action", "worker.dispatch", "--fixture", "demo", "--repo", project), /Decision: ask/);
  const status = JSON.parse(awb("status", "--json"));
  assert.equal(status.hooks[".*"], "applied");
  assert.equal(status.codex_hooks["^exec_command$"], "applied");

  const hooks = (file) => JSON.parse(fs.readFileSync(path.join(home, file), "utf8")).hooks;
  const claude = hooks(".claude/settings.json");
  const codex = hooks(".codex/hooks.json");
  const windows = process.platform === "win32";
  const tool = windows ? "PowerShell" : "Bash";
  const codexTool = windows ? "PowerShell" : "exec_command";
  const read = windows ? "Get-Location" : "pwd";
  const write = windows ? "Set-Content smoke.txt value" : "touch smoke.txt";
  const session = { cwd: project, session_id: "hook-smoke", turn_id: "smoke-turn" };
  fs.writeFileSync(path.join(home, ".local", "state", "agent-workbench", "codex-managers.json"),
    JSON.stringify({ sessions: [session.session_id] }));

  function call(handler, payload, powershell = false) {
    const options = { cwd: project, env, input: JSON.stringify({ ...session, ...payload }), timeout: 30_000 };
    const { command, args } = handler;
    if (args) return run(command, args, options); // Claude Code exec form.
    if (!windows) return run("/bin/sh", ["-c", command], options);
    if (powershell) return run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", command], options);
    // Match Codex's Windows runner. It quotes the complete command after /C.
    return run(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", '"' + command + '"'],
      { ...options, windowsVerbatimArguments: true });
  }

  function verify(hooks, matcher, toolName, powershell) {
    const handler = hooks.PreToolUse.find((entry) => entry.matcher === matcher)?.hooks[0];
    assert.ok(handler?.command, "Missing PreToolUse command for " + matcher);
    call(hooks.UserPromptSubmit[0].hooks[0], { hook_event_name: "UserPromptSubmit", prompt: "Review the local setup." }, powershell);
    const preToolUse = (command) => call(handler, {
      hook_event_name: "PreToolUse", tool_name: toolName, tool_input: { command },
    }, powershell);
    assert.equal(preToolUse(read).trim(), "", "Expected read to pass");
    assert.equal(preToolUse(write).trim(), "", "Expected routine work to use native permissions");
    const decision = JSON.parse(preToolUse("git push origin HEAD:main")).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /task branch/);
  }
  verify(claude, ".*", tool);
  const codexMatcher = windows ? "^(PowerShell|powershell)$" : "^exec_command$";
  verify(codex, codexMatcher, codexTool);
  if (windows) {
    verify(codex, "^exec_command$", "exec_command", true);
    const shim = path.join(home, "ostrom-shim");
    const marker = path.join(home, "ostrom-was-run.txt");
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, "ostrom.cmd"), `@echo off\r\necho invoked>${marker}\r\n`);
    prependPath(env, shim);
    const handler = codex.PreToolUse.find((entry) => entry.matcher === "^(PowerShell|powershell)$")?.hooks[0];
    assert.ok(handler?.command, "Missing native PowerShell Codex hook");
    call(handler, { hook_event_name: "UserPromptSubmit", prompt: "Review the local setup." }, true);
    const result = call(handler, { hook_event_name: "PreToolUse", tool_name: "PowerShell",
      tool_input: { command: "ostrom.cmd --json connect --daemon" } }, true);
    const decision = JSON.parse(result).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /Direct `ostrom connect` \(pairing or daemon\)/);
    assert.equal(fs.existsSync(marker), false, "The harmless Ostrom shim must never execute");
  }

  const state = path.join(home, ".local", "state", "agent-workbench");
  const workers = path.join(state, "workers.json");
  const compiled = JSON.parse(fs.readFileSync(workers, "utf8"));
  const rule = compiled.base.policy.rules.find(({ id }) => id === "chief-inbox");
  const legacyReason = "Record routine status, ETAs, progress, and acknowledgments in your Ostrom lane record.";
  assert.equal(rule.reason, legacyReason);
  rule.reason = "Installed evaluator reached the intake guard.";
  fs.writeFileSync(workers, JSON.stringify(compiled));

  const toolName = "mcp__t3_code_direct__t3_thread_send";
  const send = (hooks, matcher, threadId) => call(hooks.PreToolUse.find((entry) => entry.matcher === matcher).hooks[0], {
    hook_event_name: "PreToolUse", agent_id: "intake-smoke-worker", tool_name: toolName,
    tool_input: { threadId, environmentId: coordinator.environment, mode: "queue", message: "Update.\n\n-- WB_MSG kind=status" },
  });
  const installedSends = [[claude, ".*"], [codex, `^${toolName}$`]];
  for (const [hooks, matcher] of installedSends) {
    assert.equal(JSON.parse(send(hooks, matcher, coordinator.thread)).hookSpecificOutput.additionalContext, rule.reason);
  }

  const evaluator = path.join(home, ".agents", "skills", "workbench-setup", "scripts", "typed-rules.mjs");
  fs.renameSync(evaluator, evaluator + ".missing");
  for (const [hooks, matcher] of installedSends) {
    assert.equal(JSON.parse(send(hooks, matcher, coordinator.thread)).hookSpecificOutput.additionalContext, legacyReason);
    assert.equal(send(hooks, matcher, "unrelated-thread").trim(), "");
  }

  const chiefEvaluator = path.join(path.dirname(evaluator), "chief-routing.mjs");
  fs.renameSync(chiefEvaluator, chiefEvaluator + ".missing");
  for (const [hooks, matcher] of installedSends) {
    assert.equal(JSON.parse(send(hooks, matcher, chief.thread)).hookSpecificOutput.additionalContext, legacyReason);
  }
  compiled.base.routing = { ...compiled.base.routing, chief: { allowed_senders: [coordinator] } };
  fs.writeFileSync(workers, JSON.stringify(compiled));
  for (const [hooks, matcher] of installedSends) {
    const result = JSON.parse(send(hooks, matcher, chief.thread)).hookSpecificOutput;
    assert.notEqual(result.permissionDecision, "deny");
    assert.equal(result.additionalContext, legacyReason);
    assert.equal(send(hooks, matcher, "unrelated-thread").trim(), "");
  }
}

async function referenceHookUpgrade(tmp, env, release64, release65) {
  const combined = "^mcp__t3_code_direct__(delegate_task|t3_thread_(list|read|launch|configure)|create_threads|schedule_task)$";
  const direct = "^mcp__t3_code_direct__(delegate_task|t3_thread_launch|t3_thread_configure|create_threads|schedule_task)$";
  const observation = "mcp__t3_code__t3_thread_(list|read)";
  const directObservation = "^mcp__t3_code_direct__t3_thread_(list|read)$";
  const addedMatchers = [
    "^mcp__t3_code__tool_call$",
    "^mcp__t3_code_direct__tool_call$",
    observation,
    directObservation,
    "^(?:mcp__t3_code(?:_direct)?__)?request_secret$",
    "^mcp__t3_code(?:_direct)?__run_scheduled_task_now$",
    "^ScheduleWakeup$",
    "^mcp__t3_code(?:_direct)?__delete_scheduled_task$",
  ];
  for (const key of ["AGENT_WORKBENCH_STATE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "T3CODE_HOME", "T3CODE_THREAD_ID"]) {
    delete env[key];
  }
  const installer = "skills/workbench-setup/scripts/workbench.mjs";
  const { Setup, RELEASE, codexHookHash, codexHookKey, shellQuote } = await import(pathToFileURL(path.resolve(installer)).href);
  assert.notEqual(RELEASE, "0.2.65", "The upgrade fixture needs a new saved release");
  const foreign = { matcher: "^fixture-first$", hooks: [{ type: "command", command: "foreign-first" }] };
  const guide = "Run awb trust to trust awb's Codex hooks.";
  const assertAutoTrust = (output, expected) => {
    assert.equal(output.trim().split(/\r?\n/).filter((line) => line === "Codex hooks trusted").length, expected);
    assert.ok(!output.includes(guide));
    assert.doesNotMatch(output, /\/hooks/);
  };
  // In these fixtures, the raw hook trust tables occupy the end of config.toml.
  const trustTables = (config) => config.toString("latin1").match(/^\[hooks\.state\.[\s\S]*/m)?.[0];
  for (const [scenario, release, version] of [
    ["append-only", release64, "0.2.64"],
    ["stock", release65, "0.2.65"],
    ["edited-combined", release65, "0.2.65"],
  ]) {
    const home = path.join(tmp, scenario);
    fs.mkdirSync(home);
    const skills = path.join(home, ".agents", "skills");
    const { codexHooks, codexSettings, statePath, workersPath, shared } = new Setup(home);
    const awb = (release, ...args) => run(process.execPath, [path.join(release, "bin/awb.mjs"), "--home", home, ...args],
      { env: { ...env, HOME: home, USERPROFILE: home } });
    const deploy = (release) => fs.cpSync(path.join(release, "skills"), skills, { recursive: true });
    const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
    const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + "\n");
    const files = () => [codexHooks, codexSettings, statePath, shared].map((file) => fs.readFileSync(file));

    fs.mkdirSync(path.dirname(codexHooks), { recursive: true });
    writeJson(codexHooks, { hooks: { PreToolUse: [foreign] } });
    deploy(release);
    assert.equal(awb(release, "--version").trim(), version);
    awb(release, "install");
    const state = readJson(statePath);
    assert.equal(state.release, version);
    const installed = readJson(codexHooks);
    const list = installed.hooks.PreToolUse;
    assert.deepEqual(list[0], foreign);
    const addedHooks = addedMatchers.filter((matcher) =>
      !list.some((entry) => entry.matcher === matcher) && (matcher !== directObservation || scenario !== "stock"))
      .map((matcher) => ({ matcher, hooks: list[1].hooks }));
    let toAppend;
    if (scenario === "append-only") {
      // A locally absent registration must be appended after both existing and foreign entries.
      [toAppend] = list.splice(1, 1);
      assert.equal(toAppend.matcher, "Agent|spawn_agent");
    } else {
      assert.ok(list.some(({ matcher }) => matcher === combined));
      assert.ok(list.some(({ matcher }) => matcher === observation));
    }
    const tables = Object.entries(installed.hooks).flatMap(([event, entries]) =>
      entries.map(({ matcher, hooks: [handler] }, index) => {
        const key = codexHookKey(codexHooks, event, index);
        const hash = codexHookHash(event, matcher, handler);
        return `\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}\n`;
      }));
    const combinedIndex = list.findIndex(({ matcher }) => matcher === combined);
    let retainedTrust = scenario === "append-only" ? tables.join("") : tables[0];
    if (scenario === "stock") {
      // Fleet has native trust tables, with no AWB-written record for the pending combined hook.
      assert.equal(state.codex_trust?.length ?? 0, 0);
      retainedTrust = tables.filter((_, index) => index !== combinedIndex).join("");
    }
    fs.appendFileSync(codexSettings, retainedTrust);
    let edited;
    if (scenario === "edited-combined") {
      const registration = list.find(({ matcher }) => matcher === combined);
      const ownership = state.codex_hooks.find(({ matcher }) => matcher === combined);
      assert.deepEqual(registration, ownership);
      edited = { ...registration, hooks: [{ ...registration.hooks[0], command: "edited-combined" }] };
      list[list.indexOf(registration)] = edited;
    }
    writeJson(codexHooks, installed);

    deploy(".");
    const template = path.join(skills, "workbench-setup/assets/AGENTS.md");
    if (scenario !== "append-only") {
      fs.appendFileSync(template, "\nUpdated setup fixture.\n");
    }
    if (scenario === "append-only") {
      const before = fs.readFileSync(codexSettings);
      assertAutoTrust(awb(".", "install"), 1);
      list.push(toAppend, ...addedHooks);
      assert.deepEqual(readJson(codexHooks), installed);
      const trusted = fs.readFileSync(codexSettings);
      assert.deepEqual(trusted.subarray(0, before.length), before);
      assert.ok(trusted.length > before.length);

      fs.unlinkSync(workersPath);
      assert.equal(awb(".", "install").split(/\r?\n/, 1)[0], "installed");
      assert.equal(fs.existsSync(workersPath), true);
      assert.deepEqual(readJson(codexHooks), installed);
      assert.deepEqual(fs.readFileSync(codexSettings), trusted);
    } else {
      if (scenario === "stock") {
        const editedWorkers = "local Worker configuration\n";
        fs.writeFileSync(workersPath, editedWorkers);
        const before = files();
        assert.throws(() => awb(".", "uninstall"), /resolved Worker configuration is edited or foreign/);
        assert.equal(fs.readFileSync(workersPath, "utf8"), editedWorkers);
        assert.deepEqual(files(), before);
      }
      fs.unlinkSync(workersPath);
      const [hooksBefore, configBefore, , sharedBefore] = files();
      const upgradeOutput = awb(".", "install", "--from-setup");
      assertAutoTrust(upgradeOutput, 0);
      if (scenario === "stock") {
        assert.equal(upgradeOutput.split(/\r?\n/).filter((line) => /^\d+ ok$/.test(line)).length, 1,
          "Stock first-upgrade install must print exactly one status summary");
      }
      assert.deepEqual(fs.readFileSync(codexHooks), hooksBefore);
      assert.deepEqual(fs.readFileSync(codexSettings), configBefore);
      if (scenario === "stock") assert.equal(trustTables(fs.readFileSync(codexSettings)), trustTables(configBefore));
      assert.notDeepEqual(fs.readFileSync(shared), sharedBefore);
      assert.equal(fs.existsSync(workersPath), true);
      const upgradedState = readJson(statePath);
      assert.equal(upgradedState.release, RELEASE);
      assert.deepEqual(upgradedState.codex_hooks, state.codex_hooks);
      assert.deepEqual(upgradedState.codex_trust, state.codex_trust);

      if (scenario === "stock") {
        const priorTrust = fs.readFileSync(codexSettings);
        const skillSource = "skills/workbench-setup";
        const [commit, skillFolderHash] = run("git", ["rev-parse", "HEAD", `HEAD:${skillSource}`]).trim().split(/\r?\n/);
        const lock = path.join(home, ".agents", ".skill-lock.json");
        const native = {
          version: 3, skills: { "workbench-setup": {
            source: "onsager-ai/agent-workbench", sourceType: "github", skillPath: `${skillSource}/SKILL.md`,
            commit, skillFolderHash,
          } },
        };
        writeJson(lock, native);
        // Skills reinstalls into the fresh stage even when the upstream tree hash is unchanged.
        const updater = path.join(tmp, "hook-upgrade-skills.mjs");
        fs.writeFileSync(updater, `import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
assert.deepEqual(process.argv.slice(2), ["update", "workbench-setup", "-g", "-y"]);
const stage = os.homedir();
assert.equal(path.dirname(stage), ${JSON.stringify(skills)});
const agents = path.join(stage, ".agents");
fs.cpSync(${JSON.stringify(path.resolve(skillSource))}, path.join(agents, "skills", "workbench-setup"), { recursive: true });
const lock = path.join(agents, ".skill-lock.json");
const native = JSON.parse(fs.readFileSync(lock, "utf8"));
native.skills["workbench-setup"].updatedAt = new Date().toISOString();
fs.writeFileSync(lock, JSON.stringify(native));
`);
        const skillsCmd = [process.execPath, updater].map(shellQuote).join(" ");
        const refreshFiles = [template, lock];
        const beforeRefresh = refreshFiles.map((file) => fs.readFileSync(file));
        assertAutoTrust(awb(".", "setup", "--skills-cmd", skillsCmd), 1);
        assert.deepEqual(refreshFiles.map((file) => fs.readFileSync(file)), beforeRefresh);
        const firstAddedIndex = list.length;
        list.push(...addedHooks);
        assert.deepEqual(readJson(codexHooks), installed);
        const autoTrusted = fs.readFileSync(codexSettings);
        assert.deepEqual(autoTrusted.subarray(0, priorTrust.length), priorTrust);

        const modifiedTrust = tables[combinedIndex].replace(/trusted_hash = "[^"]+"/, 'trusted_hash = "sha256:changed"');
        const modified = Buffer.concat([priorTrust, Buffer.from(modifiedTrust)]);
        fs.writeFileSync(codexSettings, modified);
        assert.doesNotMatch(awb(".", "install", "--from-setup"), /Codex hooks trusted|\/hooks/);
        assert.deepEqual(fs.readFileSync(codexSettings), modified);
        assert.deepEqual(readJson(codexHooks), installed);
        const conflicted = files();
        assert.throws(() => awb(".", "trust"), /foreign or changed Codex trust/);
        assert.deepEqual(files(), conflicted);

        fs.writeFileSync(codexSettings, priorTrust);
        assert.equal(awb(".", "trust").trim(), "Codex hooks trusted");
        assert.deepEqual(fs.readFileSync(codexSettings), autoTrusted);
        assert.deepEqual(fs.readFileSync(codexSettings).subarray(0, priorTrust.length), priorTrust);
        const expectedTrust = [combinedIndex, ...addedHooks.map((_, index) => firstAddedIndex + index)].map((index) => {
          const { matcher, hooks: [handler] } = list[index];
          return {
            key: codexHookKey(codexHooks, "PreToolUse", index),
            hash: codexHookHash("PreToolUse", matcher, handler),
          };
        });
        assert.deepEqual(readJson(statePath).codex_trust.map(({ key, hash }) => ({ key, hash })), expectedTrust);
        const trusted = files();
        const next = awb(".", "setup", "--skills-cmd", skillsCmd);
        assert.match(next, /^no-op: already installed/m);
        assert.ok(!next.includes(guide));
        assert.deepEqual(files(), trusted);
        assert.deepEqual(refreshFiles.map((file) => fs.readFileSync(file)), beforeRefresh);
      } else {
        // The edited handler is foreign even though it still has the combined matcher.
        const configBeforeAppend = fs.readFileSync(codexSettings);
        const original = state.codex_hooks.find(({ matcher }) => matcher === combined);
        const appended = { matcher: direct, hooks: original.hooks };
        const rejected = spawnSync(process.execPath, [path.join(".", "bin/awb.mjs"), "--home", home, "install"],
          { encoding: "utf8", env: { ...env, HOME: home, USERPROFILE: home } });
        assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
        assert.match(rejected.stderr, /owned Codex hook .* (?:missing or changed|unexpected handler)/);
        const updated = readJson(codexHooks);
        assert.deepEqual(updated.hooks.PreToolUse, [...list, appended, ...addedHooks]);
        assert.deepEqual(fs.readFileSync(codexSettings), configBeforeAppend,
          "Appending replacement and new matchers must not write native trust tables");
        assert.deepEqual(readJson(statePath).codex_hooks.find(({ matcher }) => matcher === combined), original);
      }

      // A missing generated configuration must not block explicit uninstall.
      fs.unlinkSync(workersPath);
    }

    awb(".", "uninstall");
    assert.deepEqual(readJson(codexHooks).hooks, { PreToolUse: edited ? [foreign, edited] : [foreign], Stop: [], UserPromptSubmit: [] });
    const remainingConfig = fs.readFileSync(codexSettings, "utf8");
    assert.ok(remainingConfig.includes(retainedTrust));
    if (scenario === "stock") assert.equal(trustTables(Buffer.from(remainingConfig)), trustTables(Buffer.from(retainedTrust)));
    assert.equal(fs.existsSync(statePath), false);
    assert.equal(fs.existsSync(workersPath), false);
    console.log(`Verified Codex hook install and uninstall (${scenario})`);
  }
}

function testNames(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => entry.name).sort();
}

const check = process.argv[2];
if (check === "tests") {
  const tests = testNames("tests").map((name) => path.join("tests", name));
  assert.ok(tests.length, "No tests found");
  run(process.execPath, ["--test", ...tests], { stdio: "inherit" });
} else if (check === "reference-tests") {
  const reference = referenceRoot();
  const tests = testNames("tests/reference").map((name) => path.join("tests", name));
  assert.ok(tests.length, "No historical JavaScript tests found");
  // Relative imports in these suites expect the historical directory structure.
  fs.cpSync("tests/reference", path.join(reference, "tests"), { recursive: true });
  run(process.execPath, ["--test", "tests/layout.test.mjs", ...tests], { cwd: reference, stdio: "inherit" });
} else {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "awb-ci-")));
  try {
    const env = { ...process.env, npm_config_cache: path.join(tmp, "npm-cache") };
    if (check === "reference-hook-upgrade") {
      const releases = process.argv.slice(3).map((release) => path.resolve(release));
      // Relative skill paths and Git tree IDs must come from the same pinned checkout.
      process.chdir(referenceRoot());
      await referenceHookUpgrade(tmp, env, ...releases);
    } else if (check === "runtime-upgrade") {
      const { nativeRuntimeUpgrade } = await import("./native-smoke.mjs");
      nativeRuntimeUpgrade(tmp, env, ...process.argv.slice(3), { run, npm, skills });
    } else if (check === "operator-upgrade") {
      const { operatorUpgradeFixture } = await import("./operator-upgrade-fixture.mjs");
      operatorUpgradeFixture(tmp, env, skills, run, ...process.argv.slice(3));
    } else if (check === "operator-upgrade-managed-pair") {
      const { managedPairUpgradeFixture } = await import("./operator-upgrade-fixture.mjs");
      managedPairUpgradeFixture(tmp, env, skills, run, ...process.argv.slice(3));
    } else if (check === "native-npm-upgrade") {
      const { nativeNpmUpgrade } = await import("./native-smoke.mjs");
      nativeNpmUpgrade(tmp, env, ...process.argv.slice(3), { run, npm });
    } else if (check === "pack") {
      const destination = path.resolve(process.argv[3]);
      const directory = path.dirname(destination);
      fs.mkdirSync(directory, { recursive: true });
      const output = npm("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", directory], { env });
      const [tarball] = JSON.parse(output);
      console.log(`Packed AWB: ${tarball.size} bytes`);
      const files = tarball.files.map((item) => item.path).sort();
      const targets = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64.exe"];
      const expected = [
        "LICENSE", "README.md", "README.zh-CN.md", "bin/native.mjs", "package.json",
        ...targets.map((target) => `bin/native/awb-${target}`),
      ];
      assert.deepEqual(files, expected.sort());
      for (const item of tarball.files.filter(({ path }) => path.startsWith("bin/") && !path.endsWith(".exe"))) {
        assert.equal(item.mode & 0o111, 0o111, `${item.path} must remain executable in the npm tarball`);
      }
      fs.renameSync(path.join(directory, tarball.filename), destination);
    } else if (check === "packed-cli" || check === "packed-smoke") {
      const { nativeHookSmoke } = await import("./native-smoke.mjs");
      const { entry, home, project } = installedCli(tmp, process.argv[3], env);
      env.HOME = home;
      env.USERPROFILE = home;
      if (check === "packed-smoke") {
        // Verify source discovery independently of the skills embedded in Rust.
        discoverSkills(env);
      }
      nativeHookSmoke(home, env, entry, project, { run, npm, skills });
    } else {
      const home = path.join(tmp, check === "reference-hook-smoke" ? "hook smoke's % home" : "home");
      fs.mkdirSync(home);
      env.HOME = home;
      env.USERPROFILE = home;
      const args = ["--yes", NATIVE_SKILLS, "add", process.env.GITHUB_WORKSPACE];
      if (check === "reference-hook-smoke") {
        process.chdir(referenceRoot());
        referenceHookSmoke(home, env);
      } else if (check === "discovery") {
        discoverSkills(env);
      } else if (check === "copy") {
        const project = path.join(tmp, "project");
        fs.mkdirSync(project);
        const before = globalSnapshot(home);
        npm("npx", [...args, "-a", "codex", "-a", "claude-code", "--skill", "*", "--copy", "-y"],
          { cwd: project, env, stdio: "inherit" });
        const installed = copiedSkills(project);
        for (const skill of skills) assert.ok(installed.has(skill), `project install did not copy ${skill}/SKILL.md`);
        assert.deepEqual(globalSnapshot(home), before);
      } else {
        assert.fail(`Unknown validation step: ${check}`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
