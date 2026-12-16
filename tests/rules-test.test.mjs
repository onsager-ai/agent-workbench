import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { warnRepositoryDiscoveryTimeout } from "../skills/workbench-setup/scripts/shared-config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "bin", "awb.mjs");
const orchestra = path.join(root, "skills", "orchestrate-harnesses");
const inboxFacts = '{"intakeEnabled":true,"messageKind":"status"}';

function repository(t, config) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "awb-rules-test-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const initialized = spawnSync("git", ["-C", directory, "init", "--quiet"], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  if (config !== undefined) fs.writeFileSync(path.join(directory, ".awb.yml"), config);
  const home = path.join(directory, "home");
  fs.cpSync(path.join(root, "skills", "workbench-setup"), path.join(home, ".agents", "skills", "workbench-setup"), { recursive: true });
  return { directory, home };
}

function run({ directory, home }, action = "worker.dispatch") {
  return spawnSync(process.execPath, [cli, "--home", home, "rules", "test", "--action", action, "--fixture", "demo", "--repo", directory], { encoding: "utf8" });
}

function installedRepository(t, config) {
  const repo = repository(t, config);
  const installed = path.join(repo.home, ".agents", "skills", "orchestrate-harnesses");
  fs.cpSync(orchestra, installed, { recursive: true });
  const override = path.join(repo.home, ".config", "agent-workbench", "workers.yml");
  fs.mkdirSync(path.dirname(override), { recursive: true });
  return { ...repo, distributed: path.join(installed, "workers.yml"), override };
}

function awb(home, ...args) {
  return spawnSync(process.execPath, [cli, "--home", home, ...args], { encoding: "utf8" });
}

function typed(repo, ...options) {
  return awb(repo.home, "rules", "test", "--action", "inbox.send", "--repo", repo.directory, ...options);
}

