import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deriveLocalEnrolments, identityMode, readLocalRoster, rosterStatus, setIdentityMode, syncRoster } from "../skills/workbench-setup/scripts/roster-sync.mjs";

const snapshot = (generation = 1) => Buffer.from(JSON.stringify({
  schema: "ostrom-roster/v1", generation, as_of: "2026-12-08T00:00:00Z", generated_at: "2026-12-08T00:00:00Z", lanes: [],
}));
function fixture(fn) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "awb-roster-sync-"));
  try { fn(home); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
const response = (status, stdout = Buffer.alloc(0), extra = {}) => ({ status, stdout, stderr: Buffer.alloc(0), ...extra });

test("sync accepts exact bytes and sends the generation ETag on the next call", () => fixture((home) => {
  const bytes = snapshot();
  let calls = 0;
  assert.equal(syncRoster(home, { run: (command, args, options) => {
    assert.equal(command, "ostrom");
    assert.deepEqual(args, ["roster", "snapshot"]);
    assert.equal(options.timeout, 5000);
    assert.equal(options.maxBuffer, 40961);
    calls += 1;
    return response(0, bytes);
  } }).generation, 1);
  assert.deepEqual(fs.readFileSync(path.join(home, ".local/state/agent-workbench/roster.json")), bytes);
  assert.equal(syncRoster(home, { run: (_command, args) => {
    assert.deepEqual(args, ["roster", "snapshot", "--if-none-match", '"ostrom-roster-v1-1"']);
    calls += 1;
    return response(3);
  } }).unchanged, true);
  assert.equal(calls, 2);
}));

test("failed exit codes and malformed candidates preserve accepted bytes and record the attempt", () => fixture((home) => {
  const good = snapshot();
  syncRoster(home, { run: () => response(0, good) });
  for (const result of [response(1), response(2), response(9), response(0, Buffer.from("{")), response(3, Buffer.from("unexpected")), response(null, undefined, { signal: "SIGTERM" })]) {
    assert.throws(() => syncRoster(home, { run: () => result }));
    assert.deepEqual(readLocalRoster(home).bytes, good);
    assert.ok(rosterStatus(home).roster_last_failure);
  }
  assert.throws(() => syncRoster(home, { run: () => response(0, Buffer.alloc(40961)) }));
  assert.deepEqual(readLocalRoster(home).bytes, good);
}));

test("missing, timed out, and ungrounded unchanged CLI outcomes fail visibly", () => fixture((home) => {
  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  assert.throws(() => syncRoster(home, { run: () => response(null, undefined, { error: missing }) }), /missing from PATH/);
  const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  assert.throws(() => syncRoster(home, { run: () => response(null, undefined, { error: timeout }) }), /ETIMEDOUT|timed out/i);
  assert.throws(() => syncRoster(home, { run: () => response(3) }), /without a valid accepted roster/);
}));

test("a slower lower-generation candidate cannot replace a newer accepted snapshot", () => fixture((home) => {
  syncRoster(home, { run: () => response(0, snapshot(1)) });
  syncRoster(home, { run: () => response(0, snapshot(3)) });
  assert.throws(() => syncRoster(home, { run: () => response(0, snapshot(2)) }), /rollback/);
  assert.equal(readLocalRoster(home).snapshot.generation, 3);
}));

test("a present corrupt roster is preserved and absent snapshots cannot rebase accepted generation", () => fixture((home) => {
  syncRoster(home, { run: () => response(0, snapshot(5)) });
  const file = path.join(home, ".local/state/agent-workbench/roster.json");
  const corrupt = Buffer.from("{ corrupt roster");
  fs.writeFileSync(file, corrupt);
  const attempt = "2026-12-12T00:00:00Z";
  let invoked = false;
  assert.throws(() => syncRoster(home, { now: () => attempt, run: () => { invoked = true; } }), /present but invalid.*move only roster\.json aside/);
  assert.equal(invoked, false);
  assert.deepEqual(fs.readFileSync(file), corrupt);
  let status = rosterStatus(home);
  assert.deepEqual(status.roster, { state: "invalid" });
  assert.equal(status.roster_last_attempt_at, attempt);
  assert.match(status.roster_last_failure, /present but invalid/);

  fs.renameSync(file, `${file}.corrupt`);
  assert.deepEqual(rosterStatus(home).roster, { state: "missing" });
  assert.throws(() => syncRoster(home, { run: () => response(0, snapshot(4)) }), /rollback.*last accepted generation 5/);
  assert.throws(() => syncRoster(home, { run: () => response(0, snapshot(5)) }), /cannot verify the snapshot bytes at last accepted generation 5/);
  assert.equal(syncRoster(home, { run: () => response(0, snapshot(6)) }).generation, 6);
  status = rosterStatus(home);
  assert.equal(status.roster_last_failure, null);
  assert.deepEqual(status.roster, { state: "valid", generation: 6 });
  assert.deepEqual(fs.readFileSync(`${file}.corrupt`), corrupt);
}));

test("an older local copy cannot use an unchanged response to lower the recorded generation", () => fixture((home) => {
  syncRoster(home, { run: () => response(0, snapshot(5)) });
  const file = path.join(home, ".local/state/agent-workbench/roster.json");
  fs.writeFileSync(file, snapshot(4));
  let invoked = false;
  assert.throws(() => syncRoster(home, { run: () => { invoked = true; } }), /local roster is older than last accepted generation 5/);
  assert.equal(invoked, false);
  fs.writeFileSync(file, snapshot(5));
  assert.equal(syncRoster(home, { run: () => response(3) }).generation, 5);
}));

test("moving aside a corrupt roster with no recorded generation requires a verified copy", () => fixture((home) => {
  const root = path.join(home, ".local/state/agent-workbench");
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, "roster.json");
  fs.writeFileSync(file, "corrupt roster");
  assert.throws(() => syncRoster(home, { run: () => response(0, snapshot(1)) }), /present but invalid/);
  assert.match(rosterStatus(home).roster_last_failure, /present but invalid/);
  fs.renameSync(file, `${file}.corrupt`);
  assert.throws(() => syncRoster(home, { run: () => response(0, snapshot(1)) }), /accepted generation is unknown/);
  assert.equal(fs.existsSync(file), false);
}));

