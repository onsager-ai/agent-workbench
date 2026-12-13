import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRosterSnapshots, decodeRosterSnapshot, RosterSnapshotError } from "../skills/orchestrate-harnesses/scripts/roster-identity.mjs";

const timestamp = "2026-12-08T09:00:00Z";
function roster({ generation = 1, lanes = [] } = {}) {
  return { schema: "ostrom-roster/v1", generation, as_of: timestamp, generated_at: timestamp, lanes };
}
function lane(id, overrides = {}) {
  return {
    id, name: id, state: "active", role: "lane", host: "host-a", env: `env-${id}`, thread: `thread-${id}`,
    harness: "codex", previous_threads: [], paths: [], repos: [], ...overrides,
  };
}
function bytes(value) { return Buffer.from(JSON.stringify(value)); }

test("decodes a valid bounded roster snapshot and retains exact bytes", () => {
  const raw = bytes(roster({ lanes: [lane("alpha"), lane("beta")] }));
  const decoded = decodeRosterSnapshot(raw);
  assert.deepEqual(decoded.snapshot.lanes.map(({ id }) => id), ["alpha", "beta"]);
  assert.deepEqual(decoded.bytes, raw);
});

test("rejects malformed, invalid UTF-8, and over-limit snapshot bytes", () => {
  for (const raw of [Buffer.from("{"), Buffer.from([0xc3, 0x28]), Buffer.alloc(40 * 1024 + 1)]) {
    assert.throws(() => decodeRosterSnapshot(raw), RosterSnapshotError);
  }
  assert.throws(() => decodeRosterSnapshot(Buffer.from(JSON.stringify({ ...roster(), generation: 1.5 }))), /positive safe integer/);
});

test("rejects duplicate active owner pairs and unsorted or duplicate lane ids", () => {
  const first = lane("alpha");
  const duplicateOwner = lane("beta", { env: first.env, thread: first.thread });
  assert.throws(() => decodeRosterSnapshot(bytes(roster({ lanes: [first, duplicateOwner] }))), /only one active lane/);
  assert.throws(() => decodeRosterSnapshot(bytes(roster({ lanes: [lane("beta"), lane("alpha")] }))), /sorted by id/);
  assert.throws(() => decodeRosterSnapshot(bytes(roster({ lanes: [lane("alpha"), lane("alpha")] }))), /duplicate lane id/);
});

test("validates snapshot timestamp equality and newest-first history constraints", () => {
  assert.throws(() => decodeRosterSnapshot(bytes({ ...roster(), generated_at: "2026-12-08T09:01:00Z" })), /must be equal/);
  const history = [
    { env: "env-old", thread: "thread-old", moved_at: "2026-12-07T09:00:00Z" },
    { env: "env-new", thread: "thread-new", moved_at: "2026-12-08T09:00:00Z" },
  ];
  assert.throws(() => decodeRosterSnapshot(bytes(roster({ lanes: [lane("alpha", { previous_threads: history })] }))), /newest first/);
  assert.throws(() => decodeRosterSnapshot(bytes(roster({ lanes: [lane("alpha", { previous_threads: [{ ...history[0], moved_at: "2026-02-30T09:00:00Z" }] })] }))), RosterSnapshotError);
});

test("rejects generation rollback and same-generation byte changes, accepts exact match", () => {
  const accepted = decodeRosterSnapshot(bytes(roster({ generation: 4, lanes: [lane("alpha")] })));
  const same = decodeRosterSnapshot(Buffer.from(accepted.bytes));
  const changedBytes = decodeRosterSnapshot(bytes({ ...roster({ generation: 4, lanes: [lane("alpha")] }), lanes: [lane("alpha", { name: "renamed" })] }));
  const rollback = decodeRosterSnapshot(bytes(roster({ generation: 3, lanes: [lane("alpha")] })));
  assert.equal(compareRosterSnapshots(accepted, same), "identical");
  assert.throws(() => compareRosterSnapshots(accepted, changedBytes), /bytes differ/);
  assert.throws(() => compareRosterSnapshots(accepted, rollback), /rollback/);
  assert.equal(compareRosterSnapshots(accepted, decodeRosterSnapshot(bytes(roster({ generation: 5, lanes: [lane("alpha")] })))), "newer");
});
