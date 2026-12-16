import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NATIVE_SKILLS, npmInvocation } from "../skills/workbench-setup/scripts/cli.mjs";
import { sameFile } from "../skills/workbench-setup/scripts/launchers.mjs";
import { launcherName, runLauncher } from "../tests/fixtures/executables.mjs";

const skills = ["host-ops", "manage-lane", "orchestrate-harnesses", "prompt-for-decisions", "workbench-setup"];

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
  if (process.platform === "win32") {
    const bin = path.dirname(launcher);
    const homeBin = path.join(home, ".local", "bin");
    const statusOptions = { cwd: home, env: {
      ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^(path|pathext)$/i.test(key))),
      PATH: [bin, homeBin, process.env.PATH].join(path.delimiter),
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    } };
    fs.cpSync("skills/workbench-setup", path.join(home, ".agents/skills/workbench-setup"), { recursive: true });
    run(process.execPath, [entry, "--home", home, "install"], statusOptions);
    const status = () => JSON.parse(run(process.execPath, [entry, "--home", home, "status", "--json"], statusOptions));
    const current = status();
    const manifestFile = path.join(pkg, "package.json");
    const manifestBytes = fs.readFileSync(manifestFile);
    const aliases = ["awb", "agent-workbench"];
    try {
      for (const name of aliases) fs.renameSync(path.join(bin, name + ".cmd"), path.join(bin, name + ".saved"));
      fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, version: "0.3.2" }));
      const drift = status();
      assert.equal(current.setup_state, "current");
      assert.equal(drift.setup_state, "stale");
      const selected = run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "(Get-Command awb, agent-workbench).Source"], statusOptions).trim().split(/\r?\n/);
      assert.equal(selected.length, aliases.length);
      for (const [index, name] of aliases.entries()) {
        const ps1 = path.join(bin, name + ".ps1");
        assert.equal(current.runtime.launchers[name].path_candidates[0].path, path.join(bin, name + ".cmd"));
        assert.equal(current.runtime.launchers[name].powershell_path_candidates[0].path, ps1);
        assert.equal(current.runtime.launchers[name].powershell_path_candidates[0].kind, "npm");
        assert.equal(drift.runtime.launchers[name].path_candidates[0].path, path.join(homeBin, name + ".cmd"));
        // PowerShell can report an 8.3 spelling for a parent directory.
        assert.equal(path.basename(selected[index]).toLowerCase(), `${name}.ps1`);
        assert.ok(sameFile(drift.runtime.launchers[name].powershell_path_candidates[0].path, selected[index]),
          `PowerShell selected ${selected[index]} instead of ${ps1}`);
        assert.deepEqual(drift.runtime.launchers[name].path_release_mismatches.map(({ shell, path }) => [shell, path]),
          [["powershell", ps1]]);
      }
    } finally {
      for (const name of aliases) {
        const saved = path.join(bin, name + ".saved");
        if (fs.existsSync(saved)) fs.renameSync(saved, path.join(bin, name + ".cmd"));
      }
      fs.writeFileSync(manifestFile, manifestBytes);
      for (const relative of [".agents", ".codex", ".claude", ".local"]) fs.rmSync(path.join(home, relative), { recursive: true, force: true });
    }
  }
  assert.match(run(process.execPath, [entry, "--home", home, "help", "share"], options), /Usage: awb share put/);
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
  return { entry, home, project };
}