test("malformed sync status remains diagnosable and a verified roster can recover it", () => fixture((home) => {
  syncRoster(home, { run: () => response(0, snapshot(5)) });
  const root = path.join(home, ".local/state/agent-workbench");
  const statusFile = path.join(root, "roster-status.json");
  const rosterFile = path.join(root, "roster.json");
  for (const invalid of ["null", "{ malformed status", '{"synced_at":{"toString":null}}']) {
    fs.writeFileSync(statusFile, invalid);
    const status = rosterStatus(home);
    assert.equal(status.roster_sync_status_state, "invalid");
    assert.equal(status.roster_last_success_at, null);
    assert.deepEqual(status.roster, { state: "valid", generation: 5 });
    fs.unlinkSync(rosterFile);
    assert.throws(() => syncRoster(home, { run: () => response(0, snapshot(4)) }), /accepted generation is unknown; restore a verified copy/);
    assert.equal(fs.readFileSync(statusFile, "utf8"), invalid);
    fs.writeFileSync(rosterFile, snapshot(5));
    assert.equal(syncRoster(home, { run: () => response(3) }).generation, 5);
    assert.equal(rosterStatus(home).roster_sync_status_state, "valid");
  }
}));

test("shadow status counts complete recent rows by field and reports skipped evidence", () => fixture((home) => {
  const root = path.join(home, ".local/state/agent-workbench");
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, "roster-shadow.jsonl");
  const row = (fields) => JSON.stringify({ lane: "example", generation: 1, unavailable: false, agreement: true, ...fields }) + "\n";
  const recent = [row({ field: "caller_role" }), "bad row\n", row({ field: "chief_footer", agreement: false }),
    row({}), row({ field: "chief_footer", lane: "unmatched", generation: null, unavailable: true, agreement: false })].join("");
  const limit = 10 * 1024 * 1024;
  const fd = fs.openSync(file, "w");
  try {
    fs.writeSync(fd, row({ field: "caller_role" }));
    fs.writeSync(fd, "\n" + recent + '{"incomplete":', limit);
  } finally { fs.closeSync(fd); }

  const shadow = rosterStatus(home).roster_shadow;
  assert.equal(shadow.observation.state, "unverified");
  assert.deepEqual(shadow.log_byte_coverage, { state: "partial", file_bytes: fs.statSync(file).size,
    from_byte: limit + 1, to_byte: limit + 1 + Buffer.byteLength(recent), invalid_rows: 1, capped: true, writer_locked: false });
  assert.deepEqual(shadow.by_lane_generation["example@1"], { agreements: 2, disagreements: 1, unavailable: 0 });
  assert.equal(shadow.by_field.caller_role.agreements, 1);
  assert.equal(shadow.by_field.chief_footer.disagreements, 1);
  assert.equal(shadow.by_field.chief_footer.by_lane_generation["unmatched@null"].unavailable, 1);
  assert.equal(shadow.by_field.unclassified.agreements, 1);
  assert.equal(shadow.unavailable, 1);
}));

test("a shadow writer lock reports partial coverage even before the first row", () => fixture((home) => {
  fs.mkdirSync(path.join(home, ".local/state/agent-workbench/roster-shadow.jsonl.lock"), { recursive: true });
  const { observation, log_byte_coverage: coverage } = rosterStatus(home).roster_shadow;
  assert.equal(observation.state, "unverified");
  assert.equal(coverage.state, "partial");
  assert.equal(coverage.writer_locked, true);
  assert.equal(coverage.capped, false);
}));

