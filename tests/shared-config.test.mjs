import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadSharedConfig, readDecisionKey } from "../skills/workbench-setup/scripts/shared-config.mjs";
import { workerBundle } from "../skills/workbench-setup/scripts/workbench-runtime.mjs";
import { evaluateRules } from "../skills/workbench-setup/scripts/typed-rules.mjs";

const legacyBase = new URL("../skills/orchestrate-harnesses/workers.yml", import.meta.url);
const extraRules = `    - id: schedule-changes
      action: schedule.write
      when: {scheduleOperation: update}
      decide: ask
      reason: Ask before changing a schedule.
    - id: message
      action: inbox.send
      when: {messageKind: other}
      decide: allow
      reason: Preserve ordinary messages.
`;

function fixture(t, { repo = false, rules = false } = {}) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "awb-shared-config-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const shippedFile = path.join(home, "shipped", "config.yml");
  const user = path.join(home, ".awb", "config.yml");
  const team = path.join(home, ".agents", "skills", "test-team", "config.yml");
  const repositoryRoot = path.join(home, "work", "repo");
  const repository = path.join(repositoryRoot, ".awb", "config.yml");
  const fragment = (name) => path.join(path.dirname(team), "config.d", name + ".yml");
  const base = fs.readFileSync(legacyBase, "utf8").replace(/\r\n/g, "\n").replace("version: 2", "version: 3");
  function write(file, contents, options) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, options);
  }
  write(shippedFile, rules ? base.replace("  rules:\n", "  rules:\n" + extraRules) : base);
  if (repo) {
    fs.mkdirSync(repositoryRoot, { recursive: true });
    const git = spawnSync("git", ["-C", repositoryRoot, "init", "--quiet"], { encoding: "utf8" });
    assert.equal(git.status, 0, git.stderr);
  }
  function load(options) {
    return loadSharedConfig({ home, shippedFile, cwd: repositoryRoot,
      ...(repo && { repositoryRoot }), ...options });
  }
  return { home, shippedFile, user, team, repository, repositoryRoot, fragment, write, load };
}

test("v3 shipped settings resolve like the v2 Worker bundle", (t) => {
  const { home, load } = fixture(t);
  assert.deepEqual(load().bundle, workerBundle(legacyBase, [], home));
});

test("layers merge mappings, replace lists, remove tiers and take the lowest thread limits", (t) => {
  const { load, user, team, write } = fixture(t);
  write(team, `version: 3
defaults: {effort: high}
tiers:
  haiku: {model: team-model}
policy:
  max_auto_rework: 3
  thread_limits: {list_limit: 12, read_limit: 10}
  manager_models: [team-model]
profiles:
  codex:
    policy: {thread_limits: {list_limit: 9, read_limit: 12}}
`);
  write(user, `version: 3
personal_skill: test-team
defaults: {timeout_s: 1800}
tiers:
  haiku: {effort: low}
  haiku-review: null
ladder: [{level: L1, tiers: [haiku]}]
policy:
  thread_limits: {list_limit: 15, read_limit: 8}
  manager_models: [user-model]
profiles:
  codex:
    ladder: [{level: L1, tiers: [sol]}]
    policy: {thread_limits: {run_limit: 2}}
`);
  const { bundle, effective, personal_skill } = load();
  assert.equal(personal_skill, "test-team");
  const base = bundle.base;
  assert.deepEqual(base.defaults, { effort: "high", timeout_s: 1800, budget_usd: null });
  assert.deepEqual(base.tiers.haiku, { ...base.defaults, effort: "low", opt_in: false, model: "team-model", harness: "claude" });
  assert.equal(Object.hasOwn(effective.tiers, "haiku-review"), false);
  assert.deepEqual(base.ladder, [{ level: "L1", tiers: ["haiku"] }]);
  assert.deepEqual(effective.ladder, [{ level: "L1", tiers: ["sol"] }]);
  assert.deepEqual(effective.policy.manager_models, ["user-model"]);
  assert.equal(effective.policy.max_auto_rework, 3);
  assert.deepEqual(base.policy.thread_limits, { list_limit: 12, read_limit: 8, run_limit: 3 });
  assert.deepEqual(effective.policy.thread_limits, { list_limit: 9, read_limit: 8, run_limit: 2 });
});

