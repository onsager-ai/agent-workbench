import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launcherName, prependPath, runLauncher } from "../tests/fixtures/executables.mjs";
import { parse as parseToml } from "../skills/workbench-setup/vendor/smol-toml/index.js";
import { referenceModule, referenceRoot } from "./js-reference.mjs";

const { codexHookHash, codexHookKey } = await referenceModule("skills/workbench-setup/scripts/workbench.mjs");

const windows = process.platform === "win32";
const aliases = ["awb", "agent-workbench"];
const sendTool = "mcp__t3_code_direct__t3_thread_send";
const stateDir = (home) => path.join(home, ".local/state/agent-workbench");
const codexFile = (home) => path.join(home, ".codex/hooks.json");
const configFile = (home) => path.join(home, ".codex/config.toml");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + "\n");

function bundledBinary(entry) {
  const platform = `${process.platform}-${process.arch}`;
  return fs.realpathSync.native(path.join(path.dirname(entry), "native", `awb-${platform}${windows ? ".exe" : ""}`));
}

function aliasOutput(bin, name, args, options) {
  const launcher = path.join(bin, launcherName(name));
  const result = runLauncher(launcher, args, { ...options, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, [launcher, ...args, result.stdout, result.stderr].join("\n"));
  return result.stdout;
}

function expectNativeStatus(status, home, executable, version, installed = executable,
  harnesses = ["claude", "codex"]) {
  assert.equal(status.installer, "rust");
  assert.equal(status.setup_state, "applied", status.setup_error);
  assert.equal(status.installed_release, version);
  assert.equal(status.available_release, version);
  // Rust canonicalization can return extended-length Windows paths.
  assert.equal(fs.realpathSync.native(status.state_file), fs.realpathSync.native(path.join(stateDir(home), "rust-install.json")));
  assert.equal(fs.realpathSync.native(status.runtime.path), installed);
  assert.equal(fs.realpathSync.native(status.runtime.executable), executable);
  assert.equal(status.runtime.version, version);
  assert.equal(status.runtime.package_version, installed === executable ? version : null);
  assert.equal(status.pending_recovery, false);
  assert.deepEqual(status.registered_harnesses, harnesses);
}

function seedCodex(home) {
  const foreign = { matcher: "^fixture-foreign$", hooks: [{ type: "command", command: "foreign-hook" }] };
  fs.mkdirSync(path.dirname(codexFile(home)), { recursive: true });
  writeJson(codexFile(home), { hooks: { PreToolUse: [foreign] } });
  const key = codexHookKey(codexFile(home), "PreToolUse", 0);
  const hash = codexHookHash("PreToolUse", foreign.matcher, foreign.hooks[0]);
  const trustTable = `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}\n`;
  fs.writeFileSync(configFile(home), `model = "fixture-model"\n\n${trustTable}`);
  return { foreign, trustTable };
}

function expectCodexTrust(home, status, { foreign, trustTable }) {
  const { hooks } = readJson(codexFile(home));
  assert.deepEqual(hooks.PreToolUse[0], foreign);
  const config = fs.readFileSync(configFile(home), "utf8");
  assert.ok(config.includes(trustTable), "Foreign Codex hook trust changed");
  const parsed = parseToml(config);
  assert.equal(parsed.model, "fixture-model", "Unrelated Codex setting changed");
  const trust = parsed.hooks.state;
  for (const [event, groups] of Object.entries(hooks)) {
    for (const [index, { matcher, hooks: handlers }] of groups.entries()) {
      assert.equal(handlers.length, 1);
      const key = codexHookKey(codexFile(home), event, index);
      assert.equal(trust[key]?.trusted_hash, codexHookHash(event, matcher, handlers[0]), key);
      if (event !== "PreToolUse" || index !== 0) {
        assert.equal(status.codex_trust[matcher ?? event], "trusted");
      }
    }
  }
}

function installedHook(home, harness, event, matcher) {
  const file = harness === "codex" ? codexFile(home) : path.join(home, ".claude/settings.json");
  const matches = readJson(file).hooks[event]?.filter((group) => group.matcher === matcher);
  assert.equal(matches?.length, 1, `Expected one ${harness} ${event} hook for ${matcher ?? "all events"}`);
  assert.equal(matches[0].hooks.length, 1);
  return matches[0].hooks[0];
}

function invokeHook(run, harness, handler, options, payload, powershell = false) {
  const input = JSON.stringify({
    cwd: options.cwd, session_id: "native-smoke-worker", turn_id: "fixture-turn", ...payload,
  });
  const { referenceHome, ...native } = options;
  const execution = { ...native, input, timeout: 30_000 };
  // Replay only the synthetic hook envelope. Neither hook executes the requested tool.
  if (referenceHome) {
    const reference = run(process.execPath, [
      path.join(referenceRoot(), "skills/orchestrate-harnesses/scripts/policy-hook.mjs"),
      "--host", harness, "--workers", path.join(stateDir(referenceHome), "workers.json"),
    ], { ...execution, env: { ...native.env, HOME: referenceHome, USERPROFILE: referenceHome } });
    const output = runHandler(run, handler, execution, powershell);
    const reply = (text) => text.trim() ? JSON.parse(text) : null;
    assert.deepEqual(reply(output), reply(reference), `${harness} ${payload.tool_name ?? payload.hook_event_name} reply`);
    return output;
  }
  return runHandler(run, handler, execution, powershell);
}

function runHandler(run, handler, execution, powershell) {
  assert.equal(handler.type, "command");
  assert.ok(handler.command);
  if (handler.args) return run(handler.command, handler.args, execution);
  if (!windows) return run("/bin/sh", ["-c", handler.command], execution);
  if (powershell) return run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", handler.command], execution);
  return run(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", '"' + handler.command + '"'],
    { ...execution, windowsVerbatimArguments: true });
}

function expectShellPolicy(run, home, options) {
  const shellHooks = [
    ["claude", ".*", windows ? "PowerShell" : "Bash", false],
    ["codex", "^exec_command$", "exec_command", false],
  ];
  if (windows) shellHooks.push(["codex", "^(PowerShell|powershell)$", "PowerShell", true]);
  for (const [harness, matcher, toolName, powershell] of shellHooks) {
    invokeHook(run, harness, installedHook(home, harness, "UserPromptSubmit"), options,
      { hook_event_name: "UserPromptSubmit", prompt: "Review the local setup." }, powershell);
    const handler = installedHook(home, harness, "PreToolUse", matcher);
    const shell = (command) => invokeHook(run, harness, handler, options, {
      hook_event_name: "PreToolUse", tool_name: toolName, tool_input: { command },
    }, powershell);
    assert.equal(shell(windows ? "Get-Location" : "pwd").trim(), "", `${harness} read`);
    assert.equal(shell(windows ? "Set-Content smoke.txt value" : "touch smoke.txt").trim(), "",
      `${harness} routine write`);
    const decision = JSON.parse(shell("git push origin HEAD:main")).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny", harness);
    assert.match(decision.permissionDecisionReason, /task branch/);
  }
}

function expectIntake(run, home, options, coordinator) {
  const groups = readJson(codexFile(home)).hooks.PreToolUse;
  const delivery = groups.filter(({ matcher }) => new RegExp(matcher).test(sendTool));
  assert.equal(delivery.length, 1);
  for (const tool of [`${sendTool}_attachments`, "mcp__t3_code_direct__t3_queue"]) {
    assert.deepEqual(groups.filter(({ matcher }) => new RegExp(matcher).test(tool)), delivery, tool);
  }
  for (const [harness, matcher] of [["claude", ".*"], ["codex", delivery[0].matcher]]) {
    const handler = installedHook(home, harness, "PreToolUse", matcher);
    const send = (threadId, mode, message) => invokeHook(run, harness, handler, options, {
      hook_event_name: "PreToolUse", agent_id: "intake-smoke-worker", tool_name: sendTool,
      tool_input: { threadId, environmentId: coordinator.environment, mode, message },
    });
    const routine = "Fixture status.\n\n-- WB_MSG kind=status re=none";
    const advice = JSON.parse(send(coordinator.thread, "queue", routine)).hookSpecificOutput;
    assert.equal(advice.permissionDecision, undefined, harness);
    assert.match(advice.additionalContext, /Ostrom lane record/);
    const denied = JSON.parse(send(coordinator.thread, "steer", routine)).hookSpecificOutput;
    assert.equal(denied.permissionDecision, "deny", harness);
    assert.match(denied.permissionDecisionReason, /must use mode: "queue"/);
    assert.equal(send("unrelated-thread", "queue", "Fixture message.").trim(), "", harness);
  }
  const denials = path.join(stateDir(home), "denials");
  const rows = fs.readdirSync(denials).flatMap((file) =>
    fs.readFileSync(path.join(denials, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
  for (const harness of ["claude", "codex"]) {
    for (const [rule, group, outcome] of [
      ["protected-branch-push", "hard", "block"],
      ["chief-inbox", "default", "override"],
      ["worker-send-mode", "hard", "block"],
    ]) {
      assert.ok(rows.some((row) => row.harness === harness && row.rule === rule &&
        row.group === group && row.outcome === outcome), `Missing ${harness} ${rule} ${group} ${outcome} receipt`);
    }
  }
}

export function nativeHookSmoke(home, env, entry, project, { run }) {
  const hookEnv = { ...env, HOME: home, USERPROFILE: home };
  for (const key of ["AWB_HOME", "AGENT_WORKBENCH_STATE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME",
    "CODEX_HOME", "CLAUDE_CONFIG_DIR", "T3CODE_HOME", "T3CODE_THREAD_ID"]) {
    delete hookEnv[key];
  }
  const bin = path.join(project, "node_modules", ".bin");
  prependPath(hookEnv, bin);
  const options = { cwd: project, env: hookEnv };
  const awb = (...args) => run(process.execPath, [entry, ...args], options);
  const version = readJson(path.join(path.dirname(entry), "../package.json")).version;
  const codex = seedCodex(home);
  const chief = { environment: "example-env", thread: "example-chief" };
  const coordinator = { environment: "example-env", thread: "example-coordinator" };
  const config = path.join(home, ".awb/config.yml");
  fs.mkdirSync(path.dirname(config));
  writeJson(config, { version: 3, policy: { chief_pm: chief, inbox_intake: { coordinator } } });

  const executable = bundledBinary(entry);
  assert.match(awb("install"), /setup verified/);
  // A project-local npm installation can disappear with the project. Hooks use the durable home copy.
  const installed = fs.realpathSync.native(path.join(home, ".local/bin", windows ? "awb.exe" : "awb"));
  assert.ok(fs.readFileSync(installed).equals(fs.readFileSync(executable)), "Installed AWB differs from the packed executable");
  run("git", ["init", "--quiet"], options);
  assert.match(awb("rules", "test", "--action", "worker.dispatch", "--fixture", "demo", "--repo", project), /Decision: ask/);
  for (const name of aliases) {
    const status = JSON.parse(aliasOutput(bin, name, ["status", "--json"], options));
    expectNativeStatus(status, home, executable, version, installed);
    const launcher = status.runtime.launchers[name];
    assert.equal(launcher.managed_state, "managed");
    assert.equal(launcher.path_candidates[0]?.kind, "temporary");
    expectCodexTrust(home, status, codex);
  }
  // Use identical compiled policy and separate state so no receipt or session
  // created by one implementation can influence the other's decision.
  const referenceHome = path.join(path.dirname(home), "reference-home");
  fs.mkdirSync(stateDir(referenceHome), { recursive: true });
  fs.copyFileSync(path.join(stateDir(home), "workers.json"), path.join(stateDir(referenceHome), "workers.json"));
  const replay = { ...options, referenceHome };
  expectShellPolicy(run, home, replay);
  expectIntake(run, home, replay, coordinator);
  const receipts = (root, directory) => {
    const dir = path.join(stateDir(root), directory);
    return fs.readdirSync(dir).sort().flatMap((file) =>
      fs.readFileSync(path.join(dir, file), "utf8").trim().split("\n").map(JSON.parse)
        .map(({ harness, rule, group, outcome, decision }) => ({ harness, rule, group, outcome, decision })));
  };
  for (const directory of ["invocations", "denials"]) {
    assert.deepEqual(receipts(home, directory), receipts(referenceHome, directory), `Hook ${directory} differ`);
  }
  assert.equal(fs.existsSync(path.join(project, "smoke.txt")), false, "Hook probes must never execute the tool request");
  console.log("Verified packed Rust hooks, Codex trust, and intake policy");
}

export function nativeRuntimeUpgrade(tmp, env, tarball, oldSkills, oldNpm, { run, npm, skills }) {
  const home = path.join(tmp, "home");
  const homeBin = path.join(home, ".local/bin");
  const intendedPrefix = path.join(tmp, "intended-npm");
  const otherPrefix = path.join(tmp, "other-npm");
  const intendedBin = path.join(intendedPrefix, "bin");
  const otherBin = path.join(otherPrefix, "bin");
  const installed = path.join(home, ".agents/skills");
  const lock = path.join(home, ".agents/.skill-lock.json");
  const legacyScript = path.join(installed, "workbench-setup/scripts/workbench.mjs");
  const state = path.join(stateDir(home), "state.json");
  const nativeState = path.join(stateDir(home), "rust-install.json");
  const archivedState = path.join(stateDir(home), "state.pre-native.json");
  const launchers = aliases.map((name) => path.join(homeBin, name));
  const packageRoot = (prefix) => path.join(prefix, "lib/node_modules/@onsager/awb");
  const manifest = (prefix) => path.join(packageRoot(prefix), "package.json");
  const version = readJson("package.json").version;
  const options = (...bins) => ({ cwd: home, env: {
    HOME: home, USERPROFILE: home,
    PATH: [...bins, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    npm_config_cache: env.npm_config_cache, npm_config_offline: "true",
    NODE_OPTIONS: "--no-experimental-fetch",
  } });
  const active = options(intendedBin, homeBin, otherBin);
  const legacy = (...args) => run(process.execPath, [legacyScript, ...args], active);
  const installNpm = (prefix, archive) => npm("npm", ["install", "-g", "--prefix", prefix,
    "--ignore-scripts", "--no-audit", "--no-fund", archive], options());
  const stageSkills = (checkout) => {
    const commit = run("git", ["-C", path.resolve(checkout), "rev-parse", "HEAD"], options()).trim();
    fs.rmSync(installed, { recursive: true, force: true });
    fs.cpSync(path.join(checkout, "skills"), installed, { recursive: true });
    writeJson(lock, { version: 3, skills: Object.fromEntries(skills.map((name) => [name, {
      source: "onsager-ai/agent-workbench", sourceType: "github", ref: commit, commit,
      sourceUrl: "https://github.com/onsager-ai/agent-workbench.git", skillPath: `skills/${name}/SKILL.md`,
    }])) });
  };

  const codex = seedCodex(home);
  const [packedOld] = JSON.parse(npm("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", tmp],
    { ...options(), cwd: path.resolve(oldNpm) }));
  const oldTarball = path.join(tmp, packedOld.filename);
  installNpm(intendedPrefix, oldTarball);
  installNpm(otherPrefix, oldTarball);
  stageSkills(oldSkills);
  assert.match(legacy("install"), /^installed$/m);
  // v0.3.1 requires a terminal to grant trust. Exercise automatic trust at Rust cutover.
  assert.equal(readJson(state).release, "0.3.1");
  for (const [order, expected] of [
    [[intendedBin, homeBin], "0.3.2"],
    [[homeBin, intendedBin], "0.3.1"],
  ]) {
    for (const name of aliases) {
      assert.equal(run(name, ["--version"], options(...order)).trim(), expected);
      const status = JSON.parse(run(name, ["status", "--json"], options(...order)));
      assert.equal(status.installed_release, "0.3.1");
      assert.equal(status.available_release, "0.3.1");
      const trust = Object.values(status.codex_trust);
      assert.ok(trust.length > 0 && trust.every((value) => value === "untrusted"));
    }
  }

  const foreignFiles = [manifest(otherPrefix), path.join(packageRoot(otherPrefix), "bin/awb.mjs")];
  const foreignBytes = foreignFiles.map((file) => fs.readFileSync(file));
  const foreignLinks = aliases.map((name) => fs.readlinkSync(path.join(otherBin, name)));
  const managed = [state, ...launchers, configFile(home), codexFile(home), lock];
  const beforePackage = managed.map((file) => fs.readFileSync(file));
  installNpm(intendedPrefix, path.resolve(tarball));
  assert.equal(readJson(manifest(intendedPrefix)).version, version);
  assert.deepEqual(managed.map((file) => fs.readFileSync(file)), beforePackage);
  assert.equal(fs.existsSync(nativeState), false);

  // Stage the matching Skills checkout while the legacy installer still owns the live hooks.
  stageSkills(".");
  const stagedLock = fs.readFileSync(lock);
  const executable = bundledBinary(path.join(packageRoot(intendedPrefix), "bin/native.mjs"));
  assert.match(run("awb", ["install"], active), /setup verified/);
  assert.equal(fs.existsSync(state), false);
  assert.deepEqual(fs.readFileSync(archivedState), beforePackage[0]);
  for (const file of launchers) {
    assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined, `Legacy launcher remains at ${file}`);
  }
  const project = path.join(tmp, "repo");
  fs.mkdirSync(project);
  run("git", ["init", "--quiet"], { ...active, cwd: project });
  expectShellPolicy(run, home, { ...active, cwd: project });

  for (const bins of [[intendedBin, homeBin, otherBin], [homeBin, intendedBin, otherBin]]) {
    for (const name of aliases) {
      assert.equal(run(name, ["--version"], options(...bins)).trim(), version);
      const status = JSON.parse(run(name, ["status", "--json"], options(...bins)));
      expectNativeStatus(status, home, executable, version);
      expectCodexTrust(home, status, codex);
      const launcher = status.runtime.launchers[name];
      assert.equal(launcher.managed_state, "missing");
      assert.deepEqual(launcher.path_candidates.slice(0, 2), [
        { path: path.join(intendedBin, name), kind: "matching", shadowed: false, package_version: version },
        { path: path.join(otherBin, name), kind: "foreign", shadowed: true },
      ]);
    }
  }
  for (const name of aliases) {
    assert.equal(run(name, ["--version"], options(otherBin, homeBin, intendedBin)).trim(), "0.3.2");
  }
  const migrated = [nativeState, archivedState, configFile(home), codexFile(home)];
  const beforeReinstall = migrated.map((file) => fs.readFileSync(file));
  assert.match(run("agent-workbench", ["install"], active), /setup verified/);
  assert.deepEqual(migrated.map((file) => fs.readFileSync(file)), beforeReinstall);
  assert.deepEqual(fs.readFileSync(lock), stagedLock);
  assert.deepEqual(foreignFiles.map((file) => fs.readFileSync(file)), foreignBytes);
  assert.deepEqual(aliases.map((name) => fs.readlinkSync(path.join(otherBin, name))), foreignLinks);
  console.log("Verified Rust cutover from v0.3.1 skills and v0.3.2 npm launchers");
}

export function nativeNpmUpgrade(tmp, env, candidateArchive, publishedArchive, { run, npm }) {
  const candidate = path.resolve(candidateArchive);
  const published = path.resolve(publishedArchive);
  // npm registry dist.integrity for the published universal package.
  assert.equal(createHash("sha512").update(fs.readFileSync(published)).digest("base64"),
    "TxnZ+CKLry4h5BANaAoqE/O2veNaribQbBhQ/CNHhjLLMD7x448y9ZKmzR6c+waD9f1x1zU/ruFFDg/D6AaNIw==",
    "Published v0.6.0 npm archive integrity mismatch");

  const home = path.join(tmp, "home");
  const prefix = path.join(home, ".npm-global");
  const bin = path.join(prefix, "bin");
  const bootstrap = path.join(tmp, "bootstrap");
  const options = { cwd: home, env: {
    HOME: home, USERPROFILE: home,
    PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    npm_config_cache: env.npm_config_cache,
  } };
  const installNpm = (destination, archive) => npm("npm", ["install", "--global", "--prefix", destination,
    "--offline", "--ignore-scripts", "--no-audit", "--no-fund", archive], options);
  const invoke = (alias, ...args) => aliasOutput(bin, alias, args, options).trim();
  const codex = seedCodex(home);
  const workspace = path.join(home, "project");
  const workspaceHooks = path.join(workspace, ".agents/hooks.json");
  fs.mkdirSync(workspace);
  const chief = { environment: "fixture-env", thread: "fixture-chief" };
  const coordinator = { environment: chief.environment, thread: "fixture-coordinator" };
  const config = path.join(home, ".awb/config.yml");
  fs.mkdirSync(path.dirname(config));
  writeJson(config, { version: 3, policy: { chief_pm: chief, inbox_intake: { coordinator } } });
  // The hook reads the local environment ID from disk. No T3 service is needed.
  const userdata = path.join(home, ".t3/userdata");
  fs.mkdirSync(userdata, { recursive: true });
  fs.writeFileSync(path.join(userdata, "environment-id"), chief.environment);
  const expectRelease = (release, executable, deliveryMatchers) => {
    for (const alias of aliases) {
      assert.equal(invoke(alias, "--version"), release);
      const status = JSON.parse(invoke(alias, "status", "--json"));
      expectNativeStatus(status, home, executable, release, executable, ["antigravity", "claude", "codex"]);
      assert.deepEqual(status.antigravity_workspaces, { [workspace]: "applied" });
      expectCodexTrust(home, status, codex);
    }
    const { hooks } = readJson(codexFile(home));
    assert.deepEqual(hooks.PreToolUse.map(({ matcher }) => matcher).filter((matcher) => matcher?.includes("thread_send")),
      deliveryMatchers);
  };

  installNpm(prefix, published);
  assert.match(invoke("awb", "setup", "--antigravity", "--workspace", workspace), /setup verified/);
  assert.match(invoke("awb", "update"), /setup verified/);
  const oldEntry = path.join(prefix, "lib/node_modules/@onsager/awb/bin/native.mjs");
  const expectPrevious = () => expectRelease("0.6.0", bundledBinary(oldEntry), [
    "mcp__t3_code__t3_thread_send", "^mcp__t3_code_direct__t3_thread_send$",
  ]);
  expectPrevious();
  const managed = [codexFile(home), configFile(home), path.join(home, ".claude/settings.json"), workspaceHooks,
    path.join(stateDir(home), "rust-install.json"), path.join(stateDir(home), "workers.json"),
    path.join(home, ".agents/.skill-lock.json")];
  const snapshot = () => Object.fromEntries(managed.map((file) => [path.relative(home, file), fs.readFileSync(file)]));
  const original = snapshot();

  installNpm(bootstrap, candidate);
  const version = readJson("package.json").version;
  const bootstrapBin = path.join(bootstrap, "bin");
  const candidateOptions = { ...options, env: { ...options.env } };
  prependPath(candidateOptions.env, bootstrapBin);
  assert.equal(aliasOutput(bootstrapBin, "awb", ["--version"], candidateOptions).trim(), version);
  // Put the candidate's aliases first so update reaches the installed-runtime check.
  const refused = runLauncher(path.join(bootstrapBin, "awb"), ["update"], {
    ...candidateOptions, encoding: "utf8", timeout: 30_000,
  });
  if (refused.error) throw refused.error;
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /installed runtime differs from this invocation .*use the pinned operator upgrade path/);
  assert.deepEqual(snapshot(), original, "Refused update changed managed files");
  expectPrevious();

  const tty = fileURLToPath(new URL("./operator-upgrade-tty.py", import.meta.url));
  const upgrade = (...args) => run("python3", [tty, path.join(bootstrapBin, "awb"), "upgrade", ...args], options);
  const checksum = createHash("sha256").update(fs.readFileSync(candidate)).digest("hex");
  const upgraded = upgrade("--npm-prefix", prefix,
    "--package", candidate, "--sha256", checksum, "--public", env.AWB_EXPECTED_HEAD,
    "--previous-package", published, "--previous-public", "306b831271d765d46ca8d5af8a915c8196c63ef3");
  assert.ok(upgraded.includes(`Upgraded AWB to v${version}.`), upgraded);
  const binary = path.join(prefix, "lib/node_modules/@onsager/awb-linux-x64/bin/awb");
  expectRelease(version, binary, [
    "^mcp__t3_code__t3_(thread_send(?:_attachments)?|queue)$",
    "^mcp__t3_code_direct__t3_(thread_send(?:_attachments)?|queue)$",
  ]);
  const codexGroups = readJson(codexFile(home)).hooks.PreToolUse;
  const agyGroups = readJson(workspaceHooks)["agent-workbench"].PreToolUse;
  const hookOptions = { ...options, cwd: workspace };
  // invokeHook supplies a top-level Codex session with no Manager enrollment.
  const codexHint = "This top-level Codex session is not enrolled as a Manager. " +
    "To use Manager rules, ask the harness owner to enrol session native-smoke-worker.";
  for (const [tool, input, reason] of [
    ["t3_thread_send_attachments", { attachments: [] },
      "This destination requires queue mode. Attachment sends use auto mode."],
    ["t3_queue", { action: "promote_to_steer", queuedRunId: "fixture-run", targetRunId: "fixture-active" },
      "This destination requires queue mode. Keep the message queued."],
  ]) {
    const toolInput = { ...input, threadId: coordinator.thread };
    const codexTool = `mcp__t3_code_direct__${tool}`;
    const codexGroup = codexGroups.find(({ matcher }) => new RegExp(matcher).test(codexTool));
    assert.ok(codexGroup, `Missing Codex registration for ${codexTool}`);
    const codexReply = JSON.parse(invokeHook(run, "codex", codexGroup.hooks[0], hookOptions, {
      hook_event_name: "PreToolUse", tool_name: codexTool, tool_input: toolInput,
    })).hookSpecificOutput;
    assert.equal(codexReply.permissionDecision, "deny", codexTool);
    assert.equal(codexReply.permissionDecisionReason, `${reason} ${codexHint}`, codexTool);

    const agyTool = `mcp_t3-code_${tool}`;
    const agyGroup = agyGroups.find(({ matcher }) => new RegExp(matcher).test(agyTool));
    assert.ok(agyGroup, `Missing Antigravity registration for ${agyTool}`);
    const agyReply = JSON.parse(invokeHook(run, "antigravity", agyGroup.hooks[0], hookOptions, {
      toolCall: { name: agyTool, args: toolInput },
    }));
    assert.equal(agyReply.decision, "deny", agyTool);
    assert.equal(agyReply.reason, reason, agyTool);
  }

  assert.match(upgrade("--rollback"), /Rolled back the last completed native AWB upgrade/);
  expectPrevious();
  assert.deepEqual(snapshot(), original, "Rollback did not restore the original hooks, trust, and install state");
  console.log("Verified native update refusal, operator upgrade, hook denials, and rollback to published v0.6.0");
}
