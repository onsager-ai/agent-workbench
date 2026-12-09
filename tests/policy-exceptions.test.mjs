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
  assert.equal(status({ thread: "other" }), "scope-mismatched");
  assert.equal(fs.existsSync(stateDirectory), false);

  for (const approval of [
    "https://forge.example.org/group/project/merge_requests/42#note_123",
    "t3-thread://v2/test-environment/mcp%3Alaunch%3Atest",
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
    { approval: "https://github.com@example.org/example/project/pull/42#issuecomment-123" },
    { approval: "https://forge.example.org/" },
    { approval: "https://forge.example.org/project/../reviews/42" },
    { approval: "https://forge.example.org/reviews/4 2" },
    { approval: "t3-thread://v2" },
    { approval: "t3-thread://v2/no-thread" },
    { approval: "t3-thread://v2/environment/" },
    { expires_at: "2017-12-31T23:59:60Z" },
    { expires_at: "2016-12-31T12:59:60Z" },
    { approval: "http://forge.example.org/reviews/42" },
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