test("select uses the first containing path, then the default profile or base", (t) => {
  const { home, user, write, load } = fixture(t);
  const selection = `profiles:
  broad: {defaults: {effort: low}}
  narrow: {defaults: {effort: high}}
select:
  - {path: ~/work, profile: broad}
  - {path: ~/work/nested, profile: narrow}
`;
  write(user, selection + "profile: narrow\n");
  assert.equal(load({ cwd: path.join(home, "work", "nested") }).effective.profile, "broad");
  assert.equal(load({ cwd: path.join(home, "work-extra") }).effective.profile, "narrow");
  write(user, selection + "profile: null\n");
  assert.equal(load({ cwd: home }).effective.profile, null);
  write(user, "select: [{path: ~/work, profile: missing}]\n");
  assert.throws(() => load(), /select references undefined profile/);
});

test("team fragments append the three lists in filename order and reject duplicate identities", (t) => {
  const { user, team, fragment, write, load } = fixture(t);
  write(user, "personal_skill: test-team\n");
  const fragmentData = (name, taskId = name) => `policy:
  schedules:
    - {name: ${name}, thread: thread, task_id: ${taskId}, schedule: {type: interval, everyMs: 60000}}
  manager_threads: [${name}]
  manager_model_pairs: [{thread: ${name}, model: model}]
`;
  write(team, fragmentData("base"));
  write(fragment("z"), fragmentData("last"));
  write(fragment("a"), fragmentData("first"));
  const { policy } = load().effective;
  assert.deepEqual(policy.schedules.map(({ name }) => name), ["base", "first", "last"]);
  assert.deepEqual(policy.manager_threads, ["base", "first", "last"]);
  assert.deepEqual(policy.manager_model_pairs.map(({ thread }) => thread), ["base", "first", "last"]);
  write(fragment("z"), fragmentData("first"));
  assert.throws(() => load(), /duplicate policy.schedules thread and name/);
  write(fragment("z"), fragmentData("last", "first"));
  assert.throws(() => load(), /duplicate policy.schedules task_id/);
  write(fragment("z"), "policy: {manager_threads: [first]}\n");
  assert.throws(() => load(), /duplicate policy.manager_threads thread/);
  write(fragment("z"), "policy: {manager_model_pairs: [{thread: first, model: model}]}\n");
  assert.throws(() => load(), /duplicate policy.manager_model_pairs thread and model/);
});

test("scope checks reject user keys and rules in team files or restricted profiles", (t) => {
  const { user, team, fragment, write, load } = fixture(t);
  write(user, "personal_skill: test-team\n");
  for (const [source, diagnostic] of [
    ["decide: {}\n", /decide is not allowed/],
    ["personal_skill: other\n", /personal_skill is not allowed/],
    ["policy: {rules: []}\n", /policy.rules is allowed only/],
    ["profiles: {bad: {policy: {rules: []}}}\n", /policy.rules belongs/],
    ["profiles: {bad: {policy: {prompt_triage: true}}}\n", /prompt_triage belongs/],
  ]) {
    write(team, source);
    assert.throws(() => load(), diagnostic);
  }
  write(team, "version: 3\n");
  write(fragment("bad"), "policy: {manager_models: [model]}\n");
  assert.throws(() => load(), /manager_models is not allowed/);
});

test("user rules add IDs and tighten inherited matches, even with an empty overlay", (t) => {
  const { user, write, load } = fixture(t, { rules: true });
  write(user, "policy: {rules: []}\n");
  assert.equal(load().effective.policy.rules.length, 3);
  const userRules = (fact, decision) => `policy:
  rules:
    - {id: schedule-changes, action: schedule.write, when: {scheduleOperation: ${fact}}, decide: ${decision}, reason: Updated rationale}
    - {id: new-rule, action: inbox.send, when: {toChief: true}, decide: ask, reason: Ask first}
`;
  write(user, userRules("update", "deny"));
  assert.deepEqual(load().effective.policy.rules.map(({ id, decide }) => [id, decide]),
    [["schedule-changes", "deny"], ["message", "allow"], ["chief-inbox", "deny"], ["new-rule", "ask"]]);
  write(user, userRules("create", "deny"));
  assert.throws(() => load(), /must preserve its action and conditions/);
  write(user, userRules("update", "allow"));
  assert.throws(() => load(), /cannot weaken ask to allow/);
});

