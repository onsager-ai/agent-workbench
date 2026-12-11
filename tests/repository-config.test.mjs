import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parseV04Config, readRepositoryConfigSource, RepositoryConfigError, resolveRepositoryRoot } from "../skills/workbench-setup/scripts/repository-config.mjs";
import { resolveRepositoryPolicy } from "../skills/workbench-setup/scripts/policy-resolver.mjs";

function loadLegacyFixture(repositoryRoot) {
  const file = path.join(resolveRepositoryRoot(repositoryRoot), ".awb.yml");
  const source = readRepositoryConfigSource(file);
  return source === null ? null : { file, config: parseV04Config(source, file) };
}

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "awb-repository-config-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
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

function worktreeFixture(t, directory = tempDirectory(t)) {
  const root = fs.realpathSync.native(directory);
  const initialized = spawnSync("git", ["-C", root, "init", "--quiet"], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  return root;
}

test("loads only a canonical worktree root, including a linked worktree", (t) => {
  const parent = fs.realpathSync.native(tempDirectory(t));
  const child = path.join(parent, "repo", "child");
  fs.mkdirSync(child, { recursive: true });
  const root = worktreeFixture(t, path.dirname(child));
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: ask\n");
  assert.deepEqual(loadLegacyFixture(root), {
    file,
    config: {
      version: 1,
      rules: [{
        id: "demo-worker-dispatch", decide: "ask",
        idOrigin: { file, line: 3, column: 9 },
        origin: { file, line: 4, column: 13 },
      }],
    },
  });
  assert.throws(() => loadLegacyFixture(child), /canonical Git worktree root/);
  assert.throws(() => loadLegacyFixture(parent), /Git worktree/);

  const committed = spawnSync("git", [
    "-C", root, "-c", "user.name=AWB tests", "-c", "user.email=awb@example.invalid",
    "commit", "--quiet", "--allow-empty", "-m", "fixture",
  ], { encoding: "utf8" });
  assert.equal(committed.status, 0, committed.stderr);
  const linked = path.join(parent, "linked");
  const added = spawnSync("git", ["-C", root, "worktree", "add", "--detach", linked, "HEAD"], { encoding: "utf8" });
  assert.equal(added.status, 0, added.stderr);
  assert.equal(loadLegacyFixture(linked), null);
  fs.writeFileSync(path.join(linked, ".awb.yml"), "version: 1\n");
  assert.deepEqual(loadLegacyFixture(linked), { file: path.join(linked, ".awb.yml"), config: { version: 1, rules: [] } });
});

test("v0.4 determines the worktree from the explicit root despite inherited Git overrides", (t) => {
  const root = worktreeFixture(t);
  const other = worktreeFixture(t);
  const ordinary = tempDirectory(t);
  const gitDirectory = path.join(other, ".git");
  const overrides = {
    GIT_DIR: gitDirectory,
    GIT_WORK_TREE: other,
    GIT_COMMON_DIR: gitDirectory,
    GIT_INDEX_FILE: path.join(gitDirectory, "index"),
    GIT_OBJECT_DIRECTORY: path.join(gitDirectory, "objects"),
  };
  const originals = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, original] of Object.entries(originals)) {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
  });
  Object.assign(process.env, overrides);
  assert.equal(loadLegacyFixture(root), null);
  process.env.GIT_WORK_TREE = ordinary;
  assert.throws(() => loadLegacyFixture(ordinary), /Git worktree/);
});

test("v0.4 rejects invalid, missing and non-directory roots", (t) => {
  for (const invalid of [undefined, "", 42]) {
    assert.throws(() => loadLegacyFixture(invalid), { name: "TypeError", message: /explicit path/ });
  }

  const parent = worktreeFixture(t);
  const missing = path.join(parent, "missing");
  assert.throws(() => loadLegacyFixture(missing), (error) => {
    assert.ok(error instanceof RepositoryConfigError);
    assert.equal(error.file, missing);
    assert.match(error.message, /existing Git worktree directory/);
    assert.equal(error.cause.code, "ENOENT");
    return true;
  });
  const file = path.join(parent, "regular-file");
  fs.writeFileSync(file, "");
  assert.throws(() => loadLegacyFixture(file), {
    name: "RepositoryConfigError",
    file,
    message: /existing Git worktree directory/,
  });
});

test("Git discovery timeout leaves the upstream policy in effect", { skip: process.platform === "win32" }, (t) => {
  const root = worktreeFixture(t);
  const user = userPolicy();
  const upstream = resolveRepositoryPolicy(root, user);
  fs.writeFileSync(path.join(root, ".awb.yml"), "version: 1\npolicy:\n  max_auto_rework: 0\n");
  const bin = tempDirectory(t);
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  assert.deepEqual(resolveRepositoryPolicy(root, user), upstream);
});

test("v0.4 rejects a directory at the config path", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  fs.mkdirSync(file);
  assert.throws(() => loadLegacyFixture(root), {
    name: "RepositoryConfigError",
    file,
    message: /must be a regular file/,
  });
});