function hookSmoke(home, env, entry = "bin/awb.mjs", project = home) {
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
  const awb = (...args) => run(process.execPath, [path.resolve(entry), ...args], { cwd: project, env });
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
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path");
    assert.ok(pathKey, "The Windows environment must contain PATH");
    env[pathKey] = shim + path.delimiter + env[pathKey];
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

async function hookUpgrade(tmp, env, release64, release65) {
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
  const assertTrustHint = (output) => {
    assert.equal(output.trim().split(/\r?\n/).filter((line) => line === guide).length, 1);
    assert.doesNotMatch(output, /\/hooks|Codex hooks trusted/);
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
      const configBefore = fs.readFileSync(codexSettings);
      assertTrustHint(awb(".", "install"));
      list.push(toAppend, ...addedHooks);
      assert.deepEqual(readJson(codexHooks), installed);
      assert.deepEqual(fs.readFileSync(codexSettings), configBefore);

      fs.unlinkSync(workersPath);
      assert.equal(awb(".", "install").split(/\r?\n/, 1)[0], "installed");
      assert.equal(fs.existsSync(workersPath), true);
      assert.deepEqual(readJson(codexHooks), installed);
      assert.deepEqual(fs.readFileSync(codexSettings), configBefore);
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
      assertTrustHint(upgradeOutput);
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
        assertTrustHint(awb(".", "setup", "--skills-cmd", skillsCmd));
        assert.deepEqual(refreshFiles.map((file) => fs.readFileSync(file)), beforeRefresh);
        const firstAddedIndex = list.length;
        list.push(...addedHooks);
        assert.deepEqual(readJson(codexHooks), installed);
        assert.deepEqual(fs.readFileSync(codexSettings), priorTrust,
          "Appending new matchers must not write or change any native trust tables");

        const modifiedTrust = tables[combinedIndex].replace(/trusted_hash = "[^"]+"/, 'trusted_hash = "sha256:changed"');
        const modified = Buffer.concat([priorTrust, Buffer.from(modifiedTrust)]);
        fs.writeFileSync(codexSettings, modified);
        assertTrustHint(awb(".", "install", "--from-setup"));
        assert.deepEqual(fs.readFileSync(codexSettings), modified);
        assert.deepEqual(readJson(codexHooks), installed);
        const conflicted = files();
        assert.throws(() => awb(".", "trust"), /foreign or changed Codex trust/);
        assert.deepEqual(files(), conflicted);

        fs.writeFileSync(codexSettings, priorTrust);
        assert.equal(awb(".", "trust").trim(), "Codex hooks trusted");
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
        const output = awb(".", "install");
        const updated = readJson(codexHooks);
        assert.deepEqual(updated.hooks.PreToolUse, [...list, appended, ...addedHooks]);
        assert.deepEqual(fs.readFileSync(codexSettings), configBeforeAppend,
          "Appending replacement and new matchers must not write native trust tables");
        assertTrustHint(output);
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

async function runtimeUpgrade(tmp, env, tarball, oldSkills, oldNpm, interruptedRelease) {
  const { shellQuote } = await import("../skills/workbench-setup/scripts/workbench.mjs");
  const home = path.join(tmp, "home");
  const homeBin = path.join(home, ".local/bin");
  const intendedPrefix = path.join(tmp, "intended-npm");
  const otherPrefix = path.join(tmp, "other-npm");
  const intendedBin = path.join(intendedPrefix, "bin");
  const otherBin = path.join(otherPrefix, "bin");
  const installed = path.join(home, ".agents/skills");
  const lock = path.join(home, ".agents/.skill-lock.json");
  const script = path.join(installed, "workbench-setup/scripts/workbench.mjs");
  const stateDir = path.join(home, ".local/state/agent-workbench");
  const state = path.join(stateDir, "state.json");
  const codexConfig = path.join(home, ".codex/config.toml");
  const codexHooks = path.join(home, ".codex/hooks.json");
  const claudeSettings = path.join(home, ".claude/settings.json");
  const names = ["awb", "agent-workbench"];
  const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
  const { version } = readJson("package.json");
  const manifest = (prefix) => path.join(prefix, "lib/node_modules/@onsager/awb/package.json");
  const options = (...bins) => ({ cwd: home, env: {
    HOME: home, USERPROFILE: home,
    PATH: [...bins, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    npm_config_cache: env.npm_config_cache, npm_config_offline: "true",
    // The Skills snapshot is local. Omit optional remote policy-reference lookups.
    NODE_OPTIONS: "--no-experimental-fetch",
  } });
  const canonical = (...args) => run(process.execPath, [script, ...args], options(intendedBin, homeBin, otherBin));
  const stage = (checkout) => {
    // Reproduce the files and pinned provenance left by Skills from the exact checkout.
    const commit = run("git", ["-C", path.resolve(checkout), "rev-parse", "HEAD"]).trim();
    fs.rmSync(installed, { recursive: true, force: true });
    fs.cpSync(path.join(checkout, "skills"), installed, { recursive: true });
    const entries = skills.map((name) => [name, {
      source: "onsager-ai/agent-workbench", sourceType: "github", ref: commit, commit,
      sourceUrl: "https://github.com/onsager-ai/agent-workbench.git", skillPath: `skills/${name}/SKILL.md`,
    }]);
    fs.writeFileSync(lock, JSON.stringify({ version: 3, skills: Object.fromEntries(entries) }));
  };
  const installNpm = (prefix, archive) => npm("npm", ["install", "-g", "--prefix", prefix,
    "--ignore-scripts", "--no-audit", "--no-fund", archive], options());
  const packCheckout = (checkout) => {
    const [packed] = JSON.parse(npm("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", tmp],
      { ...options(), cwd: checkout }));
    return path.join(tmp, packed.filename);
  };

  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(codexConfig, 'model = "fixture-model"\n');
  fs.writeFileSync(claudeSettings, '{"env":{"FIXTURE_SETTING":"keep"}}\n');
  const oldTarball = packCheckout(oldNpm);
  installNpm(intendedPrefix, oldTarball);
  installNpm(otherPrefix, oldTarball);
  stage(oldSkills);
  assert.match(canonical("install"), /^installed$/m);
  assert.equal(readJson(state).release, "0.3.1");
  assert.match(fs.readFileSync(codexConfig, "utf8"), /^model = "fixture-model"$/m);
  assert.equal(readJson(claudeSettings).env.FIXTURE_SETTING, "keep");
  for (const [order, expected] of [
    [[intendedBin, homeBin], "0.3.2"],
    [[homeBin, intendedBin], "0.3.1"],
  ]) {
    for (const name of names) {
      assert.equal(run(name, ["--version"], options(...order)).trim(), expected);
      const status = JSON.parse(run(name, ["status", "--json"], options(...order)));
      assert.equal(status.installed_release, "0.3.1");
      assert.equal(status.available_release, "0.3.1");
    }
  }

  const otherEntry = path.join(path.dirname(manifest(otherPrefix)), "bin/awb.mjs");
  const foreignFiles = [manifest(otherPrefix), otherEntry];
  const foreignBytes = foreignFiles.map((file) => fs.readFileSync(file));
  const foreignLinks = names.map((name) => fs.readlinkSync(path.join(otherBin, name)));
  const managedFiles = [state, ...names.map((name) => path.join(homeBin, name))];
  const oldManaged = managedFiles.map((file) => fs.readFileSync(file));
  const oldLock = fs.readFileSync(lock);

  const appliedFiles = [...managedFiles, codexConfig, codexHooks, claudeSettings, path.join(stateDir, "workers.json")];
  const appliedBytes = appliedFiles.map((file) => fs.readFileSync(file));
  const rollbackConfig = path.join(tmp, "config.toml.previous");
  const rollbackScript = path.join(tmp, "workbench.mjs.previous");
  fs.copyFileSync(codexConfig, rollbackConfig);
  fs.copyFileSync(script, rollbackScript);
  const matcher = "^exec_command$";
  const handler = readJson(codexHooks).hooks.PreToolUse.find((entry) => entry.matcher === matcher)?.hooks[0];
  assert.ok(handler?.command, "Expected the installed Codex shell hook");
  const probe = (command) => run("/bin/sh", ["-c", handler.command], {
    ...options(intendedBin, homeBin), timeout: 30_000,
    input: JSON.stringify({
      hook_event_name: "PreToolUse", tool_name: "exec_command", tool_input: { command },
      cwd: home, session_id: "upgrade-fixture", turn_id: "fixture-turn",
    }),
  });

  // Leave applied setup in place after refreshing the pinned Skills checkout and npm prefix.
  const interruptedTarball = packCheckout(interruptedRelease);
  stage(interruptedRelease);
  const refreshedLock = fs.readFileSync(lock);
  const refreshedScript = fs.readFileSync(script);
  assert.notDeepEqual(refreshedLock, oldLock);
  assert.notDeepEqual(refreshedScript, fs.readFileSync(rollbackScript));
  for (const [phase, archive, npmVersion, writes] of [
    ["upgrade", interruptedTarball, "0.3.5", [codexConfig, script].map((file) => `printf fixture > ${shellQuote(file)}`)],
    ["rollback", oldTarball, "0.3.2", [
      `cp ${shellQuote(rollbackConfig)} ${shellQuote(codexConfig)}`,
      `cp ${shellQuote(rollbackScript)} ${shellQuote(script)}`,
    ]],
  ]) {
    installNpm(intendedPrefix, archive);
    assert.equal(readJson(manifest(intendedPrefix)).version, npmVersion);
    const result = spawnSync("awb", ["status", "--json"], { ...options(intendedBin, homeBin), encoding: "utf8" });
    if (result.error) throw result.error;
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /instruction update is available/);
    const status = JSON.parse(result.stdout);
    assert.equal(status.setup_state, "stale");
    assert.equal(status.installed_release, "0.3.1");
    assert.equal(status.available_release, "0.3.5");
    assert.equal(status.runtime.version, "0.3.5");
    assert.equal(status.runtime.path, script);
    assert.equal(status.codex_hooks[matcher], "applied");
    assert.equal(status.runtime.launchers.awb.path_candidates[0].package_version, npmVersion);
    for (const name of names) assert.equal(status.runtime.launchers[name].managed_state, "stale");

    assert.equal(probe("pwd").trim(), "");
    for (const command of writes) {
      // Only the registered hook runs. The proposed shell write is event data.
      const decision = JSON.parse(probe(command)).hookSpecificOutput;
      assert.equal(decision.permissionDecision, "deny", phase);
      assert.match(decision.permissionDecisionReason, /trusted harness configuration/, phase);
    }
    assert.deepEqual(appliedFiles.map((file) => fs.readFileSync(file)), appliedBytes, phase);
    assert.deepEqual(fs.readFileSync(lock), refreshedLock, phase);
    assert.deepEqual(fs.readFileSync(script), refreshedScript, phase);
  }
  console.log("Reproduced interrupted AWB upgrade: applied 0.3.1, Skills 0.3.5, stale launchers, protected writes denied on upgrade and rollback");

  // Reset the Skills fixture before exercising the existing uninterrupted upgrade.
  stage(oldSkills);
  installNpm(intendedPrefix, path.resolve(tarball));
  assert.equal(readJson(manifest(intendedPrefix)).version, version);
  assert.deepEqual(managedFiles.map((file) => fs.readFileSync(file)), oldManaged);
  assert.deepEqual(fs.readFileSync(lock), oldLock);
  for (const name of names) {
    assert.equal(run(name, ["--version"], options(intendedBin, homeBin)).trim(), "0.3.1");
  }

  stage(".");
  const stagedLock = fs.readFileSync(lock);
  assert.match(canonical("install"), /^installed$/m);
  assert.equal(readJson(state).release, version);
  for (const [index, file] of managedFiles.entries()) assert.notDeepEqual(fs.readFileSync(file), oldManaged[index]);
  for (const [order, kind] of [
    [[intendedBin, homeBin, otherBin], "npm"],
    [[homeBin, intendedBin, otherBin], "managed"],
  ]) {
    for (const name of names) {
      assert.equal(run(name, ["--version"], options(...order)).trim(), version);
      const status = JSON.parse(run(name, ["status", "--json"], options(...order)));
      assert.equal(status.runtime.path, script);
      assert.equal(status.runtime.version, version);
      assert.equal(status.runtime.package_version, kind === "npm" ? version : null);
      assert.equal(status.installed_release, version);
      assert.equal(status.setup_state, "current");
      assert.equal(status.runtime.launchers[name].path_release_mismatches, undefined);
      const [first] = status.runtime.launchers[name].path_candidates;
      assert.equal(first.path, path.join(order[0], name));
      assert.equal(first.kind, kind);
      assert.equal(first.shadowed, false);
    }
  }

  // The untouched package can still win on PATH. Its status delegates, but its version does not.
  const otherFirst = options(otherBin, homeBin, intendedBin);
  const verbose = run(process.execPath, [script, "status", "--verbose"], otherFirst);
  for (const name of names) {
    assert.equal(run(name, ["--version"], otherFirst).trim(), "0.3.2");
    const status = JSON.parse(run(name, ["status", "--json"], otherFirst));
    assert.equal(status.runtime.version, version);
    assert.equal(status.installed_release, version);
    assert.equal(status.setup_state, "stale");
    assert.deepEqual(status.runtime.launchers[name].path_candidates[0], {
      path: path.join(otherBin, name), kind: "npm", shadowed: false, package_version: "0.3.2", package_state: "older",
    });
    const [mismatch] = status.runtime.launchers[name].path_release_mismatches;
    assert.equal(mismatch.shell, "posix");
    assert.equal(mismatch.path, path.join(otherBin, name));
    assert.equal(mismatch.package_version, "0.3.2");
    assert.match(mismatch.action, /first on PATH/);
    assert.ok(verbose.includes(`${name} on PATH: ${path.join(otherBin, name)} (npm, npm v0.3.2 (package older))`));
  }
  const currentManaged = managedFiles.map((file) => fs.readFileSync(file));
  assert.match(canonical("install"), /^no-op: already installed$/m);
  assert.deepEqual(managedFiles.map((file) => fs.readFileSync(file)), currentManaged);
  assert.deepEqual(fs.readFileSync(lock), stagedLock);
  assert.deepEqual(foreignFiles.map((file) => fs.readFileSync(file)), foreignBytes);
  assert.deepEqual(names.map((name) => fs.readlinkSync(path.join(otherBin, name))), foreignLinks);
  console.log("Verified runtime upgrade from v0.3.1 skills and v0.3.2 npm launchers");
}

const check = process.argv[2];
if (check === "tests") {
  const tests = fs.readdirSync("tests", { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => path.join("tests", entry.name)).sort();
  assert.ok(tests.length, "No tests found");
  run(process.execPath, ["--test", ...tests], { stdio: "inherit" });
} else {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-ci-")));
  try {
    const env = { ...process.env, npm_config_cache: path.join(tmp, "npm-cache") };
    if (check === "hook-upgrade") {
      await hookUpgrade(tmp, env, ...process.argv.slice(3));
    } else if (check === "runtime-upgrade") {
      await runtimeUpgrade(tmp, env, ...process.argv.slice(3));
    } else if (check === "pack") {
      const destination = path.resolve(process.argv[3]);
      const directory = path.dirname(destination);
      fs.mkdirSync(directory, { recursive: true });
      const output = npm("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", directory], { env });
      const [tarball] = JSON.parse(output);
      const files = tarball.files.map((item) => item.path).sort();
      const vendorFiles = ["yaml", "smol-toml"].flatMap((name) =>
        fs.readdirSync(path.join("skills/workbench-setup/vendor", name), { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name).split(path.sep).join("/"));
      const expected = [
        ...vendorFiles,
        "LICENSE", "README.md", "README.zh-CN.md", "bin/awb.mjs", "bin/prune.mjs", "package.json",
        "skills/workbench-setup/scripts/chief-routing.mjs",
        "skills/workbench-setup/scripts/claude-hook-matchers.mjs",
        "skills/workbench-setup/scripts/cli.mjs",
        "skills/workbench-setup/scripts/config-migration.mjs",
        "skills/workbench-setup/scripts/escalate.mjs",
        "skills/workbench-setup/scripts/launchers.mjs",
        "skills/workbench-setup/scripts/lanes.mjs",
        "skills/workbench-setup/scripts/decide.mjs",
        "skills/workbench-setup/scripts/config-source.mjs",
        "skills/workbench-setup/scripts/policy-exceptions.mjs",
        "skills/workbench-setup/scripts/policy-resolver.mjs",
        "skills/workbench-setup/scripts/repository-config.mjs",
        "skills/workbench-setup/scripts/rule-dependencies.mjs",
        "skills/workbench-setup/scripts/rules-test.mjs",
        "skills/workbench-setup/scripts/run-once.mjs",
        "skills/workbench-setup/scripts/shared-config.mjs",
        "skills/workbench-setup/scripts/typed-rules.mjs",
        "skills/workbench-setup/scripts/workbench.mjs",
        "skills/workbench-setup/scripts/prompt-triage.mjs",
        "skills/workbench-setup/scripts/share.mjs",
        "skills/workbench-setup/scripts/prune.mjs",
        "skills/workbench-setup/scripts/ops.mjs",
        "skills/workbench-setup/scripts/thermal",
      ];
      assert.deepEqual(files, expected.sort());
      fs.renameSync(path.join(directory, tarball.filename), destination);
    } else if (check === "packed-cli" || check === "packed-smoke") {
      const { entry, home, project } = installedCli(tmp, process.argv[3], env);
      if (check === "packed-smoke") {
        env.HOME = home;
        env.USERPROFILE = home;
        // Skills ship separately from the npm bootstrap. Use the same checkout as the pack job.
        discoverSkills(env);
        hookSmoke(home, env, entry, project);
      }
    } else {
      const home = path.join(tmp, check === "hook-smoke" ? "hook smoke's % home" : "home");
      fs.mkdirSync(home);
      env.HOME = home;
      env.USERPROFILE = home;
      const args = ["--yes", NATIVE_SKILLS, "add", process.env.GITHUB_WORKSPACE];
      if (check === "hook-smoke") {
        hookSmoke(home, env);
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
