import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { inspect, isExecutable, npmBatchShimTarget, whichAll } from "./cli.mjs";
import { compareRosterSnapshots, decodeRosterSnapshot, readBoundedRosterState, readIdentityMode as readSharedIdentityMode,
  rosterStateDirectory as sharedRosterStateDirectory, ROSTER_SHADOW_MAX_BYTES, ROSTER_SHADOW_STOP_BYTES } from "../../orchestrate-harnesses/scripts/roster-identity.mjs";

const MAX_BYTES = 40 * 1024;
const stateRoot = (home) => sharedRosterStateDirectory(home, process.env);
const rosterPath = (home) => path.join(stateRoot(home), "roster.json");
const recordPath = (home) => path.join(stateRoot(home), "roster-status.json");
const modePath = (home) => path.join(stateRoot(home), "identity-mode.json");
const codexRosterPath = (home) => path.join(stateRoot(home), "roster-codex-managers.json");
const antigravityRosterPath = (home) => path.join(stateRoot(home), "roster-antigravity-managers.json");
const rosterRecovery = "restore a verified copy of the last accepted roster, or move only roster.json aside and sync a newer generation if the last accepted generation is recorded";
const syncStatusRecovery = "restore a verified copy of the last accepted roster or sync status";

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
  try {
    const data = JSON.parse(readBoundedRosterState(recordPath(home), 64 * 1024).toString("utf8"));
    const generation = data?.generation === null || (Number.isSafeInteger(data?.generation) && data.generation > 0) ? data.generation : undefined;
    const date = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
    const record = { generation, last_attempt_at: date(data?.last_attempt_at), synced_at: date(data?.synced_at),
      last_failure: typeof data?.last_failure === "string" ? data.last_failure : null };
    const valid = record.last_attempt_at && (data.generation === undefined || generation !== undefined) &&
      (data.synced_at === undefined || (record.synced_at && Number.isSafeInteger(generation))) &&
      (data.last_failure === null || typeof data.last_failure === "string");
    return { record, state: valid ? "valid" : "invalid" };
  } catch (error) {
    return { record: {}, state: error.code === "ENOENT" ? "missing" : "invalid" };
  }
}

