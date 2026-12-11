import { randomInt } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { failoverPrefix, validFailoverReason } from "./chief-routing.mjs";
import { workbenchStateDir } from "./cli.mjs";

export const escalateHelp = `Usage: awb escalate --kind <decision|blocker|alert> --summary <text> [options]

Options:
  --option <label>       Repeat 2–5 times, up to 40 characters each (first is recommended)
  --deadline <time>      Optional UTC deadline as YYYY-MM-DDTHH:MM:SSZ
  --lane <name>          Lane name (defaults to the current directory name)
  --source-thread <id>   Sender thread (defaults to T3CODE_THREAD_ID, then T3_THREAD_ID)
  --re <id>              Related WB_MSG ID (defaults to "none")
  --scope ops            Classify a routine operations request for the Coordinator
  --to <chief|coordinator>  Select a destination (reserved requests require Chief PM)
  --failover             Mark an intentional audited failover to Chief PM
  --reason <text>        Required with --failover (one line, up to 300 characters)
  --home <path>          Use a selected home directory for formatting
  --json                 Print the target, payload and message as JSON
  --help, -h             Show command help

The summary must contain 1–300 characters. Summaries and labels must be
single-line text without control characters. Decisions require options.
Owner-only and Chief-authority requests use policy.chief_pm. Routine operations
requests use policy.inbox_intake.coordinator when --scope ops is supplied, and
fall back to policy.chief_pm when no Coordinator is configured. Without --scope
ops, requests use policy.chief_pm. Selecting --to coordinator requires --scope ops.
For audited failover use --to chief --failover --reason <text>.
Use --json and pass target.environmentId, target.threadId, and message to MCP t3_thread_send.`;