test("failed projection publication restores the last good roster and enrolment", () => fixture((home) => {
  const t3Home = path.join(home, ".t3");
  fs.mkdirSync(path.join(t3Home, "userdata"), { recursive: true });
  fs.writeFileSync(path.join(t3Home, "userdata/environment-id"), "env-local\n");
  const state = path.join(home, ".local/state/agent-workbench");
  const projection = path.join(state, "roster-codex-managers.json");
  const blocked = path.join(state, "roster-antigravity-managers.json");
  syncRoster(home, { t3Home, run: () => response(0, snapshot()) });
  const priorProjection = fs.readFileSync(projection);
  fs.unlinkSync(blocked);
  fs.mkdirSync(blocked);
  const candidate = JSON.parse(snapshot(2));
  candidate.lanes.push({ id: "example", name: "Example", state: "active", role: "lane", host: "example-host", env: "env-local",
    thread: "example-thread", harness: "codex", previous_threads: [], paths: [], repos: [] });

  assert.throws(() => syncRoster(home, { t3Home, run: () => response(0, JSON.stringify(candidate)) }));
  assert.deepEqual(readLocalRoster(home).bytes, snapshot());
  assert.deepEqual(fs.readFileSync(projection), priorProjection);
  assert.ok(rosterStatus(home).roster_last_failure);
}));

test("mode defaults to legacy and a valid snapshot cannot promote roster authority", () => fixture((home) => {
  assert.equal(identityMode(home), "legacy");
  assert.throws(() => setIdentityMode(home, "roster"), /roster authority is disabled/);
  setIdentityMode(home, "shadow");
  assert.equal(identityMode(home), "shadow");
  syncRoster(home, { run: () => response(0, snapshot()) });
  assert.throws(() => setIdentityMode(home, "roster"), /roster authority is disabled/);
  assert.equal(identityMode(home), "shadow");
  setIdentityMode(home, "legacy");
  assert.equal(identityMode(home), "legacy");
  assert.ok(readLocalRoster(home));
}));

test("invalid identity mode reports legacy selection and its read error", () => fixture((home) => {
  const state = path.join(home, ".local/state/agent-workbench");
  fs.mkdirSync(state, { recursive: true });
  const mode = path.join(state, "identity-mode.json");
  for (const makeUnreadable of [
    () => fs.writeFileSync(mode, "{ invalid json"),
    () => fs.writeFileSync(mode, '{"mode":"roster"}'),
    () => { fs.rmSync(mode, { recursive: true, force: true }); fs.mkdirSync(mode); },
  ]) {
    fs.rmSync(mode, { recursive: true, force: true });
    makeUnreadable();
    const status = rosterStatus(home);
    assert.equal(status.identity_mode, "legacy");
    assert.equal(status.identity_mode_state, "invalid");
    assert.match(status.identity_mode_error, /JSON|regular file|directory|read|roster authority is disabled/i);
  }
}));

test("enrolments select exact local environment and warn on differing host labels", () => fixture((home) => {
  const t3Home = path.join(home, ".t3");
  fs.mkdirSync(path.join(t3Home, "userdata"), { recursive: true });
  fs.writeFileSync(path.join(t3Home, "userdata/environment-id"), "env-local\n");
  const lane = (id, env, host, harness) => ({ id, name: id, state: "active", role: "lane", host, env,
    thread: `thread-${id}`, harness, previous_threads: [], paths: [], repos: [] });
  const roster = { schema: "ostrom-roster/v1", generation: 1, as_of: "2026-12-08T00:00:00Z",
    generated_at: "2026-12-08T00:00:00Z", lanes: [
      lane("alpha", "env-local", "host-a", "codex"), lane("beta", "env-local", "host-b", "antigravity"),
      lane("gamma", "env-elsewhere", "host-a", "codex"),
    ] };
  const priorLegacy = Buffer.from('{"sessions":["legacy-session"]}\n');
  const legacyFile = path.join(home, ".local/state/agent-workbench/codex-managers.json");
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, priorLegacy);
  syncRoster(home, { t3Home, run: () => response(0, Buffer.from(JSON.stringify(roster))) });
  const state = path.join(home, ".local/state/agent-workbench");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, "roster-codex-managers.json"), "utf8")), { threads: ["thread-alpha"] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, "roster-antigravity-managers.json"), "utf8")), { threads: ["thread-beta"] });
  assert.deepEqual(fs.readFileSync(legacyFile), priorLegacy);
  assert.match(rosterStatus(home, Date.now(), { t3Home }).roster_enrolment_warning, /multiple roster host labels/);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(state, "roster-codex-managers.json")).mode & 0o777, 0o600);
  }
  assert.deepEqual(deriveLocalEnrolments(roster, "env-elsewhere").codex, { threads: ["thread-gamma"] });
}));