for (const dangling of [false, true]) {
  test(`v0.4 rejects a ${dangling ? "dangling" : "live"} config symlink`, (t) => {
    const root = worktreeFixture(t);
    const file = path.join(root, ".awb.yml");
    const target = path.join(root, "target.yml");
    if (!dangling) fs.writeFileSync(target, "version: 1\n");
    try {
      fs.symlinkSync(target, file, "file");
    } catch (error) {
      if (!["EACCES", "EPERM"].includes(error.code)) throw error;
      t.skip(`The host forbids creating file symlinks (${error.code})`);
      return;
    }
    assert.throws(() => loadLegacyFixture(root), {
      name: "RepositoryConfigError",
      file,
      message: /must not be a symbolic link/,
    });
  });
}

test("ignores nearby configs when the optional root config is absent", (t) => {
  const parent = fs.realpathSync.native(tempDirectory(t));
  const child = path.join(parent, "repo", "child");
  fs.mkdirSync(child, { recursive: true });
  const root = worktreeFixture(t, path.dirname(child));
  for (const directory of [parent, child]) {
    fs.writeFileSync(path.join(directory, ".awb.yml"), "version: 1\n");
  }
  assert.equal(loadLegacyFixture(path.join(child, "..")), null);
});

test("v0.4 opens without blocking and checks that the opened entry is regular on POSIX", { skip: process.platform === "win32" }, (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\n");
  const openSync = fs.openSync;
  t.mock.method(fs, "openSync", (requested, flags, ...args) => {
    if (requested !== file) return openSync(requested, flags, ...args);
    assert.equal(flags & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW);
    assert.equal(flags & fs.constants.O_NONBLOCK, fs.constants.O_NONBLOCK);
    return openSync(root, flags, ...args);
  });
  assert.throws(() => loadLegacyFixture(root), {
    name: "RepositoryConfigError",
    file,
    message: /must be a regular file/,
  });
});

test("v0.4 loads exactly 64 KiB and rejects a larger file before reading", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  const limit = 64 * 1024;
  const source = "version: 1\n#".padEnd(limit, " ");
  fs.writeFileSync(file, source);
  assert.deepEqual(loadLegacyFixture(root), { file, config: { version: 1, rules: [] } });

  fs.appendFileSync(file, " ");
  const read = t.mock.method(fs, "readSync");
  assert.throws(() => loadLegacyFixture(root), {
    name: "RepositoryConfigError",
    file,
    message: `${file}: repository config exceeds 64 KiB`,
  });
  assert.equal(read.mock.callCount(), 0);
});

test("v0.4 bounds descriptor reads if the file grows after the size check", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  const limit = 64 * 1024;
  fs.writeFileSync(file, "version: 1\n#");
  const readSync = fs.readSync;
  let total = 0;
  t.mock.method(fs, "readSync", (descriptor, buffer, offset, length, position) => {
    if (total === 0) fs.appendFileSync(file, " ".repeat(limit));
    assert.ok(Number.isInteger(descriptor));
    assert.ok(length <= limit - total);
    const count = readSync(descriptor, buffer, offset, length, position);
    total += count;
    return count;
  });
  assert.throws(() => loadLegacyFixture(root), {
    name: "RepositoryConfigError",
    file,
    message: `${file}: repository config exceeds 64 KiB`,
  });
  assert.equal(total, limit);
});

test("reports YAML duplicate-key locations", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules: []\nrules: []\n");
  assertDiagnostic(file, 3, 1, /duplicate mapping key$/, () => loadLegacyFixture(root));
});

test("rejects unknown keys, includes, and exceptions at their source positions", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  for (const [source, line, column, message] of [
    ["version: 1\ninclude: x.yml\n", 2, 1, /include is not supported/],
    ["version: 1\nextends: x.yml\n", 2, 1, /extends is not supported/],
    ["version: 1\nexceptions: []\n", 2, 1, /exceptions are not supported/],
    ["version: 1\nextra: true\n", 2, 1, /unknown configuration key$/],
    ["version: 1\nrules: [{id: x, decide: ask, action: shell}]\n", 2, 30, /unknown rule key$/],
    ["version: 1\npolicy: {other: 1}\n", 2, 10, /unknown policy key$/],
  ]) {
    fs.writeFileSync(file, source);
    assertDiagnostic(file, line, column, message, () => loadLegacyFixture(root));
  }
});

test("keeps provenance on normalized rule and policy values", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: deny\npolicy:\n  max_auto_rework: 1\n");
  assert.deepEqual(loadLegacyFixture(root), {
    file,
    config: {
      version: 1,
      rules: [{
        id: "demo-worker-dispatch", decide: "deny",
        idOrigin: { file, line: 3, column: 9 },
        origin: { file, line: 4, column: 13 },
      }],
      policy: { max_auto_rework: 1, origin: { file, line: 6, column: 20 } },
    },
  });
});

