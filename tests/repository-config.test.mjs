import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { loadRepositoryConfig, loadRepositoryConfigV04, RepositoryConfigError } from "../skills/workbench-setup/scripts/repository-config.mjs";
import { resolveRepositoryPolicy } from "../skills/workbench-setup/scripts/policy-resolver.mjs";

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
  assert.deepEqual(loadRepositoryConfigV04(root), {
    file,
    config: { version: 1, rules: [{ id: "demo-worker-dispatch", decide: "ask", origin: { file, line: 4, column: 13 } }] },
  });
  assert.throws(() => loadRepositoryConfigV04(child), /canonical Git worktree root/);
  assert.throws(() => loadRepositoryConfigV04(parent), /Git worktree/);

  const committed = spawnSync("git", [
    "-C", root, "-c", "user.name=AWB tests", "-c", "user.email=awb@example.invalid",
    "commit", "--quiet", "--allow-empty", "-m", "fixture",
  ], { encoding: "utf8" });
  assert.equal(committed.status, 0, committed.stderr);
  const linked = path.join(parent, "linked");
  const added = spawnSync("git", ["-C", root, "worktree", "add", "--detach", linked, "HEAD"], { encoding: "utf8" });
  assert.equal(added.status, 0, added.stderr);
  assert.equal(loadRepositoryConfigV04(linked), null);
  fs.writeFileSync(path.join(linked, ".awb.yml"), "version: 1\n");
  assert.deepEqual(loadRepositoryConfigV04(linked), { file: path.join(linked, ".awb.yml"), config: { version: 1, rules: [] } });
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
  assert.equal(loadRepositoryConfigV04(root), null);
  process.env.GIT_WORK_TREE = ordinary;
  assert.throws(() => loadRepositoryConfigV04(ordinary), /Git worktree/);
});

test("v0.4 rejects invalid, missing and non-directory roots", (t) => {
  for (const invalid of [undefined, "", 42]) {
    assert.throws(() => loadRepositoryConfigV04(invalid), { name: "TypeError", message: /explicit path/ });
  }

  const parent = worktreeFixture(t);
  const missing = path.join(parent, "missing");
  assert.throws(() => loadRepositoryConfigV04(missing), (error) => {
    assert.ok(error instanceof RepositoryConfigError);
    assert.equal(error.file, missing);
    assert.match(error.message, /existing Git worktree directory/);
    assert.equal(error.cause.code, "ENOENT");
    return true;
  });
  const file = path.join(parent, "regular-file");
  fs.writeFileSync(file, "");
  assert.throws(() => loadRepositoryConfigV04(file), {
    name: "RepositoryConfigError",
    file,
    message: /existing Git worktree directory/,
  });
});

test("v0.4 rejects a directory at the config path", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  fs.mkdirSync(file);
  assert.throws(() => loadRepositoryConfigV04(root), {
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
    assert.throws(() => loadRepositoryConfigV04(root), {
      name: "RepositoryConfigError",
      file,
      message: /must not be a symbolic link/,
    });
  });
}

