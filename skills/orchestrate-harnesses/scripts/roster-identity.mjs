import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ROSTER_SHADOW_MAX_BYTES = 10 * 1024 * 1024;
export const ROSTER_SHADOW_MAX_ROW_BYTES = 512;
// Leave space for one whole record. The file size doubles as the persistent cap signal.
export const ROSTER_SHADOW_STOP_BYTES = ROSTER_SHADOW_MAX_BYTES - ROSTER_SHADOW_MAX_ROW_BYTES;

export function rosterStateDirectory(home = os.homedir(), env = process.env, { requireAbsoluteOverride = false } = {}) {
  const override = env.AGENT_WORKBENCH_STATE_HOME || env.XDG_STATE_HOME;
  const base = override || path.join(home, ".local", "state");
  if (requireAbsoluteOverride && override && !path.isAbsolute(base)) {
    throw new Error("lane identity commands require the winning state-home override to be absolute");
  }
  return path.join(base, "agent-workbench");
}

export function readBoundedRosterState(file, limit) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > limit) throw new Error("local state file is not a bounded regular file");
    const bytes = Buffer.alloc(info.size + 1);
    const length = fs.readSync(fd, bytes);
    if (length !== info.size) throw new Error("local state file changed while reading");
    return bytes.subarray(0, length);
  } finally { fs.closeSync(fd); }
}

export function readIdentityMode(file) {
  try {
    const bytes = readBoundedRosterState(file, 4096);
    const data = JSON.parse(bytes.toString("utf8"));
    if (data.mode === "roster") throw new Error("roster authority is disabled during shadow rollout");
    if (!["legacy", "shadow"].includes(data.mode)) throw new Error("identity mode is invalid");
    return { mode: data.mode, state: "valid" };
  } catch (error) {
    return error.code === "ENOENT" ? { mode: "legacy", state: "default" } : { mode: "legacy", state: "invalid", error: error.message };
  }
}

const MAX_SNAPSHOT_BYTES = 40 * 1024;
const laneIdPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export class RosterSnapshotError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "RosterSnapshotError";
  }
}

function requireObject(value, label, fields) {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new RosterSnapshotError(`${label} must be an object`);
  }
  if (Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field))) {
    throw new RosterSnapshotError(`${label} has missing or unsupported fields`);
  }
}

function requireString(value, label, { max, nonempty = true } = {}) {
  if (typeof value !== "string" || (nonempty && value.length === 0) || (max !== undefined && value.length > max)) {
    throw new RosterSnapshotError(`${label} must be ${nonempty ? "a non-empty " : "a "}string${max === undefined ? "" : ` of at most ${max} characters`}`);
  }
}

function requireTimestamp(value, label) {
  requireString(value, label);
  const match = timestampPattern.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) {
    throw new RosterSnapshotError(`${label} must be an RFC 3339 UTC timestamp ending in Z`);
  }
  const [year, month, day, hour, minute, second] = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/).slice(1).map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    throw new RosterSnapshotError(`${label} must be a valid RFC 3339 UTC timestamp`);
  }
}

function validateLane(lane, index) {
  const label = `lanes[${index}]`;
  const fields = ["id", "name", "state", "role", "host", "env", "thread", "harness", "previous_threads", "paths", "repos"];
  requireObject(lane, label, fields);
  requireString(lane.id, `${label}.id`);
  if (!laneIdPattern.test(lane.id)) throw new RosterSnapshotError(`${label}.id is invalid`);
  requireString(lane.name, `${label}.name`, { max: 120 });
  if (!new Set(["active", "parked"]).has(lane.state)) throw new RosterSnapshotError(`${label}.state is invalid`);
  if (!new Set(["chief_pm", "coordinator", "lane", "observer"]).has(lane.role)) throw new RosterSnapshotError(`${label}.role is invalid`);
  for (const field of ["host", "env", "thread"]) {
    if (lane[field] !== null) requireString(lane[field], `${label}.${field}`);
  }
  if (!new Set(["claude", "codex", "antigravity", null]).has(lane.harness)) throw new RosterSnapshotError(`${label}.harness is invalid`);
  if (lane.state === "parked" && lane.harness !== null) throw new RosterSnapshotError(`${label}.harness must be null for a parked lane`);
  if (lane.state === "active" && lane.role !== "observer" && [lane.host, lane.env, lane.thread].some((value) => value === null)) {
    throw new RosterSnapshotError(`${label} active owned lane requires host, env, and thread`);
  }
  if (lane.previous_threads === null || !Array.isArray(lane.previous_threads) || lane.previous_threads.length > 5) {
    throw new RosterSnapshotError(`${label}.previous_threads must be an array of at most five records`);
  }
  let previousMovedAt = Infinity;
  for (const [historyIndex, previous] of lane.previous_threads.entries()) {
    const historyLabel = `${label}.previous_threads[${historyIndex}]`;
    requireObject(previous, historyLabel, ["env", "thread", "moved_at"]);
    requireString(previous.env, `${historyLabel}.env`);
    requireString(previous.thread, `${historyLabel}.thread`);
    requireTimestamp(previous.moved_at, `${historyLabel}.moved_at`);
    const movedAt = Date.parse(previous.moved_at);
    if (movedAt > previousMovedAt) throw new RosterSnapshotError(`${label}.previous_threads must be newest first`);
    previousMovedAt = movedAt;
  }
  for (const [field, max] of [["paths", 256], ["repos", 128]]) {
    if (!Array.isArray(lane[field]) || lane[field].length > 16) throw new RosterSnapshotError(`${label}.${field} must be an array of at most 16 strings`);
    for (const [entryIndex, entry] of lane[field].entries()) requireString(entry, `${label}.${field}[${entryIndex}]`, { max });
  }
}