const footerKinds = new Map([
  ["decision", "decision-request"],
  ["blocker", "blocked"],
  ["alert", "alert"],
]);
const token = /^[^\s\x00-\x1f\x7f]+$/;
const controlCharacters = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const utcSeconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const formatTime = (date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");
const characterCount = (value) => Array.from(value).length;

export function isEscalationAddress(address) {
  const { environment, thread } = address ?? {};
  return [environment, thread].every((id) => typeof id === "string" && token.test(id)) && !thread.startsWith("-");
}

function parseEscalation(args) {
  const options = {
    kind: { type: "string" },
    summary: { type: "string" },
    option: { type: "string", multiple: true, default: [] },
    deadline: { type: "string" },
    lane: { type: "string", default: path.basename(process.cwd()) || "unknown" },
    "source-thread": { type: "string" },
    re: { type: "string", default: "none" },
    scope: { type: "string" },
    to: { type: "string" },
    failover: { type: "boolean" },
    reason: { type: "string" },
    home: { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  };
  const isSend = (arg) => arg === "--send" || arg?.startsWith("--send=");
  const normalizedArgs = [...args];
  for (let index = 0; index < normalizedArgs.length; index++) {
    const arg = normalizedArgs[index];
    if (arg === "--") break;
    if (isSend(arg)) {
      throw new Error("--send is no longer supported. Use awb escalate --json and pass target.environmentId, target.threadId, and message to MCP t3_thread_send.");
    }
    if (arg.startsWith("--") && options[arg.slice(2)]?.type === "string") {
      const value = normalizedArgs[index + 1];
      if (value === "--") break;
      // parseArgs requires equals syntax for values that look like options.
      if (isSend(value)) normalizedArgs.splice(index, 2, `${arg}=${value}`);
      else index++;
    }
  }
  const { values } = parseArgs({ args: normalizedArgs, options });
  if (values.scope !== undefined && values.scope !== "ops") throw new Error("--scope must be ops");
  if (values.to !== undefined && !["chief", "coordinator"].includes(values.to)) {
    throw new Error("--to must be chief or coordinator");
  }
  if (values.to === "coordinator" && values.scope !== "ops") {
    throw new Error("--to coordinator requires --scope ops; reserved requests must use the configured Chief PM");
  }
  if (values.failover && (values.to !== "chief" || !validFailoverReason(values.reason?.trim()) ||
      controlCharacters.test(values.reason))) {
    throw new Error("--failover requires --to chief and a single-line --reason of 1–300 characters");
  }
  if (!values.failover && values.reason !== undefined) throw new Error("--reason requires --failover");
  return values;
}

function buildEscalation(flags, environment) {
  const { kind, lane, re, deadline = null } = flags;
  if (!footerKinds.has(kind)) throw new Error("--kind must be decision, blocker or alert");
  const summary = flags.summary?.trim();
  if (!summary || characterCount(summary) > 300 || controlCharacters.test(flags.summary)) {
    throw new Error("--summary must be single-line text of 1–300 characters without control characters");
  }
  const options = flags.option.map((option) => option.trim());
  if ((kind === "decision" || options.length > 0) && (options.length < 2 || options.length > 5)) {
    throw new Error("--option must be supplied 2–5 times when required or provided");
  }
  if (options.some((option, index) => !option || characterCount(option) > 40 || controlCharacters.test(flags.option[index]))) {
    throw new Error("each --option must be a single-line label of 1–40 characters without control characters");
  }
  if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) {
    throw new Error("--option labels must be unique (case-insensitive)");
  }
  if (deadline !== null) {
    const date = new Date(deadline);
    if (!utcSeconds.test(deadline) || !Number.isFinite(date.valueOf()) || formatTime(date) !== deadline) {
      throw new Error("--deadline must be a valid UTC time as YYYY-MM-DDTHH:MM:SSZ");
    }
  }
  const nativeThread = process.env.T3CODE_THREAD_ID?.trim();
  const sourceThreadId = flags["source-thread"] ?? (nativeThread || process.env.T3_THREAD_ID || null);
  if (sourceThreadId !== null && !token.test(sourceThreadId)) throw new Error("--source-thread must be a nonblank ID");
  if (!token.test(re)) throw new Error("--re must be a nonblank WB_MSG ID or none");

  const thread = sourceThreadId ?? "unknown";
  const requestId = `${thread.slice(-8)}:${randomInt(1, 2 ** 48 - 1)}`;
  const sentAt = formatTime(new Date());
  const payload = { schema: "awb-escalation/v1", requestId, kind, summary, options, deadline, lane, sourceThreadId, sentAt };

  const message = [
    ...(flags.failover ? [failoverPrefix + flags.reason.trim(), ""] : []),
    `Escalation (${kind}) for ${lane.replace(/[\x00-\x1f\x7f]/g, " ")}`,
    "",
    `Summary: ${summary}`,
    ...options.map((option, index) => `${index + 1}. ${option}${index === 0 ? " (recommended)" : ""}`),
    ...(deadline === null ? [] : [`Deadline: ${deadline}`]),
    "",
    "```json",
    JSON.stringify(payload, null, 2),
    "```",
    "",
    `-- WB_MSG from=${environment ?? "unknown"}/${thread} kind=${footerKinds.get(kind)} sent=${sentAt} id=${requestId} re=${re}`,
  ].join("\n");
  return { payload, message };
}

function escalationTarget(home, scope, to) {
  const file = path.join(workbenchStateDir(home), "workers.json");
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("cannot read installed workers.json; configure an escalation address and run awb install");
  }
  const policy = config?.base?.policy;
  const coordinatorConfigured = policy?.inbox_intake != null && policy.inbox_intake !== false;
  const useCoordinator = to === "coordinator" || (scope === "ops" && to !== "chief" && coordinatorConfigured);
  if (useCoordinator && !coordinatorConfigured) {
    throw new Error("policy.inbox_intake.coordinator is not configured; run awb install");
  }
  const key = useCoordinator ? "policy.inbox_intake.coordinator" : "policy.chief_pm";
  const address = useCoordinator ? policy.inbox_intake.coordinator : policy?.chief_pm;
  if (!isEscalationAddress(address)) {
    throw new Error(`${key} requires valid environment and thread IDs in installed workers.json; configure it and run awb install`);
  }
  return { target: { environmentId: address.environment, threadId: address.thread },
    recipient: useCoordinator ? "Coordinator" : "Chief PM" };
}

function localT3Environment() {
  const t3Home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  try {
    const id = fs.readFileSync(path.join(t3Home, "userdata", "environment-id"), "utf8").trim();
    return token.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function runEscalate(args, { home } = {}) {
  try {
    const flags = parseEscalation(args);
    if (flags.help) {
      console.log(escalateHelp);
      return 0;
    }
    if (flags.home === "") throw new Error("--home requires a path");
    const selectedHome = path.resolve(flags.home ?? home ?? os.homedir());
    const environment = localT3Environment();
    const { payload, message } = buildEscalation(flags, environment);
    const { target, recipient } = escalationTarget(selectedHome, flags.scope, flags.to);
    if (flags.json) console.log(JSON.stringify({ target, payload, message }, null, 2));
    else console.log(`${recipient} target: environmentId=${target.environmentId} threadId=${target.threadId}\n\n${message}`);
    return 0;
  } catch (error) {
    console.error(`awb escalate: ${error.message}`);
    return 1;
  }
}
