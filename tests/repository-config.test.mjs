import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { loadRepositoryConfig as loadLegacyRepositoryConfig, loadRepositoryConfigV04 as loadRepositoryConfig, RepositoryConfigError } from "../skills/workbench-setup/scripts/repository-config.mjs";
import { resolveRepositoryPolicy } from "../skills/workbench-setup/scripts/policy-resolver.mjs";

const supportsNoFollow = Number.isInteger(fs.constants.O_NOFOLLOW) && fs.constants.O_NOFOLLOW !== 0;

function reportsNoFollowLimit(root) {
  if (supportsNoFollow) return false;
  assert.throws(() => loadRepositoryConfig(root), /cannot guarantee opening.*without following symbolic links/);
  return true;
}

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "awb-repository-config-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const initialized = spawnSync("git", ["init", "--quiet", directory]);
  assert.equal(initialized.status, 0, initialized.stderr?.toString());
  const committed = spawnSync("git", ["-C", directory, "-c", "user.name=AWB tests", "-c", "user.email=awb@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture"]);
  assert.equal(committed.status, 0, committed.stderr?.toString());
  return directory;
}

function assertDiagnostic(file, line, column, message, load) {
  assert.throws(load, (error) => {
    assert.ok(error instanceof RepositoryConfigError);
    assert.equal(error.file, file);
    assert.equal(error.line, line);
    assert.equal(error.column, column);
    assert.ok(error.message.startsWith(`${file}:${line}:${column}: `));
    assert.match(error.message, message);
    return true;
  });
}

test("loads only a canonical worktree root, including a linked worktree", (t) => {
  const parent = tempDirectory(t);
  const root = path.join(parent, "repo");
  const child = path.join(root, "child");
  const file = path.join(root, ".awb.yml");
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: ask\n");
  if (reportsNoFollowLimit(root)) {
    assert.throws(() => loadRepositoryConfig(child), /canonical Git worktree root/);
    return;
  }
  assert.deepEqual(loadRepositoryConfig(root), {
    file,
    config: { version: 1, rules: [{ id: "demo-worker-dispatch", decide: "ask", origin: { file, line: 4, column: 13 } }] },
  });
  assert.throws(() => loadRepositoryConfig(child), /canonical Git worktree root/);
  const ordinary = fs.mkdtempSync(path.join(os.tmpdir(), "awb-non-worktree-"));
  t.after(() => fs.rmSync(ordinary, { recursive: true, force: true }));
  assert.throws(() => loadRepositoryConfig(ordinary), /Git worktree/);

  const linked = path.join(parent, "linked");
  const added = spawnSync("git", ["-C", parent, "worktree", "add", "--detach", linked, "HEAD"], { encoding: "utf8" });
  assert.equal(added.status, 0, added.stderr);
  fs.writeFileSync(path.join(linked, ".awb.yml"), "version: 1\n");
  if (reportsNoFollowLimit(linked)) return;
  assert.deepEqual(loadRepositoryConfig(linked), { file: path.join(linked, ".awb.yml"), config: { version: 1, rules: [] } });
});

test("keeps the legacy demo loader's explicit-directory behavior", (t) => {
  const root = tempDirectory(t);
  const child = path.join(root, "child");
  fs.mkdirSync(child);
  const file = path.join(child, ".awb.yml");
  fs.writeFileSync(file, "rules: {mode: ask}\n");
  assert.deepEqual(loadLegacyRepositoryConfig(child), { file, config: { rules: { mode: "ask" } } });
});

test("rejects invalid, missing and non-directory roots", (t) => {
  for (const invalid of [undefined, "", 42]) {
    assert.throws(() => loadRepositoryConfig(invalid), { name: "TypeError", message: /explicit path/ });
  }

  const parent = tempDirectory(t);
  const missing = path.join(parent, "missing");
  assert.throws(() => loadRepositoryConfig(missing), (error) => {
    assert.ok(error instanceof RepositoryConfigError);
    assert.equal(error.file, missing);
    assert.match(error.message, /existing Git worktree directory/);
    assert.equal(error.cause.code, "ENOENT");
    return true;
  });
  const file = path.join(parent, "regular-file");
  fs.writeFileSync(file, "");
  assert.throws(() => loadRepositoryConfig(file), {
    name: "RepositoryConfigError",
    file,
    message: /existing Git worktree directory/,
  });
});

test("rejects a directory at the config path", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.mkdirSync(file);
  assert.throws(() => loadRepositoryConfig(root), {
    name: "RepositoryConfigError",
    file,
    message: /must be a regular file/,
  });
});

