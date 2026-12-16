import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig } from "../skills/workbench-setup/scripts/config-source.mjs";
import { PUBLIC_SKILLS } from "../skills/workbench-setup/scripts/operator-upgrade.mjs";
import { shellQuote } from "../skills/workbench-setup/scripts/workbench.mjs";

const tty = fileURLToPath(new URL("./operator-upgrade-tty.py", import.meta.url));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const digest = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const pin = (source, name, commit) => ({ source, sourceType: "github", ref: commit, commit, skillPath: `skills/${name}/SKILL.md` });
const snapshot = (files) => files.map((file) => {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return info && [info.ino, info.mode, info.mtimeNs, info.isSymbolicLink() ? fs.readlinkSync(file) : digest(file)];
});
const ownedContents = (snapshots) => snapshots.map((item) => item && [item[1], item[3]]);
const packageContents = (root) => fs.readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(root, file), digest(file), fs.statSync(file).mode & 0o111];
  }).sort(([a], [b]) => a.localeCompare(b));

export function operatorUpgradeFixture(tmp, env, publicSkills, run, archive, oldSkills, oldNpm, stable) {
  assert.deepEqual(PUBLIC_SKILLS, publicSkills);
  runUpgradeCase(path.join(tmp, "legacy"), env, publicSkills, run, archive, oldSkills, oldNpm, true);
  runUpgradeCase(path.join(tmp, "same-version"), env, publicSkills, run, archive, stable, stable, false);
}

