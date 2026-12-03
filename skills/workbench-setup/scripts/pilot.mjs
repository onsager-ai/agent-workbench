import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workbenchStateDir } from "./cli.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{40}$/i;
const JOBS = new Set(["repo-change", "ci-log", "review"]);
const OUTCOMES = new Set(["accepted", "failed", "early_stop", "blocked"]);
const FAILURES = new Set(["review_finding", "ci_fail", "missed_requirement", "early_stop", "quota_or_route"]);
const VERDICTS = new Set(["pass", "fail", "blocked"]);

const usage = `Usage:
  awb pilot dispatch <attempt_id> --attempt-n <n> --job-kind <kind> --tier <tier> --model <model> --est-min <minutes|null> --lane <lane> [--parent-thread-id <id>] [--child-thread-id <id> --child-run-id <id>]
  awb pilot handback <attempt_id> --attempt-n <n> --outcome <outcome> [--failure-reason <reason>] [--verdict <verdict>] [--sha <40-hex>] [--wall-clock-ms <ms>]`;

function parse(args) {
  if (args.includes("--help") || args.includes("-h")) return { help: true };
  const positionals = [];
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const key = args[i];
    if (!key.startsWith("--") || key === "--") { positionals.push(key); continue; }
    if (Object.hasOwn(options, key)) throw new Error(`duplicate option ${key}`);
    if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`${key} requires a value`);
    options[key] = args[++i];
  }
  return { positionals, options };
}

function required(options, key) {
  const value = options[key];
  if (value === undefined || value.trim() === "") throw new Error(`${key} is required`);
  return value;
}
function integer(value, label, minimum = 0) {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) throw new Error(`${label} must be an integer >= ${minimum}`);
  return Number(value);
}
function enumValue(value, values, label) {
  if (!values.has(value)) throw new Error(`${label} must be ${[...values].join("|")}`);
  return value;
}
function rejectUnknown(options, allowed) {
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`unknown option ${key}`);
}

export function runPilot(args, home) {
  try {
    const parsed = parse(args);
    if (parsed.help) { console.log(usage); return 0; }
    const [action, attemptId, ...extra] = parsed.positionals;
    if (extra.length || !["dispatch", "handback"].includes(action)) throw new Error("expected dispatch or handback and one attempt UUID");
    if (!UUID.test(attemptId ?? "")) throw new Error("attempt_id must be a UUID");
    const { options } = parsed;
    const attemptN = integer(required(options, "--attempt-n"), "--attempt-n", 1);
    const common = { schema: "awb-pilot/v1", event: action, ts_utc: new Date().toISOString(), host: os.hostname(), attempt_id: attemptId, attempt_n: attemptN };
    let record;
    if (action === "dispatch") {
      rejectUnknown(options, new Set(["--attempt-n", "--job-kind", "--tier", "--model", "--est-min", "--lane", "--parent-thread-id", "--child-thread-id", "--child-run-id"]));
      const est = required(options, "--est-min");
      let estMin = null;
      if (est !== "null") {
        if (!/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(est)) throw new Error("--est-min must be a positive finite number or null");
        estMin = Number(est);
        if (!Number.isFinite(estMin) || estMin <= 0) throw new Error("--est-min must be a positive finite number or null");
      }
      const parent = options["--parent-thread-id"] ?? null;
      const child = options["--child-thread-id"] ?? null;
      const run = options["--child-run-id"] ?? null;
      if ((child === null) !== (run === null)) throw new Error("--child-thread-id and --child-run-id must be supplied together");
      if (child !== null && parent === null) throw new Error("T3 child IDs require --parent-thread-id");
      record = { ...common, lane: required(options, "--lane"), job_kind: enumValue(required(options, "--job-kind"), JOBS, "--job-kind"),
        tier: required(options, "--tier"), model: required(options, "--model"), est_min: estMin,
        parent_thread_id: parent, child_thread_id: child, child_run_id: run };
    } else {
      rejectUnknown(options, new Set(["--attempt-n", "--outcome", "--failure-reason", "--verdict", "--sha", "--wall-clock-ms"]));
      const sha = options["--sha"] ?? null;
      if (sha !== null && !SHA.test(sha)) throw new Error("--sha must be a full 40-character hexadecimal SHA");
      const wall = options["--wall-clock-ms"] === undefined ? null : integer(options["--wall-clock-ms"], "--wall-clock-ms");
      const failure = options["--failure-reason"] ?? "null";
      const verdict = options["--verdict"] ?? "null";
      record = { ...common, attempt_outcome: enumValue(required(options, "--outcome"), OUTCOMES, "--outcome"),
        failure_reason: failure === "null" ? null : enumValue(failure, FAILURES, "--failure-reason"),
        verdict: verdict === "null" ? null : enumValue(verdict, VERDICTS, "--verdict"), head_sha: sha, wall_clock_ms: wall };
    }
    const directory = workbenchStateDir(home);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(path.join(directory, "pilot-events.jsonl"), "a", 0o600);
    try {
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, Buffer.from(JSON.stringify(record) + "\n", "utf8"));
    } finally { fs.closeSync(fd); }
    return 0;
  } catch (error) {
    console.error(`awb pilot: ${error.message}\n\n${usage}`);
    return 2;
  }
}