for (const dangling of [false, true]) {
  test(`rejects a ${dangling ? "dangling" : "live"} config symlink`, (t) => {
    const root = tempDirectory(t);
    const file = path.join(root, ".awb.yml");
    const target = path.join(root, "target.yml");
    if (!dangling) fs.writeFileSync(target, "version: 1\n");
    try {
      fs.symlinkSync(target, file, "file");
    } catch (error) {
      if (!["EACCES", "EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) throw error;
      t.skip(`File symlink creation is unavailable (${error.code})`);
      return;
    }
    assert.throws(() => loadRepositoryConfig(root), {
      name: "RepositoryConfigError",
      file,
      message: /must not be a symbolic link/,
    });
  });
}

test("returns an empty result when the optional config is absent", (t) => {
  assert.equal(loadRepositoryConfig(tempDirectory(t)), null);
});

test("reports YAML duplicate-key locations", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules: []\nrules: []\n");
  if (reportsNoFollowLimit(root)) return;
  assertDiagnostic(file, 3, 1, /Map keys must be unique/, () => loadRepositoryConfig(root));
});

test("rejects unknown keys, includes, and exceptions at their source positions", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\n");
  if (reportsNoFollowLimit(root)) return;
  for (const [source, line, column, message] of [
    ["version: 1\ninclude: x.yml\n", 2, 1, /include is not supported/],
    ["version: 1\nextends: x.yml\n", 2, 1, /extends is not supported/],
    ["version: 1\nexceptions: []\n", 2, 1, /exceptions are not supported/],
    ["version: 1\nextra: true\n", 2, 1, /unknown configuration key extra/],
    ["version: 1\nrules: [{id: x, decide: ask, action: shell}]\n", 2, 30, /unknown rule key action/],
    ["version: 1\npolicy: {other: 1}\n", 2, 10, /unknown policy key other/],
  ]) {
    fs.writeFileSync(file, source);
    assertDiagnostic(file, line, column, message, () => loadRepositoryConfig(root));
  }
});

test("keeps provenance on normalized rule and policy values", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: deny\npolicy:\n  max_auto_rework: 1\n");
  if (reportsNoFollowLimit(root)) return;
  assert.deepEqual(loadRepositoryConfig(root), {
    file,
    config: {
      version: 1,
      rules: [{ id: "demo-worker-dispatch", decide: "deny", origin: { file, line: 4, column: 13 } }],
      policy: { max_auto_rework: 1, origin: { file, line: 6, column: 20 } },
    },
  });
});

test("rejects duplicate rule IDs and invalid versions", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: x\n    decide: ask\n  - id: x\n    decide: deny\n");
  if (reportsNoFollowLimit(root)) return;
  assertDiagnostic(file, 5, 9, /duplicate rule id x/, () => loadRepositoryConfig(root));
  fs.writeFileSync(file, "version: 2\n");
  assertDiagnostic(file, 1, 10, /version must be 1/, () => loadRepositoryConfig(root));
});

function userPolicy() {
  return {
    rules: [
      { id: "synthetic-shell", on: "tool", match: { tool: "shell" }, decide: "ask", origin: { file: "user.yml", line: 4, column: 5 } },
      { id: "synthetic-block", on: "command", match: { command: "rm" }, decide: "deny", origin: { file: "user.yml", line: 8, column: 5 } },
    ],
    policy: { max_auto_rework: 2, origin: { file: "user.yml", line: 12, column: 3 } },
  };
}

test("resolves stricter rules and retry limits with repository and shadowed origins", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  const before = structuredClone(user);
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\npolicy:\n  max_auto_rework: 1\n");

  const resolved = resolveRepositoryPolicy(root, user);
  assert.deepEqual(user, before);
  assert.deepEqual(resolved.rules[0], {
    ...before.rules[0], decide: "deny", origin: { file, line: 4, column: 13 },
    reason: "repository policy tightens ask to deny",
    shadowed: { decide: "ask", origin: before.rules[0].origin },
  });
  assert.deepEqual(resolved.rules[1], { ...before.rules[1], origin: before.rules[1].origin, reason: "user layer" });
  assert.equal(resolved.policy.max_auto_rework, 1);
  assert.deepEqual(resolved.policy.origin, { file, line: 6, column: 20 });
  assert.deepEqual(resolved.policy, {
    max_auto_rework: 1, origin: { file, line: 6, column: 20 },
    reason: "repository policy lowers max_auto_rework from 2 to 1",
    shadowed: { max_auto_rework: 2, origin: before.policy.origin },
  });
});

test("equal values are no-ops retaining user origins and a lower retry limit is accepted", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  fs.writeFileSync(file, "version: 1\nrules: [{id: synthetic-shell, decide: ask}]\npolicy: {max_auto_rework: 2}\n");
  const resolved = resolveRepositoryPolicy(root, user);
  assert.deepEqual(resolved.rules[0], { ...user.rules[0], origin: user.rules[0].origin, reason: "user layer" });
  assert.deepEqual(resolved.policy, { max_auto_rework: 2, origin: user.policy.origin, reason: "user layer" });

  fs.writeFileSync(file, "version: 1\npolicy: {max_auto_rework: 0}\n");
  assert.equal(resolveRepositoryPolicy(root, user).policy.max_auto_rework, 0);
});

