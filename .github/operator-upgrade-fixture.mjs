import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

export function operatorUpgradeFixture(tmp, env, publicSkills, run, nativeArchive, baselineSkills, baselineArchive) {
  const home = path.join(tmp, "home");
  const prefix = path.join(home, ".npm-global");
  const npmBin = path.join(prefix, "bin");
  const managedBin = path.join(home, ".local/bin");
  const modulePath = "lib/node_modules/@onsager/awb";
  const npmRoot = path.join(prefix, modulePath);
  const nativeModulePath = "lib/node_modules/@onsager/awb-linux-x64";
  const nativeRoot = path.join(prefix, nativeModulePath);
  const skills = path.join(home, ".agents/skills");
  const lock = path.join(home, ".agents/.skill-lock.json");
  const runtime = path.join(skills, "workbench-setup/scripts/workbench.mjs");
  const codex = path.join(home, ".codex/config.toml");
  const codexHooks = path.join(home, ".codex/hooks.json");
  const instructions = path.join(home, ".agents/AGENTS.md");
  const claude = path.join(home, ".claude/settings.json");
  const stateRoot = path.join(home, ".local/state/agent-workbench");
  const state = path.join(stateRoot, "state.json");
  const nativeState = path.join(stateRoot, "rust-install.json");
  const archivedState = path.join(stateRoot, "state.pre-native.json");
  const workers = path.join(stateRoot, "workers.json");
  const pending = path.join(stateRoot, "upgrade/native-pending.json");
  const last = path.join(stateRoot, "upgrade/native-last.json");
  const marker = path.join(stateRoot, "config-v3-migrated");
  const unmanagedState = path.join(stateRoot, "unrelated.json");
  const inFlightClaim = path.join(stateRoot, "one-shot-claims/fixture-in-flight");
  const consumed = path.join(stateRoot, "exception-claims/v1/fixture-spent/1");
  const config = path.join(home, ".awb/config.yml");
  const keyFile = path.join(home, ".awb/decide.key");
  const legacy = path.join(home, ".config/agent-workbench");
  const override = path.join(legacy, "workers.yml");
  const operator = path.join(legacy, "operator.json");
  const exceptions = path.join(legacy, "exceptions.yml");
  const keyTarget = path.join(legacy, "decision-key");
  const foreign = path.join(skills, "foreign-skill/SKILL.md");
  const unmanagedAgent = path.join(home, ".claude/agents/manual.md");
  const gemini = path.join(home, ".gemini/AGENTS.md");
  const aliases = ["awb", "agent-workbench"];
  const source = "onsager-ai/agent-workbench";
  const personalSource = pathToFileURL(path.join(tmp, "unavailable personal checkout")).href;
  const personal = "example-workbench";
  const personalOld = "b".repeat(40);
  const personalNew = "c".repeat(40);
  const current = path.resolve(".");
  const prior = path.resolve(baselineSkills);
  const npmArchive = path.resolve(nativeArchive);
  const previousArchive = path.resolve(baselineArchive);
  const revision = (directory) => run("git", ["-C", directory, "rev-parse", "HEAD"], { env }).trim();
  const publicOld = revision(prior);
  const publicNew = revision(current);
  assert.equal(publicOld, "4bd27872d558920a1c79d35927c89e52b8a2a091");
  assert.equal(digest(previousArchive), "2895e78f6b0dbf2fe2be6c410901569c990e335cd36538975a3885bdfa9614ea");
  assert.equal(publicNew, env.AWB_EXPECTED_HEAD, "checkout must match the native artifact build revision");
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
  const personalRoot = path.join(skills, personal);
  fs.mkdirSync(personalRoot);
  fs.writeFileSync(path.join(personalRoot, "SKILL.md"), `---\nname: ${personal}\ndescription: Personal fixture\n---\n`);
  fs.writeFileSync(path.join(personalRoot, "AGENTS.md"), "Prior personal instructions.\n");
  fs.writeFileSync(path.join(personalRoot, "config.yml"),
    "version: 3\ndefaults:\n  timeout_s: 731\npolicy:\n  context:\n    worker_window: 250000\n");
  const installArchive = (file, destination) =>
    run("npm", ["install", "-g", "--prefix", destination, "--ignore-scripts", "--no-audit", "--no-fund", file], options);
  installArchive(previousArchive, prefix);
  assert.equal(readJson(path.join(npmRoot, "package.json")).version, "0.3.5");
  assert.doesNotMatch(fs.readFileSync(path.join(npmRoot, "bin/awb.mjs"), "utf8"), /operator-upgrade/);
  fs.cpSync(path.join(prior, "skills"), skills, { recursive: true });
  const priorEntry = (repository, name, skillFolderHash) =>
    ({ source: repository, sourceType: "github", ref: "main", skillPath: `skills/${name}/SKILL.md`, skillFolderHash });
  const foreignEntry = priorEntry("example/foreign", "foreign-skill", "e".repeat(40));
  const githubPersonal = { ...priorEntry("example/personal", personal, "a".repeat(40)), ref: personalOld, commit: personalOld };
  const personalEntry = { ...githubPersonal, source: personalSource, sourceType: "git", sourceUrl: personalSource };
  fs.writeFileSync(lock, JSON.stringify({ version: 3, skills: Object.fromEntries([
    ...publicSkills.map((name) => [name, priorEntry(source, name,
      run("git", ["-C", prior, "rev-parse", `HEAD:skills/${name}`], { env }).trim())]),
    [personal, personalEntry],
    ["foreign-skill", foreignEntry],
  ]) }));

  fs.mkdirSync(path.dirname(foreign));
  fs.writeFileSync(foreign, "Unowned skill fixture.\n");
  const userConfig = (apiKeyFile) => JSON.stringify({
    version: 3, personal_skill: personal, policy: {
      context: { codex_window: 500000 },
      rules: [{ id: "fixture-schedule", action: "schedule.write", when: { senderRole: "worker" },
        decide: "deny", reason: "Fixture schedule restriction" }],
    },
    decide: { endpoint: "https://example.invalid/v1", model: "fixture", api_key_file: apiKeyFile },
  });
  fs.writeFileSync(config, userConfig("decide.key"));
  fs.writeFileSync(keyTarget, "fixture-decision-key\n", { mode: 0o600 });
  fs.symlinkSync(path.relative(path.dirname(keyFile), keyTarget), keyFile);
  fs.writeFileSync(unmanagedAgent, "Unowned Claude agent.\n");
  fs.writeFileSync(gemini, "Existing Antigravity instructions");
  const foreignRegistration = { hooks: [{ type: "command", command: "/bin/true" }] };
  const foreignTrust = '[hooks.state."other-hooks.json:stop:0:0"]\ntrusted_hash = "sha256:foreign"\n';
  fs.writeFileSync(codex, `model = "fixture-model"\n\n${foreignTrust}`, { mode: 0o640 });
  fs.writeFileSync(codexHooks, JSON.stringify({ hooks: { SessionStart: [foreignRegistration] } }));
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
  // Both versions check exceptions against installed rules. The user schedule rule is dry-run only.
  fs.writeFileSync(exceptions, JSON.stringify({ version: 1, exceptions: [
    { id: "fixture-spent", rule: "chief-inbox", host: os.hostname(), uses: 1,
      approval: "t3-thread://v2/fixture/review", expires_at: "2099-01-01T00:00:00Z" },
  ] }), { mode: 0o600 });
  fs.mkdirSync(consumed, { recursive: true, mode: 0o700 });
  const spent = fs.statSync(consumed, { bigint: true }).ino;
  const assertSpent = (report) => {
    const approval = report.policy_exceptions.find(({ id }) => id === "fixture-spent");
    assert.equal(approval.status, "exhausted", approval.reason);
    assert.equal(approval.rule, "chief-inbox");
    assert.equal(approval.remaining_uses, 0);
    assert.equal(fs.statSync(consumed, { bigint: true }).ino, spent);
  };
  let claimInode;
  assert.equal(fs.existsSync(marker), false);
  const retained = [override, operator, exceptions, keyTarget, keyFile, foreign, unmanagedState, unmanagedAgent, gemini,
    path.join(home, ".codex/AGENTS.md"), path.join(home, ".claude/CLAUDE.md"),
    ...["SKILL.md", "AGENTS.md", "config.yml"].map((file) => path.join(personalRoot, file))];
  const watched = [state, workers, codex, instructions, config, marker, lock, claude, codexHooks, archivedState, nativeState,
    ...Object.values(initialState.agents).map(({ path: file }) => path.join(home, file)),
    ...aliases.flatMap((name) => [path.join(npmBin, name), path.join(managedBin, name)])];
  const legacyPackage = tree(npmRoot);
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
        assertSpent(report);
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
  const bootstrap = path.join(tmp, "bootstrap");
  installArchive(npmArchive, bootstrap);
  const bootstrapRoot = path.join(bootstrap, nativeModulePath);
  const entry = path.join(bootstrapRoot, "bin/awb");
  const nativeBinary = path.join(nativeRoot, "bin/awb");
  const manifest = readJson(path.join(bootstrapRoot, "package.json"));
  assert.equal(manifest.name, "@onsager/awb-linux-x64");
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.awbRelease, { source, publicCommit: publicNew });
  const upgrade = ["upgrade", "--npm-prefix", prefix, "--package", npmArchive, "--sha256", digest(npmArchive),
    "--public", publicNew, "--previous-public", publicOld, "--personal", personalOld, "--previous-personal", personalOld,
    "--previous-package", previousArchive];
  const recover = ["upgrade", "--recover"];
  const withOption = (flag, value) => upgrade.map((arg, index) => upgrade[index - 1] === flag ? value : arg);
  const terminal = (args, extraEnv = {}) => {
    const result = spawnSync("python3", [tty, entry, ...args],
      { ...options, env: { ...options.env, ...extraEnv }, encoding: "utf8", maxBuffer: 3 * 1024 * 1024 });
    if (result.error) throw result.error;
    return { ...result, output: `${result.stdout}\n${result.stderr}` };
  };
  const failed = (result, reason) => {
    if (result.error) throw result.error;
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, reason, result.output);
  };
  const rejectPlan = (args, reason, extraEnv) => {
    const result = terminal(args, extraEnv);
    failed(result, reason);
    assert.doesNotMatch(result.output, /Type (apply|rollback) /);
    assert.ok(!fs.existsSync(pending) && !fs.existsSync(last));
  };
  const nonInteractive = spawnSync(entry, recover, { ...options, encoding: "utf8" });
  failed({ ...nonInteractive, output: nonInteractive.stderr }, /interactive operator terminal/);
  rejectPlan(recover, /interactive operator terminal/, { CODEX_THREAD_ID: "fixture-agent" });

  // The legacy hook protects the symlink and its target. Native migration requires a regular credential.
  priorBehavior();
  const withSymlink = snapshot([...watched, ...retained]);
  rejectPlan(upgrade, /\.awb\/decide\.key: is not an owned regular path without symlinks/);
  assert.deepEqual(snapshot([...watched, ...retained]), withSymlink);
  fs.writeFileSync(config, userConfig(path.relative(path.dirname(config), keyTarget)));
  const originalRules = readConfig(config).data.policy.rules;
  const originalBehavior = priorBehavior();
  const audit = path.join(stateRoot, "denials");
  const captureAudit = () => fs.readdirSync(audit).map((name) => {
    const file = path.join(audit, name);
    return [file, fs.readFileSync(file)];
  });
  const priorAudit = captureAudit();
  assert.ok(priorAudit.length > 0);
  const assertAuditRetained = (log) => {
    for (const [file, bytes] of log) {
      assert.deepEqual(fs.readFileSync(file).subarray(0, bytes.length), bytes, file);
    }
  };
  const original = snapshot(watched);
  rejectPlan(upgrade.slice(0, -2), /supply --previous-package/);
  rejectPlan(withOption("--sha256", "f".repeat(64)), /SHA-256/);
  rejectPlan(withOption("--public", publicOld), /matching embedded source metadata/);
  rejectPlan(withOption("--personal", personalNew), /personal skill changes require authenticated content staging/);
  rejectPlan(withOption("--previous-personal", personalNew), /conflicts with the installed skill pin/);
  assert.deepEqual(snapshot(watched), original);

  // npm adds execute bits to the declared launcher only. A mode change on a sibling is drift.
  const sibling = path.join(npmRoot, "bin/prune.mjs");
  assert.equal(fs.statSync(path.join(npmRoot, "bin/awb.mjs")).mode & 0o777, 0o755);
  assert.equal(fs.statSync(sibling).mode & 0o777, 0o644);
  fs.chmodSync(sibling, 0o755);
  rejectPlan(upgrade, /previous archive does not exactly match/);
  fs.chmodSync(sibling, 0o644);

  const fixtureLock = fs.readFileSync(lock);
  const githubLock = JSON.parse(fixtureLock);
  githubLock.skills[personal] = githubPersonal;
  fs.writeFileSync(lock, JSON.stringify(githubLock));
  failed(terminal(upgrade, { AWB_FIXTURE_DECLINE: "1" }), /operator upgrade declined/);
  fs.writeFileSync(lock, fixtureLock);

  const v04Archive = path.join(tmp, "awb-0.4.0.tgz");
  run("curl", ["--fail", "--silent", "--show-error", "--location", "--max-filesize", "5000000",
    "--output", v04Archive, "https://registry.npmjs.org/@onsager/awb/-/awb-0.4.0.tgz"], { env });
  assert.equal(createHash("sha512").update(fs.readFileSync(v04Archive)).digest("base64"),
    "FgOw8rWafP99XojMmKhCXo4CpyjFOCnEUYpgsi7AUm7ZOkgOldpzfXioM1pXfkCsUeouhmuTPt6cQqjaLjm4Qw==");
  const v04Prefix = path.join(home, "npm-v04");
  installArchive(v04Archive, v04Prefix);
  const v04Package = path.join(v04Prefix, modulePath);
  assert.equal(readJson(path.join(v04Package, "package.json")).version, "0.4.0");
  const v04Args = withOption("--npm-prefix", v04Prefix);
  const v04Env = { PATH: ciEnv(path.join(v04Prefix, "bin"), managedBin).PATH, AWB_FIXTURE_DECLINE: "1" };
  failed(terminal(v04Args, v04Env), /previous archive does not exactly match/);
  v04Args[v04Args.indexOf("--previous-package") + 1] = v04Archive;
  failed(terminal(v04Args, v04Env), /operator upgrade declined/);
  fs.rmSync(v04Prefix, { recursive: true });

  const beforeDecline = snapshot(watched);
  const declined = terminal(upgrade, { AWB_FIXTURE_DECLINE: "1" });
  failed(declined, /operator upgrade declined/);
  const reviewedTrust = declined.output.split(/\r?\n/).filter((line) => line.startsWith("Approve Codex registration "));
  assert.equal(reviewedTrust.length, initialState.codex_trust.length);
  assert.equal(new Set(reviewedTrust).size, reviewedTrust.length);
  assert.deepEqual(snapshot(watched), beforeDecline);
  assert.ok(!fs.existsSync(pending) && !fs.existsSync(last));

  for (const file of [codex, override, config, lock, path.join(personalRoot, "SKILL.md")]) {
    const before = fs.readFileSync(file);
    failed(terminal(upgrade, { AWB_FIXTURE_EDIT_AT_REVIEW: file }), /upgrade review invalidated by a change/);
    assert.deepEqual(fs.readFileSync(file), Buffer.concat([before, Buffer.from("\n# Changed during review\n")]));
    assert.ok(!fs.existsSync(pending) && !fs.existsSync(last));
    fs.writeFileSync(file, before);
  }
  const unchanged = snapshot(retained);
  assert.deepEqual(contents(snapshot(watched)), contents(original));

  const assertRestored = () => {
    assert.equal(fs.existsSync(pending), false);
    assert.deepEqual(priorBehavior(), originalBehavior);
    assert.deepEqual(contents(snapshot(watched)), contents(original));
    assert.deepEqual(tree(npmRoot), legacyPackage);
    assert.deepEqual(tree(skills), originalSkills);
    assert.deepEqual(snapshot(retained), unchanged);
    assert.equal(fs.existsSync(nativeRoot), false);
    assertAuditRetained(priorAudit);
    if (claimInode !== undefined) assert.equal(fs.statSync(inFlightClaim, { bigint: true }).ino, claimInode);
  };
  const interruptAfter = (args, file) => {
    const result = terminal(args, { AWB_FIXTURE_INTERRUPT_AFTER_WRITE: file });
    assert.equal(result.status, 137, result.output);
  };
  const deny = (registered, execution, command, reason) => {
    const response = JSON.parse(probeHook(registered, execution, command)).hookSpecificOutput;
    assert.equal(response.permissionDecision, "deny", command);
    if (reason) assert.match(response.permissionDecisionReason, reason, command);
  };
  const assertPending = () => {
    const record = readJson(pending);
    assert.equal(record.binding.artifact, digest(npmArchive));
    assert.equal(record.binding.previous_artifact, digest(previousArchive));
    assert.equal(record.binding.public, publicNew);
    assert.equal(record.binding.previous_public, publicOld);
    assert.equal(fs.existsSync(last), false);
    const work = path.join(path.dirname(pending), record.work);
    assert.ok(fs.readdirSync(work).some((file) => file.startsWith("prior-")));
    const blocked = spawnSync(entry, ["install"], { ...options, encoding: "utf8" });
    failed({ ...blocked, output: blocked.stderr }, /operator upgrade recovery is pending/);

    // Probe the native binary even before registration changes, and use the
    // registered entry point once Codex has switched to it.
    const registered = registeredHook();
    const native = registered.includes(nativeBinary) ? registered : `${shellQuote(entry)} hook codex`;
    deny(native, options, "git status --short", /recover the interrupted installation/);
    deny(registered, options, `printf fixture > ${shellQuote(config)}`);
    return work;
  };
  const recoverAndVerify = () => {
    const result = terminal(recover);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Restored the previous installation/);
    assertRestored();
  };

  // The journal is visible before the first entry changes.
  const beforeJournal = snapshot(watched);
  interruptAfter(upgrade, pending);
  assertPending();
  assert.deepEqual(snapshot(watched), beforeJournal);
  assert.equal(fs.existsSync(nativeRoot), false);
  recoverAndVerify();

  // A real harness registration has switched while the legacy state and package remain.
  interruptAfter(upgrade, codexHooks);
  assert.match(registeredHook(), /awb-linux-x64/);
  assert.equal(readJson(state).release, "0.3.5");
  assert.deepEqual(tree(npmRoot), legacyPackage);
  assertPending();
  recoverAndVerify();

  // The complete activation is visible before the pending record can become history.
  interruptAfter(upgrade, state);
  const work = assertPending();
  assert.equal(fs.existsSync(state), false);
  assert.equal(readJson(nativeState).release, version);
  assert.equal(fs.readFileSync(marker, "utf8"), "1\n");
  assert.equal(digest(nativeBinary), digest(entry));
  assert.notDeepEqual(contents(snapshot([workers])), [contents(original)[1]]);

  // A claim recorded after activation started must survive recovery as spent.
  fs.mkdirSync(inFlightClaim, { recursive: true, mode: 0o700 });
  claimInode = fs.statSync(inFlightClaim, { bigint: true }).ino;
  const interruptedAudit = captureAudit();
  interruptAfter(recover, workers);
  assert.ok(fs.existsSync(pending));
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(contents(snapshot([workers])), [contents(original)[1]]);
  const restored = snapshot([workers, state, config]);
  const nativeManifest = path.join(nativeRoot, "package.json");
  const packageAfter = fs.readFileSync(nativeManifest);
  fs.appendFileSync(nativeManifest, "\n");
  failed(terminal(upgrade), /foreign edit retained/);
  assert.ok(fs.existsSync(pending) && fs.existsSync(work));
  assert.deepEqual(fs.readFileSync(nativeManifest), Buffer.concat([packageAfter, Buffer.from("\n")]));
  assert.deepEqual(snapshot([workers, state, config]), restored);
  fs.writeFileSync(nativeManifest, packageAfter);

  const restarted = terminal(upgrade, { AWB_FIXTURE_DECLINE: "1" });
  failed(restarted, /operator upgrade declined/);
  assert.match(restarted.output, /Restored the previous installation/);
  assertRestored();
  assertAuditRetained(interruptedAudit);

  const applied = terminal(upgrade);
  assert.equal(applied.status, 0, applied.output);
  assert.match(applied.output, /Upgraded AWB/);
  assert.deepEqual(snapshot(retained), unchanged);
  assert.deepEqual(tree(nativeRoot), tree(bootstrapRoot));
  if (fs.existsSync(npmRoot)) assert.equal(tree(npmRoot).some(([, identity]) => identity.length), false);
  assert.equal(digest(nativeBinary), digest(entry));
  assert.equal(fs.existsSync(state), false);
  const nativeOwnership = readJson(nativeState);
  assert.equal(nativeOwnership.executable, nativeBinary);
  assert.equal(nativeOwnership.executable_hash, digest(entry));
  assert.deepEqual(readJson(archivedState), initialState);
  const migratedPolicy = readConfig(config).data.policy;
  assert.deepEqual(migratedPolicy.context, { codex_window: 500000, codex_compact_tokens: 400000 });
  assert.deepEqual(migratedPolicy.rules, originalRules);
  const { selected, ...originalImport } = initialState.antigravity_import;
  assert.equal(nativeOwnership.instructions.gemini_selected, selected);
  assert.deepEqual(nativeOwnership.instructions.gemini, originalImport);
  assert.match(fs.readFileSync(agent, "utf8"), /^autoCompactWindow: 250000$/m);
  assert.match(fs.readFileSync(instructions, "utf8"), /Prior personal instructions/);
  const appliedWorkers = readJson(workers);
  assert.equal(appliedWorkers.base.defaults.timeout_s, 731);
  assert.equal(appliedWorkers.base.policy.context.codex_window, 500000);
  assert.equal(appliedWorkers.base.policy.context.codex_compact_tokens, 400000);
  assert.ok(appliedWorkers.personalPolicyPaths.includes(path.join(skills, personal, "config.yml")));
  const codexText = fs.readFileSync(codex, "utf8");
  assert.ok(codexText.includes(foreignTrust));
  assert.deepEqual(readJson(codexHooks).hooks.SessionStart, [foreignRegistration]);
  assert.deepEqual(reviewedTrust, nativeOwnership.trust.map(({ key, hash, text }) => {
    assert.ok(codexText.includes(text));
    return `Approve Codex registration ${JSON.stringify(key)} ${hash}`;
  }));
  for (const { text } of initialState.codex_trust) assert.ok(!codexText.includes(text));
  assert.match(codexText, /^model = "fixture-model"$/m);
  assert.match(codexText, /^model_context_window = 500000$/m);
  assert.match(codexText, /^model_auto_compact_token_limit = 400000$/m);
  const nextLock = readJson(lock);
  for (const name of publicSkills) assert.equal(nextLock.skills[name].commit, publicNew);
  assert.deepEqual(nextLock.skills[personal], personalEntry);
  assert.deepEqual(nextLock.skills["foreign-skill"], foreignEntry);
  assert.equal(readJson(claude).env.FIXTURE_SETTING, "keep");

  const registered = registeredHook();
  for (const bins of pathOrders) {
    const execution = { ...options, env: ciEnv(...bins) };
    for (const name of aliases) {
      assert.equal(run(name, ["--version"], execution).trim(), version);
      const report = JSON.parse(run(name, ["status", "--json"], execution));
      assert.equal(report.installed_release, version);
      assert.equal(report.setup_state, "applied");
      assert.equal(report.installer, "rust");
      assert.equal(report.runtime.path, nativeBinary);
      assert.equal(report.runtime.package_version, version);
      assert.equal(report.runtime.version, version);
      assertSpent(report);
      assert.deepEqual(report.runtime.launchers[name].path_candidates.map(({ path: file, shadowed }) => [file, shadowed]),
        [[path.join(npmBin, name), false]]);
      assert.deepEqual(report.registered_harnesses, ["claude", "codex"]);
      assert.deepEqual(Object.values(report.codex_trust), nativeOwnership.trust.map(() => "trusted"));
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
  const appliedFiles = snapshot([...watched, ...retained, last]);
  const noOp = terminal(upgrade);
  assert.equal(noOp.status, 0, noOp.output);
  assert.match(noOp.output, /no-op: pinned upgrade already applied/);
  assert.doesNotMatch(noOp.output, /Approve Codex registration|Type apply /);
  assert.deepEqual(snapshot([...watched, ...retained, last]), appliedFiles);
  assert.equal(fs.existsSync(pending), false);

  const reverse = ["upgrade", "--rollback"];
  const declineRollback = terminal(reverse, { AWB_FIXTURE_DECLINE: "1" });
  failed(declineRollback, /operator upgrade declined/);
  assert.deepEqual(snapshot([...watched, ...retained, last]), appliedFiles);
  const reversed = terminal(reverse);
  assert.equal(reversed.status, 0, reversed.output);
  assert.match(reversed.output, /Rolled back the last completed native AWB upgrade/);
  assertRestored();
  // A one-shot installation may have only the managed pair on PATH. An empty
  // staging prefix must not become its new, unreachable command directory.
  const empty = path.join(home, "unused npm prefix");
  fs.mkdirSync(empty);
  const managedEnv = ciEnv(managedBin);
  const localUpgrade = withOption("--npm-prefix", empty).slice(0, -2);
  const local = terminal(localUpgrade, managedEnv);
  assert.equal(local.status, 0, local.output);
  assert.deepEqual(fs.readdirSync(empty), []);
  for (const name of aliases) {
    const localOptions = { ...options, env: managedEnv };
    assert.equal(run(name, ["--version"], localOptions).trim(), version);
    const report = JSON.parse(run(name, ["status", "--json"], localOptions));
    assert.equal(report.runtime.path, path.join(managedBin, "awb"));
    assert.equal(report.setup_state, "applied", report.setup_error);
  }
  const undoLocal = terminal(reverse, managedEnv);
  assert.equal(undoLocal.status, 0, undoLocal.output);
  assertRestored();
  console.log("Verified the published 0.4.0 archive and the Rust cutover from 0.3.5 with a retained local skill, interrupted recovery, and reviewed rollback.");
}
