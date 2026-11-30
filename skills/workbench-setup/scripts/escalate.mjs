import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { workbenchStateDir } from "./cli.mjs";

export const escalateHelp = `Usage: awb escalate --kind <decision|blocker|alert> --summary <text> [options]

Options:
  --option <label>       Repeat 2–5 times, up to 40 characters each (first is recommended)
  --deadline <time>      Optional UTC deadline as YYYY-MM-DDTHH:MM:SSZ
  --lane <name>          Lane name (defaults to the current directory name)
  --source-thread <id>   Sender thread (defaults to T3_THREAD_ID, if set)
  --re <id>              Related WB_MSG ID (defaults to "none")
  --home <path>          Use a selected home directory
  --json                 Print the target, payload and message as JSON
  --send                 Deliver to the configured Chief PM on local T3
  --t3-cmd <command>     Use a different T3 executable for --send
  --help, -h             Show command help

The summary must contain 1–300 characters. Decisions require options.
The recipient comes from policy.chief_pm in the installed workers.json.`;

const footerKinds = new Map([
  ["decision", "decision-request"],
  ["blocker", "blocked"],
  ["alert", "alert"],
]);
const token = /^[^\s\x00-\x1f\x7f]+$/;
const utcSeconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const formatTime = (date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");
const characterCount = (value) => Array.from(value).length;

function parseEscalation(args) {
  const { values } = parseArgs({
    args,
    options: {
      kind: { type: "string" },
      summary: { type: "string" },
      option: { type: "string", multiple: true, default: [] },
      deadline: { type: "string" },
      lane: { type: "string", default: path.basename(process.cwd()) || "unknown" },
      "source-thread": { type: "string" },
      re: { type: "string", default: "none" },
      home: { type: "string" },
      json: { type: "boolean" },
      send: { type: "boolean" },
      "t3-cmd": { type: "string", default: "t3" },
      help: { type: "boolean", short: "h" },
    },
  });
  return values;
}

function buildEscalation(flags, environment) {
  const { kind, lane, re, deadline = null } = flags;
  if (!footerKinds.has(kind)) throw new Error("--kind must be decision, blocker or alert");
  const summary = flags.summary?.trim();
  if (!summary || characterCount(summary) > 300 || /[\x00-\x08\x0b-\x1f\x7f]/.test(flags.summary)) {
    throw new Error("--summary must contain 1–300 characters and may only use tabs and newlines as control characters");
  }
  const options = flags.option.map((option) => option.trim());
  if ((kind === "decision" || options.length > 0) && (options.length < 2 || options.length > 5)) {
    throw new Error("--option must be supplied 2–5 times when required or provided");
  }
  if (options.some((option) => !option || characterCount(option) > 40 || /[\x00-\x1f\x7f]/.test(option))) {
    throw new Error("each --option must be a single-line label of 1–40 characters");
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
  const sourceThreadId = flags["source-thread"] ?? (process.env.T3_THREAD_ID || null);
  if (sourceThreadId !== null && !token.test(sourceThreadId)) throw new Error("--source-thread must be a nonblank ID");
  if (!token.test(re)) throw new Error("--re must be a nonblank WB_MSG ID or none");

  const thread = sourceThreadId ?? "unknown";
  const requestId = `${thread.slice(-8)}:${randomInt(1, 2 ** 48 - 1)}`;
  const sentAt = formatTime(new Date());
  const payload = { schema: "awb-escalation/v1", requestId, kind, summary, options, deadline, lane, sourceThreadId, sentAt };

  const message = [
    `Escalation (${kind}) for ${lane.replace(/[\x00-\x1f\x7f]/g, " ")}`,
    "",
    `Summary: ${summary.replaceAll("\n", "\n  ")}`,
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

function chiefTarget(home) {
  const file = path.join(workbenchStateDir(home), "workers.json");
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("cannot read installed workers.json; configure policy.chief_pm and run awb install");
  }
  const { environment, thread } = config?.base?.policy?.chief_pm ?? {};
  if (![environment, thread].every((id) => typeof id === "string" && token.test(id)) || thread.startsWith("-")) {
    throw new Error("policy.chief_pm requires valid environment and thread IDs in installed workers.json; run awb install");
  }
  return { environmentId: environment, threadId: thread };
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

export function runEscalate(args, home) {
  try {
    const flags = parseEscalation(args);
    if (flags.help) {
      console.log(escalateHelp);
      return 0;
    }
    if (flags.home === "") throw new Error("--home requires a path");
    const environment = localT3Environment();
    const { payload, message } = buildEscalation(flags, environment);
    const target = chiefTarget(flags.home ?? home);
    const address = `environmentId=${target.environmentId} threadId=${target.threadId}`;
    if (flags.send) {
      const fallback = `Use awb escalate --json and pass the message to MCP t3_thread_send (${address}).`;
      if (environment !== target.environmentId) {
        throw new Error(`cannot verify that the Chief PM is on local T3. ${fallback}`);
      }
      const result = spawnSync(flags["t3-cmd"], ["thread", "send", target.threadId, message]);
      if (result.error || result.status !== 0) {
        const reason = result.error?.code ?? result.signal ?? `exit ${result.status}`;
        throw new Error(`local T3 delivery failed (${reason}). ${fallback}`);
      }
    }
    if (flags.json) console.log(JSON.stringify({ target, payload, message }, null, 2));
    else if (flags.send) console.log(`Escalation sent to ${address}`);
    else console.log(`Chief PM target: ${address}\n\n${message}`);
    return 0;
  } catch (error) {
    console.error(`awb escalate: ${error.message}`);
    return 1;
  }
}