test("an absent repository config keeps user values and origins", (t) => {
  const root = tempDirectory(t);
  const user = userPolicy();
  const resolved = resolveRepositoryPolicy(root, user);
  assert.equal(resolved.rules[0].decide, "ask");
  assert.deepEqual(resolved.rules[0].origin, user.rules[0].origin);
  assert.equal(resolved.policy.max_auto_rework, 2);
  assert.deepEqual(resolved.policy.origin, user.policy.origin);
});

test("rejects loosening, unsupported decisions, and raised retry limits at exact positions", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  const cases = [
    ["version: 1\nrules:\n  - id: synthetic-block\n    decide: ask\n", 4, 13, /loosens user decision deny/],
    ["version: 1\nrules:\n  - id: synthetic-block\n    decide: allow\n", 4, 13, /loosens user decision deny/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    decide: allow\n", 4, 13, /loosens user decision ask/],
    ["version: 1\nrules:\n  - id: synthetic-block\n    decide: warn\n", 4, 13, /unsupported decision warn/],
    ["version: 1\npolicy:\n  max_auto_rework: 3\n", 3, 20, /cannot exceed/],
  ];
  for (const [source, line, column, message] of cases) {
    fs.writeFileSync(file, source);
    assertDiagnostic(file, line, column, message, () => resolveRepositoryPolicy(root, user));
  }
});

test("rejects duplicate and unknown rule IDs, matcher changes, and user-only authority keys", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  for (const [source, line, column, message] of [
    ["version: 2\n", 1, 10, /version must be 1/],
    ["version: 1\nrules:\n  - id: missing\n    decide: deny\n", 3, 9, /unknown rule id missing/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\n  - id: synthetic-shell\n    decide: deny\n", 5, 9, /duplicate rule id synthetic-shell/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    on: command\n    decide: deny\n", 4, 5, /unknown rule key on/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    match: {tool: command}\n    decide: deny\n", 4, 5, /unknown rule key match/],
    ["version: 1\npolicy:\n  exceptions: []\n", 3, 3, /exceptions are user-only/],
    ["version: 1\nexceptions: []\n", 2, 1, /exceptions are user-only/],
    ["version: 1\npolicy:\n  authority: true\n", 3, 3, /unknown policy key authority/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    authority: true\n", 4, 5, /unknown rule key authority/],
  ]) {
    fs.writeFileSync(file, source);
    assertDiagnostic(file, line, column, message, () => resolveRepositoryPolicy(root, user));
  }
});

test("rejects malformed schema nodes and missing values at their keys", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  for (const [source, line, column, message] of [
    ["version: 1\npolicy: !!set { max_auto_rework: null }\n", 2, 15, /ordinary mapping/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    decide:\n", 4, 5, /must have a value/],
    ["version: 1\nrules:\n  - id:\n    decide: deny\n", 3, 5, /must have a value/],
    ["version: 1\npolicy:\n  max_auto_rework:\n", 3, 3, /must have a value/],
    ["version: 1\npolicy:\n", 2, 1, /must have a value/],
  ]) {
    fs.writeFileSync(file, source);
    assertDiagnostic(file, line, column, message, () => resolveRepositoryPolicy(root, user));
  }
});

test("repository retry override needs an explicit user retry limit and failures do not mutate the layer", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  delete user.policy.max_auto_rework;
  const before = structuredClone(user);
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\n");
  const rulesOnly = resolveRepositoryPolicy(root, user);
  assert.deepEqual(rulesOnly.rules[0], {
    ...user.rules[0],
    decide: "deny",
    origin: { file, line: 4, column: 13 },
    reason: "repository policy tightens ask to deny",
    shadowed: { decide: "ask", origin: user.rules[0].origin },
  });
  assert.deepEqual(rulesOnly.policy, { origin: user.policy.origin, reason: "user layer" });
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\npolicy:\n  max_auto_rework: 1\n");
  assertDiagnostic(file, 6, 20, /requires an explicit user retry limit/, () => resolveRepositoryPolicy(root, user));
  assert.deepEqual(user, before);
});

test("repository retry winner carries its reason and invalid mixed config returns no partial result", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\npolicy:\n  max_auto_rework: 1\n");
  const resolved = resolveRepositoryPolicy(root, user);
  assert.equal(resolved.policy.reason, "repository policy lowers max_auto_rework from 2 to 1");
  assert.deepEqual(resolved.rules[0].shadowed, { decide: "ask", origin: user.rules[0].origin });
  const before = structuredClone(user);
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\n  - id: synthetic-block\n    decide: allow\n");
  assertDiagnostic(file, 6, 13, /loosens user decision deny/, () => resolveRepositoryPolicy(root, user));
  assert.deepEqual(user, before);
});

test("repository may tighten allow to ask or deny", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  user.rules[0].decide = "allow";
  for (const decide of ["ask", "deny"]) {
    fs.writeFileSync(file, `version: 1\nrules: [{id: synthetic-shell, decide: ${decide}}]\n`);
    const resolved = resolveRepositoryPolicy(root, user);
    assert.equal(resolved.rules[0].decide, decide);
    assert.equal(resolved.rules[0].shadowed.decide, "allow");
    assert.deepEqual(resolved.rules[0].origin, { file, line: 2, column: 39 });
  }
});
