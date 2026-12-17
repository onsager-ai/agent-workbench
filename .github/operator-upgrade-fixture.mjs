import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig } from "../skills/workbench-setup/scripts/config-source.mjs";
import { sha256 } from "../skills/workbench-setup/scripts/launchers.mjs";
import { shellQuote } from "../skills/workbench-setup/scripts/workbench.mjs";

const tty = fileURLToPath(new URL("./operator-upgrade-tty.py", import.meta.url));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const digest = (file) => sha256(fs.readFileSync(file));
const snapshot = (files) => files.map((file) => {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.mode, stat.isSymbolicLink() ? fs.readlinkSync(file) : digest(file), stat.ino, stat.mtimeNs];
});
const contents = (saved) => saved.map((item) => item?.slice(0, 2));
const tree = (root) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => {
  const file = path.join(entry.parentPath, entry.name);
  return [path.relative(root, file), entry.isDirectory() ? [] : contents(snapshot([file]))];
}).sort(([a], [b]) => a.localeCompare(b));

export function operatorUpgradeFixture(tmp, env, publicSkills, run, archive, baselineSkills, baselineArchive) {
  const home = path.join(tmp, "home");
  const prefix = path.join(home, ".npm-global");
  const npmBin = path.join(prefix, "bin");
  const managedBin = path.join(home, ".local/bin");
  const modulePath = "lib/node_modules/@onsager/awb";
  const npmRoot = path.join(prefix, modulePath);
  const packagePath = path.join(npmRoot, "package.json");
  const skills = path.join(home, ".agents/skills");
  const lock = path.join(home, ".agents/.skill-lock.json");
  const runtime = path.join(skills, "workbench-setup/scripts/workbench.mjs");
  const codex = path.join(home, ".codex/config.toml");
  const codexHooks = path.join(home, ".codex/hooks.json");
  const instructions = path.join(home, ".agents/AGENTS.md");
  const claude = path.join(home, ".claude/settings.json");
  const stateRoot = path.join(home, ".local/state/agent-workbench");
  const state = path.join(stateRoot, "state.json");
  const workers = path.join(stateRoot, "workers.json");
  const pending = path.join(stateRoot, "upgrade/pending.json");
  const marker = path.join(stateRoot, "config-v3-migrated");
  const unmanagedState = path.join(stateRoot, "unrelated.json");
  const config = path.join(home, ".awb/config.yml");
  const keyFile = path.join(home, ".awb/decide.key");
  const legacy = path.join(home, ".config/agent-workbench");
  const override = path.join(legacy, "workers.yml");
  const operator = path.join(legacy, "operator.json");
  const keyTarget = path.join(legacy, "decision-key");
  const foreign = path.join(skills, "foreign-skill/SKILL.md");
  const unmanagedAgent = path.join(home, ".claude/agents/manual.md");
  const gemini = path.join(home, ".gemini/AGENTS.md");
  const aliases = ["awb", "agent-workbench"];
  const source = "onsager-ai/agent-workbench";
  const personalSource = "example/personal";
  const personal = "example-workbench";
  const personalOld = "b".repeat(40);
  const personalNew = "c".repeat(40);
  const current = path.resolve(".");
  const prior = path.resolve(baselineSkills);
  const npmArchive = path.resolve(archive);
  const previousArchive = path.resolve(baselineArchive);
  const revision = (directory) => run("git", ["-C", directory, "rev-parse", "HEAD"], { env }).trim();
  const publicOld = revision(prior);
  const publicNew = revision(current);
  assert.equal(publicOld, "4bd27872d558920a1c79d35927c89e52b8a2a091");
  assert.equal(digest(previousArchive), "2895e78f6b0dbf2fe2be6c410901569c990e335cd36538975a3885bdfa9614ea");
  if (env.AWB_EXPECTED_HEAD) assert.equal(publicNew, env.AWB_EXPECTED_HEAD);
  const version = readJson("package.json").version;
  const ciEnv = (...bins) => ({
    HOME: home, USERPROFILE: home, PATH: [...bins, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    NODE_OPTIONS: "--no-experimental-fetch", npm_config_offline: "true", npm_config_cache: env.npm_config_cache,
  });
  const options = { cwd: home, env: ciEnv(npmBin, managedBin) };
  const pathOrders = [[npmBin, managedBin], [managedBin, npmBin]];
  const matcher = "^exec_command$";
  const registeredHook = () => readJson(codexHooks).hooks.PreToolUse.find((group) => group.matcher === matcher).hooks[0].command;
  const probeHook = (registered, execution, command) => run("/bin/sh", ["-c", registered], { ...execution, timeout: 30_000,
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "exec_command", tool_input: { command },
      cwd: home, session_id: "operator-upgrade-fixture", turn_id: "fixture-turn" }) });
  for (const directory of [".codex", ".claude/agents", ".agents/skills", ".config/agent-workbench", ".gemini", ".awb"]) {
    fs.mkdirSync(path.join(home, directory), { recursive: true });
  }
  const roots = { [publicOld]: prior, [publicNew]: current };
  for (const [commit, body, timeout, window] of [[personalOld, "Prior", 731, 250000], [personalNew, "Updated", 732, 260000]]) {
    const root = path.join(tmp, body);
    const skill = path.join(root, "skills", personal);
    roots[commit] = root;
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), `---\nname: ${personal}\ndescription: Personal fixture\n---\n`);
    fs.writeFileSync(path.join(skill, "AGENTS.md"), `${body} personal instructions.\n`);
    fs.writeFileSync(path.join(skill, "config.yml"),
      `version: 3\ndefaults:\n  timeout_s: ${timeout}\npolicy:\n  context:\n    worker_window: ${window}\n`);
  }
  const installArchive = (file, destination) =>
    run("npm", ["install", "-g", "--prefix", destination, "--ignore-scripts", "--no-audit", "--no-fund", file], options);
  installArchive(previousArchive, prefix);
  assert.equal(readJson(packagePath).version, "0.3.5");
  assert.doesNotMatch(fs.readFileSync(path.join(npmRoot, "bin/awb.mjs"), "utf8"), /operator-upgrade/);
  fs.cpSync(path.join(prior, "skills"), skills, { recursive: true });
  fs.cpSync(path.join(roots[personalOld], "skills", personal), path.join(skills, personal), { recursive: true });
  const priorEntry = (repository, name, skillFolderHash) =>
    ({ source: repository, sourceType: "github", ref: "main", skillPath: `skills/${name}/SKILL.md`, skillFolderHash });
  const foreignEntry = priorEntry("example/foreign", "foreign-skill", "e".repeat(40));
  fs.writeFileSync(lock, JSON.stringify({ version: 3, skills: Object.fromEntries([
    ...publicSkills.map((name) => [name, priorEntry(source, name,
      run("git", ["-C", prior, "rev-parse", `HEAD:skills/${name}`], { env }).trim())]),
    [personal, priorEntry(personalSource, personal, "a".repeat(40))],
    ["foreign-skill", foreignEntry],
  ]) }));

  fs.mkdirSync(path.dirname(foreign));
  fs.writeFileSync(foreign, "Unowned skill fixture.\n");
  fs.writeFileSync(config, JSON.stringify({ version: 3, personal_skill: personal, policy: { context: { codex_window: 500000 } },
    decide: { endpoint: "https://example.invalid/v1", model: "fixture", api_key_file: "decide.key" } }));
  fs.writeFileSync(keyTarget, "fixture-decision-key\n", { mode: 0o600 });
  fs.symlinkSync(path.relative(path.dirname(keyFile), keyTarget), keyFile);
  fs.writeFileSync(unmanagedAgent, "Unowned Claude agent.\n");
  fs.writeFileSync(gemini, "Existing Antigravity instructions");
  fs.writeFileSync(codex, 'model = "fixture-model"\n', { mode: 0o640 });
  fs.writeFileSync(claude, '{"env":{"FIXTURE_SETTING":"keep"}}\n');
  run("agent-workbench", ["install", "--antigravity"], options);
  run("awb", ["trust"], options);
  assert.equal(readJson(workers).base.defaults.timeout_s, 731);
  const initialState = readJson(state);
  const agent = path.join(home, initialState.agents.haiku.path);
  assert.match(fs.readFileSync(agent, "utf8"), /^autoCompactWindow: 250000$/m);

  // Leave one owned registration unapproved. Preserve the existing approvals and stage a legacy host override.
  const [needsTrust, ...trusted] = initialState.codex_trust;
  assert.ok(needsTrust?.text && trusted.length);
  fs.writeFileSync(codex, fs.readFileSync(codex, "utf8").replace(needsTrust.text, ""));
  fs.writeFileSync(override, "version: 2\npolicy:\n  context:\n    codex_compact_tokens: 400000\n");
  fs.writeFileSync(operator, JSON.stringify({ personalSkill: personal }));
  fs.writeFileSync(unmanagedState, "{}\n");
  assert.equal(fs.existsSync(marker), false);
  const retained = [override, operator, keyTarget, keyFile, foreign, unmanagedState, unmanagedAgent, gemini,
    path.join(home, ".codex/AGENTS.md"), path.join(home, ".claude/CLAUDE.md"), claude, codexHooks];
  const watched = [state, workers, codex, instructions, config, marker, lock,
    ...Object.values(initialState.agents).map(({ path: file }) => path.join(home, file)),
    ...aliases.flatMap((name) => [path.join(npmBin, name), path.join(managedBin, name)])];
  const original = snapshot(watched);
  const originalPackage = tree(npmRoot);
  const originalSkills = tree(skills);
  const priorTrust = Object.fromEntries([needsTrust, ...trusted].map(({ key, hash }) =>
    [key, [hash, key === needsTrust.key ? "untrusted" : "trusted"]]));
  const priorBehavior = () => {
    const launchers = pathOrders.flatMap((bins) => {
      const execution = { ...options, env: ciEnv(...bins) };
      return aliases.map((name) => {
        const cliVersion = run(name, ["--version"], execution).trim();
        const report = JSON.parse(run(name, ["status", "--json"], execution));
        const context = `${name} with ${bins[0]} first on PATH`;
        assert.equal(cliVersion, "0.3.5", context);
        assert.equal(report.installed_release, cliVersion, context);
        assert.equal(report.runtime.version, cliVersion, context);
        assert.equal(report.runtime.path, runtime, context);
        assert.deepEqual(report.runtime.launchers[name].path_candidates.map(({ path: file, shadowed }) => [file, shadowed]),
          [[path.join(bins[0], name), false], [path.join(bins[1], name), true]], context);
        assert.equal(report.codex_hooks[matcher], "applied", context);
        const trust = Object.fromEntries(report.codex_hook_identity.map(({ key, hash, label }) =>
          [key, [hash, report.codex_trust[label]]]));
        assert.deepEqual(trust, priorTrust, context);
        return { name, cliVersion, setupState: report.setup_state, runtime: report.runtime,
          resolvedWorkers: report.resolved_workers, nativeSettings: report.native_settings,
          personal: report.personal, codexHooks: report.codex_hooks, trust };
      });
    });

    // Only the registered hook runs. The commands are fixture input, and hook audit logs live outside the watched files.
    const registered = registeredHook();
    const allowed = probeHook(registered, options, `cat ${shellQuote(config)}`).trim();
    assert.equal(allowed, "");
    const denied = JSON.parse(probeHook(registered, options, `printf fixture > ${shellQuote(config)}`)).hookSpecificOutput;
    assert.equal(denied.permissionDecision, "deny");
    assert.match(denied.permissionDecisionReason, /cannot change installed credentials, grants, or trusted harness configuration/);
    return { launchers, registered, allowed, denied };
  };
  const originalBehavior = priorBehavior();

  // Keep distribution inputs local and deterministic, including the private-skill response.
  const updater = path.join(tmp, "skills-fixture.mjs");
  fs.writeFileSync(updater, `import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
assert.equal(args[0], "add");
const [, source, commit] = /^https:\\/\\/github\\.com\\/([^/]+\\/[^/]+)\\/tree\\/([a-f0-9]{40})$/.exec(args[1]);
const roots = ${JSON.stringify(roots)};
assert.equal(source, [${JSON.stringify(publicNew)}, ${JSON.stringify(publicOld)}].includes(commit) ? ${JSON.stringify(source)} : ${JSON.stringify(personalSource)});
if (commit === ${JSON.stringify(publicNew)} && process.env.AWB_FIXTURE_EDIT_DURING_STAGE) {
  fs.appendFileSync(process.env.AWB_FIXTURE_EDIT_DURING_STAGE, "\\n# Changed during staging\\n");
}
const dir = path.join(process.env.HOME, ".agents");
const lock = path.join(dir, ".skill-lock.json");
const native = fs.existsSync(lock) ? JSON.parse(fs.readFileSync(lock, "utf8")) : { version: 3, skills: {} };
for (const name of args.slice(args.indexOf("--skill") + 1, -1)) {
  fs.cpSync(path.join(roots[commit], "skills", name), path.join(dir, "skills", name), { recursive: true });
  native.skills[name] = { source, sourceType: "github", ref: commit,
    commit: process.env.AWB_FIXTURE_WRONG_PIN === commit ? "f".repeat(40) : commit, skillPath: \`skills/\${name}/SKILL.md\` };
  const placement = path.join(process.env.HOME, ".claude", "skills", name);
  fs.mkdirSync(path.dirname(placement), { recursive: true });
  fs.symlinkSync(\`../../.agents/skills/\${name}\`, placement);
}
fs.writeFileSync(lock, JSON.stringify(native));
`);

  const bootstrap = path.join(tmp, "bootstrap");
  installArchive(npmArchive, bootstrap);
  const entry = path.join(bootstrap, "bin/awb");
  const upgrade = ["upgrade", "--npm-prefix", prefix, "--package", npmArchive, "--sha256", digest(npmArchive),
    "--public", publicNew, "--previous-public", publicOld, "--personal", personalNew, "--previous-personal", personalOld,
    "--previous-package", previousArchive];
  const plan = ["upgrade", "--plan", ...upgrade.slice(1)];
  const recover = ["upgrade", "--recover"];
  const terminal = (args, extraEnv = {}) => {
    const result = spawnSync("python3", [tty, process.execPath, entry, "--skills-cmd", `${process.execPath} ${updater}`, ...args],
      { ...options, env: { ...options.env, ...extraEnv }, encoding: "utf8", maxBuffer: 3 * 1024 * 1024 });
    if (result.error) throw result.error;
    return { ...result, output: `${result.stdout}\n${result.stderr}` };
  };
  const failed = (result, reason) => {
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, reason, result.output);
  };
  const rejectPlan = (args, reason, extraEnv) => {
    const result = terminal(args, extraEnv);
    failed(result, reason);
    assert.doesNotMatch(result.output, /Type apply /);
    assert.equal(fs.existsSync(pending), false);
  };
  const nonInteractive = spawnSync(process.execPath, [entry, ...recover], { ...options, encoding: "utf8" });
  failed({ ...nonInteractive, output: nonInteractive.stderr }, /interactive operator terminal/);
  const nonInteractivePlan = spawnSync(process.execPath, [entry, ...plan], { ...options, encoding: "utf8" });
  failed({ ...nonInteractivePlan, output: nonInteractivePlan.stderr }, /interactive operator terminal/);
  rejectPlan(recover, /interactive operator terminal/, { CODEX_THREAD_ID: "fixture-agent" });
  rejectPlan(plan, /interactive operator terminal/, { CODEX_THREAD_ID: "fixture-agent" });
  rejectPlan(upgrade.slice(0, -2), /supply --previous-package/);
  rejectPlan(plan.with(plan.indexOf("--sha256") + 1, "0".repeat(64)), /npm archive SHA-256 does not match/);
  rejectPlan(plan, /did not stage example-workbench from its exact pinned commit/, { AWB_FIXTURE_WRONG_PIN: personalNew });
  rejectPlan(["upgrade", "--plan", "--recover"], /Usage: awb upgrade/);

  const planned = terminal(plan);
  assert.equal(planned.status, 0, planned.output);
  const fingerprint = /^Plan SHA-256 ([a-f0-9]{64})\r?$/m.exec(planned.output)?.[1];
  assert.ok(fingerprint, planned.output);
  assert.ok(planned.output.includes(`Public Skills ${source}@${publicNew}`));
  assert.ok(planned.output.includes(`Personal Skills ${personalSource}@${personalNew} skills/${personal}/SKILL.md`));
  assert.match(planned.output, /Preflight complete/);
  assert.doesNotMatch(planned.output, /Type apply |Upgraded AWB/);
  assert.equal(fs.existsSync(pending), false);
  assert.ok(fs.readdirSync(path.dirname(pending)).every((file) => !file.startsWith("work-")));
  assert.deepEqual(tree(npmRoot), originalPackage);
  assert.deepEqual(tree(skills), originalSkills);
  rejectPlan([...upgrade, "--approval", fingerprint], /Usage: awb upgrade/);
  assert.deepEqual(snapshot(watched), original);

  const declined = terminal(upgrade, { AWB_FIXTURE_DECLINE: "1" });
  failed(declined, /operator upgrade declined/);
  for (const output of [planned.output, declined.output]) {
    assert.deepEqual(output.match(/^Approve Codex registration .+$/gm)?.map((line) => line.trim()),
      [`Approve Codex registration ${needsTrust.key} ${needsTrust.hash}`]);
  }
  assert.deepEqual(snapshot(watched), original);

  const codexBefore = fs.readFileSync(codex);
  failed(terminal(upgrade, { AWB_FIXTURE_EDIT_AT_REVIEW: codex }), /entry changed: .*config\.toml/);
  assert.match(fs.readFileSync(codex, "utf8"), /Changed during review/);
  fs.writeFileSync(codex, codexBefore);
  const overrideBefore = fs.readFileSync(override);
  rejectPlan(plan, /upgrade review invalidated by a change at .*workers\.yml/,
    { AWB_FIXTURE_EDIT_DURING_STAGE: override });
  assert.match(fs.readFileSync(override, "utf8"), /Changed during staging/);
  fs.writeFileSync(override, overrideBefore);
  const unchanged = snapshot(retained);
  assert.deepEqual(contents(snapshot(watched)), contents(original));

  const fault = path.join(tmp, "interrupt.cjs");
  fs.writeFileSync(fault, `const fs = require("node:fs");
for (const method of ["renameSync", "linkSync"]) {
  const publish = fs[method];
  fs[method] = (from, to) => {
    publish(from, to);
    if (to === process.env.AWB_FIXTURE_INTERRUPT_AFTER_WRITE) process.kill(process.pid, "SIGKILL");
  };
}
`);
  const interruptAfter = (file) => ({ NODE_OPTIONS: `${options.env.NODE_OPTIONS} --require=${fault}`,
    AWB_FIXTURE_INTERRUPT_AFTER_WRITE: file });
  const activation = terminal(upgrade, interruptAfter(marker));
  assert.equal(activation.status, 137, activation.output);
  assert.deepEqual(snapshot([state]), [original[0]]);
  assert.equal(fs.readFileSync(marker, "utf8"), "1\n");
  assert.equal(readJson(workers).base.defaults.timeout_s, 732);
  const work = path.join(path.dirname(pending), readJson(pending).work);
  assert.ok(fs.readdirSync(work).some((file) => file.startsWith("prior-")));
  const interrupted = snapshot([...watched, pending]);
  const recoveryFiles = tree(work);
  const pendingPlan = terminal(plan);
  failed(pendingPlan, /needs recovery/);
  assert.doesNotMatch(pendingPlan.output, /Restored |Plan SHA-256|Type apply /);
  assert.deepEqual(snapshot([...watched, pending]), interrupted);
  assert.deepEqual(tree(work), recoveryFiles);
  const blocked = spawnSync(process.execPath, [entry, "install"], { ...options, encoding: "utf8" });
  failed({ ...blocked, output: blocked.stderr }, /needs recovery/);

  const rollback = terminal(recover, interruptAfter(workers));
  assert.equal(rollback.status, 137, rollback.output);
  assert.equal(fs.existsSync(marker), false);
  assert.ok(fs.existsSync(pending));
  assert.deepEqual(contents(snapshot([workers])), [contents(original)[1]]);
  const restored = snapshot([workers, state, config]);

  const packageAfter = fs.readFileSync(packagePath);
  fs.appendFileSync(packagePath, "\n");
  failed(terminal(upgrade), /foreign edit retained/);
  assert.ok(fs.existsSync(pending) && fs.existsSync(work));
  assert.equal(fs.readFileSync(packagePath).length, packageAfter.length + 1);
  assert.deepEqual(snapshot([workers, state, config]), restored);
  fs.writeFileSync(packagePath, packageAfter);

  const restarted = terminal(upgrade, { AWB_FIXTURE_DECLINE: "1" });
  failed(restarted, /operator upgrade declined/);
  assert.match(restarted.output, /Restored the previous installation/);
  assert.equal(fs.existsSync(pending), false);
  assert.deepEqual(priorBehavior(), originalBehavior);
  assert.deepEqual(contents(snapshot(watched)), contents(original));
  assert.deepEqual(tree(npmRoot), originalPackage);
  assert.deepEqual(tree(skills), originalSkills);
  assert.deepEqual(snapshot(retained), unchanged);

  const applied = terminal(upgrade);
  assert.equal(applied.status, 0, applied.output);
  assert.match(applied.output, /Upgraded AWB/);
  assert.deepEqual(snapshot(retained), unchanged);
  assert.deepEqual(tree(npmRoot), tree(path.join(bootstrap, modulePath)));
  assert.deepEqual(readConfig(config).data.policy.context, { codex_window: 500000, codex_compact_tokens: 400000 });
  assert.deepEqual(readJson(state).antigravity_import, initialState.antigravity_import);
  assert.equal(readJson(state).personal.commit, personalNew);
  assert.match(fs.readFileSync(agent, "utf8"), /^autoCompactWindow: 260000$/m);
  assert.match(fs.readFileSync(instructions, "utf8"), /Updated personal instructions/);
  const appliedWorkers = readJson(workers);
  assert.equal(appliedWorkers.base.defaults.timeout_s, 732);
  assert.equal(appliedWorkers.base.policy.context.codex_window, 500000);
  assert.equal(appliedWorkers.base.policy.context.codex_compact_tokens, 400000);
  assert.ok(appliedWorkers.personalPolicyPaths.includes(path.join(skills, personal, "config.yml")));
  for (const approval of trusted) assert.ok(fs.readFileSync(codex, "utf8").includes(approval.text));
  assert.match(fs.readFileSync(codex, "utf8"), /^model = "fixture-model"$/m);
  assert.match(fs.readFileSync(codex, "utf8"), /^model_context_window = 500000$/m);
  assert.match(fs.readFileSync(codex, "utf8"), /^model_auto_compact_token_limit = 400000$/m);
  assert.equal(readJson(lock).skills["workbench-setup"].commit, publicNew);
  assert.equal(readJson(lock).skills[personal].commit, personalNew);
  assert.deepEqual(readJson(lock).skills["foreign-skill"], foreignEntry);

  const registered = registeredHook();
  for (const bins of pathOrders) {
    const execution = { ...options, env: ciEnv(...bins) };
    for (const name of aliases) {
      assert.equal(run(name, ["--version"], execution).trim(), version);
      const report = JSON.parse(run(name, ["status", "--json"], execution));
      assert.equal(report.installed_release, version);
      assert.equal(report.setup_state, "current");
      assert.equal(report.runtime.path, runtime);
      assert.equal(report.runtime.version, version);
      assert.deepEqual(report.runtime.launchers[name].path_candidates.map(({ path: file, shadowed }) => [file, shadowed]),
        [[path.join(bins[0], name), false], [path.join(bins[1], name), true]]);
      assert.equal(report.resolved_workers, "applied");
      assert.equal(report.personal.local_match, true);
      assert.equal(report.codex_hooks[matcher], "applied");
      assert.ok(Object.values(report.codex_trust).every((status) => status === "trusted"));
      const probe = (command) => probeHook(registered, execution, command);
      assert.equal(probe(`${name} rules list --json`).trim(), "");
      const gated = `${name} --json --cwd ${shellQuote(home)} ops thermal gate --max-seconds 10 -- ${name} upgrade --recover`;
      const gatedDecision = JSON.parse(probe(gated)).hookSpecificOutput;
      assert.equal(gatedDecision.permissionDecision, "deny", gated);
      assert.match(gatedDecision.permissionDecisionReason, /Only an operator may change AWB policy/);
      for (const command of [`${name} upgrade --recover`, `printf fixture > ${shellQuote(pending)}`]) {
        assert.equal(JSON.parse(probe(command)).hookSpecificOutput.permissionDecision, "deny", command);
      }
    }
  }
  const appliedFiles = snapshot([...watched, ...retained]);
  for (const args of [plan, upgrade]) {
    const noOp = terminal(args);
    assert.equal(noOp.status, 0, noOp.output);
    assert.match(noOp.output, /no-op: pinned upgrade already applied/);
    assert.doesNotMatch(noOp.output, /Approve Codex registration|Type apply /);
  }
  assert.deepEqual(snapshot([...watched, ...retained]), appliedFiles);
  assert.equal(fs.existsSync(pending), false);
  console.log("Verified upgrade from published 0.3.5, two interrupted processes, restart recovery, and the installed launchers and hooks.");
}
