import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = new URL("../", import.meta.url);
const scripts = "skills/workbench-setup/scripts";
const workers = ".local/state/agent-workbench/workers.json";

function fixture(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-rules-")));
  const home = path.join(folder, "home");
  fs.mkdirSync(home);
  t.after(() => {
    if (process.platform !== "win32") {
      fs.chmodSync(home, 0o700);
      for (const entry of fs.readdirSync(home, { withFileTypes: true, recursive: true })) {
        if (entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o700);
      }
    }
    fs.rmSync(folder, { force: true, recursive: true });
  });
  function write(relative, contents) {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  function copy(relative, destination) {
    const target = path.join(folder, destination);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(new URL(relative, root), target);
    return target;
  }
  const installedScripts = "home/.agents/skills/workbench-setup/scripts";
  for (const name of ["chief-routing.mjs", "cli.mjs", "escalate.mjs", "rules-inventory.mjs"]) {
    copy(`${scripts}/${name}`, `pkg/${scripts}/${name}`);
    copy(`${scripts}/${name}`, `${installedScripts}/${name}`);
  }
  copy("package.json", "pkg/package.json");
  copy(`${scripts}/launchers.mjs`, `pkg/${scripts}/launchers.mjs`);
  const npm = copy("bin/awb.mjs", "pkg/bin/awb.mjs");
  const installed = copy(`${scripts}/workbench.mjs`, `${installedScripts}/workbench.mjs`);
  function run(entry, ...args) {
    // No mutation modules, vendored config parsers, or external commands are in
    // the fixture. Node also denies child processes and filesystem writes.
    const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: "", AWB_HOME: "invalid-relative-home" };
    const result = spawnSync(process.execPath,
      ["--permission", "--allow-fs-read=*", entry, "--home", home, ...args], { env, encoding: "utf8", timeout: 10_000 });
    if (result.error) throw result.error;
    return result;
  }
  return { home, write, run, entries: [npm, installed] };
}

