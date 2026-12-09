import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readPolicyExceptions } from "../skills/workbench-setup/scripts/policy-exceptions.mjs";

test("exception reader validates local inputs before evaluating scope and expiry", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "awb-exceptions-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "exceptions.yml");
  const stateDirectory = path.join(directory, "state");
  const now = Date.parse("2026-12-01T00:00:00Z");
  const expires_at = "2026-12-01T00:00:00.0001+00:00";
  const common = { id: "exception-a", rule: "test-rule", host: "test-host", thread: "mcp:launch:test",
    approval: "https://github.com/example/project/issues/42#issuecomment-123", uses: 1, expires_at };
  const options = { rules: [{ id: "test-rule" }], stateDirectory, host: "test-host", thread: "mcp:launch:test", now };
  const write = (exceptions) => fs.writeFileSync(file, JSON.stringify({ version: 1, exceptions }));
  const read = (scope) => readPolicyExceptions(file, { ...options, ...scope });
  const status = (scope) => read(scope)[0].status;

  assert.equal(read(), undefined);
  write([common]);
  assert.equal(status(), "active");
  assert.equal(status({ now: now + 1 }), "expired");
  assert.equal(status({ host: "TEST-HOST" }), "scope-mismatched");
  assert.equal(status({ thread: undefined }), "scope-mismatched");
  assert.equal(read({ thread: undefined })[0].reason, "no thread context");
  assert.equal(read({ host: "TEST-HOST", thread: undefined })[0].reason, undefined);
  assert.equal(status({ thread: "other" }), "scope-mismatched");
  assert.equal(read({ thread: "other" })[0].reason, undefined);
  assert.equal(fs.existsSync(stateDirectory), false);

  for (const approval of [
    "https://github.com/Example_org/project.name-1/issues/42",
    "https://github.com/example/.github/pull/42",
    "https://github.com/example/project/pull/42",
    "https://github.com/example/project/pull/42#pullrequestreview-123",
    "t3-thread://v2/test%3Aenvironment/mcp%3alaunch%3Atest",
    "t3-thread://v2/test-environment/mcp:launch:test",
  ]) {
    write([{ ...common, approval }]);
    assert.equal(status(), "active", approval);
  }

  write([{ ...common, expires_at: "2016-12-31T23:59:60.5+00:00" }]);
  const midnight = Date.parse("2017-01-01T00:00:00Z");
  assert.equal(status({ now: midnight - 1 }), "active");
  assert.equal(status({ now: midnight }), "expired");

  for (const fields of [
    { id: "../elsewhere" }, { id: "nul" }, { rule: "missing-rule" }, { host: "*" },
    { thread: "" }, { thread: "a b" }, { thread: null },
    { uses: undefined }, { uses: "1" }, { uses: 0 }, { uses: -1 }, { uses: 1.5 }, { uses: 2 ** 53 },
    { expires_at: undefined }, { expires_at: "2026-11-31T00:00:00Z" },
    { expires_at: "2026-12-01T24:00:00Z" }, { expires_at: "2026-12-01T00:00:00" },
    { expires_at: "2026-12-01T01:00:00+01:00" }, { expires_at: "2026-12-01T00:00:00-00:00" },
    { approval: "https://forge.example.org/example/project/pull/42" },
    { approval: "http://github.com/example/project/pull/42" },
    { approval: "https://user@github.com/example/project/pull/42" },
    { approval: "https://github.com/./project/pull/42" },
    { approval: "https://github.com/../project/pull/42" },
    { approval: "https://github.com/example/./issues/42" },
    { approval: "https://github.com/example/../issues/42" },
    { approval: "https://github.com/example/proj%2Gect/pull/42" },
    { approval: "https://github.com/example/project/pull/42/files" },
    { approval: "https://github.com/example/project/pull/42?tab=files" },
    { approval: "https://github.com/example/project/pull/0" },
    { approval: "https://github.com/example/project/issues/42#issuecomment-0" },
    { approval: "https://github.com/example/project/issues/42#other-123" },
    { approval: "https://github.com/example/project/pull/42\n" },
    { approval: "t3-thread://user@v2/env/thread" },
    { approval: "t3-thread://v2/env/thread/extra" },
    { approval: "t3-thread://v2/env/thread?view=activity" },
    { approval: "t3-thread://v2/env/thread#message" },
    { approval: "t3-thread://v2/env%2G/thread" },
    { approval: "t3-thread://v2/env/thread%2" },
    { approval: "t3-thread://v2/env/thread%" },
    { approval: "t3-thread://v2" },
    { approval: "t3-thread://v2/no-thread" },
    { approval: "t3-thread://v2//thread" },
    { approval: "t3-thread://v2/environment/" },
    { expires_at: "2017-12-31T23:59:60Z" },
    { expires_at: "2016-12-31T12:59:60Z" },
  ]) {
    write([{ ...common, ...fields }]);
    assert.equal(status(), "invalid", JSON.stringify(fields));
  }
  write([common, common]);
  assert.deepEqual(read().map((entry) => entry.status), ["invalid", "invalid"]);

  const source = JSON.stringify({ version: 1, exceptions: [common] });
  fs.writeFileSync(file, source.replace('"uses":1', '"uses":1.0'));
  assert.equal(status(), "invalid");
  fs.writeFileSync(file, source.replace('"uses":1', '"uses":1,"uses":2'));
  assert.equal(status(), "invalid");

  write([common]);
  const claims = path.join(stateDirectory, "exception-claims", "v1", common.id);
  fs.mkdirSync(path.join(claims, "1"), { recursive: true });
  assert.equal(status(), "exhausted");
  assert.equal(status({ thread: undefined }), "scope-mismatched");
  assert.equal(status({ now: now + 1 }), "expired");
  fs.writeFileSync(path.join(claims, "2"), "");
  assert.equal(status({ now: now + 1 }), "invalid");
});
