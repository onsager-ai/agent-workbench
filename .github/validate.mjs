import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { npmInvocation } from "../skills/workbench-setup/scripts/cli.mjs";

const skills = ["app-build-publish", "host-ops", "manage-lane", "orchestrate-harnesses", "prompt-for-decisions", "review-storybook", "workbench-setup"];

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

function hookSmoke(home, env) {
  for (const key of ["AGENT_WORKBENCH_STATE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "T3CODE_HOME", "T3CODE_THREAD_ID"]) {
    delete env[key];
  }
  fs.cpSync("skills", path.join(home, ".agents", "skills"), { recursive: true });
  fs.mkdirSync(path.join(home, ".codex"));
  run(process.execPath, ["bin/awb.mjs", "install"], { env });
  const status = JSON.parse(run(process.execPath, ["bin/awb.mjs", "status", "--json"], { env }));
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
  const session = { cwd: home, session_id: "hook-smoke", turn_id: "smoke-turn" };
  fs.writeFileSync(path.join(home, ".local", "state", "agent-workbench", "codex-managers.json"),
    JSON.stringify({ sessions: [session.session_id] }));

  function call(handler, payload, powershell = false) {
    const options = { cwd: home, env, input: JSON.stringify({ ...session, ...payload }), timeout: 30_000 };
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
    const decision = JSON.parse(preToolUse(write)).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /Manager work approval/);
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
}

async function hookUpgrade(tmp, env, release64, release65) {
  if (process.platform !== "linux") {
    console.log("The v0.2.65 Fleet layout was recorded on Linux.");
    return;
  }
  const previous = "^mcp__t3_code_direct__(delegate_task|t3_thread_launch|t3_thread_configure|create_threads|schedule_task)$";
  const combined = "^mcp__t3_code_direct__(delegate_task|t3_thread_(list|read|launch|configure)|create_threads|schedule_task)$";
  const classic = "mcp__t3_code__t3_thread_(list|read)";
  for (const key of ["AGENT_WORKBENCH_STATE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "T3CODE_HOME", "T3CODE_THREAD_ID"]) {
    delete env[key];
  }
  const installer = "skills/workbench-setup/scripts/workbench.mjs";
  const old = await import(pathToFileURL(path.resolve(release64, installer)).href);
  const current = await import(pathToFileURL(path.resolve(installer)).href);
  function identities(file, hooks) {
    return Object.entries(hooks).flatMap(([event, entries]) => entries.flatMap(({ matcher, hooks }, index) =>
      hooks.map((handler, handlerIndex) => ({ key: old.codexHookKey(file, event, index, handlerIndex),
        hash: old.codexHookHash(event, matcher, handler) }))));
  }
  const table = ({ key, hash }) => `\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}\n`;
  const early = ["schedule_task", "create_threads", "watch_pull_request", "t3_thread_configure"]
    .map((tool) => "mcp__t3_code__" + tool);
  const shiftedTail = ["^mcp__t3_code_direct__watch_pull_request$", "^exec_command$", "^mcp__t3_code_direct__t3_thread_send$",
    "^mcp__t3_code(?:_direct)?__t3_environment_(?:un)?link$", classic, combined];
  for (const scenario of ["fleet", "stock", "foreign", "edited", "duplicate", "missing-entry", "missing-owner",
    "missing-hash", "wrong-hash", "missing-stop-key", "extra-handler-key", "extra-classic-key"]) {
    const home = path.join(tmp, scenario);
    const skills = path.join(home, ".agents", "skills");
    const codex = path.join(home, ".codex");
    const file = path.join(codex, "hooks.json");
    const settings = path.join(codex, "config.toml");
    const { statePath, workersPath } = new current.Setup(home);
    const awb = (release, ...args) => run(process.execPath, [path.join(release, "bin/awb.mjs"), "--home", home, ...args],
      { env: { ...env, HOME: home, USERPROFILE: home } });
    const deploy = (release) => fs.cpSync(path.join(release, "skills"), skills, { recursive: true });
    const readHooks = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const writeHooks = (hooks) => fs.writeFileSync(file, old.dumps(hooks, { indent: 2, ascii: false }) + "\n");
    const ownership = () => JSON.parse(fs.readFileSync(statePath, "utf8")).codex_hooks;
    const statuses = (release) => JSON.parse(awb(release, "status", "--json")).codex_trust;
    const files = () => [file, settings, statePath].map((target) => fs.readFileSync(target));

    fs.mkdirSync(codex, { recursive: true });
    let originalBytes, originalOwners, trust64, classicGroup, trusted, classicKey;
    if (scenario !== "stock") {
      deploy(release64);
      assert.equal(awb(release64, "--version").trim(), "0.2.64");
      awb(release64, "install");
      const original = readHooks();
      const list = original.hooks.PreToolUse;
      assert.equal(list[13].matcher, previous);
      const policyHook = path.join(skills, "orchestrate-harnesses/scripts/policy-hook");
      const command = [policyHook, "--host", "codex", "--workers", workersPath].map(old.shellQuote).join(" ");
      assert.deepEqual(list[13].hooks, [{ type: "command", command, timeout: 30 }]);
      list.splice(5, 4, ...list.slice(6, 9), list[5]);
      assert.deepEqual(list.slice(5, 9).map(({ matcher }) => matcher), early);
      classicGroup = { matcher: classic, hooks: list[13].hooks };
      list.push(classicGroup);
      assert.equal(list[18], classicGroup);
      classicKey = old.codexHookKey(file, "PreToolUse", 18);
      writeHooks(original);
      originalBytes = fs.readFileSync(file);
      trusted = identities(file, original.hooks).filter(({ key }) => key !== classicKey);
      assert.deepEqual(trusted.map(({ key }) => key), [
        ...Array.from({ length: 18 }, (_, index) => old.codexHookKey(file, "PreToolUse", index)),
        old.codexHookKey(file, "Stop", 0), old.codexHookKey(file, "UserPromptSubmit", 0),
      ]);
      fs.appendFileSync(settings, trusted.map(table).join(""));
      trust64 = statuses(release64);
      assert.ok(Object.values(trust64).every((status) => status === "trusted"));

      // Reconstruct the classic hook's pre-existing ownership before the released upgrade reads it.
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      originalOwners = state.codex_hooks;
      originalOwners.splice(4, 0, classicGroup);
      fs.writeFileSync(statePath, old.dumps(state, { indent: 2, sortKeys: true }) + "\n");
    }

    deploy(release65);
    assert.equal(awb(release65, "--version").trim(), "0.2.65");
    awb(release65, "install");
    const shifted = readHooks();
    const list = shifted.hooks.PreToolUse;
    if (scenario === "stock") {
      assert.equal(list[4].matcher, classic);
      assert.equal(list[14].matcher, combined);
      assert.deepEqual(ownership().slice(0, 19), list);
      fs.appendFileSync(settings, identities(file, shifted.hooks).map(table).join(""));
    } else {
      const original = JSON.parse(originalBytes).hooks;
      const combinedGroup = { ...classicGroup, matcher: combined };
      assert.deepEqual(list.slice(5, 9).map(({ matcher }) => matcher), early);
      assert.deepEqual(list.slice(13).map(({ matcher }) => matcher), shiftedTail);
      assert.deepEqual(shifted.hooks, { ...original, PreToolUse: [
        ...original.PreToolUse.slice(0, 13), ...original.PreToolUse.slice(14), combinedGroup,
      ] });
      const owners = ownership();
      assert.deepEqual(owners[4], classicGroup);
      assert.equal(owners[6].matcher, early[3]);
      assert.equal(owners[7].matcher, early[0]);
      assert.deepEqual(owners[14], combinedGroup);
      assert.deepEqual(owners[19], original.Stop[0]);
      assert.deepEqual(owners[20], { ...original.UserPromptSubmit[0], event: "UserPromptSubmit" });
      assert.deepEqual(owners, originalOwners.with(14, combinedGroup));
      assert.equal(statuses(release65)[combined], "untrusted");
    }

    if (scenario === "foreign") {
      list.unshift({ matcher: "^fixture-first$", hooks: [{ type: "command", command: "foreign-first" }] });
      writeHooks(shifted);
    } else if (scenario === "edited") {
      shifted.hooks.Stop[0].hooks[0].timeout++;
      writeHooks(shifted);
    } else if (scenario === "duplicate") {
      list.push(list.at(-1));
      writeHooks(shifted);
    } else if (scenario === "missing-entry") {
      list.shift();
      writeHooks(shifted);
    } else if (scenario === "missing-owner") {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      state.codex_hooks.splice(14, 1);
      fs.writeFileSync(statePath, JSON.stringify(state));
    } else if (["missing-hash", "wrong-hash", "missing-stop-key"].includes(scenario)) {
      const key = scenario === "missing-stop-key" ? old.codexHookKey(file, "Stop", 0) : old.codexHookKey(file, "PreToolUse", 14);
      const saved = trusted.find((entry) => entry.key === key);
      const config = fs.readFileSync(settings, "utf8");
      assert.ok(config.includes(table(saved)));
      const replacement = scenario === "wrong-hash" ? table({ ...saved, hash: trusted[0].hash }) : "";
      fs.writeFileSync(settings, config.replace(table(saved), replacement));
    } else if (scenario === "extra-classic-key") {
      fs.appendFileSync(settings, table({ key: classicKey, hash: old.codexHookHash("PreToolUse", classic, classicGroup.hooks[0]) }));
    } else if (scenario === "extra-handler-key") {
      fs.appendFileSync(settings, table({ ...trusted[0], key: old.codexHookKey(file, "PreToolUse", 0, 1) }));
    }

    deploy(".");
    if (scenario === "fleet") {
      const [, configBefore] = files();
      const output = awb(".", "install", "--from-setup");
      assert.deepEqual(fs.readFileSync(file), originalBytes);
      assert.deepEqual(fs.readFileSync(settings), configBefore);
      assert.deepEqual(ownership(), originalOwners);
      assert.deepEqual(statuses("."), { ...trust64, [classic]: "untrusted" });
      assert.doesNotMatch(output, /\/hooks in Codex|Trust awb's Codex hooks/);
      const restored = files();
      awb(".", "install");
      assert.deepEqual(files(), restored);
      awb(".", "uninstall");
      assert.deepEqual(readHooks().hooks, { PreToolUse: [], Stop: [], UserPromptSubmit: [] });
    } else {
      // Missing resolved workers would normally be regenerated as part of install.
      fs.unlinkSync(workersPath);
      const before = files();
      const output = awb(".", "install", "--from-setup");
      assert.deepEqual(files(), before);
      assert.equal(fs.existsSync(workersPath), false);
      assert.match(output, /Review the v0\.2\.65 hooks with \/hooks in Codex/);
      assert.equal(output.match(/\/hooks in Codex/g).length, 1);
      assert.doesNotMatch(output, /Trust awb's Codex hooks/);
    }
    console.log(`Verified Codex hook upgrade (${scenario})`);
  }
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
    } else if (check === "package") {
      const output = npm("npm", ["pack", "--dry-run", "--json"], { env });
      const files = JSON.parse(output)[0].files.map((item) => item.path).sort();
      const expected = [
        "LICENSE", "README.md", "README.zh-CN.md", "bin/awb.mjs", "bin/prune.mjs", "package.json",
        "skills/workbench-setup/scripts/cli.mjs",
        "skills/workbench-setup/scripts/escalate.mjs",
        "skills/workbench-setup/scripts/pilot.mjs",
        "skills/workbench-setup/scripts/prune.mjs",
        "skills/workbench-setup/scripts/ops.mjs",
        "skills/workbench-setup/scripts/thermal",
      ];
      assert.deepEqual(files, expected.sort());
    } else {
      const home = path.join(tmp, check === "hook-smoke" ? "hook smoke's % home" : "home");
      fs.mkdirSync(home);
      env.HOME = home;
      env.USERPROFILE = home;
      const args = ["--yes", "skills@1.7.4", "add", process.env.GITHUB_WORKSPACE];
      if (check === "hook-smoke") {
        hookSmoke(home, env);
      } else if (check === "discovery") {
        const output = npm("npx", [...args, "--list"], { env });
        process.stdout.write(output);
        for (const skill of skills) assert.ok(output.includes(skill), `skills CLI did not discover ${skill}`);
      } else if (check === "copy") {
        const project = path.join(tmp, "project");
        fs.mkdirSync(project);
        const before = globalSnapshot(home);
        npm("npx", [...args, "-a", "codex", "-a", "claude-code", "--skill", "*", "--copy", "-y"],
          { cwd: project, env, stdio: "inherit" });
        const installed = copiedSkills(project);
        for (const skill of skills) assert.ok(installed.has(skill), `project install did not copy ${skill}/SKILL.md`);
        for (const agent of [".agents", ".claude"]) {
          const starter = path.join(project, agent, "skills", "app-build-publish", "assets", "expo-starter");
          for (const asset of ["package.json", "package-lock.json", "app.json", "eas.json", "src/App.tsx"]) {
            assert.ok(fs.existsSync(path.join(starter, asset)), `project install did not copy the starter's ${asset} for ${agent}`);
          }
        }
        assert.deepEqual(globalSnapshot(home), before);
      } else {
        assert.fail(`Unknown validation step: ${check}`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