test("rejects duplicate rule IDs and invalid versions", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: x\n    decide: ask\n  - id: x\n    decide: deny\n");
  assertDiagnostic(file, 5, 9, /duplicate rule id$/, () => loadLegacyFixture(root));
  fs.writeFileSync(file, "version: 2\n");
  assertDiagnostic(file, 1, 10, /version must be 1/, () => loadLegacyFixture(root));
});

test("v0.4 diagnostics omit source text, unknown keys, values and parser details", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  for (const [source, message] of [
    ["version: 1\nprivate-marker:\n", "unknown configuration key"],
    ["version: 1\nprivate-marker: 1\nprivate-marker: 2\n", "duplicate mapping key"],
    ["version: 1\nrules: [{id: x, decide: private-marker}]\n", "rule decide must be allow, ask, or deny"],
    ['version: 1\nrules: "\\qprivate-marker"\n', "invalid YAML"],
  ]) {
    fs.writeFileSync(file, source);
    assert.throws(() => loadLegacyFixture(root), (error) => {
      assert.ok(error instanceof RepositoryConfigError);
      assert.equal(error.file, file);
      assert.ok(error.line > 0 && error.column > 0);
      assert.equal(error.message, `${file}:${error.line}:${error.column}: ${message}`);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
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
  const root = worktreeFixture(t);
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
  const root = worktreeFixture(t);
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
  const root = worktreeFixture(t);
  const user = userPolicy();
  const resolved = resolveRepositoryPolicy(root, user);
  assert.equal(resolved.rules[0].decide, "ask");
  assert.deepEqual(resolved.rules[0].origin, user.rules[0].origin);
  assert.equal(resolved.policy.max_auto_rework, 2);
  assert.deepEqual(resolved.policy.origin, user.policy.origin);
});

test("rejects loosening, unsupported decisions, and raised retry limits at exact positions", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  const cases = [
    ["version: 1\nrules:\n  - id: synthetic-block\n    decide: ask\n", 4, 13, /decision weaker than the upstream rule$/],
    ["version: 1\nrules:\n  - id: synthetic-block\n    decide: allow\n", 4, 13, /decision weaker than the upstream rule$/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    decide: allow\n", 4, 13, /decision weaker than the upstream rule$/],
    ["version: 1\nrules:\n  - id: synthetic-block\n    decide: warn\n", 4, 13, /rule decide must be allow, ask, or deny$/],
    ["version: 1\npolicy:\n  max_auto_rework: 3\n", 3, 20, /exceeds the effective cap/],
  ];
  for (const [source, line, column, message] of cases) {
    fs.writeFileSync(file, source);
    assertDiagnostic(file, line, column, message, () => resolveRepositoryPolicy(root, user));
  }
});

test("rejects duplicate and unknown rule IDs, matcher changes, and user-only authority keys", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  for (const [source, line, column, message] of [
    ["version: 2\n", 1, 10, /version must be 1/],
    ["version: 1\nrules:\n  - id: missing\n    decide: deny\n", 3, 9, /unknown rule id$/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\n  - id: synthetic-shell\n    decide: deny\n", 5, 9, /duplicate rule id$/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    on: command\n    decide: deny\n", 4, 5, /unknown rule key$/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    match: {tool: command}\n    decide: deny\n", 4, 5, /unknown rule key$/],
    ["version: 1\npolicy:\n  exceptions: []\n", 3, 3, /exceptions are not supported in repository configuration$/],
    ["version: 1\nexceptions: []\n", 2, 1, /exceptions are not supported in repository configuration$/],
    ["version: 1\npolicy:\n  authority: true\n", 3, 3, /unknown policy key$/],
    ["version: 1\nrules:\n  - id: synthetic-shell\n    authority: true\n", 4, 5, /unknown rule key$/],
  ]) {
    fs.writeFileSync(file, source);
    assertDiagnostic(file, line, column, message, () => resolveRepositoryPolicy(root, user));
  }
});

test("rejects malformed schema nodes and missing values at their keys", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  for (const [source, line, column, message] of [
    ["version: 1\npolicy: !!set { max_auto_rework: null }\n", 2, 15, /policy must be a mapping$/],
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
  const root = worktreeFixture(t);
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
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  const user = userPolicy();
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\npolicy:\n  max_auto_rework: 1\n");
  const resolved = resolveRepositoryPolicy(root, user);
  assert.equal(resolved.policy.reason, "repository policy lowers max_auto_rework from 2 to 1");
  assert.deepEqual(resolved.rules[0].shadowed, { decide: "ask", origin: user.rules[0].origin });
  const before = structuredClone(user);
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: synthetic-shell\n    decide: deny\n  - id: synthetic-block\n    decide: allow\n");
  assertDiagnostic(file, 6, 13, /decision weaker than the upstream rule$/, () => resolveRepositoryPolicy(root, user));
  assert.deepEqual(user, before);
});

test("repository may tighten allow to ask or deny", (t) => {
  const root = worktreeFixture(t);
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