function localFilePresent(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

export function readLocalRoster(home) {
  try {
    const file = rosterPath(home);
    if (!fs.lstatSync(file).isFile()) return undefined;
    const bytes = readBoundedRosterState(file, MAX_BYTES);
    return { ...decodeRosterSnapshot(bytes), path: file };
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
  if (mode === "roster") throw new Error("roster authority is disabled during shadow rollout");
  if (!["legacy", "shadow"].includes(mode)) throw new Error("mode must be legacy or shadow");
  atomic(modePath(home), Buffer.from(JSON.stringify({ mode, updated_at: new Date().toISOString() }) + "\n"));
}

function runOstrom(command, args, options) {
  if (process.platform !== "win32") return spawnSync(command, args, options);
  const executable = whichAll(command)[0];
  if (!executable) return { error: { code: "ENOENT" } };
  if (!/\.(cmd|bat)$/i.test(executable)) return spawnSync(executable, args, options);

  const file = fs.realpathSync(executable);
  const target = npmBatchShimTarget(readBoundedRosterState(file, 4096).toString("utf8"), file);
  if (!target || !isExecutable(target)) throw new Error("ostrom batch launcher is not a usable npm Node shim; install the Ostrom npm CLI or put an ostrom.exe on PATH");
  const bundledNode = path.join(path.dirname(file), "node.exe");
  // Run the Node entry point directly so the ETag's literal quotes reach Ostrom.
  return spawnSync(isExecutable(bundledNode) ? bundledNode : "node.exe", [target, ...args], options);
}

export function syncRoster(home, { run = runOstrom, now = () => new Date().toISOString(), t3Home, recordFailure = true } = {}) {
  const { record: previous, state: recordState } = readRecord(home);
  const rosterFile = rosterPath(home);
  let rosterPresent = false;
  let accepted;
  const attempted = now();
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
    rosterPresent = localFilePresent(rosterFile);
    if (rosterPresent) {
      try {
        inspect(rosterFile, stateRoot(home));
        accepted = readLocalRoster(home);
      } catch (cause) {
        throw new Error(`local roster snapshot is present but invalid; ${rosterRecovery}`, { cause });
      }
      if (!accepted) throw new Error(`local roster snapshot is present but invalid; ${rosterRecovery}`);
    }
    if (!accepted && (previous.generation === null || (recordState === "invalid" && previous.generation === undefined))) {
      throw new Error(`last accepted generation is unknown; ${syncStatusRecovery}`);
    }
    if (accepted && accepted.snapshot.generation < previous.generation) {
      throw new Error(`local roster is older than last accepted generation ${previous.generation}; ${rosterRecovery}`);
    }
    const etag = accepted ? `"ostrom-roster-v1-${accepted.snapshot.generation}"` : undefined;
    const args = ["roster", "snapshot", ...(etag ? ["--if-none-match", etag] : [])];
    const result = run("ostrom", args, { encoding: null, timeout: 5000, maxBuffer: MAX_BYTES + 1, windowsHide: true });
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
    if (!accepted && candidate.snapshot.generation === previous.generation) {
      throw new Error(`cannot verify the snapshot bytes at last accepted generation ${previous.generation}; ${rosterRecovery}`);
    }
    const comparison = accepted ? compareRosterSnapshots(accepted, candidate) : "newer";
    if (comparison !== "identical") {
      backupAndWrite(rosterPath(home), bytes);
    }
    publishEnrolments(candidate.snapshot);
    backupAndWrite(recordPath(home), Buffer.from(JSON.stringify({ ...previous, last_attempt_at: attempted, synced_at: attempted, last_failure: null, generation: candidate.snapshot.generation }) + "\n"));
    return { changed: !accepted || candidate.snapshot.generation > accepted.snapshot.generation, unchanged: Boolean(accepted && accepted.bytes.equals(bytes)), generation: candidate.snapshot.generation };
  } catch (error) {
    for (const item of published.reverse()) {
      if (item.old) atomic(item.file, item.old);
      else { try { fs.unlinkSync(item.file); } catch {} }
    }
    const knownGeneration = Math.max(previous.generation ?? 0, accepted?.snapshot.generation ?? 0);
    // Remember that a local roster existed even if its accepted generation could not be read.
    const generation = knownGeneration || (rosterPresent || previous.generation === null ? null : undefined);
    if (recordFailure && (recordState !== "invalid" || knownGeneration > 0)) {
      atomic(recordPath(home), Buffer.from(JSON.stringify({ ...previous, generation, last_attempt_at: attempted, last_failure: error.message }) + "\n"));
    }
    throw error;
  }
}

function shadowStatus(file) {
  const counts = () => ({ agreements: 0, disagreements: 0, unavailable: 0 });
  const grouped = () => ({ ...counts(), by_lane_generation: {} });
  const result = { ...grouped(), by_field: { caller_role: grouped(), chief_footer: grouped(), unclassified: grouped() },
    observation: { state: "unverified", reason: "no independent count of expected comparisons" },
    log_byte_coverage: { state: "missing", file_bytes: 0, from_byte: 0, to_byte: 0, invalid_rows: 0, capped: false, writer_locked: false } };
  const coverage = result.log_byte_coverage;
  try {
    if (!fs.lstatSync(path.dirname(file)).isDirectory()) throw new Error("shadow state must be a directory");
    coverage.writer_locked = Boolean(fs.lstatSync(`${file}.lock`, { throwIfNoEntry: false }));
    if (!fs.lstatSync(file).isFile()) throw new Error("shadow log must be a regular file");
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile()) throw new Error("shadow log must be a regular file");
      coverage.file_bytes = info.size;
      coverage.capped = info.size >= ROSTER_SHADOW_STOP_BYTES;
      const start = Math.max(0, info.size - ROSTER_SHADOW_MAX_BYTES);
      const bytes = Buffer.alloc(info.size - start);
      const length = fs.readSync(fd, bytes, 0, bytes.length, start);
      if (length !== bytes.length) throw new Error("shadow log changed while reading");
      // The first line in a truncated window may start before the window.
      const end = bytes.lastIndexOf(10) + 1;
      const first = start && end ? bytes.indexOf(10) + 1 : 0;
      coverage.from_byte = start + first;
      coverage.to_byte = start + end;
      for (const line of bytes.toString("utf8", first, end).split("\n").slice(0, -1)) {
        let entry;
        try { entry = JSON.parse(line); } catch {}
        if (typeof entry?.lane !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.lane) ||
            !(entry.generation === null || (Number.isSafeInteger(entry.generation) && entry.generation > 0)) ||
            typeof entry.unavailable !== "boolean" || typeof entry.agreement !== "boolean") {
          coverage.invalid_rows += 1;
          continue;
        }
        const field = typeof entry.field === "string" && Object.hasOwn(result.by_field, entry.field) ? entry.field : "unclassified";
        const outcome = entry.unavailable ? "unavailable" : entry.agreement ? "agreements" : "disagreements";
        const key = `${entry.lane}@${entry.generation}`;
        for (const totals of [result, result.by_field[field]]) {
          totals[outcome] += 1;
          (totals.by_lane_generation[key] ??= counts())[outcome] += 1;
        }
      }
      coverage.state = coverage.capped || coverage.writer_locked || start || end !== length || coverage.invalid_rows
        ? "partial" : "complete";
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code !== "ENOENT") {
      coverage.state = "error";
      result.error = error.message;
    } else if (coverage.writer_locked) {
      coverage.state = "partial";
    }
  }
  return result;
}

export function rosterStatus(home, now = Date.now(), { t3Home } = {}) {
  const { record, state: recordState } = readRecord(home);
  const roster = readLocalRoster(home);
  const identity = readIdentityMode(modePath(home));
  const environment = localEnvironment(home, t3Home);
  const enrolments = roster ? deriveLocalEnrolments(roster.snapshot, environment) : undefined;
  const last = Date.parse(record.synced_at ?? "");
  let rosterState = "valid";
  try {
    if (!roster) rosterState = localFilePresent(rosterPath(home)) ? "invalid" : "missing";
    else if (roster.snapshot.generation < record.generation) rosterState = "invalid";
  } catch { rosterState = "invalid"; }
  const recovery = rosterState === "invalid" ? rosterRecovery :
    !roster && (record.generation === null || (recordState === "invalid" && record.generation === undefined)) ? syncStatusRecovery : undefined;
  return {
    roster_root: stateRoot(home),
    identity_mode: identity.mode,
    identity_mode_state: identity.state,
    ...(identity.error ? { identity_mode_error: identity.error } : {}),
    roster: { state: rosterState, ...(roster ? { generation: roster.snapshot.generation } : {}) },
    roster_sync_status_state: recordState,
    ...(recovery ? { roster_recovery: recovery } : {}),
    roster_last_success_at: record.synced_at ?? null,
    roster_last_attempt_at: record.last_attempt_at ?? null,
    roster_last_failure: record.last_failure ?? null,
    roster_stale: !Number.isFinite(last) || now - last > 24 * 60 * 60 * 1000,
    roster_enrolment_warning: roster && !environment ? "local T3 environment identity is missing" : enrolments?.warning ?? null,
    roster_shadow: shadowStatus(path.join(stateRoot(home), "roster-shadow.jsonl")),
  };
}
