import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadRepositoryConfig, RepositoryConfigError } from "../skills/workbench-setup/scripts/repository-config.mjs";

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
