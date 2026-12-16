import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

export function operatorUpgradeFixture(tmp, env, publicSkills, run, archive, oldSkills, oldNpm) {
  const home = path.join(tmp, "home");
  const prefix = path.join(home, ".npm-global");
  const npmBin = path.join(prefix, "bin");
  const managedBin = path.join(home, ".local/bin");
  const packagePath = `${prefix}/lib/node_modules/@onsager/awb/package.json`;
  const scripts = ".agents/skills/workbench-setup/scripts";
  const runtime = path.join(home, scripts, "workbench.mjs");
  const skills = path.join(home, ".agents/skills");
  const lock = path.join(home, ".agents/.skill-lock.json");
  const codex = path.join(home, ".codex/config.toml");
  const codexLink = path.join(home, ".codex/AGENTS.md");
  const codexHooks = path.join(home, ".codex/hooks.json");
  const claude = path.join(home, ".claude/settings.json");
  const stateRoot = path.join(home, ".local/state/agent-workbench");
  const state = path.join(stateRoot, "state.json");
  const workers = path.join(stateRoot, "workers.json");
  const pending = path.join(stateRoot, "upgrade/pending.json");
  const overridePath = path.join(home, ".config/agent-workbench/workers.yml");
  const launchers = ["awb", "agent-workbench"];
  const watched = [state, workers, codex, codexHooks, claude, codexLink, lock, packagePath, runtime,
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
  const ciEnv = (...bins) => ({
    HOME: home, USERPROFILE: home, PATH: [...bins, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    NODE_OPTIONS: "--no-experimental-fetch", npm_config_offline: "true", npm_config_cache: env.npm_config_cache,
  });
  const options = { cwd: home, env: ciEnv(npmBin, managedBin) };
  for (const directory of [".codex", ".claude", ".agents/skills", ".config/agent-workbench"]) {
    fs.mkdirSync(path.join(home, directory), { recursive: true });
  }
  const fixtures = {};
  for (const [commit, instructions] of [[personalOld, "Prior"], [personalNew, "Updated"], [personalNext, "Next"]]) {
    const root = path.join(tmp, `personal-${instructions}`);
    const dir = path.join(root, "skills", personal);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${personal}\ndescription: Personal fixture\n---\n`);
    fs.writeFileSync(path.join(dir, "AGENTS.md"), `${instructions} personal instructions.\n`);
    fixtures[commit] = root;
  }
  const [packed] = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", tmp],
    { ...options, cwd: path.resolve(oldNpm) }));
  const previousArchive = path.join(tmp, packed.filename);
  run("npm", ["install", "-g", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", previousArchive], options);
  fs.cpSync(path.resolve(oldSkills, "skills"), skills, { recursive: true });
  fs.cpSync(path.join(fixtures[personalOld], "skills", personal), path.join(skills, personal), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ version: 3, skills: Object.fromEntries([
    ...publicSkills.map((name) => [name, pin(source, name, publicOld)]),
    [personal, pin(personalSource, personal, personalOld)],
    ["foreign-skill", pin("example/foreign", "foreign-skill", "e".repeat(40))],
  ]) }));
  const foreign = path.join(skills, "foreign-skill");
  fs.mkdirSync(foreign);
  const foreignFile = path.join(foreign, "SKILL.md");
  fs.writeFileSync(foreignFile, "Unowned skill fixture.\n");
  const override = "version: 2\npolicy:\n  context:\n    codex_window: 245000\n";
  fs.writeFileSync(overridePath, override);
  fs.writeFileSync(path.join(path.dirname(overridePath), "operator.json"), JSON.stringify({ personalSkill: personal }));
  fs.writeFileSync(codex, 'model = "fixture-model"\n', { mode: 0o640 });
  fs.writeFileSync(claude, '{"env":{"FIXTURE_SETTING":"keep"}}\n');
  run(process.execPath, [runtime, "install"], options);
  run("python3", [tty, process.execPath, runtime, "trust"], options);
  const initialState = readJson(state);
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
  const unchanged = snapshot([overridePath, foreignFile, codexLink]);

  // Supply Native Skills results from the same pinned historical checkouts used by
  // runtime-upgrade, plus synthetic personal releases. No private access in CI.
  const updater = path.join(tmp, "skills-fixture.mjs");
  fs.writeFileSync(updater, `import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
assert.equal(args[0], "add");
const [, source, commit] = /^https:\\/\\/github\\.com\\/([^#]+)#([a-f0-9]{40})$/.exec(args[1]);
const roots = ${JSON.stringify({ ...fixtures, [publicNew]: current, [publicOld]: path.resolve(oldSkills) })};
assert.equal(source, [${JSON.stringify(publicNew)}, ${JSON.stringify(publicOld)}].includes(commit) ? ${JSON.stringify(source)} : ${JSON.stringify(personalSource)});
const dir = path.join(process.env.HOME, ".agents");
const lock = path.join(dir, ".skill-lock.json");
const native = fs.existsSync(lock) ? JSON.parse(fs.readFileSync(lock, "utf8")) : { version: 3, skills: {} };
for (const name of args.slice(args.indexOf("--skill") + 1, -1)) {
  fs.cpSync(path.join(roots[commit], "skills", name), path.join(dir, "skills", name), { recursive: true });
  native.skills[name] = { source, sourceType: "github", ref: commit, commit, skillPath: \`skills/\${name}/SKILL.md\` };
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
  const upgrade = (personalPin) => ["upgrade", "--npm-prefix", prefix, "--package", npmArchive,
    "--sha256", digest(npmArchive), "--public", publicNew, "--personal", personalPin, "--previous-package", previousArchive];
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

  const declined = terminal(upgrade(personalNew), { AWB_FIXTURE_DECLINE: "1" });
  assert.equal(declined.status, 1, declined.output);
  assert.ok(declined.output.includes(`Approve Codex registration ${trusted.key} ${trusted.hash}`), declined.output);
  assert.deepEqual(snapshot(watched), original);
  assert.equal(fs.existsSync(pending), false);
  const invalidated = terminal(upgrade(personalNew), { AWB_FIXTURE_EDIT_AT_REVIEW: codex });
  assert.equal(invalidated.status, 1, invalidated.output);
  assert.match(invalidated.output, /review invalidated by a change/);
  assert.match(fs.readFileSync(codex, "utf8"), /Changed during review/);
  assert.equal(readJson(state).release, "0.3.1");
  assert.equal(fs.existsSync(pending), false);
  fs.writeFileSync(codex, pendingCodex);

  const fault = path.join(tmp, "interrupt.cjs");
  fs.writeFileSync(fault, `const fs = require("node:fs");
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (to === process.env.AWB_FIXTURE_INTERRUPT_AFTER_RENAME) process.kill(process.pid, "SIGKILL");
};\n`);
  const once = { NODE_OPTIONS: `${options.env.NODE_OPTIONS} --require=${fault}`,
    AWB_FIXTURE_INTERRUPT_AFTER_RENAME: path.join(managedBin, "awb") };
  const activation = terminal(upgrade(personalNew), once);
  assert.equal(activation.status, 137, activation.output);
  assert.ok(fs.existsSync(pending));
  assert.equal(readJson(packagePath).version, version);
  assert.equal(readJson(state).release, "0.3.1");
  const beforeRollback = fs.readFileSync(path.join(managedBin, "awb"));
  const rollback = terminal(recover, once);
  assert.equal(rollback.status, 137, rollback.output);
  assert.ok(fs.existsSync(pending));
  const restoredAlias = path.join(managedBin, "awb");
  assert.notDeepEqual(fs.readFileSync(restoredAlias), beforeRollback);
  const restored = snapshot([restoredAlias, state, codexLink]);

  const packageOutput = fs.readFileSync(packagePath);
  fs.appendFileSync(packagePath, "\n");
  const conflict = terminal(recover);
  assert.equal(conflict.status, 1, conflict.output);
  assert.match(conflict.output, /foreign edit retained/);
  assert.equal(fs.existsSync(pending), true);
  assert.equal(fs.readFileSync(packagePath).length, packageOutput.length + 1);
  assert.deepEqual(snapshot([restoredAlias, state, codexLink]), restored);
  fs.writeFileSync(packagePath, packageOutput);
  const recovered = terminal(recover);
  assert.equal(recovered.status, 0, recovered.output);
  assert.match(recovered.output, /Restored the previous installation/);
  assert.equal(fs.existsSync(pending), false);
  assert.deepEqual(snapshot([restoredAlias, state, codexLink]), restored);
  assert.deepEqual(ownedContents(snapshot(watched)), ownedContents(original));
  assert.equal(fs.existsSync(path.join(home, ".awb/config.yml")), false);

  const applied = terminal(upgrade(personalNew));
  assert.equal(applied.status, 0, applied.output);
  assert.match(applied.output, /Upgraded AWB/);
  assert.deepEqual(snapshot([overridePath, foreignFile, codexLink]), unchanged);
  assert.equal(readJson(state).personal.commit, personalNew);
  assert.match(fs.readFileSync(path.join(home, ".agents/AGENTS.md"), "utf8"), /Updated personal instructions/);
  assert.equal(readJson(workers).base.policy.context.codex_window, 245000);
  assert.match(fs.readFileSync(codex, "utf8"), /^model = "fixture-model"$/m);
  assert.equal(readJson(claude).env.FIXTURE_SETTING, "keep");
  for (const record of oldTrust) assert.ok(fs.readFileSync(codex, "utf8").includes(record.text));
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
  const beforeNoop = snapshot(watched);
  const noOp = terminal(upgrade(personalNext));
  assert.equal(noOp.status, 0, noOp.output);
  assert.match(noOp.output, /no-op: pinned upgrade already applied/);
  assert.deepEqual(snapshot(watched), beforeNoop);
  assert.equal(fs.existsSync(pending), false);
  console.log("Verified pinned operator upgrade, Codex hook decisions, interrupted activation and interrupted recovery");
}