test("returns an empty result when the optional config is absent", (t) => {
  const suppliedRoot = tempDirectory(t);
  worktreeFixture(t, suppliedRoot);
  assert.equal(loadRepositoryConfigV04(suppliedRoot), null);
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
  assert.throws(() => loadRepositoryConfigV04(root), {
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
  assert.deepEqual(loadRepositoryConfigV04(root), { file, config: { version: 1, rules: [] } });

  fs.appendFileSync(file, " ");
  const read = t.mock.method(fs, "readSync");
  assert.throws(() => loadRepositoryConfigV04(root), {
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
  assert.throws(() => loadRepositoryConfigV04(root), {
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
  assertDiagnostic(file, 3, 1, /duplicate mapping key$/, () => loadRepositoryConfigV04(root));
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
    assertDiagnostic(file, line, column, message, () => loadRepositoryConfigV04(root));
  }
});

test("keeps provenance on normalized rule and policy values", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: demo-worker-dispatch\n    decide: deny\npolicy:\n  max_auto_rework: 1\n");
  assert.deepEqual(loadRepositoryConfigV04(root), {
    file,
    config: {
      version: 1,
      rules: [{ id: "demo-worker-dispatch", decide: "deny", origin: { file, line: 4, column: 13 } }],
      policy: { max_auto_rework: 1, origin: { file, line: 6, column: 20 } },
    },
  });
});

test("rejects duplicate rule IDs and invalid versions", (t) => {
  const root = worktreeFixture(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "version: 1\nrules:\n  - id: x\n    decide: ask\n  - id: x\n    decide: deny\n");
  assertDiagnostic(file, 5, 9, /duplicate rule id$/, () => loadRepositoryConfigV04(root));
  fs.writeFileSync(file, "version: 2\n");
  assertDiagnostic(file, 1, 10, /version must be 1/, () => loadRepositoryConfigV04(root));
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
    assert.throws(() => loadRepositoryConfigV04(root), (error) => {
      assert.ok(error instanceof RepositoryConfigError);
      assert.equal(error.file, file);
      assert.ok(error.line > 0 && error.column > 0);
      assert.equal(error.message, `${file}:${error.line}:${error.column}: ${message}`);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test("loads the direct root config and ignores nearby configs even when it is absent", (t) => {
  const parent = tempDirectory(t);
  const root = path.join(parent, "repo");
  const child = path.join(root, "child");
  const file = path.join(root, ".awb.yml");
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(path.join(parent, ".awb.yml"), "extends: rejected-if-read.yml\n");
  fs.writeFileSync(path.join(child, ".awb.yml"), "extends: rejected-if-read.yml\n");
  fs.writeFileSync(file, "rules:\n  mode: ask\n");

  const suppliedRoot = path.relative(process.cwd(), child) + path.sep + "..";
  assert.deepEqual(loadRepositoryConfig(suppliedRoot), { file, config: { rules: { mode: "ask" } } });
  fs.unlinkSync(file);
  assert.equal(loadRepositoryConfig(suppliedRoot), null);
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
    assert.match(error.message, /existing directory/);
    assert.equal(error.cause.code, "ENOENT");
    return true;
  });
  const file = path.join(parent, "regular-file");
  fs.writeFileSync(file, "");
  assert.throws(() => loadRepositoryConfig(file), {
    name: "RepositoryConfigError",
    file,
    message: /existing directory/,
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

test("preserves the v0.3 diagnostic and cause for an inaccessible repository root", (t) => {
  const root = tempDirectory(t);
  const cause = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const statSync = fs.statSync;
  t.mock.method(fs, "statSync", (requested, ...args) => {
    if (requested === root) throw cause;
    return statSync(requested, ...args);
  });
  assert.throws(() => loadRepositoryConfig(root), {
    name: "RepositoryConfigError",
    file: root,
    message: `${root}: could not stat repository root: permission denied`,
    cause,
  });
});

for (const dangling of [false, true]) {
  test(`rejects a ${dangling ? "dangling" : "live"} config symlink`, (t) => {
    const root = tempDirectory(t);
    const file = path.join(root, ".awb.yml");
    const target = path.join(root, "target.yml");
    if (!dangling) fs.writeFileSync(target, "mode: ask\n");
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

test("preserves the config path and original cause when the file disappears before reading", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "mode: ask\n");
  const cause = Object.assign(new Error("file disappeared"), { code: "ENOENT" });
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (requested, ...args) => {
    if (requested === file) throw cause;
    return readFileSync(requested, ...args);
  });

  assert.throws(() => loadRepositoryConfig(root), (error) => {
    assert.ok(error instanceof RepositoryConfigError);
    assert.equal(error.file, file);
    assert.equal(error.message, `${file}: could not read repository config: file disappeared`);
    assert.equal(error.cause, cause);
    return true;
  });
});

test("reports the YAML parser's position for a duplicate key", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "rules:\n  mode: ask\n  mode: deny\n");
  assertDiagnostic(file, 3, 3, /Map keys must be unique/, () => loadRepositoryConfig(root));
});

test("reports each inheritance directive at its key even with an empty value", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  for (const [key, value] of [["extends", " []"], ["include", ""], ["includes", " {}"]]) {
    fs.writeFileSync(file, `name: local\nrules: {}\n"${key}":${value}\n`);
    assertDiagnostic(file, 3, 1, new RegExp(`${key} is not supported`), () => loadRepositoryConfig(root));
  }
  fs.writeFileSync(file, "name: &directive extends\nrules: {}\n? *directive\n: []\n");
  assertDiagnostic(file, 3, 3, /extends is not supported/, () => loadRepositoryConfig(root));
});

test("rejects inheritance directives added by YAML merges at the mapping position", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "%YAML 1.1\n---\nrules: {}\n<<: { extends: [] }\n");
  assertDiagnostic(file, 3, 1, /extends is not supported/, () => loadRepositoryConfig(root));
  fs.writeFileSync(file, "%YAML 1.1\n---\nrules: &defaults { include: null }\n<<: *defaults\n");
  assertDiagnostic(file, 3, 1, /include is not supported/, () => loadRepositoryConfig(root));
  fs.writeFileSync(file, "# rules\nrules: &defaults { includes: {} }\n!!merge <<: [{ mode: ask }, *defaults]\n");
  assertDiagnostic(file, 2, 1, /includes is not supported/, () => loadRepositoryConfig(root));
});

test("allows ordinary merges and nested keys with directive names", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "!!merge <<: { mode: ask }\nrules: { extends: [], include: null, includes: {} }\n");
  assert.deepEqual(loadRepositoryConfig(root), {
    file,
    config: { mode: "ask", rules: { extends: [], include: null, includes: {} } },
  });
});

test("requires a mapping and reports its source position", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "");
  assertDiagnostic(file, 1, 1, /configuration must be a mapping/, () => loadRepositoryConfig(root));
  fs.writeFileSync(file, "# rules\n- mode: ask\n");
  assertDiagnostic(file, 2, 1, /configuration must be a mapping/, () => loadRepositoryConfig(root));
  fs.writeFileSync(file, "# rules\n!!set { mode: null }\n");
  assertDiagnostic(file, 2, 7, /configuration must be a mapping/, () => loadRepositoryConfig(root));
  fs.writeFileSync(file, "{}\n");
  assert.deepEqual(loadRepositoryConfig(root), { file, config: {} });
});

test("adds source context to YAML conversion failures", (t) => {
  const root = tempDirectory(t);
  const file = path.join(root, ".awb.yml");
  fs.writeFileSync(file, "mode: *undefined\n");
  assertDiagnostic(file, 1, 1, /could not convert YAML: Unresolved alias/, () => loadRepositoryConfig(root));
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