function runUpgradeCase(tmp, env, publicSkills, run, archive, oldSkills, oldNpm, legacy) {
  const home = path.join(tmp, "home");
  const prefix = path.join(home, ".npm-global");
  const npmBin = path.join(prefix, "bin");
  const managedBin = path.join(home, ".local/bin");
  const npmRoot = path.join(prefix, "lib/node_modules/@onsager/awb");
  const packagePath = path.join(npmRoot, "package.json");
  const npmEntry = path.join(npmRoot, "bin/awb.mjs");
  const scripts = ".agents/skills/workbench-setup/scripts";
  const runtime = path.join(home, scripts, "workbench.mjs");
  const skills = path.join(home, ".agents/skills");
  const lock = path.join(home, ".agents/.skill-lock.json");
  const codex = path.join(home, ".codex/config.toml");
  const codexLink = path.join(home, ".codex/AGENTS.md");
  const codexHooks = path.join(home, ".codex/hooks.json");
  const claude = path.join(home, ".claude/settings.json");
  const gemini = path.join(home, ".gemini/AGENTS.md");
  const stateRoot = path.join(home, ".local/state/agent-workbench");
  const state = path.join(stateRoot, "state.json");
  const workers = path.join(stateRoot, "workers.json");
  const pending = path.join(stateRoot, "upgrade/pending.json");
  const migrationMarker = path.join(stateRoot, "config-v3-migrated");
  const config = path.join(home, ".awb/config.yml");
  const keyFile = path.join(home, ".awb/decide.key");
  const overridePath = path.join(home, ".config/agent-workbench/workers.yml");
  const keyTarget = path.join(path.dirname(overridePath), "fixture-decision-key");
  const operatorConfig = path.join(path.dirname(overridePath), "operator.json");
  const launchers = ["awb", "agent-workbench"];
  const watched = [state, workers, codex, codexHooks, claude, codexLink, lock, packagePath, npmEntry, runtime, config, gemini,
    migrationMarker, keyFile,
    ...launchers.flatMap((name) => [path.join(npmBin, name), path.join(managedBin, name)])];
  const current = path.resolve(".");
  const npmArchive = path.resolve(archive);
  const source = "onsager-ai/agent-workbench";
  const personalSource = "example/personal";
  const personal = "example-workbench";
  const personalOld = "b".repeat(40);
  const personalNew = "c".repeat(40);
  const personalNext = "d".repeat(40);
  const from = (directory) => run("git", ["-C", directory, "rev-parse", "HEAD"], { env }).trim();
  const publicOld = from(path.resolve(oldSkills));
  const publicNew = from(current);
  const version = readJson("package.json").version;
  const oldRelease = readJson(path.join(oldSkills, "package.json")).version;
  const ciEnv = (...bins) => ({
    HOME: home, USERPROFILE: home, PATH: [...bins, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    NODE_OPTIONS: "--no-experimental-fetch", npm_config_offline: "true", npm_config_cache: env.npm_config_cache,
  });
  const options = { cwd: home, env: ciEnv(npmBin, managedBin) };
  for (const directory of [".codex", ".claude/agents", ".agents/skills", ".config/agent-workbench", ".gemini"]) {
    fs.mkdirSync(path.join(home, directory), { recursive: true });
  }
  const fixtures = {};
  for (const [commit, instructions, timeout, window] of [
    [personalOld, "Prior", 731, 250000], [personalNew, "Updated", 732, 260000], [personalNext, "Next", 733, 260000],
  ]) {
    const root = path.join(tmp, `personal-${instructions}`);
    const dir = path.join(root, "skills", personal);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${personal}\ndescription: Personal fixture\n---\n`);
    fs.writeFileSync(path.join(dir, "AGENTS.md"), `${instructions} personal instructions.\n`);
    fs.writeFileSync(path.join(dir, commit === personalOld ? "workers.yml" : "config.yml"),
      `version: ${commit === personalOld ? 2 : 3}\ndefaults:\n  timeout_s: ${timeout}\npolicy:\n  context:\n    worker_window: ${window}\n`);
    fixtures[commit] = root;
  }
  const [packed] = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", tmp],
    { ...options, cwd: path.resolve(oldNpm) }));
  const previousArchive = path.join(tmp, packed.filename);
  run("npm", ["install", "-g", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", previousArchive], options);
  const originalPackage = packageContents(npmRoot);
  if (!legacy) {
    assert.equal(readJson(packagePath).version, version);
    assert.doesNotMatch(fs.readFileSync(npmEntry, "utf8"), /operator-upgrade\.mjs/);
  }
  fs.cpSync(path.resolve(oldSkills, "skills"), skills, { recursive: true });
  fs.cpSync(path.join(fixtures[personalOld], "skills", personal), path.join(skills, personal), { recursive: true });
  const oldPin = (repository, name, commit, skillFolderHash, ref) => legacy ? pin(repository, name, commit) :
    { source: repository, sourceType: "github", skillPath: `skills/${name}/SKILL.md`, skillFolderHash, ref };
  fs.writeFileSync(lock, JSON.stringify({ version: 3, skills: Object.fromEntries([
    ...publicSkills.map((name) => [name, oldPin(source, name, publicOld,
      run("git", ["-C", path.resolve(oldSkills), "rev-parse", `HEAD:skills/${name}`], { env }).trim())]),
    [personal, oldPin(personalSource, personal, personalOld, "a".repeat(64), "main")],
    ["foreign-skill", pin("example/foreign", "foreign-skill", "e".repeat(40))],
  ]) }));
  const foreign = path.join(skills, "foreign-skill");
  fs.mkdirSync(foreign);
  const foreignFile = path.join(foreign, "SKILL.md");
  fs.writeFileSync(foreignFile, "Unowned skill fixture.\n");
  const override = "version: 2\npolicy:\n  context:\n    codex_window: 245000\n";
  const hostContext = legacy ? { codex_window: 245000 } : { codex_window: 500000, codex_compact_tokens: 400000 };
  if (legacy) {
    fs.writeFileSync(overridePath, override);
    fs.writeFileSync(operatorConfig, JSON.stringify({ personalSkill: personal }));
  } else {
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(config, JSON.stringify({ version: 3, personal_skill: personal, policy: { context: hostContext },
      decide: { endpoint: "https://example.invalid/v1", model: "fixture", api_key_file: "decide.key" } }));
    fs.writeFileSync(keyTarget, "fixture-decision-key\n", { mode: 0o600 });
    fs.symlinkSync(path.relative(path.dirname(keyFile), keyTarget), keyFile);
  }
  const unmanagedAgent = path.join(home, ".claude/agents/manual.md");
  fs.writeFileSync(unmanagedAgent, "Unowned Claude agent.\n");
  fs.writeFileSync(gemini, "Existing Antigravity instructions");
  fs.writeFileSync(codex, 'model = "fixture-model"\n', { mode: 0o640 });
  fs.writeFileSync(claude, '{"env":{"FIXTURE_SETTING":"keep"}}\n');
  run(process.execPath, [runtime, "install", "--antigravity"], options);
  run("python3", [tty, process.execPath, runtime, "trust"], options);
  assert.equal(fs.existsSync(config), !legacy);
  assert.equal(fs.existsSync(migrationMarker), false);
  assert.equal(readJson(workers).base.defaults.timeout_s, 731);
  const initialState = readJson(state);
  assert.equal(initialState.antigravity_import.selected, true);
  const managedAgent = path.join(home, initialState.agents.haiku.path);
  const previousAgent = fs.readFileSync(managedAgent);
  assert.match(previousAgent.toString(), /^autoCompactWindow: 250000$/m);
  watched.push(...Object.values(initialState.agents).map(({ path: file }) => path.join(home, file)));
  const initialCodexHooks = readJson(codexHooks).hooks;
  const oldTrust = initialState.codex_trust;
  const [trusted] = oldTrust;
  assert.ok(trusted?.text);
  const originalCodex = fs.readFileSync(codex, "utf8");
  // Leave an exact owned registration unapproved while keeping the other approvals.
  fs.writeFileSync(codex, originalCodex.replace(trusted.text, ""));
  fs.chmodSync(codex, 0o640);
  const pendingCodex = fs.readFileSync(codex, "utf8");
  const original = snapshot(watched);
  const retained = [overridePath, operatorConfig, foreignFile, codexLink, gemini, unmanagedAgent,
    ...(!legacy ? [config, keyFile, keyTarget] : [])];
  const unchanged = snapshot(retained);

  // Supply Native Skills results from the same pinned historical checkouts used by
  // runtime-upgrade, plus synthetic personal releases. No private access in CI.
  const updater = path.join(tmp, "skills-fixture.mjs");
  fs.writeFileSync(updater, `import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
assert.equal(args[0], "add");
const [, source, commit] = /^https:\\/\\/github\\.com\\/([^/]+\\/[^/]+)\\/tree\\/([a-f0-9]{40})$/.exec(args[1]);
const roots = ${JSON.stringify({ ...fixtures, [publicNew]: current, [publicOld]: path.resolve(oldSkills) })};
assert.equal(source, [${JSON.stringify(publicNew)}, ${JSON.stringify(publicOld)}].includes(commit) ? ${JSON.stringify(source)} : ${JSON.stringify(personalSource)});
const dir = path.join(process.env.HOME, ".agents");
if (source === ${JSON.stringify(personalSource)} && process.env.AWB_FIXTURE_AUTH_FAILURE) process.exit(1);
if (commit === ${JSON.stringify(publicNew)} && process.env.AWB_FIXTURE_EDIT_DURING_STAGE) {
  fs.appendFileSync(process.env.AWB_FIXTURE_EDIT_DURING_STAGE, "\\n# Changed during staging\\n");
}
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
  // Keep the recovery command independent of either active runtime.
  const bootstrap = path.join(tmp, "bootstrap");
  run("npm", ["install", "-g", "--prefix", bootstrap, "--ignore-scripts", "--no-audit", "--no-fund", npmArchive], options);
  const entry = path.join(bootstrap, "bin/awb");
  const upgrade = (personalPin, { npm = previousArchive, publicPin = legacy ? null : publicOld,
    personalBaseline = legacy ? null : personalOld } = {}) => ["upgrade", "--npm-prefix", prefix, "--package", npmArchive,
    "--sha256", digest(npmArchive), "--public", publicNew, ...(personalPin ? ["--personal", personalPin] : []),
    ...(npm ? ["--previous-package", npm] : []), ...(publicPin ? ["--previous-public", publicPin] : []),
    ...(personalPin && personalBaseline ? ["--previous-personal", personalBaseline] : [])];
  const terminal = (args, extraEnv = {}) => {
    const result = spawnSync("python3", [tty, process.execPath, entry, "--skills-cmd", `${process.execPath} ${updater}`, ...args],
      { ...options, env: { ...options.env, ...extraEnv }, encoding: "utf8", maxBuffer: 3 * 1024 * 1024 });
    if (result.error) throw result.error;
    return { ...result, output: `${result.stdout}\n${result.stderr}` };
  };
  const recover = ["upgrade", "--recover"];
  const nonInteractive = spawnSync(process.execPath, [entry, ...recover], { ...options, encoding: "utf8" });
  assert.equal(nonInteractive.status, 1);
  assert.match(nonInteractive.stderr, /interactive operator terminal/);

  const unpinned = terminal(upgrade());
  assert.equal(unpinned.status, 1, unpinned.output);
  assert.match(unpinned.output, /supply a separate --personal commit/);
  assert.deepEqual(snapshot(watched), original);

  if (!legacy) {
    const rejectPlan = (args, reason, env = {}) => {
      const result = terminal(args, env);
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, reason);
      assert.doesNotMatch(result.output, /Type apply /);
      assert.equal(fs.existsSync(pending), false);
    };
    rejectPlan(upgrade(personalNew, { publicPin: null }), /supply --previous-public/);
    rejectPlan(upgrade(personalNew, { personalBaseline: null }), /supply --previous-personal/);
    rejectPlan(upgrade(personalNew, { personalBaseline: personalNew }), /local or foreign file retained: .*example-workbench/);
    rejectPlan(upgrade(personalNew), /did not stage example-workbench from its exact pinned commit/,
      { AWB_FIXTURE_WRONG_PIN: personalNew });
    rejectPlan(upgrade(personalNew), /example\/personal.*existing Git credential helper/,
      { AWB_FIXTURE_AUTH_FAILURE: "1" });
    rejectPlan(upgrade(personalNew, { npm: null }), /installed npm package differs from the target; supply --previous-package/);
    assert.deepEqual(snapshot(watched), original);
    const previousEntry = fs.readFileSync(npmEntry);
    fs.appendFileSync(npmEntry, "\n// Foreign edit\n");
    rejectPlan(upgrade(personalNew), /local or foreign file retained: .*bin\/awb\.mjs/);
    assert.match(fs.readFileSync(npmEntry, "utf8"), /Foreign edit/);
    fs.writeFileSync(npmEntry, previousEntry);
  }

  const beforeDecline = snapshot(watched);
  const declined = terminal(upgrade(personalNew), { AWB_FIXTURE_DECLINE: "1" });
  assert.equal(declined.status, 1, declined.output);
  assert.ok(declined.output.includes(`Approve Codex registration ${trusted.key} ${trusted.hash}`), declined.output);
  assert.ok(declined.output.includes(`Personal Skills ${personalNew}`), declined.output);
  if (legacy) assert.ok(declined.output.includes(`Apply ${path.relative(home, path.dirname(config))}`), declined.output);
  else assert.ok(declined.output.includes(`Previous npm archive SHA-256 ${digest(previousArchive)}`), declined.output);
  assert.deepEqual(snapshot(watched), beforeDecline);
  assert.equal(fs.existsSync(pending), false);
  assert.deepEqual(snapshot(retained), unchanged);
  const invalidated = terminal(upgrade(personalNew), { AWB_FIXTURE_EDIT_AT_REVIEW: codex });
  assert.equal(invalidated.status, 1, invalidated.output);
  assert.match(invalidated.output, /review invalidated by a change/);
  assert.match(fs.readFileSync(codex, "utf8"), /Changed during review/);
  assert.equal(readJson(state).release, oldRelease);
  assert.equal(fs.existsSync(pending), false);
  fs.writeFileSync(codex, pendingCodex);

  const migrationInput = legacy ? overridePath : keyTarget;
  const migrationBytes = fs.readFileSync(migrationInput);
  const invalidatedMigration = terminal(upgrade(personalNew), { AWB_FIXTURE_EDIT_DURING_STAGE: migrationInput });
  assert.equal(invalidatedMigration.status, 1, invalidatedMigration.output);
  assert.ok(invalidatedMigration.output.includes(`upgrade review invalidated by a change at ${legacy ? overridePath : keyFile}`),
    invalidatedMigration.output);
  assert.doesNotMatch(invalidatedMigration.output, /Type apply /);
  assert.equal(fs.readFileSync(migrationInput, "utf8"), migrationBytes.toString() + "\n# Changed during staging\n");
  assert.equal(fs.existsSync(config), !legacy);
  assert.equal(fs.existsSync(migrationMarker), false);
  assert.equal(fs.existsSync(pending), false);
  fs.writeFileSync(migrationInput, migrationBytes);
  const afterReview = snapshot(retained);

  const editDuringPlan = path.join(tmp, "edit-during-plan.cjs");
  fs.writeFileSync(editDuringPlan, `const fs = require("node:fs");
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = (file, ...args) => {
  const data = read(file, ...args);
  // The second Workers read follows the planner's Claude agent ownership checks.
  if (file === process.env.AWB_FIXTURE_PLAN_READ && ++reads === 2) {
    fs.appendFileSync(process.env.AWB_FIXTURE_PLAN_EDIT, "\\nChanged after ownership checks.\\n");
  }
  return data;
};\n`);
  const invalidatedAgent = terminal(upgrade(personalNew), {
    NODE_OPTIONS: `${options.env.NODE_OPTIONS} --require=${editDuringPlan}`,
    AWB_FIXTURE_PLAN_READ: workers, AWB_FIXTURE_PLAN_EDIT: managedAgent,
  });
  assert.equal(invalidatedAgent.status, 1, invalidatedAgent.output);
  assert.ok(invalidatedAgent.output.includes(`upgrade review invalidated by a change at ${managedAgent}`),
    invalidatedAgent.output);
  assert.doesNotMatch(invalidatedAgent.output, /Type apply /);
  assert.match(fs.readFileSync(managedAgent, "utf8"), /Changed after ownership checks/);
  assert.equal(fs.existsSync(pending), false);
  fs.writeFileSync(managedAgent, previousAgent);

  const fault = path.join(tmp, "interrupt.cjs");
  fs.writeFileSync(fault, `const fs = require("node:fs");
for (const method of ["renameSync", "linkSync"]) {
  const publish = fs[method];
  fs[method] = (from, to) => {
    publish(from, to);
    if (to === process.env.AWB_FIXTURE_INTERRUPT_AFTER_WRITE) process.kill(process.pid, "SIGKILL");
  };
}\n`);
  const interruptAfter = (file) => ({ NODE_OPTIONS: `${options.env.NODE_OPTIONS} --require=${fault}`,
    AWB_FIXTURE_INTERRUPT_AFTER_WRITE: file });
  const activation = terminal(upgrade(personalNew), interruptAfter(legacy ? migrationMarker : workers));
  assert.equal(activation.status, 137, activation.output);
  assert.ok(fs.existsSync(pending));
  assert.equal(readJson(packagePath).version, version);
  assert.equal(readJson(state).release, oldRelease);
  assert.match(fs.readFileSync(managedAgent, "utf8"), /^autoCompactWindow: 260000$/m);
  assert.equal(readConfig(config).data.personal_skill, personal);
  assert.equal(fs.existsSync(migrationMarker), legacy);
  const beforeRollback = fs.readFileSync(workers);
  const rollback = terminal(recover, interruptAfter(workers));
  assert.equal(rollback.status, 137, rollback.output);
  assert.ok(fs.existsSync(pending));
  assert.notDeepEqual(fs.readFileSync(workers), beforeRollback);
  assert.equal(fs.existsSync(path.dirname(config)), !legacy);
  assert.equal(fs.existsSync(migrationMarker), false);
  const restoredFiles = [workers, state, codexLink];
  const restored = snapshot(restoredFiles);

  const packageOutput = fs.readFileSync(packagePath);
  fs.appendFileSync(packagePath, "\n");
  const conflict = terminal(recover);
  assert.equal(conflict.status, 1, conflict.output);
  assert.match(conflict.output, /foreign edit retained/);
  assert.equal(fs.existsSync(pending), true);
  assert.equal(fs.readFileSync(packagePath).length, packageOutput.length + 1);
  assert.deepEqual(snapshot(restoredFiles), restored);
  fs.writeFileSync(packagePath, packageOutput);
  const recovered = terminal(recover);
  assert.equal(recovered.status, 0, recovered.output);
  assert.match(recovered.output, /Restored the previous installation/);
  assert.equal(fs.existsSync(pending), false);
  assert.deepEqual(snapshot(restoredFiles), restored);
  assert.deepEqual(ownedContents(snapshot(watched)), ownedContents(original));
  assert.deepEqual(packageContents(npmRoot), originalPackage);
  assert.deepEqual(snapshot(retained), afterReview);

  const applied = terminal(upgrade(personalNew));
  assert.equal(applied.status, 0, applied.output);
  assert.match(applied.output, /Upgraded AWB/);
  assert.deepEqual(snapshot(retained), afterReview);
  assert.deepEqual(readConfig(config).data.policy.context, hostContext);
  if (legacy) assert.equal(fs.readFileSync(migrationMarker, "utf8"), "1\n");
  else assert.equal(fs.existsSync(migrationMarker), false);
  assert.deepEqual(packageContents(npmRoot), packageContents(path.join(bootstrap, "lib/node_modules/@onsager/awb")));
  assert.equal(readJson(state).personal.commit, personalNew);
  assert.deepEqual(readJson(state).antigravity_import, initialState.antigravity_import);
  assert.equal(fs.existsSync(path.join(stateRoot, "antigravity-workspaces")), false);
  assert.equal(fs.existsSync(path.join(stateRoot, "antigravity-managers.json")), false);
  assert.match(fs.readFileSync(managedAgent, "utf8"), /^autoCompactWindow: 260000$/m);
  for (const { path: file, hash } of Object.values(readJson(state).agents)) assert.equal(digest(path.join(home, file)), hash);
  assert.match(fs.readFileSync(path.join(home, ".agents/AGENTS.md"), "utf8"), /Updated personal instructions/);
  const appliedWorkers = readJson(workers);
  assert.equal(appliedWorkers.base.policy.context.codex_window, hostContext.codex_window);
  if (!legacy) {
    assert.equal(appliedWorkers.base.policy.context.codex_compact_tokens, 400000);
    assert.match(fs.readFileSync(codex, "utf8"), /^model_context_window = 500000$/m);
    assert.match(fs.readFileSync(codex, "utf8"), /^model_auto_compact_token_limit = 400000$/m);
  }
  assert.equal(appliedWorkers.base.defaults.timeout_s, 732);
  assert.ok(appliedWorkers.personalPolicyPaths.includes(path.join(skills, personal, "config.yml")));
  assert.match(fs.readFileSync(codex, "utf8"), /^model = "fixture-model"$/m);
  assert.equal(readJson(claude).env.FIXTURE_SETTING, "keep");
  for (const record of oldTrust) assert.ok(fs.readFileSync(codex, "utf8").includes(record.text));
  assert.equal(readJson(lock).skills["workbench-setup"].commit, publicNew);
  assert.equal(readJson(lock).skills[personal].commit, personalNew);
  assert.equal(readJson(lock).skills["foreign-skill"].source, "example/foreign");
  const registrations = readJson(codexHooks).hooks.PreToolUse;
  assert.deepEqual(registrations.slice(0, initialCodexHooks.PreToolUse.length), initialCodexHooks.PreToolUse);
  const matcher = "^exec_command$";
  const registered = registrations.find((group) => group.matcher === matcher).hooks[0].command;
  for (const bins of [[npmBin, managedBin], [managedBin, npmBin]]) {
    const execution = { ...options, env: ciEnv(...bins) };
    for (const name of launchers) {
      assert.equal(run(name, ["--version"], execution).trim(), version);
      const report = JSON.parse(run(name, ["status", "--json"], execution));
      assert.equal(report.installed_release, version);
      assert.equal(report.setup_state, "current");
      assert.equal(report.resolved_workers, "applied");
      assert.equal(report.personal.local_match, true);
      assert.equal(report.codex_hooks[matcher], "applied");
      assert.equal(Object.values(report.codex_trust).every((item) => item === "trusted"), true);
      const probe = (command) => run("/bin/sh", ["-c", registered], { ...execution, timeout: 30_000,
        input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "exec_command", tool_input: { command },
          cwd: home, session_id: "operator-upgrade-fixture", turn_id: "fixture-turn" }) });
      assert.equal(probe("pwd").trim(), "");
      for (const command of [`${name} upgrade --recover`, `printf fixture > ${shellQuote(codex)}`,
        `printf fixture > ${shellQuote(runtime)}`, `printf fixture > ${shellQuote(pending)}`]) {
        assert.equal(JSON.parse(probe(command)).hookSpecificOutput.permissionDecision, "deny", command);
      }
    }
  }
  const settingsAndTrust = snapshot([codex, codexHooks, claude]);
  const personalOnly = terminal(upgrade(personalNext));
  assert.equal(personalOnly.status, 0, personalOnly.output);
  assert.doesNotMatch(personalOnly.output, /Approve Codex registration/);
  assert.deepEqual(snapshot([codex, codexHooks, claude]), settingsAndTrust);
  assert.equal(readJson(state).personal.commit, personalNext);
  assert.equal(readJson(workers).base.defaults.timeout_s, 733);
  const beforeNoop = snapshot(watched);
  const noOp = terminal(upgrade(personalNext));
  assert.equal(noOp.status, 0, noOp.output);
  assert.match(noOp.output, /no-op: pinned upgrade already applied/);
  assert.deepEqual(snapshot(watched), beforeNoop);
  assert.equal(fs.existsSync(pending), false);
  console.log(`Verified ${legacy ? "legacy migration" : "same-version upgrade"}, Codex hook decisions, interrupted activation and interrupted recovery`);
}
