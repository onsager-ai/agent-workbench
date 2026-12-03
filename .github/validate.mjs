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
  const previous = "^mcp__t3_code_direct__(delegate_task|t3_thread_launch|t3_thread_configure|create_threads|schedule_task)$";
  const combined = "^mcp__t3_code_direct__(delegate_task|t3_thread_(list|read|launch|configure)|create_threads|schedule_task)$";
  const observation = "mcp__t3_code__t3_thread_(list|read)";
  for (const key of ["AGENT_WORKBENCH_STATE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "T3CODE_HOME", "T3CODE_THREAD_ID"]) {
    delete env[key];
  }
  const installer = "skills/workbench-setup/scripts/workbench.mjs";
  const old = await import(pathToFileURL(path.resolve(release64, installer)).href);
  const current = await import(pathToFileURL(path.resolve(installer)).href);
  function identities(api, file, hooks) {
    return Object.entries(hooks).flatMap(([event, entries]) => entries.flatMap(({ matcher, hooks }, index) =>
      hooks.map((handler, handlerIndex) => ({ key: api.codexHookKey(file, event, index, handlerIndex),
        hash: api.codexHookHash(event, matcher, handler) }))));
  }
  const table = ({ key, hash }) => `\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}\n`;
  for (const scenario of ["direct", "shifted", "fleet", "missing-proof", "ambiguous-proof", "incomplete-proof",
    "fleet-incomplete-proof", "fleet-mismatched-proof", "edited-combined", "duplicate-combined"]) {
    const fleet = scenario.startsWith("fleet");
    const home = path.join(tmp, scenario);
    const skills = path.join(home, ".agents", "skills");
    const codex = path.join(home, ".codex");
    const file = path.join(codex, "hooks.json");
    const settings = path.join(codex, "config.toml");
    const state = new current.Setup(home).statePath;
    const awb = (release, ...args) => run(process.execPath, [path.join(release, "bin/awb.mjs"), "--home", home, ...args],
      { env: { ...env, HOME: home, USERPROFILE: home } });
    const deploy = (release) => fs.cpSync(path.join(release, "skills"), skills, { recursive: true });
    const readHooks = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const writeHooks = (value) => fs.writeFileSync(file, JSON.stringify(value));
    const ownership = () => JSON.parse(fs.readFileSync(state, "utf8")).codex_hooks;
    const statuses = (release) => JSON.parse(awb(release, "status", "--json")).codex_trust;
    const allTrusted = (trust) => assert.ok(Object.values(trust).length && Object.values(trust).every((status) => status === "trusted"),
      JSON.stringify(trust));

    fs.mkdirSync(codex, { recursive: true });
    writeHooks({ note: "foreign configuration", hooks: { PreToolUse: [
      { matcher: "^fixture-first$", hooks: [{ type: "command", command: "foreign-first" }] },
    ] } });
    deploy(release64);
    assert.equal(awb(release64, "--version").trim(), "0.2.64");
    awb(release64, "install");
    const original = readHooks();
    const list = original.hooks.PreToolUse;
    const slot = list.findIndex(({ matcher }) => matcher === previous);
    assert.ok(slot > 0);
    list.push({ matcher: "^fixture-last$", hooks: [
      { type: "command", command: "foreign-last-a" }, { type: "command", command: "foreign-last-b", timeout: 9 },
    ] });
    if (fleet) {
      // The classic registration already existed at the end of Fleet's v0.2.64 list, without native trust.
      list.push({ matcher: observation, hooks: list[slot].hooks });
    } else if (scenario !== "direct") {
      // Model a preexisting exact observation hook. v0.2.65 will only append its combined group.
      list.splice(1, 0, { matcher: observation, hooks: list[slot].hooks });
    }
    writeHooks(original);
    const originalBytes = fs.readFileSync(file);
    const originalIdentities = identities(old, file, original.hooks);
    const classicKey = old.codexHookKey(file, "PreToolUse", list.length - 1);
    const trusted = fleet ? originalIdentities.filter(({ key }) => key !== classicKey) : originalIdentities;
    fs.appendFileSync(settings, trusted.map(table).join(""));
    const trust64 = statuses(release64);
    allTrusted(trust64);

    if (scenario !== "direct") {
      deploy(release65);
      assert.equal(awb(release65, "--version").trim(), "0.2.65");
      awb(release65, "install");
      const shifted = readHooks().hooks.PreToolUse;
      const originalSlot = fleet ? slot : slot + 1;
      const combinedEntry = { ...list[originalSlot], matcher: combined };
      assert.deepEqual(shifted, [...list.filter(({ matcher }) => matcher !== previous), combinedEntry]);
      const trust65 = statuses(release65);
      assert.equal(trust65[combined], fleet ? "untrusted" : "modified");
      assert.ok(Object.values(trust65).filter((status) => status === "modified").length >= 3);
      const anchor = trusted.find(({ key }) => key === old.codexHookKey(file, "PreToolUse", originalSlot));
      if (scenario === "missing-proof" || scenario === "incomplete-proof") {
        const evidence = scenario === "missing-proof" ? anchor : trusted.find(({ key }) =>
          key === old.codexHookKey(file, "PreToolUse", list.length - 1, 1));
        const before = fs.readFileSync(settings, "utf8");
        assert.ok(before.includes(table(evidence)));
        fs.writeFileSync(settings, before.replace(table(evidence), ""));
      } else if (scenario === "ambiguous-proof") {
        fs.appendFileSync(settings, table({ ...anchor, key: old.codexHookKey(file, "PreToolUse", list.length + 2) }));
      } else if (scenario === "fleet-incomplete-proof") {
        fs.appendFileSync(settings, `\n[hooks.state.${JSON.stringify(classicKey)}]\n`);
      } else if (scenario === "fleet-mismatched-proof") {
        fs.appendFileSync(settings, table({ key: classicKey, hash: trusted[0].hash }));
      } else if (scenario === "edited-combined" || scenario === "duplicate-combined") {
        const savedOwners = ownership();
        assert.deepEqual(savedOwners.filter(({ matcher }) => matcher === combined), [combinedEntry]);
        const shiftedHooks = readHooks();
        const edited = structuredClone(shiftedHooks);
        if (scenario === "edited-combined") edited.hooks.PreToolUse.at(-1).hooks[0].command += " --edited";
        else edited.hooks.PreToolUse.push(combinedEntry);
        writeHooks(edited);
        const before = fs.readFileSync(file);
        const configBefore = fs.readFileSync(settings);
        deploy(".");
        const output = awb(".", "install");
        assert.deepEqual(fs.readFileSync(file), before);
        assert.deepEqual(fs.readFileSync(settings), configBefore);
        assert.deepEqual(ownership(), savedOwners);
        assert.match(output, /Review the v0\.2\.65 hooks with \/hooks in Codex/);
        assert.equal(output.match(/\/hooks in Codex/g).length, 1);
        if (scenario === "duplicate-combined") {
          console.log(`Verified Codex hook upgrade (${scenario})`);
          continue;
        }
        writeHooks(shiftedHooks);
      }
    }
    const before = fs.readFileSync(file);
    const configBefore = fs.readFileSync(settings);
    deploy(".");
    const output = awb(".", "install");
    assert.deepEqual(fs.readFileSync(settings), configBefore);
    if (scenario.endsWith("-proof")) {
      assert.deepEqual(fs.readFileSync(file), before);
      assert.equal(statuses(".")[combined], "modified");
      assert.match(output, /Review the v0\.2\.65 hooks with \/hooks in Codex/);
    } else {
      assert.deepEqual(readHooks(), original);
      const restoredIdentities = identities(current, file, readHooks().hooks);
      assert.deepEqual(restoredIdentities, originalIdentities);
      if (fleet) {
        const savedHashes = new Map(trusted.map(({ key, hash }) => [key, hash]));
        const untrusted = restoredIdentities.filter(({ key }) => !savedHashes.has(key));
        const modified = restoredIdentities.filter(({ key, hash }) => savedHashes.has(key) && savedHashes.get(key) !== hash);
        assert.deepEqual(untrusted.map(({ key }) => key), [classicKey]);
        assert.equal(modified.length, 0);
      }
      assert.deepEqual(statuses("."), trust64);
      assert.doesNotMatch(output, /\/hooks in Codex/);
      if (scenario === "direct") assert.deepEqual(fs.readFileSync(file), originalBytes);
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