test("local rules report shipped, operator, and compiled typed inputs with unknown live outcomes", (t) => {
  const { home } = installedRepository(t);
  const run = (...args) => awb(home, "rules", ...args);
  const readJson = (...args) => {
    const result = run(...args, "--json");
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const missing = readJson("show", "chief-inbox");
  assert.equal(missing.operator_copy, "missing");
  assert.equal(missing.rule.typed_input, "unknown");
  const workers = path.join(home, ".local", "state", "agent-workbench", "workers.json");
  fs.mkdirSync(path.dirname(workers), { recursive: true });
  const installRules = (...rules) => fs.writeFileSync(workers, JSON.stringify({ base: { policy: { rules } } }));
  const inboxRule = { id: "chief-inbox", action: "inbox.send", when: { intakeEnabled: true }, decide: "deny", reason: "Use the lane record" };
  installRules(inboxRule,
    { id: "schedule-local", action: "schedule.write", when: { senderRole: "worker" }, decide: "deny", reason: "Example" },
  );
  const { rules } = readJson("list");
  assert.equal(rules.filter(({ id }) => id === "chief-inbox").length, 1);
  assert.equal(rules.find(({ id }) => id === "chief-inbox").typed_input, "compiled distributed policy");
  assert.equal(rules.find(({ id }) => id === "chief-inbox").typed_decision, "deny");
  const typedRule = rules.find(({ id }) => id === "schedule-local");
  assert.equal(typedRule.effect_on_match, "no live hook adapter");
  assert.equal(typedRule.typed_decision, "deny");
  assert.equal(typedRule.enforced_outcome, "unknown");
  assert.deepEqual(rules.find(({ id }) => id === "worker-automation").supported_modes, []);
  assert.match(run("show", "manager-shell-write").stdout, /host.*observe.*enforced outcome: unknown/);
  assert.match(run("show", "schedule-authority").stdout, /passes AWB checks.*enforced outcome: unknown/);
  assert.notEqual(run("show", "no-such-rule").status, 0);
  for (const rows of [
    [],
    [{ ...inboxRule, id: "custom-inbox" }],
    [{ ...inboxRule, action: "schedule.write", when: { senderRole: "worker" } }],
    [{ ...inboxRule, decide: "ask" }],
    [{ ...inboxRule, decide: "allow" }],
  ]) {
    installRules(...rows);
    const { rule } = readJson("show", "chief-inbox");
    assert.equal(rule.typed_input, "legacy hook fallback");
    assert.equal(Object.hasOwn(rule, "typed_decision"), false);
    assert.equal(rule.approval, "unknown");
    assert.equal(rule.enforced_outcome, "unknown");
  }
});

test("local rule mutations preserve settings and reject unsupported or invalid copies", (t) => {
  const { home } = installedRepository(t);
  const operator = path.join(home, ".config", "agent-workbench", "operator.json");
  fs.writeFileSync(operator, JSON.stringify({ personalSkill: "example-team" }), { mode: 0o600 });
  const run = (...args) => awb(home, "rules", ...args);
  const readMode = (id) => JSON.parse(run("show", id, "--json").stdout);
  for (const [args, expected] of [
    [["disable", "manager-edit"], "off"],
    [["set", "manager-edit", "observe"], "observe"],
    [["set", "manager-edit", "advisory"], "advisory"],
    [["disable", "manager-edit"], "off"],
    [["enable", "manager-edit"], "advisory"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    const { rule, operator_copy } = readMode("manager-edit");
    assert.equal(rule.mode, expected);
    assert.equal(rule.origin, "local operator");
    assert.equal(rule.approval, "unknown");
    assert.equal(operator_copy, "valid");
  }
  const data = fs.readFileSync(operator, "utf8");
  assert.equal(JSON.parse(data).personalSkill, "example-team");
  for (const args of [
    ["disable", "worker-automation"], ["disable", "one-shot-state"], ["disable", "browser-grant"],
    ["enable", "nonexistent"], ["set", "manager-edit", "enforce"], ["set", "schedule-authority", "advisory"],
    ["set", "manager-shell-write", "unknown"],
  ]) {
    assert.notEqual(run(...args).status, 0);
    assert.equal(fs.readFileSync(operator, "utf8"), data);
  }
  const signals = { T3CODE_THREAD_ID: "fixture-thread", CLAUDECODE: "1", CODEX_THREAD_ID: "fixture-thread",
    COPILOT_AGENT_SESSION_ID: "fixture-session", COPILOT_CLI: "1" };
  const operatorEnv = { ...process.env };
  for (const key of Object.keys(signals)) delete operatorEnv[key];
  for (const [key, value] of Object.entries(signals)) {
    const agent = (...args) => spawnSync(process.execPath, [cli, "--home", home, "rules", ...args],
      { encoding: "utf8", env: { ...operatorEnv, [key]: value } });
    const denied = agent("disable", "manager-edit");
    assert.notEqual(denied.status, 0, key);
    assert.match(denied.stderr, /operator's terminal/, key);
    const read = agent("show", "manager-edit", "--json");
    assert.equal(read.status, 0, read.stderr);
    assert.equal(JSON.parse(read.stdout).rule.mode, "advisory", key);
  }
  assert.equal(fs.readFileSync(operator, "utf8"), data);
  const invalid = JSON.stringify({ ruleModes: { "manager-edit": "off", "worker-automation": "off" } });
  fs.writeFileSync(operator, invalid);
  assert.equal(readMode("manager-edit").operator_copy, "invalid");
  assert.equal(readMode("manager-edit").rule.mode, "advisory");
  assert.equal(readMode("worker-automation").rule.mode, "enforce");
  assert.notEqual(run("disable", "manager-edit").status, 0);
  assert.equal(fs.readFileSync(operator, "utf8"), invalid);
});

test("the CLI reports the original demo decision without facts", (t) => {
  const result = run(repository(t));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/), [
    "Action: worker.dispatch",
    "Decision: ask",
    "Rule: demo-worker-dispatch",
    "Rationale: user layer",
    "Origin: built-in demo user layer:1:1",
    "Dry run only: this result does not authorize or enforce an action.",
  ]);
});

test("the CLI skips the repository layer when the Git root is the selected home", (t) => {
  const { home } = installedRepository(t);
  const initialized = spawnSync("git", ["-C", home, "init", "--quiet"], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const configDirectory = path.join(home, ".awb");
  const userFile = path.join(configDirectory, "config.yml");
  fs.mkdirSync(configDirectory);
  fs.writeFileSync(userFile,
    "version: 3\npolicy: {chief_pm: {environment: example-env, thread: example-chief}}\n");

  const repo = { directory: home, home };
  const demo = run(repo);
  assert.equal(demo.status, 0, demo.stderr);
  assert.equal(demo.stderr, "");
  assert.match(demo.stdout, /Decision: ask/);

  fs.linkSync(userFile, path.join(home, ".awb.yml"));
  const result = typed(repo, "--facts", inboxFacts);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Decision: deny/);
});

test("the CLI skips the repository config selected by AWB_HOME", (t) => {
  const { directory, home } = repository(t);
  const configDirectory = path.join(directory, ".awb");
  fs.mkdirSync(configDirectory);
  fs.writeFileSync(path.join(configDirectory, "config.yml"),
    "version: 3\npolicy: {chief_pm: {environment: example-env, thread: example-chief}}\n");
  const env = { ...process.env, HOME: home, USERPROFILE: home, AWB_HOME: configDirectory };
  const result = spawnSync(process.execPath, [cli, "rules", "test", "--action", "worker.dispatch",
    "--fixture", "demo", "--repo", directory], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Decision: ask/);
});

test("the Git discovery timeout warning reports a skipped repository layer", () => {
  const warnings = [];
  warnRepositoryDiscoveryTimeout((message) => warnings.push(message));
  assert.deepEqual(warnings, ["warning: Git discovery timed out. The repository layer was skipped."]);
});

test("the CLI reports a tightened decision and both origins", (t) => {
  const repo = repository(t, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: deny\n");
  const result = run(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Decision: deny/);
  assert.ok(result.stderr.includes(path.join(repo.directory, ".awb.yml")), result.stderr);
  assert.ok(result.stderr.includes(path.join(repo.directory, ".awb", "config.yml")), result.stderr);
  assert.match(result.stdout, /Rationale: repository policy tightens ask to deny/);
  assert.ok(result.stdout.includes(`Origin: ${path.join(repo.directory, ".awb.yml")}:4:13`), result.stdout);
  assert.match(result.stdout, /Shadowed: ask from built-in demo user layer:1:1/);
  assert.match(result.stdout, /does not authorize or enforce/);
});

test("the demo CLI uses v3 and rejects conflicting legacy settings", (t) => {
  const repo = repository(t);
  const file = path.join(repo.directory, ".awb", "config.yml");
  const legacy = path.join(repo.directory, ".awb.yml");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "version: 3\npolicy:\n  rules:\n    - id: demo-worker-dispatch\n      decide: deny\n");
  const modern = run(repo);
  assert.equal(modern.status, 0, modern.stderr);
  assert.equal(modern.stderr, "");
  assert.ok(modern.stdout.includes(`Origin: ${file}:5:15`), modern.stdout);
  assert.match(modern.stdout, /Decision: deny/);

  fs.writeFileSync(legacy, "rules: [{decide: deny, id: demo-worker-dispatch}]\nversion: 1\n");
  const equivalent = run(repo);
  assert.equal(equivalent.status, 0, equivalent.stderr);
  assert.equal(equivalent.stdout, modern.stdout);
  assert.match(equivalent.stderr, /equivalent legacy repository configuration/);
  assert.ok(equivalent.stderr.includes(file) && equivalent.stderr.includes(legacy));

  fs.writeFileSync(legacy, "version: 1\nrules: [{id: demo-worker-dispatch, decide: ask}]\n");
  const conflict = run(repo);
  assert.equal(conflict.status, 2);
  assert.equal(conflict.stdout, "");
  assert.match(conflict.stderr, /conflicting repository configuration/);
  assert.ok(conflict.stderr.includes(file) && conflict.stderr.includes(legacy));

  fs.rmSync(path.dirname(file), { recursive: true });
  const displaced = path.join(repo.directory, "displaced");
  fs.mkdirSync(displaced);
  try {
    fs.symlinkSync(displaced, path.dirname(file), "junction");
  } catch (error) {
    if (!["EACCES", "EPERM"].includes(error.code)) throw error;
    t.skip(`Runner disallows symlinks (${error.code})`);
    return;
  }
  const symlink = run(repo);
  assert.equal(symlink.status, 2);
  assert.match(symlink.stderr, /without symlinks/);
  assert.equal(symlink.stdout, "");
});

test("the typed CLI accepts a v3 deny rule and validates profile caps", (t) => {
  const repo = installedRepository(t);
  const file = path.join(repo.directory, ".awb", "config.yml");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(repo.override, "profile: codex\nprofiles: {codex: {policy: {max_auto_rework: 1}}}\n");
  fs.writeFileSync(file, `version: 3
policy:
  max_auto_rework: 1
  rules:
    - id: repo-schedule
      action: schedule.write
      when: {senderRole: worker}
      decide: deny
      reason: Repository schedule restriction
`);
  const run = () => awb(repo.home, "rules", "test", "--action", "schedule.write", "--repo", repo.directory,
    "--facts", '{"senderRole":"worker"}', "--show-origin");
  const valid = run();
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /Decision: deny/);
  assert.ok(valid.stdout.includes(`Rule: repo-schedule\nRationale: Repository schedule restriction\nOrigin: repository ${file}:5:11`),
    valid.stdout);
  fs.writeFileSync(file, "version: 3\npolicy: {max_auto_rework: 2}\n");
  const invalid = run();
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /exceeds the effective cap of 1/);
});

