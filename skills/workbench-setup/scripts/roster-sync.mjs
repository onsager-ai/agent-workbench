import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { compareRosterSnapshots, decodeRosterSnapshot, readIdentityMode as readSharedIdentityMode,
  rosterStateDirectory as sharedRosterStateDirectory } from "../../orchestrate-harnesses/scripts/roster-identity.mjs";

const MAX_BYTES = 40 * 1024;
const stateRoot = (home) => sharedRosterStateDirectory(home, process.env);
const rosterPath = (home) => path.join(stateRoot(home), "roster.json");
const recordPath = (home) => path.join(stateRoot(home), "roster-status.json");
const modePath = (home) => path.join(stateRoot(home), "identity-mode.json");
const codexRosterPath = (home) => path.join(stateRoot(home), "roster-codex-managers.json");
const antigravityRosterPath = (home) => path.join(stateRoot(home), "roster-antigravity-managers.json");

function readBounded(file, limit) {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > limit) throw new Error("local state file is not a bounded regular file");
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function atomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch {}
  }
}

function readRecord(home) {
  try { return JSON.parse(readBounded(recordPath(home), 64 * 1024).toString("utf8")); }
  catch { return {}; }
}

function localFilePresent(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

export function readLocalRoster(home) {
  try {
    const bytes = readBounded(rosterPath(home), MAX_BYTES);
    return { ...decodeRosterSnapshot(bytes), path: rosterPath(home) };
  } catch { return undefined; }
}

function localEnvironment(home, configuredT3Home = process.env.T3CODE_HOME) {
  const t3Home = configuredT3Home || path.join(home, ".t3");
  try {
    const value = fs.readFileSync(path.join(t3Home, "userdata/environment-id"), "utf8").trim();
    return value || undefined;
  } catch { return undefined; }
}

export function deriveLocalEnrolments(snapshot, environment) {
  const lanes = environment ? snapshot.lanes.filter((lane) => lane.state === "active" && lane.env === environment) : [];
  const codex = lanes.filter((lane) => lane.harness === "codex").map((lane) => lane.thread);
  const antigravity = lanes.filter((lane) => lane.harness === "antigravity").map((lane) => lane.thread);
  const hostLabels = [...new Set(lanes.map((lane) => lane.host))].sort();
  return { codex: { threads: codex }, antigravity: { threads: antigravity }, hostLabels,
    warning: hostLabels.length > 1 ? `multiple roster host labels in local environment: ${hostLabels.join(", ")}` : null };
}

export function readIdentityMode(file) {
  return readSharedIdentityMode(file);
}

export function identityMode(home) {
  return readIdentityMode(modePath(home)).mode;
}

export function setIdentityMode(home, mode) {
  if (!["legacy", "shadow", "roster"].includes(mode)) throw new Error("mode must be legacy, shadow, or roster");
  if (mode === "roster" && !readLocalRoster(home)) throw new Error("roster mode requires a valid local roster; run awb sync first");
  atomic(modePath(home), Buffer.from(JSON.stringify({ mode, updated_at: new Date().toISOString() }) + "\n"));
}

export function syncRoster(home, { run = spawnSync, now = () => new Date().toISOString(), t3Home, recordFailure = true } = {}) {
  const previous = readRecord(home);
  const rosterFile = rosterPath(home);
  let rosterPresent = false;
  try { fs.lstatSync(rosterFile); rosterPresent = true; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const accepted = readLocalRoster(home);
  if (rosterPresent && !accepted) throw new Error("local roster snapshot is present but invalid; refusing to overwrite it");
  const etag = accepted ? `"ostrom-roster-v1-${accepted.snapshot.generation}"` : undefined;
  const args = ["roster", "snapshot", ...(etag ? ["--if-none-match", etag] : [])];
  const result = run("ostrom", args, { encoding: null, timeout: 5000, maxBuffer: MAX_BYTES + 1, windowsHide: true });
  const attempted = now();
  let failure;
  const published = [];
  const backupAndWrite = (file, bytes) => {
    const old = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
    atomic(file, bytes);
    published.push({ file, old });
  };
  const publishEnrolments = (snapshot) => {
    const environment = localEnvironment(home, t3Home);
    if (!environment) return;
    const derived = deriveLocalEnrolments(snapshot, environment);
    backupAndWrite(codexRosterPath(home), Buffer.from(JSON.stringify(derived.codex) + "\n"));
    backupAndWrite(antigravityRosterPath(home), Buffer.from(JSON.stringify(derived.antigravity) + "\n"));
  };
  try {
    if (result.error) throw new Error(result.error.code === "ENOENT" ? "ostrom executable is missing from PATH" : `ostrom snapshot failed: ${result.error.message}`);
    if (result.signal) throw new Error(`ostrom snapshot terminated by ${result.signal}`);
    if (result.status === 1) throw new Error("ostrom snapshot failed (transport, timeout, HTTP, or size limit)");
    if (result.status === 2) throw new Error("ostrom snapshot rejected its invocation (usage error)");
    if (result.status === 3) {
      if (result.stdout?.length) throw new Error("ostrom returned output for an unchanged snapshot");
      if (!accepted || !etag) throw new Error("ostrom reported unchanged without a valid accepted roster");
      publishEnrolments(accepted.snapshot);
      backupAndWrite(recordPath(home), Buffer.from(JSON.stringify({ ...previous, last_attempt_at: attempted, synced_at: attempted, last_failure: null, generation: accepted.snapshot.generation }) + "\n"));
      return { changed: false, unchanged: true, generation: accepted.snapshot.generation };
    }
    if (result.status !== 0) throw new Error(`ostrom snapshot returned unexpected exit code ${String(result.status)}`);
    const bytes = Buffer.from(result.stdout ?? []);
    if (bytes.length > MAX_BYTES) throw new Error("snapshot exceeds the 40 KB limit");
    const candidate = decodeRosterSnapshot(bytes);
    if (Number.isSafeInteger(previous.generation) && candidate.snapshot.generation < previous.generation) {
      throw new Error(`roster generation rollback: ${candidate.snapshot.generation} is older than last accepted generation ${previous.generation}`);
    }
    const comparison = accepted ? compareRosterSnapshots(accepted, candidate) : "newer";
    if (comparison !== "identical") {
      backupAndWrite(rosterPath(home), bytes);
    }
    publishEnrolments(candidate.snapshot);
    backupAndWrite(recordPath(home), Buffer.from(JSON.stringify({ ...previous, last_attempt_at: attempted, synced_at: attempted, last_failure: null, generation: candidate.snapshot.generation }) + "\n"));
    return { changed: !accepted || candidate.snapshot.generation > accepted.snapshot.generation, unchanged: Boolean(accepted && accepted.bytes.equals(bytes)), generation: candidate.snapshot.generation };
  } catch (error) {
    failure = error;
    for (const item of published.reverse()) {
      if (item.old) atomic(item.file, item.old);
      else { try { fs.unlinkSync(item.file); } catch {} }
    }
    if (recordFailure) atomic(recordPath(home), Buffer.from(JSON.stringify({ ...previous, last_attempt_at: attempted, last_failure: error.message }) + "\n"));
  }
  throw failure;
}

export function rosterStatus(home, now = Date.now(), { t3Home } = {}) {
  const record = readRecord(home);
  const roster = readLocalRoster(home);
  const identity = readIdentityMode(modePath(home));
  const environment = localEnvironment(home, t3Home);
  const enrolments = roster ? deriveLocalEnrolments(roster.snapshot, environment) : undefined;
  const last = Date.parse(record.synced_at ?? "");
  let shadow = { agreements: 0, disagreements: 0, unavailable: 0, by_lane_generation: {} };
  const shadowFile = path.join(stateRoot(home), "roster-shadow.jsonl");
  try {
    const info = fs.lstatSync(shadowFile);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 10 * 1024 * 1024) throw new Error("unreadable");
    for (const line of fs.readFileSync(shadowFile, "utf8").split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line);
      if (entry.unavailable) shadow.unavailable += 1;
      else if (entry.agreement) shadow.agreements += 1;
      else shadow.disagreements += 1;
      const key = `${entry.lane}@${entry.generation}`;
      const item = shadow.by_lane_generation[key] ??= { agreements: 0, disagreements: 0, unavailable: 0 };
      item[entry.unavailable ? "unavailable" : entry.agreement ? "agreements" : "disagreements"] += 1;
    }
  } catch (error) { if (error.code !== "ENOENT") shadow = { error: error.message }; }
  return {
    roster_root: stateRoot(home),
    identity_mode: identity.mode,
    identity_mode_state: identity.state,
    ...(identity.error ? { identity_mode_error: identity.error } : {}),
    roster: roster ? { state: "valid", generation: roster.snapshot.generation } :
      { state: localFilePresent(rosterPath(home)) ? "invalid" : "missing" },
    roster_last_success_at: record.synced_at ?? null,
    roster_last_attempt_at: record.last_attempt_at ?? null,
    roster_last_failure: record.last_failure ?? null,
    roster_stale: !Number.isFinite(last) || now - last > 24 * 60 * 60 * 1000,
    roster_enrolment_warning: roster && !environment ? "local T3 environment identity is missing" : enrolments?.warning ?? null,
    roster_shadow: shadow,
  };
}