/** Decode and validate exact wire bytes; the returned bytes are retained for generation comparisons. */
export function decodeRosterSnapshot(input) {
  const bytes = Buffer.isBuffer(input) ? Buffer.from(input) : input instanceof Uint8Array ? Buffer.from(input) : null;
  if (!bytes) throw new TypeError("snapshot input must be a Buffer or Uint8Array");
  if (bytes.byteLength > MAX_SNAPSHOT_BYTES) throw new RosterSnapshotError("snapshot exceeds the 40 KB limit");
  let source;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new RosterSnapshotError("snapshot is not valid UTF-8", { cause });
  }
  let snapshot;
  try {
    snapshot = JSON.parse(source);
  } catch (cause) {
    throw new RosterSnapshotError("snapshot is not valid JSON", { cause });
  }
  requireObject(snapshot, "snapshot", ["schema", "generation", "as_of", "generated_at", "lanes"]);
  if (snapshot.schema !== "ostrom-roster/v1") throw new RosterSnapshotError("snapshot schema is unsupported");
  if (!Number.isSafeInteger(snapshot.generation) || snapshot.generation < 1) throw new RosterSnapshotError("snapshot generation must be a positive safe integer");
  requireTimestamp(snapshot.as_of, "snapshot.as_of");
  requireTimestamp(snapshot.generated_at, "snapshot.generated_at");
  if (snapshot.as_of !== snapshot.generated_at) throw new RosterSnapshotError("snapshot timestamps must be equal");
  if (!Array.isArray(snapshot.lanes)) throw new RosterSnapshotError("snapshot.lanes must be an array");
  const ids = new Set();
  const activeOwners = new Set();
  let previousId = "";
  for (const [index, lane] of snapshot.lanes.entries()) {
    validateLane(lane, index);
    if (ids.has(lane.id)) throw new RosterSnapshotError(`duplicate lane id: ${lane.id}`);
    if (lane.id < previousId) throw new RosterSnapshotError("snapshot lanes must be sorted by id");
    previousId = lane.id;
    ids.add(lane.id);
    if (lane.state === "active" && lane.role !== "observer") {
      const owner = JSON.stringify([lane.env, lane.thread]);
      if (activeOwners.has(owner)) throw new RosterSnapshotError("an env/thread pair may own only one active lane");
      activeOwners.add(owner);
    }
  }
  return Object.freeze({ snapshot, bytes });
}

/** Reject rollback and generation reuse with different wire bytes before publication. */
export function compareRosterSnapshots(accepted, candidate) {
  if (!accepted || !candidate || !Number.isSafeInteger(accepted.snapshot?.generation) || !Number.isSafeInteger(candidate.snapshot?.generation) || !Buffer.isBuffer(accepted.bytes) || !Buffer.isBuffer(candidate.bytes)) {
    throw new TypeError("accepted and candidate must be decoded roster snapshots");
  }
  if (candidate.snapshot.generation < accepted.snapshot.generation) throw new RosterSnapshotError("snapshot generation rollback rejected");
  if (candidate.snapshot.generation === accepted.snapshot.generation && !accepted.bytes.equals(candidate.bytes)) {
    throw new RosterSnapshotError("snapshot bytes differ at the accepted generation");
  }
  return candidate.snapshot.generation === accepted.snapshot.generation ? "identical" : "newer";
}