test("repository restrictions apply after profile selection and stay out of the Worker bundle", (t) => {
  const { repository, user, write, load } = fixture(t, { repo: true, rules: true });
  write(user, `profiles: {codex: {policy: {max_auto_rework: 1, thread_limits: {list_limit: 10, read_limit: 8}}}}
`);
  const upstream = load();
  write(repository, `version: 3
policy:
  max_auto_rework: 0
  thread_limits: {list_limit: 10, read_limit: 5, run_limit: 2}
  rules:
    - {id: schedule-changes, decide: ask}
    - {id: message, decide: ask}
    - {id: chief-inbox, decide: deny}
    - {id: repo-schedule, action: schedule.write, when: {scheduleOperation: update}, decide: deny, reason: Protect project schedules}
`);
  const { bundle, effective } = load();
  assert.deepEqual(bundle, upstream.bundle);
  assert.equal(effective.policy.max_auto_rework, 0);
  assert.deepEqual(effective.policy.thread_limits, { list_limit: 10, read_limit: 5, run_limit: 2 });
  assert.deepEqual(effective.policy.rules[1], { ...upstream.effective.policy.rules[1], decide: "ask" });
  assert.deepEqual(evaluateRules(effective.policy.rules, "schedule.write", { scheduleOperation: "update" }), {
    decision: "deny", matches: [{ id: "repo-schedule", reason: "Protect project schedules" }],
  });
  write(repository, "version: 3\npolicy: {max_auto_rework: 1, rules: [], thread_limits: {read_limit: 8}}\n");
  assert.deepEqual(load(), upstream);
});

test("repository cannot exceed built-in caps even with looser or absent authored thread limits", (t) => {
  const { repository, shippedFile, write, load } = fixture(t, { repo: true });
  const shipped = fs.readFileSync(shippedFile, "utf8");
  for (const limits of ["thread_limits: {list_limit: 99, read_limit: 99, run_limit: 99}", "thread_limits: {}"]) {
    write(shippedFile, shipped.replace(/thread_limits: \{.*\}/, limits));
    assert.deepEqual(load().effective.policy.thread_limits, { list_limit: 25, read_limit: 20, run_limit: 3 });
    for (const [key, cap] of [["list_limit", 25], ["read_limit", 20], ["run_limit", 3]]) {
      write(repository, `version: 3\npolicy:\n  thread_limits:\n    ${key}: ${cap + 1}\n`);
      assert.throws(() => load(), { file: repository, line: 4, message: new RegExp(`effective cap of ${cap}`) });
    }
    write(repository, "version: 3\n");
  }
});

test("repository schema errors include the file, line, column, key and reason", (t) => {
  const { repository, user, write, load } = fixture(t, { repo: true, rules: true });
  write(user, "profiles: {codex: {policy: {max_auto_rework: 1, thread_limits: {read_limit: 8}}}}\n");
  const cases = [
    ["version: 1\n", 1, 10, /version must be 3/],
    ["policy: {}\n", 1, 1, /version must be 3/],
    ["version: null\n", 1, 10, /version must not be null/],
    ["version: 3\nversion: 3\n", 2, 1, /version is a duplicate/],
    ["version: 3\npolicy: null\n", 2, 9, /policy must not be null/],
    ...["tiers", "routing", "profile", "profiles", "select", "decide", "personal_skill", "exceptions", "includes", "include", "extends", "rules"]
      .map((key) => [`version: 3\n${key}: {}\n`, 2, 1, new RegExp(`${key} is not allowed`)]),
    ["version: 3\npolicy: {routing: []}\n", 2, 10, /policy.routing is not allowed/],
    ["version: 3\npolicy: {<<: {max_auto_rework: 0}}\n", 2, 10, /policy\.<< is not supported/],
    ["version: 3\npolicy:\n  max_auto_rework: 2\n", 3, 20, /policy.max_auto_rework exceeds the effective cap of 1/],
    ["version: 3\npolicy:\n  max_auto_rework: -1\n", 3, 20, /max_auto_rework must be a nonnegative safe integer/],
    ["version: 3\npolicy:\n  max_auto_rework: 1.0\n", 3, 20, /max_auto_rework must be an integer/],
    ["version: 3\npolicy:\n  max_auto_rework: 9007199254740992\n", 3, 20, /max_auto_rework must be a nonnegative safe integer/],
    ["version: 3\npolicy:\n  thread_limits: {read_limit: 9}\n", 3, 31, /thread_limits.read_limit exceeds the effective cap of 8/],
    ["version: 3\npolicy:\n  thread_limits: {run_limit: 0}\n", 3, 30, /thread_limits.run_limit must be a positive safe integer/],
    ["version: 3\npolicy:\n  thread_limits: {list_limit: null}\n", 3, 31, /thread_limits.list_limit must not be null/],
    ["version: 3\npolicy:\n  thread_limits: {unknown: 1}\n", 3, 19, /thread_limits.unknown is not allowed/],
    ["version: &v 3\npolicy: {max_auto_rework: *v}\n", 2, 27, /policy.max_auto_rework must not be a YAML alias/],
    ["version: 3\npolicy:\n  rules: {}\n", 3, 10, /policy.rules must be a list/],
    ["version: 3\npolicy:\n  rules: [null]\n", 3, 11, /policy.rules\[0\] must not be null/],
    ["version: 3\npolicy:\n  rules:\n    - {id: schedule-changes, decide: allow}\n", 4, 38, /cannot weaken ask to allow/],
    ["version: 3\npolicy:\n  rules:\n    - {id: message, decide: ask, when: {toChief: true}}\n", 4, 34, /when is not allowed/],
    ["version: 3\npolicy:\n  rules:\n    - {id: message, decide: null}\n", 4, 29, /decide must not be null/],
    ...["ask", "allow"].map((decision) =>
      [`version: 3\npolicy:\n  rules:\n    - {id: new, decide: ${decision}}\n`,
        4, 25, /decide must be deny for a new repository rule/]),
    ["version: 3\npolicy:\n  rules:\n    - {id: new, decide: deny}\n", 4, 7, /expected id, action, when, decide, and reason/],
    ["version: 3\npolicy:\n  rules:\n    - {id: new, decide: deny, action: bad, when: {toChief: true}, reason: Test}\n", 4, 7, /unknown action/],
    ["version: 3\npolicy:\n  rules:\n    - {id: new, decide: deny, action: inbox.send, when: {toChief: maybe}, reason: Test}\n", 4, 7, /invalid condition value for toChief/],
    ["version: 3\npolicy:\n  rules:\n    - {id: message, decide: ask}\n    - {id: message, decide: deny}\n", 5, 12, /id is a duplicate rule ID/],
  ];
  for (const [source, line, column, message] of cases) {
    write(repository, source);
    assert.throws(() => load(), (error) => {
      assert.equal(error.file, repository);
      assert.equal(error.line, line, source);
      assert.equal(error.column, column, source);
      assert.ok(error.message.startsWith(`${repository}:${line}:${column}: `));
      assert.match(error.message, message);
      return true;
    });
  }
});