test("the CLI reports an unmatched exact action", (t) => {
  const result = run(repository(t), "worker.dispatch.extra");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Unmatched action: "worker\.dispatch\.extra"/);
});

test("invalid and loosening repository rules fail through the CLI", (t) => {
  const invalid = run(repository(t, "version: 1\nrules:\n  - id: not-in-demo\n    decide: deny\n"));
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /unknown rule id\r?\n/);
  assert.doesNotMatch(invalid.stderr, /not-in-demo/);

  const loosening = run(repository(t, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: allow\n"));
  assert.equal(loosening.status, 2);
  assert.match(loosening.stderr, /decision weaker than the upstream rule/);
});

test("the CLI reports a malformed config location without exposing the YAML source", (t) => {
  const repo = repository(t, 'version: 1\nrules: "\\UAWBPROBE"\n');
  const result = run(repo);
  assert.equal(result.status, 2);
  const file = path.join(repo.directory, ".awb.yml");
  assert.equal(result.stderr.split(/\r?\n/, 1)[0], `awb rules test: ${file}:2:9: invalid YAML`);
  assert.doesNotMatch(result.stderr, /AWBPROBE/);
});

test("the typed CLI uses installed distributed rules and shows origins on request", (t) => {
  const repo = installedRepository(t);
  const result = typed(repo, "--facts", inboxFacts);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Decision: deny\r?\nEffect: deny/);
  assert.match(result.stdout, /Rule: chief-inbox\r?\nRationale: Record routine status/);
  assert.doesNotMatch(result.stdout, /Origin:|Shadowed:/);

  const withOrigin = typed(repo, "--facts", inboxFacts, "--show-origin");
  assert.equal(withOrigin.status, 0, withOrigin.stderr);
  const row = fs.readFileSync(repo.distributed, "utf8").split("\n").findIndex((line) => line.includes("- id: chief-inbox")) + 1;
  assert.ok(withOrigin.stdout.includes(`Origin: distributed ${repo.distributed}:${row}:7`), withOrigin.stdout);
  assert.doesNotMatch(withOrigin.stdout, /Shadowed:/);
});