function output(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function entries(home) {
  return fs.readdirSync(home, { recursive: true }).sort().map((relative) => {
    const file = path.join(home, relative);
    const stat = fs.statSync(file);
    return { file, mode: stat.mode, mtime: stat.mtimeMs, ctime: stat.ctimeMs,
      contents: stat.isFile() ? fs.readFileSync(file) : null };
  });
}

test("rules inventory works without setup, preserves rule IDs, and reports missing inputs", (t) => {
  const f = fixture(t);
  const hook = fs.readFileSync(new URL("skills/orchestrate-harnesses/scripts/policy-hook.mjs", root), "utf8");
  const named = /const RULE = \{([\s\S]+?)\n\};/.exec(hook)[1];
  const expectedIds = [
    ...[...named.matchAll(/:\s*"([a-z0-9-]+)"/g)].map((match) => match[1]),
    ...[...hook.matchAll(/"(browser-[a-z-]+)"\]/g)].map((match) => match[1]),
    /const PR_WATCH_STATUS_RULE = \{\s*id: "([a-z-]+)"/.exec(hook)[1],
    /audit\.advisory\("(node-runtime)"/.exec(hook)[1],
  ];
  for (const entry of f.entries) {
    assert.match(output(f.run(entry, "help", "rules")), /awb rules list/);
    assert.match(output(f.run(entry, "rules", "show", "--help")), /awb rules show/);
    assert.match(output(f.run(entry, "rules", "test", "--help")), /--show-origin/);
    const list = JSON.parse(output(f.run(entry, "rules", "list", "--json")));
    assert.deepEqual(list.map(({ id }) => id).sort(), [...new Set(expectedIds)].sort());
    const inbox = list.find(({ id }) => id === "chief-inbox");
    assert.equal(inbox.checks[0].effectiveMode, "unknown");
    assert.match(inbox.checks[0].cause, /workers\.json is missing/);
    const unknown = f.run(entry, "rules", "show", "not-a-rule", "--json");
    assert.equal(unknown.status, 2);
    assert.equal(unknown.stdout, "");
    assert.match(unknown.stderr, /unknown rule ID .*Run awb rules list/);
  }
});

test("list and show agree on deny, advisory, and compiled modes without touching the home", (t) => {
  const f = fixture(t);
  f.write(workers, JSON.stringify({ base: { policy: { chief_pm: { environment: "fixture-env", thread: "fixture-inbox" } } } }));
  f.write(".awb/config.yml", "intentionally invalid YAML [");
  f.write(".agents/.skill-lock.json", "{}");
  f.write(".claude/settings.json", "{}");
  f.write(".codex/hooks.json", "{}");
  f.write(".codex/config.toml", "[hooks.state]\n");
  f.write(".local/state/agent-workbench/state.json", "{}");
  f.write(".local/state/agent-workbench/denials/fixture.jsonl", '{"decision":"deny"}\n');
  f.write(".local/state/agent-workbench/invocations/fixture.jsonl", '{"outcome":"allow"}\n');
  f.write(".agents/skills/orchestrate-harnesses/scripts/policy-hook.mjs", 'throw new Error("unexpected hook execution");');
  if (process.platform !== "win32") {
    for (const entry of fs.readdirSync(f.home, { withFileTypes: true, recursive: true })) {
      fs.chmodSync(path.join(entry.parentPath, entry.name), entry.isDirectory() ? 0o555 : 0o444);
    }
    fs.chmodSync(f.home, 0o555);
    if (process.getuid() !== 0) assert.throws(() => fs.accessSync(f.home, fs.constants.W_OK), { code: "EACCES" });
  }
  const before = entries(f.home);
  for (const entry of f.entries) {
    const json = output(f.run(entry, "rules", "list", "--json"));
    assert.doesNotMatch(json, /fixture-inbox|fixture-env/);
    const list = JSON.parse(json);
    for (const id of ["worker-automation", "chief-inbox", "manager-work-limit"]) {
      const show = JSON.parse(output(f.run(entry, "rules", "show", id, "--json")));
      assert.deepEqual(show, list.find((rule) => rule.id === id));
      assert.equal(show.approval, "unknown");
      assert.equal(show.actualOutcome, "unknown");
    }
    const persistence = list.find(({ id }) => id === "worker-automation");
    assert.deepEqual(persistence.checks.map(({ supportedMode, effectiveMode }) =>
      [supportedMode, effectiveMode]), [["deny", "deny"], ["advisory", "advisory"]]);
    assert.equal(list.find(({ id }) => id === "chief-inbox").checks[0].effectiveMode, "advisory");
    const human = output(f.run(entry, "rules", "show", "worker-automation"));
    assert.match(human, /Persistent automation .*effective deny/);
    assert.match(human, /Worker PR watches .*effective advisory/);
    assert.match(human, /Actual outcome: unknown/);
  }
  assert.deepEqual(entries(f.home), before);
});

test("compiled inbox mode identifies inactive and invalid inputs", (t) => {
  const f = fixture(t);
  const [entry] = f.entries;
  function check(contents) {
    f.write(workers, contents);
    return JSON.parse(output(f.run(entry, "rules", "show", "chief-inbox", "--json"))).checks[0];
  }
  assert.equal(check('{"base":{"policy":{"inbox_intake":false}}}').effectiveMode, "inactive");
  const invalid = check("{{ broken");
  assert.equal(invalid.effectiveMode, "unknown");
  assert.match(invalid.cause, /invalid JSON/);
  assert.match(check('{"base":{"policy":{"chief_pm":true}}}').cause, /invalid inbox destination/);
});

test("list and show agree on compiled inbox destinations and intake shape", (t) => {
  const f = fixture(t);
  const chief = { environment: "-fixture-env", thread: "fixture-chief" };
  const coordinator = { ...chief, thread: "mcp:launch:fixture-coordinator" };
  const intake = { coordinator };
  function assertMode(policy, mode, cause) {
    f.write(workers, JSON.stringify({ base: { policy } }));
    for (const entry of f.entries) {
      const list = JSON.parse(output(f.run(entry, "rules", "list", "--json")));
      const show = JSON.parse(output(f.run(entry, "rules", "show", "chief-inbox", "--json")));
      assert.deepEqual(show, list.find(({ id }) => id === "chief-inbox"));
      const [check] = show.checks;
      assert.equal(check.effectiveMode, mode, JSON.stringify(policy));
      if (cause) assert.match(check.cause, cause);
      else assert.equal(check.cause, undefined);
    }
  }

  assertMode({}, "inactive");
  assertMode({ chief_pm: chief, inbox_intake: false }, "advisory");
  assertMode({ chief_pm: chief, inbox_intake: intake }, "advisory");
  assertMode({ chief_pm: { ...coordinator, environment: "fixture-other-env" }, inbox_intake: intake }, "advisory");
  assertMode({ inbox_intake: intake }, "unknown", /without a Chief address/);
  assertMode({ chief_pm: coordinator, inbox_intake: intake }, "unknown", /same address for the Chief and Coordinator/);

  for (const address of [
    { ...chief, thread: "-fixture-thread" },
    { ...chief, environment: "fixture\u0000env" },
    { ...chief, thread: "fixture\u007fthread" },
    { ...chief, extra: true },
    { thread: chief.thread },
    [chief.environment, chief.thread],
  ]) {
    assertMode({ chief_pm: address, inbox_intake: intake }, "unknown", /invalid inbox destination in base\.policy\.chief_pm/);
    assertMode({ chief_pm: chief, inbox_intake: { coordinator: address } }, "unknown",
      /invalid inbox destination in base\.policy\.inbox_intake\.coordinator/);
  }
  for (const invalidIntake of [null, true, [], {}, { ...intake, extra: true }]) {
    assertMode({ chief_pm: chief, inbox_intake: invalidIntake }, "unknown", /invalid base\.policy\.inbox_intake shape/);
  }
});