test("repository config rejects tagged YAML collections", (t) => {
  const { repository, write, load } = fixture(t, { repo: true });
  for (const [policy, message] of [
    ["!!omap [{max_auto_rework: 0}]", /invalid YAML/],
    ["!!set {max_auto_rework}", /invalid YAML/],
    ["{rules: !!pairs [{id: chief-inbox}]}", /invalid YAML/],
    ["!other {max_auto_rework: 0}", /invalid YAML/],
    ["{thread_limits: !!map {read_limit: 1}}", /policy.thread_limits must not use a YAML collection tag/],
  ]) {
    write(repository, `version: 3\npolicy: ${policy}\n`);
    assert.throws(() => load(), { name: "RepositoryConfigError", file: repository, line: 2, message });
  }
});

test("repository config reads legacy .awb.yml and requires a bounded regular file in the canonical Git worktree", (t) => {
  const { home, repository, repositoryRoot, write, load } = fixture(t, { repo: true });
  const child = path.join(repositoryRoot, "child");
  write(path.join(child, ".awb", "config.yml"), "version: 1\n");
  write(path.join(path.dirname(repositoryRoot), ".awb", "config.yml"), "version: 1\n");
  assert.equal(load({ cwd: child }).effective.policy.max_auto_rework, 2);
  assert.throws(() => load({ repositoryRoot: child }), /canonical Git worktree root/);
  assert.throws(() => load({ repositoryRoot: home }), /must name a Git worktree/);
  write(path.join(repositoryRoot, ".awb.yml"), "version: 1\npolicy: {max_auto_rework: 0}\n");
  assert.equal(load().effective.policy.max_auto_rework, 0);
  write(repository, "version: 3\n#" + "a".repeat(64 * 1024));
  assert.throws(() => load(), /exceeds 64 KiB/);
  fs.rmSync(repository);
  fs.mkdirSync(repository);
  assert.throws(() => load(), /must be a regular file/);
});

for (const directory of [true, false]) {
  const changed = directory ? ".awb directory" : "repository config file";
  test(`repository rejects a different inode for the ${changed} after opening`, (t) => {
    const { repository, write, load } = fixture(t, { repo: true });
    write(repository, "version: 3\n");
    const target = directory ? path.dirname(repository) : repository;
    const lstatSync = fs.lstatSync;
    let inspections = 0;
    t.mock.method(fs, "lstatSync", (requested, options) => {
      const entry = lstatSync(requested, options);
      if (requested === target && ++inspections === 2) entry.ino += 1n;
      return entry;
    });
    assert.throws(() => load(), {
      name: "RepositoryConfigError",
      file: repository,
      message: `${repository}: ${changed} changed while opening${directory ? " repository config" : ""}`,
    });
  });
}