test("the typed CLI validates facts and reports missing facts separately from the decision", (t) => {
  const repo = installedRepository(t);
  const result = typed(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Decision: allow\r?\nEffect: unenforced\r?\nEffect reason: Required facts are unavailable/);
  for (const [facts, error] of [
    ["{bad-json-marker", /--facts must contain a JSON object/],
    ["[]", /facts must be a record/],
    ['{"intakeEnabled":"true"}', /invalid value for fact intakeEnabled/],
    ['{"scheduleOperation":"create"}', /unknown fact scheduleOperation/],
  ]) {
    const invalid = typed(repo, "--facts", facts);
    assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
    assert.match(invalid.stderr, error);
    assert.doesNotMatch(invalid.stderr, /bad-json-marker/);
  }
});

test("the typed CLI traces effective YAML occurrences through all three layers", (t) => {
  const repo = installedRepository(t, "version: 1\nrules:\n  - id: chief-inbox\n    decide: deny\n");
  const distributed = fs.readFileSync(repo.distributed, "utf8").replace("decide: deny", "decide: allow");
  fs.writeFileSync(repo.distributed, distributed);
  fs.writeFileSync(repo.override, [
    "policy: {rules: invalid-earlier-policy}",
    "policy: &personal",
    "  rules: invalid-earlier-list",
    "  'rules':",
    "    - &chief {id: chief-inbox, action: inbox.send, when: {intakeEnabled: yes, messageKind: [ack, progress, eta, status]}, decide: ask, reason: Local triage}",
    "  rules: &effective [*chief]",
    "  rules: *effective",
    "policy: {!!str <<: *personal}",
    "",
  ].join("\r\n"));
  const result = typed(repo, "--facts", inboxFacts, "--show-origin");
  assert.equal(result.status, 0, result.stderr);
  const row = distributed.split("\n").findIndex((line) => line.includes("- id: chief-inbox")) + 1;
  assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/), [
    "Action: inbox.send",
    "Decision: deny",
    "Effect: deny",
    "Rule: chief-inbox",
    "Rationale: Local triage",
    `Origin: repository ${path.join(repo.directory, ".awb.yml")}:4:13`,
    `Shadowed: ask from personal ${repo.override}:6:22`,
    `Shadowed: allow from distributed ${repo.distributed}:${row}:7`,
    "Dry run only: this result does not authorize or enforce an action.",
  ]);
  fs.unlinkSync(path.join(repo.directory, ".awb.yml"));
  const ask = typed(repo, "--facts", inboxFacts);
  assert.equal(ask.status, 0, ask.stderr);
  assert.match(ask.stdout, /Decision: ask\r?\nEffect: unenforced\r?\nEffect reason: Human prompt delivery is unproven/);
  assert.doesNotMatch(ask.stdout, /Origin:|Shadowed:/);
});