for (const directory of [true, false]) {
  test(`repository rejects symlinks at ${directory ? ".awb" : "config.yml"}`, (t) => {
    const { home, repository, write, load } = fixture(t, { repo: true });
    const external = path.join(home, "external", "config.yml");
    write(external, "version: 3\n");
    const dir = path.dirname(repository);
    if (!directory) fs.mkdirSync(dir);
    try {
      fs.symlinkSync(directory ? path.dirname(external) : external, directory ? dir : repository, directory ? "junction" : "file");
    } catch (error) {
      if (!["EPERM", "EACCES"].includes(error.code)) throw error;
      t.skip(`Runner disallows symlinks (${error.code})`);
      return;
    }
    assert.throws(() => load(), /symbolic link|without symlinks/);
  });
}

test("user config and the decision key use ~/.awb, AWB_HOME or the explicit launcher home", (t) => {
  const { home, user, write, load } = fixture(t);
  const oldAwbHome = process.env.AWB_HOME;
  t.after(() => {
    if (oldAwbHome === undefined) delete process.env.AWB_HOME;
    else process.env.AWB_HOME = oldAwbHome;
  });
  t.mock.method(os, "homedir", () => home);
  delete process.env.AWB_HOME;

  write(user, "profile: null\n");
  write(path.join(path.dirname(user), "decide.key"), "default-key\n", { mode: 0o600 });
  assert.equal(load({ home: undefined }).effective.profile, null);
  assert.equal(readDecisionKey(), "default-key");

  const awbHome = path.join(home, "override");
  process.env.AWB_HOME = awbHome;
  const key = "test-key-bytes-check";
  write(path.join(awbHome, "config.yml"),
    "decide: {endpoint: https://example.invalid/decide, model: model, api_key_file: keys/provider.key}\n");
  const loaded = load({ home: undefined });
  assert.equal(loaded.effective.profile, "codex");
  assert.doesNotMatch(JSON.stringify(loaded), new RegExp(key));
  assert.throws(() => readDecisionKey({ decide: loaded.decide }), /could not open decision key/);
  const relativeKey = path.join(awbHome, "keys", "provider.key");
  write(relativeKey, key + "\r\n", { mode: 0o600 });
  assert.equal(readDecisionKey({ decide: loaded.decide }), key);
  assert.equal(readDecisionKey({ decide: { api_key_file: relativeKey } }), key);
  write(path.join(awbHome, "decide.key"), "override-key\n", { mode: 0o600 });
  assert.equal(readDecisionKey(), "override-key");

  assert.equal(load().effective.profile, null);
  assert.equal(readDecisionKey({ home }), "default-key");

  process.env.AWB_HOME = "relative";
  assert.throws(() => load({ home: undefined }), /AWB_HOME must be an absolute path/);
  assert.throws(() => readDecisionKey(), /AWB_HOME must be an absolute path/);
});

test("the decision key loader reports corrective errors without key bytes", (t) => {
  const { home, user, write, load } = fixture(t);
  const file = path.join(path.dirname(user), "decide.key");
  const key = "test-secret-do-not-print";
  const diagnostic = (message, run = () => readDecisionKey({ home })) => assert.throws(run, (error) => {
    assert.match(error.message, message);
    assert.doesNotMatch(error.stack, new RegExp(key));
    return true;
  });
  write(file, key, { mode: 0o600 });
  if (process.platform !== "win32") {
    for (const mode of [0o644, 0o400, 0o1600]) {
      fs.chmodSync(file, mode);
      diagnostic(/owned by the current user with mode 0600/);
    }
    fs.chmodSync(file, 0o600);
    if (process.getuid() === 0) {
      fs.chownSync(file, 1, process.getgid());
      diagnostic(/owned by the current user/);
      fs.chownSync(file, process.getuid(), process.getgid());
    }
  }
  for (const empty of ["", "\n", "  \r\n"]) {
    write(file, empty);
    diagnostic(/decision key is empty/);
  }
  write(file, key + "\n\n");
  diagnostic(/must be on one line/);
  fs.rmSync(file);
  fs.mkdirSync(file);
  diagnostic(/regular file/);
  write(user, `decide: {api_key: ${key}}\n`);
  diagnostic(/api_key is not allowed/, () => load());
  write(user, `decide: {endpoint: 'https://user:${key}@example.invalid/'}\n`);
  diagnostic(/without credentials, query, or fragment/, () => load());
  write(user, `decide: {model: "${key}\n`);
  diagnostic(/invalid YAML/, () => load());
});