test("typed repository errors point to the offending scalar and redact supplied content", (t) => {
  const repo = installedRepository(t);
  const file = path.join(repo.directory, ".awb.yml");
  for (const [source, diagnostic] of [
    ["version: 1\nrules:\n  - id: private-repository-marker\n    decide: deny\n", "3:9: unknown rule id"],
    ["version: 1\nrules:\n  - id: chief-inbox\n    decide: ask\n", "4:13: decision weaker than the upstream rule"],
    ['version: 1\nrules: "\\Uprivate-repository-marker"\n', "2:9: invalid YAML"],
  ]) {
    fs.writeFileSync(file, source);
    const result = typed(repo);
    assert.equal(result.status, 2);
    assert.equal(result.stderr.split(/\r?\n/, 1)[0], `awb rules test: ${file}:${diagnostic}`);
    assert.doesNotMatch(result.stderr, /private-repository-marker|chief-inbox/);
  }
});

test("install and status validate local rules while compiling distributed rules and the rest of the override", (t) => {
  const repo = installedRepository(t);
  const localRule = { id: "local-schedule", action: "schedule.write", when: { senderRole: "worker" }, decide: "deny", reason: "Local schedule policy" };
  const local = JSON.stringify({ policy: { rules: [localRule], max_auto_rework: 1 }, profiles: { codex: { defaults: { timeout_s: 300 } } } });
  fs.writeFileSync(repo.override, local);
  const install = awb(repo.home, "install");
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const compiledPath = path.join(repo.home, ".local", "state", "agent-workbench", "workers.json");
  const compiledBytes = fs.readFileSync(compiledPath, "utf8");
  const compiled = JSON.parse(compiledBytes);
  assert.deepEqual(compiled.base.policy.rules.map(({ id }) => id), ["chief-inbox"]);
  assert.deepEqual(compiled.profiles.codex.policy.rules, compiled.base.policy.rules);
  assert.equal(compiled.base.policy.max_auto_rework, 1);
  assert.equal(compiled.profiles.codex.defaults.timeout_s, 300);
  assert.equal(fs.readFileSync(repo.override, "utf8"), local);

  const exception = { host: os.hostname(), uses: 1, expires_at: new Date(Date.now() + 3600000).toISOString(),
    approval: "https://github.com/example/project/pull/42" };
  fs.writeFileSync(path.join(path.dirname(repo.override), "exceptions.yml"), JSON.stringify({ version: 1, exceptions: [
    { ...exception, id: "distributed-rule", rule: "chief-inbox" },
    { ...exception, id: "local-rule", rule: "local-schedule" },
  ] }));
  const applied = awb(repo.home, "status", "--json");
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const report = JSON.parse(applied.stdout);
  assert.equal(report.resolved_workers, "applied");
  assert.deepEqual(report.policy_exceptions.map(({ id, status }) => [id, status]), [
    ["local-rule", "invalid"], ["distributed-rule", "active"],
  ]);

  const dryRun = awb(repo.home, "rules", "test", "--action", "schedule.write", "--repo", repo.directory,
    "--facts", '{"senderRole":"worker"}', "--show-origin");
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /Rule: local-schedule\r?\nRationale: Local schedule policy/);
  const authored = path.join(repo.home, ".awb", "config.yml");
  assert.ok(dryRun.stdout.includes(`Origin: personal ${authored}:`), dryRun.stdout);

  for (const [rules, issue] of [
    [[{ ...localRule, id: "private-local-marker", decide: "invalid" }], /policy\.rules/],
    [[{ ...compiled.base.policy.rules[0], decide: "ask" }], /decision weaker than the upstream rule/],
  ]) {
    fs.writeFileSync(authored, JSON.stringify({ version: 3, policy: { rules } }));
    const rejected = awb(repo.home, "install");
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, issue);
    const status = awb(repo.home, "status", "--json");
    assert.match(JSON.parse(status.stdout).resolved_workers, issue);
    assert.doesNotMatch(rejected.stderr + status.stdout + status.stderr, /private-local-marker/);
    assert.equal(fs.readFileSync(compiledPath, "utf8"), compiledBytes);
  }
});
