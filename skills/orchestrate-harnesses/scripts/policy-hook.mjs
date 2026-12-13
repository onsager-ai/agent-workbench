// Enforce Worker, GitHub polling, and user-question policies, and stamp WB_MSG footers.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { denialLane, denialModel } from "./denial-metadata.mjs";
import { shadowSignWbMsg } from "./wb-msg-signing.mjs";
import { CONFIG_MISSING, delegateTier, resolvePath, selectWorkerProfile, t3HasActiveBackgroundWork, t3Thread, topLevelT3Thread, t3WorkerTier } from "./worker-context.mjs";
import { decodeRosterSnapshot, readBoundedRosterState, readIdentityMode,
  ROSTER_SHADOW_MAX_ROW_BYTES, ROSTER_SHADOW_STOP_BYTES } from "./roster-identity.mjs";

const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 20)) {
  console.error("agent-workbench: Node 22.20 or newer is required (found " + process.versions.node + ").");
  process.exit(1);
}
const windows = process.platform === "win32";

const APPROVAL = "L3 Opus Worker needs the user's approval for this task (orchestrate-harnesses Worker ladder).";
const PROTECTED_BRANCH_REASON = "The local main branch is protected. Use a task branch, origin/main, " +
  "or git switch -c <task> origin/main.";
const PROTECTED_BRANCHES = new Set(["main", "master"]);
const POLLING = "Blocking GitHub waits are disabled. Use watch_pull_request for waiting and single-call reads " +
  "for status or logs (see orchestrate-harnesses' GitHub API budget section).";
const SLEEP_LOOP = "Sleep loops are disabled. Use t3_background_wait or Monitor.";
const CI_DOWNLOAD = "Artifact downloads write files. Send this step to the branch Worker.";
const EXCEPTION_WRITE_REASON = "Agent tools cannot change the AWB exception configuration or claims.";
const ONE_SHOT_CALL = /^[ \t]*agent-workbench[ \t]+ops[ \t]+run-once[ \t]+([a-z][a-z0-9-]{0,63})[ \t]*(?![\s\S])/;
const ONE_SHOT_LAUNCHERS = new Set(["agent-workbench", "awb", "workbench.mjs", "workbench.py", "awb.mjs"]);
const ONE_SHOT_MENTION = /\b(?:agent-workbench|awb|workbench\.(?:mjs|py))\b[\s\S]*\brun-once\b/;
const RULE = {
  protectedBranch: "protected-branch", polling: "github-polling", sleepLoop: "sleep-loop",
  ciDownload: "ci-download", delegationModel: "delegation-model", delegationTier: "delegation-tier",
  delegationIsolation: "delegation-isolation", dispatchApproval: "dispatch-approval", workerConfig: "worker-config",
  workerEffort: "worker-effort", workerSandbox: "worker-sandbox",
  threadLaunch: "thread-launch", schedule: "schedule", browserManager: "browser-manager",
  managerWorkLimit: "manager-work-limit", managerEdit: "manager-edit", managerShellWrite: "manager-shell-write",
  managerSharePath: "manager-share-path",
  codexShellApproval: "codex-shell-approval", modelOverride: "model-override", inheritedModel: "inherited-model",
  nativeSubagent: "native-subagent", managerTurnReset: "manager-turn-reset", managerTurnUpdate: "manager-turn-update",
  readOnlyWorker: "read-only-worker", workerSecret: "worker-secret", prWatchTarget: "pr-watch-target", workerAutomation: "worker-automation",
  workerEnvironmentLink: "worker-environment-link",
  oneShotJob: "one-shot-job", oneShotState: "one-shot-state", policyError: "policy-error",
  exceptionState: "exception-state",
  chiefInbox: "chief-inbox", chiefRouting: "chief-routing", chiefFailover: "chief-routing-failover", workerSendMode: "worker-send-mode",
  deferredSendInput: "deferred-send-input", wbMsgFooter: "wb-msg-footer",
  antigravityAskQuestion: "antigravity-ask-question",
  ostromConnect: "ostrom-connect",
  ostromCheckpoint: "ostrom-checkpoint",
  threadObservation: "thread-observation",
};
const THREAD_LIMIT_MAXIMA = { list_limit: 25, read_limit: 20, run_limit: 3 };
const PR_WATCH_STATUS_RULE = {
  id: "pr-watch-status",
  reason: "Watch only PRs waiting on checks or reviews; mark ready / rebase first.",
  blocked: [
    { state: "CLOSED" },
    { state: "OPEN", isDraft: true, until: "merged" },
    { state: "OPEN", mergeable: "CONFLICTING" },
  ],
};
const T3_MODEL = "Set target.model (and effort in target.options) for the Worker tier you chose " +
  "before dispatching with delegate_task.";
const READ_ONLY_STAMP = "This Worker is read-only: no file writes or edits (including write_file and edit_file), commits, pushes, PRs, or other state changes. " +
  "Do not use heredocs, python3 or node scripts, git fetch, or shell redirections. " +
  "Use native read tools or simple read-only commands. Return drafted text or reports in your reply without writing them to disk.";
const THREAD_LAUNCH = "Managers may launch a top-level T3 thread only when the user requests one; " +
  "set nonblank environmentId and projectId and select an exact configured model. " +
  "For models listed in policy.manager_models, quote the user's approval in the launch text as `L3 approval: <link to the approval>`. " +
  "Model configuration calls require an explicit threadId and are limited to non-opt-in L1/L2, " +
  "except for policy.manager_model_pairs or targets in policy.manager_threads with a model in policy.manager_models. " +
  "Workers must not launch top-level threads or change thread models. Use a Worker or current-thread wakeup for follow-up work.";
const SCHEDULE_TASK = "This schedule_task call does not meet the registered schedule rules. " +
  "Use the personal automation registry before activating automation. A Claude Manager or an enrolled Antigravity or Codex Manager " +
  "can create or re-enable a schedule that matches an entry in policy.schedules for the current T3 thread. " +
  "Codex can create or update fixed_time and once schedules. " +
  "A registered interval prompt update takes only scheduledTaskId and prompt. A registered schedule update takes only scheduledTaskId and schedule matching policy.schedules. " +
  "To re-enable a Codex interval, opt in with allow_interval_enable and pass only scheduledTaskId and enabled: true. " +
  "Identified schedules can be paused.";
const BROWSER_TOOL = /^mcp__t3_code(?:_direct)?__(preview_.+|t3_preview_.+)$/;
const BROWSER_MANAGER = "Browser tools other than status require a Claude Manager main loop with valid turn state.";
const NATIVE_EDITS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const AGY_TARGET_FILE_EDITS = new Set(["write_to_file", "replace_file_content", "multi_replace_file_content"]);
const AGY_EDITS = new Set([
  ...AGY_TARGET_FILE_EDITS, "generate_image", "write_file", "edit_file", "create_file", "delete_file", "file_delete", "client_edit_file",
]);
const AGY_SUBAGENTS = new Set(["invoke_subagent", "define_subagent", "swarm", "run_workflow"]);
const MANAGER_APPROVAL = "Manager work approval: <link to a Chief PM or owner message>";
const OBSERVATION_COUNT_EXEMPT = /^mcp__t3[-_]code__(?:t3_thread_list|t3_thread_read|t3_thread_search|t3_environment_links)$/;
const OBSERVED_DISPATCH_TOOLS = new Set(["mcp__t3_code__delegate_task"]);
const COUNT_EXEMPT = /^(?:mcp__t3[-_]code__)?(?:t3_thread_send|t3_thread_configure|schedule_task|list_scheduled_tasks|delete_scheduled_task|CronDelete|t3_preview_list|t3_preview_close|watch_pull_request|t3_queue|send_to_user|t3_pending_request|t3_background_wait|orchestrator_capabilities|task_status|task_cancel|t3_thread_wait|SendMessage|TaskStop|Agent|Task|spawn_agent|delegate_task|AskUserQuestion|ToolSearch|pull_request_merge|pull_request_review|pull_request_respond|link_pull_requests?|unwatch_pull_request|pull_request_create)$/;
const MUTATING_GIT = new Set(["commit", "push", "tag", "merge", "rebase", "reset", "checkout", "switch", "stash", "add"]);
const APPROVAL_LINE = "Get it first (through the Chief PM when one is registered), then add a line " +
  "`L3 approval: <link to the approval>` to the brief and retry.";

const INHERITED_MODEL = "Workers cannot inherit the Manager's model. Use a configured Claude tier agent " +
  "(subagent_type: <role>) or pass model explicitly.";
const INHERITING_AGENT_TYPES = new Set([undefined, null, "general-purpose", "Plan", "Explore", "claude"]);
const MODEL_OVERRIDE = "model overrides the model in this agent's definition, so a tier agent would run on " +
  "the wrong model. Drop model and let subagent_type select the tier.";
const stopReason = (codex) => `If this asks the user something, re-ask it with ${codex ? "request_user_input" : "AskUserQuestion"}, putting the recommended ` +
  "option first and offering your best guesses as options for open-ended answers. " +
  (codex ? "If a Chief PM is registered, route owner decisions there, and route other questions there if request_user_input is unavailable. "
    : "If it is an owner decision and a Chief PM is registered, send it to the Chief PM instead. ") +
  "If your last message does not ask the user a question, stop now without writing anything more. " +
  "Do not explain or acknowledge this check.";
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const FOOTER = /(?<![^\n])-- WB_MSG\b[^\n]*/g;
const ENROLLED_FOOTER = /(?<![^\n])[ \t]*-- WB_MSG\b[^\n]*/g;
const FOOTER_FIELD = /\s(kind|id|re)=(\S+)/g;
const FOOTER_ETA = /\seta=(\S*)/g;
const CHECKPOINT_INBOX_REASON = "Record routine results and acknowledgments with `ostrom checkpoint add`.";
const WB_MSG_KINDS = new Map([
  ["request", {}],
  ["result", { chief: "correlated" }],
  ["plan", {}],
  ["status", { chief: "correlated-eta", routineIntake: true }],
  ["decision-request", { chief: "direct" }],
  ["blocked", { chief: "direct" }],
  ["alert", { chief: "direct" }],
  ["task", {}],
  ["review", { chief: "direct" }],
  ["decision", { chief: "direct" }],
  ["review-request", {}],
  ["handover", { chief: "direct" }],
  ["eta", { routineIntake: true }],
  ["progress", { routineIntake: true }],
  ["ack", { routineIntake: true }],
]);
const CHIEF_DIRECT_KINDS = [...WB_MSG_KINDS].filter(([, policy]) => policy.chief === "direct")
  .map(([kind]) => `kind=${kind}`).join(", ");
// WB_MSG IDs use up to eight characters from the native thread ID, as in prompt triage.
const WB_MSG_ID = /^[A-Za-z0-9_:-]{1,8}:[1-9]\d{0,15}$/;
const DEFERRED_T3_CALL = /^mcp__t3[-_]code__tool_call$/;
const DEFERRED_SEND_FIELDS = new Set(["threadId", "message", "environmentId", "mode", "freshContext", "outputSchema", "clientRequestId"]);

const isDict = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function dict(value) {
  if (!isDict(value)) throw new TypeError("expected an object");
  return value;
}

function threadObservationDenial(tool, input, workers, event) {
  if (!/^mcp__t3_code(?:_direct)?__t3_thread_(?:list|read)$/.test(tool)) return undefined;
  const isList = tool.endsWith("_list");
  const inputArgs = isDict(input) ? input : {};
  let limits = THREAD_LIMIT_MAXIMA;
  try {
    const bundle = JSON.parse(fs.readFileSync(workers, "utf8"));
    const configured = selectWorkerProfile(bundle, event).config.policy?.thread_limits;
    if (isDict(configured)) limits = Object.fromEntries(Object.entries(THREAD_LIMIT_MAXIMA).map(([name, maximum]) => {
      const value = configured[name];
      return [name, Number.isSafeInteger(value) && value > 0 ? Math.min(maximum, value) : maximum];
    }));
  } catch {}
  const limitCap = limits[isList ? "list_limit" : "read_limit"];
  if (!Number.isSafeInteger(inputArgs.limit) || inputArgs.limit <= 0 || inputArgs.limit > limitCap) {
    return `Set limit to a positive integer at most ${limitCap}.`;
  }
  if (!isList) {
    if (Object.hasOwn(inputArgs, "runLimit") && typeof inputArgs.runLimit === "number" && inputArgs.runLimit > limits.run_limit) {
      return `Set runLimit to at most ${limits.run_limit}, or omit runLimit.`;
    }
    return undefined;
  }
  const statuses = Array.isArray(inputArgs.statuses) && inputArgs.statuses.some((value) => typeof value === "string" && value.trim());
  const title = typeof inputArgs.titleContains === "string" && inputArgs.titleContains.trim();
  if (inputArgs.settled !== false && !statuses) return "Set settled to false or statuses to a nonempty list of status strings.";
  if (inputArgs.allProjects === true && !title && !statuses) return "Set titleContains to a nonblank string or statuses to a nonempty list of status strings when allProjects is true.";
  if (inputArgs.includeSubagents === true && !(typeof inputArgs.projectId === "string" && inputArgs.projectId.trim())) {
    return "Set projectId to a nonblank project ID when includeSubagents is true.";
  }
  return undefined;
}

function t3Identity() {
  const thread = (process.env.T3CODE_THREAD_ID || "").trim();
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  let environment;
  try {
    environment = fs.readFileSync(path.join(home, "userdata/environment-id"), "utf8").trim();
  } catch {
    return null;
  }
  return environment ? [environment, thread] : null;
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
};

// A lock is stale when its owner pid is dead. A lock without a readable pid is only stale once its
// creator has had time to write one.
function lockStale(lock) {
  let pid = NaN;
  try {
    pid = Number(fs.readFileSync(path.join(lock, "pid"), "utf8"));
  } catch {}
  try {
    return pid ? !pidAlive(pid) : Date.now() - fs.statSync(lock).mtimeMs > 10000;
  } catch {
    return false;
  }
}

const uniqueName = (lock, label) => `${lock}.${label}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

// Move a stale lock aside before deleting it, then re-check what was moved: another process may
// have replaced the stale lock with a live one between the check and the rename.
function reclaimStaleLock(lock) {
  if (!lockStale(lock)) return false;
  const aside = uniqueName(lock, "stale");
  try {
    fs.renameSync(lock, aside);
  } catch {
    return true;
  }
  if (lockStale(aside)) {
    fs.rmSync(aside, { recursive: true, force: true });
    return true;
  }
  try {
    fs.renameSync(aside, lock);
  } catch {
    fs.rmSync(aside, { recursive: true, force: true });
  }
  return false;
}

// Only the owner (the pid file names this process) removes a lock.
function releaseLock(lock) {
  try {
    if (Number(fs.readFileSync(path.join(lock, "pid"), "utf8")) !== process.pid) return;
    const aside = uniqueName(lock, "done");
    fs.renameSync(lock, aside);
    fs.rmSync(aside, { recursive: true, force: true });
  } catch {}
}

// Lock directory holding the owner pid. When another process keeps it past the retry budget (the
// critical section takes milliseconds) this throws, and the hook passes the message through unstamped.
function withLock(lock, action) {
  let acquired = false;
  for (let attempt = 0; attempt < 100 && !acquired; attempt++) {
    try {
      fs.mkdirSync(lock);
      acquired = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!reclaimStaleLock(lock)) sleep(10);
    }
  }
  if (!acquired) throw new Error("counter lock is busy");
  try {
    fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
    return action();
  } finally {
    releaseLock(lock);
  }
}

function readLegacySequence(directory, thread) {
  const name = thread.replaceAll("/", "_") + ".seq";
  if (name.includes("\0") || (windows && /[<>:"\\|?*\x01-\x1f]/.test(name))) return "";
  const file = path.join(directory, name);
  if (path.dirname(file) !== directory) return "";
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return "";
  } catch {
    return "";
  }
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return "";
    const flag = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    const text = fs.readFileSync(file, { encoding: "utf8", flag }).trim();
    return /^\+?\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? text : "";
  } catch (error) {
    if (["ENOENT", "ENAMETOOLONG", "ELOOP"].includes(error.code)) return "";
    throw error;
  }
}

function nextSequence(stateDir, thread) {
  const directory = path.join(stateDir, "wbmsg");
  fs.mkdirSync(directory, { recursive: true });
  const key = crypto.createHash("sha256").update(thread).digest("hex");
  const counter = path.join(directory, key + ".seq");
  return withLock(counter + ".lock", () => {
    let text = "";
    try {
      text = fs.readFileSync(counter, "utf8").trim();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      text = readLegacySequence(directory, thread);
    }
    if (text && !/^[+-]?\d+$/.test(text)) throw new TypeError("invalid counter");
    const value = Number(text || 0) + 1;
    const temporary = `${counter}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, String(value));
    fs.renameSync(temporary, counter);
    return value;
  });
}

const footerIdPrefix = (thread) => `${thread.slice(-8)}:`;

function readFooter(message, enrolled = false) {
  if (typeof message !== "string") return undefined;
  const matches = [...message.matchAll(enrolled ? ENROLLED_FOOTER : FOOTER)];
  const match = matches.at(-1);
  if (!match) return undefined;
  const entries = [...match[0].matchAll(FOOTER_FIELD)].map(([, key, value]) => [key, value]);
  const fields = Object.fromEntries(entries);
  const singleFinal = matches.length === 1 && Boolean(message.slice(0, match.index).trim()) &&
    !message.slice(match.index + match[0].length).trim();
  const final = singleFinal && entries.length === Object.keys(fields).length;
  return { match, fields, final, singleFinal };
}

function enrolledFooterDenial(parsed) {
  if (!parsed?.singleFinal) return "Add exactly one final WB_MSG footer after the message body.";
  const line = parsed.match[0].trimEnd();
  if (!/^-- WB_MSG(?:[ \t]|$)/.test(line)) return "Malformed WB_MSG footer. Use -- WB_MSG followed by key=value fields.";
  const tokens = line.split(/[ \t]+/).slice(2);
  const seen = new Set();
  for (const token of tokens) {
    const field = /^(kind|re|id|from|sent|eta|goal|sig_v|kid|sig)=(\S*)$/.exec(token);
    if (!field) return "Malformed WB_MSG footer. Use supported key=value fields.";
    const [, key, value] = field;
    // ETA retains its existing advisory for invalid or repeated timestamps.
    if (seen.has(key) && key !== "eta") return `WB_MSG footer contains duplicate ${key} fields.`;
    seen.add(key);
    if (key === "re" && value !== "none" && !WB_MSG_ID.test(value)) {
      const display = JSON.stringify(value.slice(0, 64)).replace(/[^\x20-\x7e]/g,
        (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
      return `Invalid WB_MSG re=${display}${value.length > 64 ? "…" : ""}. Use none or a WB_MSG ID.`;
    }
    if (!value && !["kind", "eta"].includes(key)) return "Malformed WB_MSG footer. Use supported key=value fields.";
  }
  if (!WB_MSG_KINDS.has(parsed.fields.kind)) return "WB_MSG footer requires one defined kind.";
  if (!seen.has("re")) return "WB_MSG footer requires re=none or a WB_MSG ID.";
}

function stampFooter(args, stateDir, identity, { parsed, eta, defaultRequest, enrolled }) {
  const { message } = dict(args);
  if (typeof message !== "string" || !identity?.[1] || stateDir === null || (!parsed && !defaultRequest)) return null;
  const { match, fields } = parsed ?? { fields: { kind: "request" } };
  const goal = fields.kind === "task" && match?.[0].match(/\sgoal=(\S+)/)?.[1];
  const [environment, thread] = identity;
  const sent = new Date().toISOString().slice(0, 16) + "Z";
  const id = `${footerIdPrefix(thread)}${nextSequence(stateDir, thread)}`;
  if (enrolled && !WB_MSG_ID.test(id)) throw new TypeError("invalid WB_MSG ID");
  const footer = `-- WB_MSG from=${environment}/${thread} kind=${fields.kind ?? "decision"} sent=${sent} ` +
    `id=${id} re=${fields.re ?? "none"}` +
    `${eta ? ` eta=${eta}` : ""}${goal ? ` goal=${goal}` : ""}`;
  const updated = match
    ? message.slice(0, match.index) + footer + message.slice(match.index + match[0].length)
    : message + (message.trimEnd() ? "\n\n" : "") + footer;
  return { ...args, message: updated, ...(enrolled && { clientRequestId: id }) };
}

function etaIsValid(value) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(value ?? "")) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 16) + "Z" === value;
}

function resolveEta(message, parsed, identity) {
  if (!parsed) return {};
  const { match, fields } = parsed;
  const [authored, extra] = match[0].matchAll(FOOTER_ETA);
  if (authored) {
    if (!extra && etaIsValid(authored[1])) return { eta: authored[1] };
    return { advisory: fields.kind === "plan"
      ? "WB_MSG kind=plan needs one valid footer eta=YYYY-MM-DDTHH:MMZ; add or correct it before sending."
      : "WB_MSG eta was omitted. Use one valid UTC timestamp in YYYY-MM-DDTHH:MMZ format." };
  }
  if (fields.kind === "plan") {
    return { advisory: "WB_MSG kind=plan needs one valid footer eta=YYYY-MM-DDTHH:MMZ; add or correct it before sending." };
  }
  const correlatedReply = ["status", "result"].includes(fields.kind) && fields.re && fields.re !== "none";
  if (!correlatedReply || !identity?.[1]) return {};
  const [candidate, another] = message.slice(0, match.index).matchAll(/\bETA[ \t]*:[ \t]*(?=(\S*))/gi);
  if (!candidate) return {};
  const eta = candidate[1].replace(/[.,;!?]$/, "");
  if (!another && etaIsValid(eta)) return { eta };
  return { advisory: "WB_MSG could not add an ETA. Use one explicit UTC timestamp such as ETA: 2026-12-04T13:15Z." };
}

function sentMessageId(message) {
  const footer = readFooter(message);
  if (!footer?.final) return undefined;
  const fields = [...footer.match[0].matchAll(/\s(from|sent)=(\S+)/g)];
  if (fields.length !== 2) return undefined;
  const { from, sent } = Object.fromEntries(fields.map(([, key, value]) => [key, value]));
  const identity = t3Identity();
  if (!identity?.[0] || !identity[1] || from !== `${identity[0]}/${identity[1]}` ||
      !sent || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/.test(sent)) return undefined;
  const prefix = footerIdPrefix(identity[1]);
  const { id } = footer.fields;
  if (typeof id !== "string" || !id.startsWith(prefix) ||
      !/^[1-9]\d*$/.test(id.slice(prefix.length))) return undefined;
  return id;
}

function explicitSendEnvironment(input) {
  return typeof input.environmentId === "string" ? input.environmentId.trim() : "";
}

function deferredSend(tool, args, agy) {
  // T3 trims the dispatch name, then passes the nested argument object to the tool.
  const invokesSend = (call) => isDict(call) && typeof call.name === "string" && call.name.trim() === "t3_thread_send";
  if (agy && tool === "call_mcp_tool" && args.ServerName === "t3-code") {
    if (args.ToolName === "t3_thread_send") {
      return { input: args.Arguments, wrap: (input) => ({ Arguments: input }) };
    }
    if (args.ToolName === "tool_call" && invokesSend(args.Arguments)) {
      return { input: args.Arguments.arguments, wrap: (input) => ({
        Arguments: { ...args.Arguments, arguments: input },
      }) };
    }
  }
  if (DEFERRED_T3_CALL.test(tool) && invokesSend(args)) {
    return { input: args.arguments, wrap: (input) => ({ arguments: input }) };
  }
}

function validSendMode(mode) {
  return mode == null || ["auto", "queue", "steer", "restart"].includes(mode);
}

function validDeferredSend(input, enrolled) {
  if (!isDict(input) || !Object.keys(input).every((key) => DEFERRED_SEND_FIELDS.has(key))) return false;
  const nonblank = (value) => typeof value === "string" && value.trim().length > 0;
  const { threadId, message, environmentId, mode, freshContext, outputSchema, clientRequestId } = input;
  return nonblank(threadId) && nonblank(message) && message.trim().length <= 120_000 &&
    (environmentId == null || nonblank(environmentId)) &&
    validSendMode(mode) &&
    (freshContext == null || typeof freshContext === "boolean") &&
    (outputSchema == null || isDict(outputSchema)) &&
    (enrolled || clientRequestId == null || (nonblank(clientRequestId) && clientRequestId.trim().length <= 256 && clientRequestId.isWellFormed()));
}

function readInboxConfig(workers) {
  if (!workers) return {};
  try { return JSON.parse(fs.readFileSync(workers, "utf8")).base ?? {}; } catch { return {}; }
}

function targetsInbox(inbox, thread, environment) {
  return Boolean(inbox && thread === inbox.thread && environment === inbox.environment);
}

async function resultCheckpointFallbackReason() {
  // The hook can also be installed without the setup skill.
  const setup = await import("../../workbench-setup/scripts/rule-dependencies.mjs").catch(() => null);
  if (!setup) return "the AWB checkpoint dependency check could not load.";
  if (!setup.ruleToolAvailable("ostrom")) return "ostrom is unavailable on PATH.";
}

async function routineIntakeDenial(rules, intakeEnabled, kind) {
  if (!intakeEnabled) return;
  const rule = Array.isArray(rules) && rules.find((row) =>
    row?.id === RULE.chiefInbox && row.action === "inbox.send" && row.decide === "deny");
  if (rule) {
    try {
      const { evaluateRules, normalizeMessageKind } = await import("../../workbench-setup/scripts/typed-rules.mjs");
      const result = evaluateRules([rule], "inbox.send", { intakeEnabled, messageKind: normalizeMessageKind(kind) });
      return result.matches?.[0];
    } catch {
      // A partial skill install or invalid compiled row still uses the legacy guard.
    }
  }
  if (WB_MSG_KINDS.get(kind)?.routineIntake) {
    return {
      id: RULE.chiefInbox,
      reason: "Record routine status, ETAs, progress, and acknowledgments in your Ostrom lane record.",
    };
  }
}

function chiefInboxAdmits(chief, parsed, eta, allowCorrelatedStatus, previousOwners = []) {
  const footer = parsed?.final ? parsed.fields : undefined;
  const admission = WB_MSG_KINDS.get(footer?.kind)?.chief;
  if (admission === "direct") return true;
  const refersTo = (thread) => {
    const prefix = footerIdPrefix(thread);
    return footer?.re?.startsWith(prefix) && /^[1-9]\d*$/.test(footer.re.slice(prefix.length));
  };
  const now = Date.now();
  const correlated = refersTo(chief.thread) || previousOwners.some(({ thread, moved_at }) => {
    const age = now - Date.parse(moved_at);
    return age >= 0 && age <= 30 * 24 * 60 * 60 * 1000 && refersTo(thread);
  });
  return correlated && (admission === "correlated" || (admission === "correlated-eta" && allowCorrelatedStatus && eta));
}

function isManagerSendTarget(workers, event, input, targetThread, caller) {
  const explicitEnvironment = explicitSendEnvironment(input);
  const localEnvironment = t3Identity()?.[0];
  const targetEnvironment = explicitEnvironment || localEnvironment;
  if ((!explicitEnvironment || explicitEnvironment === localEnvironment) && targetThread === caller?.parentThreadId) return true;
  if (!workers) return false;
  try {
    const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(workers, "utf8")), event);
    const chief = config.policy.chief_pm;
    return config.policy.manager_threads?.includes(targetThread) ||
      (chief && targetEnvironment === chief.environment && targetThread === chief.thread);
  } catch {
    return false;
  }
}

// Port of Python shlex (posix mode, punctuation_chars=";|&()\n", whitespace " \t\r", commenters "#").
const PUNCTUATION = ";|&()\n";
const WHITESPACE = " \t\r";
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WORDCHARS = new Set(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_" +
  "ßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞ" + "~-./*?=");

function shlex(text, whitespaceSplit, redirects = false, withMetadata = redirects, nativeWindows = false) {
  const punctuation = redirects ? PUNCTUATION + "<>" : PUNCTUATION;
  const wordChar = (char) => WORDCHARS.has(char) || (nativeWindows && (char === "\\" || char === ":"));
  const chars = Array.from(text);
  const pushback = [];
  let position = 0;
  const tokens = [];
  const read = () => (pushback.length ? pushback.pop() : position < chars.length ? chars[position++] : "");
  const skipLine = () => {
    let character;
    while ((character = read()) !== "" && character !== "\n");
    if (character === "\n") pushback.push(character);
  };
  const shellExpansion = (open = read()) => {
    if (open !== "(" && open !== "{") {
      if (open) pushback.push(open);
      return "$";
    }
    const close = open === "(" ? ")" : "}";
    let expansion = "$" + open;
    let depth = 1;
    let quote = "";
    while (depth) {
      const character = read();
      if (!character) throw new Error("Unclosed assignment expansion");
      expansion += character;
      if (character === "\\" && quote !== "'") expansion += read();
      else if (quote) {
        if (character === quote) quote = "";
      } else if (["'", '"', "`"].includes(character)) quote = character;
      else if (character === open) depth++;
      else if (character === close) depth--;
    }
    return expansion;
  };
  for (;;) {
    let state = " ";
    let escapedState = " ";
    let quoted = false;
    let token = "";
    let eof = false;
    let operator = false;
    let leadingTilde = false;
    let escaped = false;
    let substitutionRedirect = false;
    for (;;) {
      const next = read();
      if (state === " ") {
        if (!next) { eof = true; break; }
        if (WHITESPACE.includes(next)) {
          if (token || quoted) break;
        } else if (next === "#") {
          skipLine();
        } else if (next === "\\" && !nativeWindows) {
          escapedState = "a";
          state = next;
        } else if (wordChar(next)) {
          token = next;
          leadingTilde = next === "~";
          state = "a";
        } else if (punctuation.includes(next)) {
          token = next;
          state = "c";
          operator = true;
        } else if (next === "'" || next === '"') {
          state = next;
        } else if (whitespaceSplit) {
          token = next;
          state = "a";
        } else {
          token = next;
          break;
        }
      } else if (!whitespaceSplit && next === "$" && (state === "a" || state === '"') && ASSIGNMENT.test(token)) {
        token += shellExpansion();
      } else if (state === "'" || state === '"') {
        quoted = true;
        if (!next) throw new Error("No closing quotation");
        if (redirects && state === '"' && next === "$" && chars[position] === "(" && chars[position + 1] !== "(") {
          const expansion = shellExpansion();
          substitutionRedirect ||= hasOutputRedirect(shlex(expansion.slice(2, -1), true, true), false);
          token += expansion;
        } else if (redirects && state === '"' && next === "`") {
          // Keep this form conservative if the substitution contains a redirect.
          let inner = "";
          for (let char = read(); char && char !== "`"; char = read()) inner += char;
          substitutionRedirect ||= inner.includes(">");
          token += "`" + inner + "`";
        } else if (next === state) state = "a";
        else if (next === "\\" && state === '"' && !nativeWindows) {
          escapedState = state;
          state = next;
        } else token += next;
      } else if (state === "\\") {
        if (!next) throw new Error("No escaped character");
        if ((escapedState === "'" || escapedState === '"') && next !== state && next !== escapedState) token += state;
        escaped = true;
        token += next;
        state = escapedState;
      } else {
        if (!next) { eof = true; break; }
        if (WHITESPACE.includes(next)) {
          state = " ";
          if (token || quoted) break;
        } else if (state === "c") {
          if (punctuation.includes(next)) token += next;
          else {
            pushback.push(next);
            break;
          }
        } else if (next === "'" || next === '"') {
          state = next;
        } else if (next === "\\" && !nativeWindows) {
          escapedState = "a";
          state = next;
        } else if (wordChar(next) || (whitespaceSplit && !punctuation.includes(next))) {
          token += next;
        } else {
          pushback.push(next);
          state = " ";
          if (token || quoted) break;
        }
      }
    }
    if (eof && !token && !quoted) return tokens;
    tokens.push(withMetadata ? { token, operator, quoted, leadingTilde, escaped, substitutionRedirect } : token);
    if (eof) return tokens;
  }
}

const punctuationOnly = (token) => [...token].every((char) => PUNCTUATION.includes(char));
const SHELL_WORD_SEPARATOR = /[\s;|&()$`"']/.source;
const shellWords = (pattern) => new RegExp(`(?:^|${SHELL_WORD_SEPARATOR})${pattern}(?=$|${SHELL_WORD_SEPARATOR})`);
const LOOP_WORD = shellWords("(?:while|until)");
const SLEEP_WORD = shellWords("sleep(?:\\.exe)?");
const GH_WORD = shellWords("gh(?:\\.exe)?");
const GH_RUN_DOWNLOAD = shellWords("gh(?:\\.exe)?\\s+run\\s+download");
const executableName = (word) => path.win32.basename(word ?? "").toLowerCase().replace(/\.exe$/, "");

function commandWords(words) {
  let start = 0;
  while (start < words.length) {
    const word = words[start];
    if (ASSIGNMENT.test(word) || word === "env" || word === "command") start++;
    else if (word === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(words[start + 1])) start += 2;
    else break;
  }
  return words.slice(start);
}

function pollsGithub(command, nativeWindows) {
  if (typeof command !== "string") throw new TypeError("command must be a string");
  const tokens = [];
  for (const token of shlex(command, false, false, false, nativeWindows)) {
    if (token && punctuationOnly(token)) tokens.push(...token);
    else tokens.push(token);
  }
  const prefixes = new Set(["do", "then", "else", "if", "elif", "!", "while", "until"]);
  const commands = [];
  const loops = [];
  const stack = [];
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    if (["while", "until", "for"].includes(token)) stack.push(index);
    else if (token === "done" && stack.length) loops.push([stack.pop(), index]);
    if (prefixes.has(token) || (token && punctuationOnly(token))) {
      index++;
      continue;
    }
    let end = index + 1;
    while (end < tokens.length && (!tokens[end] || !punctuationOnly(tokens[end]))) end++;
    commands.push([index, commandWords(tokens.slice(index, end))]);
    index = end;
  }
  for (const [, words] of commands) {
    const [program, group, operation, ...args] = words;
    if (executableName(program) !== "gh") continue;
    if (group === "run" && operation === "watch") return POLLING;
    if (group === "pr" && operation === "checks" &&
        args.some((word) => word === "-w" || word === "--watch" || word.startsWith("--watch="))) return POLLING;
  }
  if (SLEEP_WORD.test(command.toLowerCase()) && GH_WORD.test(command.toLowerCase())) {
    for (const [start, end] of loops) {
      const loopTokens = tokens.slice(start, end);
      if (!loopTokens.includes("do")) continue;
      // Assignment tokens can hide commands inside a substitution from the argv check.
      const contains = (program, word) => commands.some(([index, words]) =>
        start < index && index < end && words[0] === program) || loopTokens.some((token) =>
        ASSIGNMENT.test(token) && token.includes("$(") && word.test(token));
      if (contains("sleep", SLEEP_WORD) && contains("gh", GH_WORD)) return `${POLLING} ${SLEEP_LOOP}`;
    }
  }
  return null;
}

function shellCommands(command, nativeWindows = false) {
  if (typeof command !== "string") throw new TypeError("command must be a string");
  const tokens = shlex(command, true, false, true, nativeWindows).flatMap((word) => word.operator
    ? word.token.match(/&&|\|\||./gs).map((token) => ({ token, operator: true }))
    : [word]);
  const controlWords = new Set(["if", "then", "elif", "else", "fi", "while", "until", "do", "done", "!"]);
  const commands = [];
  let current = [];
  let cdPrefix = null;
  for (const { token, operator, quoted, escaped } of tokens) {
    // Reserved words only have shell meaning in command position and when unquoted.
    if (!current.length && !quoted && !escaped && controlWords.has(token)) continue;
    if (operator) {
      if ((token === "&&" || token === "||") && current.length && current[0] === "cd") {
        cdPrefix = [...current, token];
        current = [];
        continue;
      }
      if (current.length) {
        commands.push([...(cdPrefix || []), ...current]);
        cdPrefix = null;
        current = [];
      }
    } else current.push(token);
  }
  if (current.length) commands.push([...(cdPrefix || []), ...current]);
  return commands;
}

// Return git argv, honoring `git -C <directory> ...`.
function gitCommand(words) {
  if (executableName(words[0]) !== "git") return [null, null];
  let argv = words.slice(1);
  let directory = null;
  while (argv.length >= 2 && argv[0] === "-C") {
    directory = argv[1];
    argv = argv.slice(2);
  }
  return [argv, directory];
}

function resolveGitContext(event, gitCwd, cdCwd) {
  const cwd = event.cwd || process.cwd();
  // Joining with path.join would collapse `..` before Git can follow symlinks.
  if (gitCwd) return path.isAbsolute(gitCwd) ? gitCwd : `${cwd}${path.sep}${gitCwd}`;
  if (cdCwd) return path.isAbsolute(cdCwd) ? cdCwd : resolvePath(path.join(cwd, cdCwd));
  return resolvePath(cwd);
}

function branchFromHead(directory) {
  let resolved;
  try {
    // The JS realpath implementation normalizes `..` before following symlinks.
    resolved = fs.realpathSync.native(directory);
  } catch {
    return null;
  }
  if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) return null;
  for (let candidate = resolved;; candidate = path.dirname(candidate)) {
    const dotGit = path.join(candidate, ".git");
    const entry = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (entry) {
      let gitDirectory = dotGit;
      if (!entry.isDirectory()) {
        if (!entry.isFile()) return null;
        const target = /^gitdir: (.+)$/.exec(fs.readFileSync(dotGit, "utf8").trim());
        if (!target) return null;
        gitDirectory = path.resolve(candidate, target[1]);
      }
      const head = path.join(gitDirectory, "HEAD");
      if (!fs.statSync(head, { throwIfNoEntry: false })?.isFile()) return null;
      return /^ref: refs\/heads\/(.+)$/.exec(fs.readFileSync(head, "utf8").trim())?.[1] ?? null;
    }
    if (candidate === path.dirname(candidate)) return null;
  }
}

function currentBranch(directory) {
  const result = spawnSync("git", ["-C", directory, "symbolic-ref", "--quiet", "--short", "HEAD"],
    { encoding: "utf8", timeout: 2000, shell: false });
  if (result.error?.code === "ENOENT") return branchFromHead(directory);
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
}

function protectedBranchGit(command, event, nativeWindows) {
  for (let words of shellCommands(command, nativeWindows)) {
    const cdCwd = words.length >= 4 && words[0] === "cd" && (words[2] === "&&" || words[2] === "||") ? words[1] : null;
    if (cdCwd) words = words.slice(3);
    const [argv, gitCwd] = gitCommand(commandWords(words));
    if (!argv || !argv.length) continue;
    const directory = resolveGitContext(event, gitCwd, cdCwd);
    const operation = argv[0];
    const args = argv.slice(1);
    if ((operation === "checkout" || operation === "switch") && args.length) {
      let branch = null;
      if ((args[0] === "-B" || args[0] === "-C") && args.length > 1) branch = args[1];
      else if (args[0] === "-b" || args[0] === "-c") branch = null;
      else if (args[0] === "-f" && args.length > 1) branch = args[1];
      else if (args[0].startsWith("-")) continue;
      else branch = args[0];
      if (PROTECTED_BRANCHES.has(branch)) {
        // `git checkout <branch> [--] <paths>` restores files, it does not switch branches.
        if (operation === "checkout" && args.length > 1 && !["-B", "-b", "-f"].includes(args[0])) continue;
        return PROTECTED_BRANCH_REASON;
      }
    }
    if (operation === "worktree" && args.length >= 3 && args[0] === "add") {
      const branchArgs = args.slice(1);
      if (branchArgs.includes("-b") || branchArgs.includes("-B")) continue;
      if (PROTECTED_BRANCHES.has(branchArgs[branchArgs.length - 1])) return PROTECTED_BRANCH_REASON;
    }
    if (operation === "push") {
      const refs = args.filter((arg) => !arg.startsWith("-"));
      const refspecs = refs.slice(1).map((ref) => ref.replace(/^\+*/, ""));
      const branchOf = (ref) => (ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref);
      const source = (ref) => ref.split(":")[0];
      const destination = (ref) => (ref.includes(":") ? ref.slice(ref.indexOf(":") + 1) : ref);
      if (refspecs.some((ref) => PROTECTED_BRANCHES.has(branchOf(destination(ref))) ||
          PROTECTED_BRANCHES.has(branchOf(source(ref))))) return PROTECTED_BRANCH_REASON;
      // With no refspec, or a HEAD/@ source, the pushed branch is the current one.
      if (refspecs.length && !refspecs.some((ref) => ["HEAD", "@"].includes(source(ref)))) continue;
    } else if (!["commit", "merge", "rebase", "cherry-pick", "revert", "reset", "am"].includes(operation)) {
      continue;
    }
    if (PROTECTED_BRANCHES.has(currentBranch(directory))) return PROTECTED_BRANCH_REASON;
  }
  return null;
}

function lastAssistantText(event) {
  const message = event.last_assistant_message;
  if (typeof message === "string") return message;
  const file = event.transcript_path;
  if (typeof file !== "string") return "";
  let tail;
  const descriptor = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(descriptor).size;
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    tail = Buffer.alloc(length);
    fs.readSync(descriptor, tail, 0, length, size - length);
  } finally {
    fs.closeSync(descriptor);
  }
  const entries = [];
  for (const line of tail.toString("utf8").split(/\r\n|\r|\n/)) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (isDict(entry) && entry.type === "assistant") entries.push(entry);
  }
  for (const entry of entries.reverse()) {
    const content = entry.message === undefined ? [] : dict(entry.message).content ?? [];
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((block) => isDict(block) && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
    if (text) return text;
  }
  return "";
}

function hasFinalWbMsgFooter(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const lines = text.split(/\r\n|\r|\n/);
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  const footer = lines.at(-1).trimEnd();
  if (!/^-- WB_MSG\b(?:[ \t].*)?$/.test(footer)) return false;
  const fenceLines = lines.slice(0, -1).filter((line) => /^[ \t]{0,3}(?:```|~~~)/.test(line));
  return fenceLines.length % 2 === 0;
}

const WB_MSG_REPLY_WARNING = "WB_MSG footers belong only in t3_thread_send message bodies. Remove the footer from this reply.";

function normalizeModel(model) {
  return model.replace(/\[1m\]$/, "").split("/").at(-1).replace(/^auto-/, "");
}

function postToolModelContext(workers, event) {
  try {
    const response = dict(event.tool_response);
    const launched = response.status === "async_launched";
    if (!launched && (response.status !== "completed" || typeof response.agentId !== "string" ||
        !/^[a-zA-Z0-9_-]+$/.test(response.agentId) || typeof event.transcript_path !== "string")) return null;
    const agentType = launched ? event.tool_input?.subagent_type : response.agentType;
    if (typeof agentType !== "string" || workers === null) return null;
    const bundle = JSON.parse(fs.readFileSync(workers, "utf8"));
    const { config } = selectWorkerProfile(bundle, event);
    const tier = config.tiers[agentType];
    if (!tier || tier.provider) return null;
    const configured = tier.harness === "codex" ? tier.claude_route : tier.model;
    if (configured == null) return null;
    const alias = /^(haiku|sonnet|opus|fable)$/.test(configured);
    const expected = alias ? process.env[`ANTHROPIC_DEFAULT_${configured.toUpperCase()}_MODEL`]?.trim() || null : configured;
    if (launched) {
      const model = response.resolvedModel;
      if (typeof model !== "string" || !model || model === expected) return null;
      if (expected === null) return `The ${agentType} Worker launched with resolved model ${model}.`;
      return `The ${agentType} Worker expected ${expected} but launched with resolved model ${model}; report the resolved model.`;
    }
    const transcript = event.transcript_path.replace(/\.jsonl$/, "") +
      `/subagents/agent-${response.agentId}.jsonl`;
    const descriptor = fs.openSync(transcript, "r");
    let content;
    try {
      const size = fs.fstatSync(descriptor).size;
      const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(descriptor, buffer, 0, length, size - length);
      content = buffer.toString("utf8");
    } finally {
      fs.closeSync(descriptor);
    }
    const models = new Set();
    for (const line of content.split(/\r\n|\r|\n/)) {
      try {
        const entry = JSON.parse(line);
        if (isDict(entry) && entry.type === "assistant" && isDict(entry.message) &&
            typeof entry.message.model === "string") models.add(entry.message.model);
      } catch {}
    }
    const actual = [...new Set([response.resolvedModel, ...models].filter((model) => typeof model === "string"))];
    if (expected === null) return actual.length ? `The ${agentType} Worker reported model(s) ${actual.join(", ")}.` : null;
    const mismatches = [];
    if (response.resolvedModel !== expected) mismatches.push(response.resolvedModel ?? "unknown requested model");
    for (const model of models) {
      if (normalizeModel(model) !== normalizeModel(expected) && !mismatches.includes(model)) mismatches.push(model);
    }
    if (!mismatches.length) return null;
    return `The ${agentType} Worker expected ${expected} but ran on ${actual.join(", ") || mismatches.join(", ")}; report the real model.`;
  } catch {
    return null;
  }
}

function endsWithUserQuestion(text) {
  const prose = text
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ `~]*$/gm, "[code]")
    .replace(/^\s*>[^\n]*/gm, "[quote]")
    .replace(/(`+)[^\n]+?\1|"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<!\w)'[^\n]*?'(?!\w)/g, "[quoted text]");
  const paragraphs = prose.replace(/[\s*_`~]+$/, "").split(/\r?\n\s*\r?\n/);
  const paragraph = paragraphs.at(-1).trim();
  const sentences = paragraph.split(/(?<=[.!?。！？])\s*(?=[\p{L}\p{N}])|\r?\n/u);
  const askIndex = sentences.length - 1;
  let candidate = sentences[askIndex].trim();
  const clarification = /^(?:if\b|unless\b|otherwise\b|in that case\b|如果|若|否则|要是|如果只是)/iu;
  if (!/[?？]$/.test(candidate) && askIndex > 0 &&
      /[?？]$/.test(sentences[askIndex - 1].trim()) && candidate.length <= 80 &&
      clarification.test(candidate)) candidate = sentences[askIndex - 1].trim();
  candidate = candidate.replace(/^(?:(?:[-+*]|\d+\))\s+)?[*_~]*/, "");
  // A third party's request is reported speech, even with a trailing question mark.
  if (/^(?:[Tt]hey ask(?:ed)?|(?:[Tt]he [\w -]+|(?!I\b|We\b|You\b)\p{Lu}[\p{L}'’-]*(?: \p{Lu}[\p{L}'’-]*)*) (?:asks|asked)) you to\b/u.test(candidate)) return false;
  if (/^(?:[Tt]hey|[Tt]he [\w -]+) (?:is|are) (?:waiting on|awaiting) (?:your )?(?:ok|approval|confirmation)\b/u.test(candidate)) return false;
  return /[?？]$/.test(candidate) || /^(?:should I|do you want|let me know whether)\b/i.test(candidate) ||
    /^(?:waiting on|awaiting) (?:your )?(?:ok|approval|confirmation)\b/i.test(candidate) ||
    /^decision needed\s*:/i.test(candidate) ||
    /^(?:要不要|需要你(?:确认|決定|决定)|請确认|请确认|请你确认|请你决定)/u.test(candidate);
}

function installedClaudeModel(cwd, named, expected) {
  if (!expected || !/^[a-z][a-z0-9-]*$/.test(named)) return undefined;
  const home = resolvePath(os.homedir());
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const relativeAgent = path.join("agents", `${named}.md`);
  let directory = cwd;
  let definition;
  while (directory !== path.dirname(directory)) {
    const local = path.join(directory, ".claude", relativeAgent);
    if (directory !== home && fs.existsSync(local)) {
      definition = local;
      break;
    }
    directory = path.dirname(directory);
  }
  try {
    const file = definition ?? path.join(configDir, relativeAgent);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined;
    const content = fs.readFileSync(file, "utf8");
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
    const models = header?.match(/^model:.*$/gm);
    const literal = models?.length === 1 && /^model:\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(models[0]);
    return literal && (literal[1] ?? literal[2] ?? literal[3]) === expected ? expected : undefined;
  } catch {
    return undefined;
  }
}

function workerDispatch(file, event, { model, named, providerTier, brief, requiredModel, forceOpus = false, role, isolation, codexExec }) {
  const explicit = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]*(?:\[1m\])?$/.test(value) &&
    !/^(?:default|inherit|auto)(?:\[1m\])?$/i.test(value);
  const missing = ["deny", requiredModel ?? INHERITED_MODEL, RULE.inheritedModel];
  if (named == null && !explicit(model)) return missing;
  try {
    if (file === null) throw new Error("missing workers path");
    const bundle = JSON.parse(fs.readFileSync(file, "utf8"));
    const { config, profile, cwd } = selectWorkerProfile(bundle, event);
    if (named != null) {
      const definition = config.tiers[named];
      const expected = definition && !definition.provider && (definition.harness === "codex" ? definition.claude_route : definition.model);
      model = installedClaudeModel(cwd, named, expected);
      if (!explicit(model)) return missing;
    }
    const id = model.replace(/\[1m\]$/, "");
    const selected = named ?? providerTier ?? Object.keys(config.tiers).find((name) => {
      const tier = config.tiers[name];
      const routes = [name, tier.model, tier.claude_route].map((route) => route?.replace(/\[1m\]$/, ""));
      return !tier.provider && (routes.includes(id) ||
        (tier.harness === "codex" && id === `codex/${tier.model}`));
    });
    const tier = config.tiers[selected];
    if (isolation === "worktree" && (tier?.access === "read-only" || tier?.isolation && !tier.isolation.includes(isolation))) {
      return ["deny", `Worker ${selected} does not allow worktree isolation; use shared.`, RULE.delegationIsolation];
    }
    if (codexExec) {
      const { decision, reason, rule } = solEffort({ name: selected, tier }, codexExec.effort, "model_reasoning_effort", false);
      if (decision) return [decision, reason, rule];
    }
    const subjects = role && Object.hasOwn(config.tiers, role) && role !== selected ? [role, selected] : [selected];
    for (const tier of subjects) {
      const level = config.ladder.find(({ tiers }) => tiers.includes(tier));
      let approval;
      if (forceOpus && !named && tier === selected && id === "opus") approval = APPROVAL;
      else if (tier && config.tiers[tier]?.opt_in) continue;
      else if (!level) approval = `Worker ${tier ?? model} is not in the ladder for profile ${profile || "base"} at ${cwd}; ` +
        "dispatch it only with the user's approval.";
      else if (level.approval === "required") approval = `Worker ${tier} at level ${level.level} needs the user's approval for this task (configured Worker ladder).`;
      const result = gate(approval, brief);
      if (result[0]) return result;
    }
    return [];
  } catch {
    return ["deny", CONFIG_MISSING, RULE.workerConfig];
  }
}

const CODEX_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function solEffort({ name, tier }, requested, field, canRewrite) {
  if (name !== "sol" || tier.harness !== "codex") return {};
  const minimum = CODEX_EFFORTS.indexOf(tier.effort);
  if (minimum < 0) return {};
  if (requested == null && canRewrite) return { effort: tier.effort };
  if (CODEX_EFFORTS.indexOf(requested) >= minimum) return {};
  return { decision: "deny", rule: RULE.workerEffort,
    reason: `Sol requires ${tier.effort} effort or higher; set ${field} to "${tier.effort}" or higher and retry.` };
}

function checkDelegation(workers, event, input, { stampRole, requireTier = false, codex, agy }) {
  const target = isDict(input.target) ? input.target : {};
  if (typeof target.model !== "string" || !target.model.trim()) {
    return { decision: "deny", reason: T3_MODEL, rule: RULE.delegationModel };
  }
  const { name, tier, denial } = delegateTier(workers, event, target, requireTier);
  if (denial) return { decision: "deny", reason: denial, rule: denial === CONFIG_MISSING ? RULE.workerConfig : RULE.delegationTier };
  const readOnly = tier?.access === "read-only";
  const isolation = tier?.isolation ?? (readOnly ? ["shared"] : ["shared", "worktree"]);
  const requestedIsolation = input.isolation ?? "shared";
  if ((tier?.provider || tier?.isolation || tier?.access) && !isolation.includes(requestedIsolation)) {
    return { decision: "deny", reason: `Worker ${name} does not allow ${requestedIsolation} isolation; use ${isolation.join(" or ")}.`, rule: RULE.delegationIsolation };
  }
  const [decision, reason, rule] = workerDispatch(workers, event, {
    model: target.model, providerTier: tier?.provider ? name : undefined, brief: input.task, requiredModel: T3_MODEL,
  });
  if (decision) return { decision, reason, rule };
  const provider = target.providerInstanceId ?? target.driverKind;
  const update = {};
  if (provider === "codex" || target.driverKind === "codex" ||
      (codex && provider === undefined && target.model === tier?.model)) {
    const options = target.options ?? {};
    const optionList = Array.isArray(options);
    const requested = optionList ? options.find((option) => option?.id === "reasoningEffort")?.value
      : options.reasoningEffort;
    const effort = solEffort({ name, tier }, requested, "target.options.reasoningEffort", !agy);
    if (effort.decision) return effort;
    if (effort.effort) {
      update.target = { ...target, options: optionList
        ? [...options, { id: "reasoningEffort", value: effort.effort }]
        : { ...options, reasoningEffort: effort.effort } };
    }
  }
  const extra = [readOnly ? READ_ONLY_STAMP : "", tier?.stamp].filter(Boolean).join("\n");
  if (!stampRole && !extra) return update;
  const task = typeof input.task === "string" ? input.task : "";
  const role = /^Role: Worker$/m;
  let stamped = role.test(task) ? task : `Role: Worker\n${task}`;
  if (extra) {
    const header = `Role: Worker\n${extra}`;
    if (!stamped.includes(`${header}\n`) && !stamped.endsWith(header)) stamped = stamped.replace(role, () => header);
  }
  if (stamped !== task) update.task = stamped;
  return update;
}

function hasL3Approval(text) {
  return typeof text === "string" && /^L3 approval: \S/m.test(text);
}

function launchModelAllowed(file, event, model, { approved = false, threadId, provider } = {}) {
  if (typeof model !== "string" || !model.trim()) return false;
  try {
    const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(file, "utf8")), event);
    const matches = (tier) => tier && !tier.provider && ([tier.model, tier.claude_route].includes(model) ||
      (tier.harness === "codex" && model === `codex/${tier.model}`));
    const l1L2Allowed = config.ladder.some((level) => ["L1", "L2"].includes(level.level) && level.tiers.some((name) => {
      const tier = config.tiers[name];
      return tier && !tier.opt_in && matches(tier);
    }));
    if (l1L2Allowed) return true;
    if (threadId !== undefined && config.policy.manager_model_pairs?.some((pair) =>
      pair.thread === threadId && pair.model === model)) return true;
    const managerThreads = config.policy.manager_threads;
    const listedTarget = Array.isArray(managerThreads) && managerThreads.includes(threadId);
    const codexConfigure = listedTarget && provider === "codex";
    return (approved || listedTarget) && config.policy.manager_models?.some((id) =>
      id === model || (codexConfigure && id.replace(/^codex\//, "") === model.replace(/^codex\//, ""))) === true;
  } catch {
    return false;
  }
}

const SCHEDULE_CREATE_KEYS = new Set(["title", "prompt", "schedule", "bindToCurrentThread", "clientRequestId", "enabled", "freshSession"]);
const SCHEDULE_UPDATE_KEYS = new Set(["scheduledTaskId", "enabled", "freshSession", "environmentId"]);

function registeredScheduleAllowed(file, event, input, { thread, codex }) {
  if (!file || !thread) return false;
  const update = Object.hasOwn(input, "scheduledTaskId");
  const promptOnly = update && Object.hasOwn(input, "prompt") && Object.keys(input).length === 2 &&
    typeof input.prompt === "string" && Boolean(input.prompt.trim());
  const scheduleOnly = update && Object.hasOwn(input, "schedule") && Object.keys(input).length === 2 &&
    isDict(input.schedule) && ["interval", "fixed_time", "once"].includes(input.schedule.type);
  const enableOnly = update && input.enabled === true && Object.keys(input).length === 2;
  if (update) {
    if (typeof input.scheduledTaskId !== "string" || !input.scheduledTaskId.trim()) return false;
    if (!promptOnly && !scheduleOnly && (input.enabled !== true ||
        !Object.keys(input).every((key) => SCHEDULE_UPDATE_KEYS.has(key)) ||
        (input.environmentId !== undefined && (typeof input.environmentId !== "string" || !input.environmentId.trim())))) return false;
  } else if (input.bindToCurrentThread !== true || typeof input.prompt !== "string" || !input.prompt.trim() ||
      (Object.hasOwn(input, "enabled") && input.enabled !== true) ||
      !Object.keys(input).every((key) => SCHEDULE_CREATE_KEYS.has(key)) ||
      !["interval", "fixed_time", "once"].includes(input.schedule?.type)) return false;

  const hasFreshSession = Object.hasOwn(input, "freshSession");
  if (hasFreshSession && typeof input.freshSession !== "boolean") return false;
  try {
    const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(file, "utf8")), event);
    if (promptOnly) return config.policy.schedules?.some((entry) => entry.thread === thread &&
      entry.schedule?.type === "interval" && entry.task_id === input.scheduledTaskId) ?? false;
    if (scheduleOnly) return config.policy.schedules?.some((entry) => entry.thread === thread &&
      (!codex || ["fixed_time", "once"].includes(entry.schedule?.type)) &&
      entry.task_id === input.scheduledTaskId && isDeepStrictEqual(entry.schedule, input.schedule)) ?? false;
    if (enableOnly && config.policy.schedules?.some((entry) => entry.thread === thread &&
        entry.schedule?.type === "interval" && entry.task_id === input.scheduledTaskId && entry.allow_interval_enable === true)) return true;
    return config.policy.schedules?.some((entry) => entry.thread === thread &&
      (!codex || ["fixed_time", "once"].includes(entry.schedule?.type)) &&
      (!hasFreshSession || input.freshSession === (entry.fresh_session ?? false)) &&
      (update ? entry.task_id === input.scheduledTaskId :
        entry.name === input.title && isDeepStrictEqual(entry.schedule, input.schedule))) ?? false;
  } catch {
    return false;
  }
}

function literalShellBody(words) {
  const [program, ...args] = commandWords(words);
  const name = executableName(program);
  if (name === "eval") return args.join(" ");
  if (!["bash", "sh", "zsh", "dash", "ksh"].includes(name)) return undefined;
  const flag = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
  return flag === -1 ? undefined : args[flag + 1];
}

function afterCdPrefix(words) {
  return words[0] === "cd" && ["&&", "||"].includes(words[2]) ? words.slice(3) : words;
}

const CODEX_EXEC_EXPLICIT_MODEL = "Set an explicit Worker model with standalone codex exec -m <model> before the brief.";
const CODEX_VALUE_FLAGS = new Set(["-c", "--config", "-s", "--sandbox", "-p", "--profile", "-o",
  "--output-last-message", "--add-dir", "--enable", "--disable", "-a", "--ask-for-approval"]);
const CODEX_SWITCHES = new Set(["--strict-config", "--skip-git-repo-check", "--ephemeral", "--json"]);
const CODEX_INFO_FLAGS = new Set(["-h", "--help", "-V", "--version"]);
const CODEX_BYPASS_FLAGS = new Set(["--dangerously-bypass-approvals-and-sandbox", "--full-auto"]);
const CODEX_SANDBOXES = new Set(["read-only", "workspace-write"]);
const CODEX_MCP_FEATURES = ["apps", "plugins", "skill_mcp_dependency_install"];
const CODEX_DISABLE_MCP_SERVER = /^mcp_servers\.[A-Za-z0-9_-]+\.enabled=false$/;
const CODEX_EXEC_SUBCOMMANDS = new Set(["resume", "fork", "review", "help"]);
// A conservative subset of shell syntax. Quotes may contain brief text, but
// only single quotes may contain shell expansions or line breaks.
const CODEX_LITERAL_SHELL = /^(?:[ \tA-Za-z0-9_.\/:=+-]|'[^']*'|"[^"$`\\!\r\n]*"|&&)*(?![\s\S])/;
const TIMEOUT_DURATION = /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/;

function withoutTimeout(words) {
  if (executableName(words[0]) !== "timeout") return words;
  let index = 1;
  while (words[index]?.startsWith("-")) {
    const flag = words[index++];
    if (flag === "--") break;
    if (["-k", "--kill-after", "-s", "--signal"].includes(flag)) index++;
    else if (!/^(?:--(?:foreground|preserve-status|verbose)|-v|--(?:kill-after|signal)=.+|-[ks].+)$/.test(flag)) return words;
  }
  return TIMEOUT_DURATION.test(words[index] ?? "") ? words.slice(index + 1) : words;
}

function codexFlags(args, legacy) {
  let model;
  let cwd;
  let sandbox;
  let sandboxConflict = false;
  let effort;
  let unsafeSandbox = false;
  let clean = true;
  const disabled = [];
  let uncertain = false;
  let info = false;
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--" || !arg.startsWith("-") || arg === "-") break;
    if (arg === "-m" || arg === "--model") model = args[++index] ?? "";
    else if (arg.startsWith("--model=")) model = arg.slice("--model=".length);
    else if (arg === "-C" || arg === "--cd") cwd = args[++index] ?? "";
    else if (arg.startsWith("--cd=") || arg.startsWith("-C=")) cwd = arg.startsWith("--cd=") ? arg.slice(5) : arg.slice(3);
    else if (CODEX_INFO_FLAGS.has(arg)) info = true;
    else if (!legacy && CODEX_BYPASS_FLAGS.has(arg)) unsafeSandbox = true;
    else if (!CODEX_SWITCHES.has(arg)) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      if (!CODEX_VALUE_FLAGS.has(flag)) {
        uncertain = true;
        continue;
      }
      const value = equals === -1 ? args[++index] : arg.slice(equals + 1);
      if (!value && !legacy) uncertain = true;
      if (flag === "-s" || flag === "--sandbox") {
        unsafeSandbox ||= !legacy && !CODEX_SANDBOXES.has(value);
        sandboxConflict ||= !legacy && sandbox !== undefined && sandbox !== value;
        sandbox = value;
      } else if (flag === "-c" || flag === "--config") {
        const raw = value ?? "";
        const keyPart = raw.split("=", 1)[0].trim();
        if (keyPart === "model_reasoning_effort") {
          effort = raw.slice(raw.indexOf("=") + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
          clean &&= CODEX_EFFORTS.includes(effort);
        } else clean &&= CODEX_DISABLE_MCP_SERVER.test(raw);
      } else if (flag === "--disable" && CODEX_MCP_FEATURES.includes(value)) {
        disabled.push(value);
      } else clean = false; // Profiles, feature overrides, and output paths can change execution.
    }
  }
  return { model, cwd, sandbox, sandboxConflict, effort, unsafeSandbox,
    clean, disabled, uncertain, info, rest: args.slice(index) };
}

function readCodexExec(tokens, legacy) {
  const words = tokens.map(({ token }) => token);
  const cdPrefix = words[0] === "cd" && tokens[2]?.operator;
  const offset = cdPrefix ? 3 : 0;
  const [program, ...args] = withoutTimeout(commandWords(words.slice(offset)));
  const isExec = (word) => word === "exec" || word === "e";
  if (!isCodexProgram(program)) {
    if (executableName(program) === "timeout" && args.some(isCodexProgram) &&
        args.some(isExec)) return { uncertain: true };
    return undefined;
  }
  const root = codexFlags(args, legacy);
  if (!isExec(root.rest[0])) {
    return (root.uncertain || root.unsafeSandbox) && args.some(isExec)
      ? { uncertain: true, unsafeSandbox: root.unsafeSandbox } : undefined;
  }
  const child = codexFlags(root.rest.slice(1), legacy);
  const prompt = child.rest[0] === "--" ? child.rest.slice(1) : child.rest;
  const literal = cdPrefix ? words.slice(3) : words;
  const timeout = ["timeout", "/usr/bin/timeout"].includes(literal[0]) && TIMEOUT_DURATION.test(literal[1] ?? "");
  const executable = literal[timeout ? 2 : 0];
  const direct = ["codex", "/usr/bin/codex", "/usr/local/bin/codex"].includes(executable) ||
    (windows && /^codex(?:\.exe)?$/i.test(executable ?? ""));
  const mcpFeaturesDisabled = CODEX_MCP_FEATURES.every((feature) => child.disabled.includes(feature));
  const sandbox = child.sandbox ?? root.sandbox;
  const sandboxConflict = !legacy && (root.sandboxConflict || child.sandboxConflict ||
    root.sandbox !== undefined && child.sandbox !== undefined && root.sandbox !== child.sandbox);
  return { model: child.model ?? root.model, brief: prompt[0], cliCwd: child.cwd ?? root.cwd,
    shellCwd: cdPrefix ? words[1] : undefined, info: root.info || child.info,
    sandbox, effort: child.effort ?? root.effort,
    unsafeSandbox: root.unsafeSandbox || child.unsafeSandbox || sandboxConflict,
    clean: direct && args[0] === "exec" && mcpFeaturesDisabled && child.clean && (!cdPrefix || !words[1].startsWith("-")),
    uncertain: root.uncertain || child.uncertain || prompt.length > 1 ||
      (cdPrefix && words[2] !== "&&") || tokens.slice(offset).some(({ operator }) => operator) };
}

function isCodexProgram(word) {
  return executableName(word) === "codex";
}

function readCodexExecCommand(command, legacy, nativeWindows) {
  if (!command.toLowerCase().includes("codex")) return undefined;
  let source = (legacy ? command.trimStart() : command.replace(/^[ \t\r\n]+/, "")).replace(/(?:\r?\n)+$/, "");
  if (nativeWindows) source = source.replace(/^&[ \t]*/, "");
  const [header, ...body] = source.split(/\r?\n/);
  let call;
  try {
    const tokens = shlex(header, true, true, true, nativeWindows);
    const redirect = tokens.findIndex(({ operator, token }) => operator && token === "<<");
    if (redirect !== -1) {
      call = readCodexExec(tokens.slice(0, redirect), legacy);
      if (!call) return undefined;
      const delimiterToken = tokens[redirect + 1];
      const delimiter = delimiterToken?.token;
      if (tokens.length !== redirect + 2 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(delimiter ?? "") ||
          body.indexOf(delimiter) !== body.length - 1 || body.length === 0) return { ...call, uncertain: true };
      if (legacy) return call;
      if (!delimiterToken.quoted && !delimiterToken.escaped && body.some((line) => /[$`]/.test(line))) {
        return { ...call, uncertain: true };
      }
      const quoted = /<<[ \t]*'([A-Za-z_][A-Za-z0-9_]*)'[ \t]*$/.exec(header);
      if (quoted?.[1] === delimiter && call.brief === "-") {
        call.brief = body.slice(0, -1).join("\n");
        call.clean &&= CODEX_LITERAL_SHELL.test(header.slice(0, quoted.index));
      } else call.clean = false;
      return call;
    }
  } catch {
    // A positional brief can span lines. The standalone lexer below handles it.
  }
  try {
    call = readCodexExec(shlex(source, true, true, true, nativeWindows), legacy);
    if (call?.clean) call.clean = CODEX_LITERAL_SHELL.test(source) && call.brief !== "-" && !CODEX_EXEC_SUBCOMMANDS.has(call.brief);
    return call;
  } catch {
    // The executable and subcommand can still be clear before a malformed brief.
    return /^(?:cd [^\n;&|]+ && )?(?:timeout [^\n;&|]+ )?(?:[^\s;&|]+\/)?codex\b[^\n;&|]*\b(?:exec|e)\b/.test(source)
      ? { uncertain: true } : undefined;
  }
}

function codexExecDispatch(call, workers, event, legacy = false) {
  if (!call) return [];
  if (call.unsafeSandbox) return ["deny", "Codex exec sandbox policy denies unsafe sandbox or approval flags. " +
    "Use --sandbox read-only or workspace-write.", RULE.workerSandbox];
  const ambiguous = ["deny", CODEX_EXEC_EXPLICIT_MODEL, RULE.inheritedModel];
  if (call.uncertain) return ambiguous;
  if (call.info) return [];
  let cwd = event.cwd || process.cwd();
  for (const directory of [call.shellCwd, call.cliCwd]) {
    if (directory === undefined) continue;
    if (!directory || directory === "-" || /[$~*?[\x60]/.test(directory)) return ambiguous;
    cwd = path.resolve(cwd, directory);
  }
  return workerDispatch(workers, { ...event, cwd }, {
    model: call.model, brief: call.brief, requiredModel: CODEX_EXEC_EXPLICIT_MODEL, codexExec: legacy ? undefined : call,
  });
}

function isCleanReadOnlyCodexExec(call, workers, event) {
  return Boolean(call?.clean && call.uncertain === false && call.info === false &&
    call.sandbox === "read-only" && call.brief?.trim() && !codexExecDispatch(call, workers, event)[0]);
}

function isAutomationShellCommand(command) {
  if (/(?:^|[;&|\n]+)\s*(?:sudo\s+)?(?:crontab\b(?!\s+-[lr]\b)|systemctl\s+(?:enable|start|restart|daemon-reload)\b|(?:\S*\/)?systemd-run\b|at\b(?!q\b|rm\b)|nohup\b|daemonize\b|setsid\b)/i.test(command)) return true;
  if (!command.includes("systemd-run")) return false;
  try {
    return shellCommands(command).some((words) => {
      const statement = afterCdPrefix(words);
      const [program] = commandWords(statement);
      if (path.basename(program ?? "") === "systemd-run") return true;
      const body = literalShellBody(statement);
      return Boolean(body && isAutomationShellCommand(body));
    });
  } catch {
    return true;
  }
}

function mentionsOneShotCall(command) {
  if (!ONE_SHOT_MENTION.test(command)) return false;
  try {
    return shellCommands(command).some((words) => {
      const launcher = words.findIndex((word) => ONE_SHOT_LAUNCHERS.has(path.basename(word)));
      if (launcher !== -1 && words.indexOf("run-once", launcher + 1) !== -1) return true;
      const body = literalShellBody(afterCdPrefix(words));
      return Boolean(body && mentionsOneShotCall(body));
    });
  } catch {
    return true;
  }
}

function hasPrWatchTarget(input) {
  if (!isDict(input)) return false;
  if (typeof input.threadId === "string" && input.threadId.trim()) return true;
  if (typeof input.repository === "string" && input.repository.trim() && Number.isInteger(input.number) && input.number > 0) return true;
  if (typeof input.url === "string") {
    try {
      const url = new URL(input.url);
      return url.hostname && url.pathname.split("/").filter(Boolean).length >= 4 &&
        (input.host === undefined || input.host === url.hostname);
    } catch {}
  }
  return false;
}

const PR_REPOSITORY = /^[a-z\d][a-z\d-]{0,38}\/(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i;
const GITHUB_PR_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/i;
const PR_STATUS_FIELDS = "state,isDraft,mergeable";

function matchesPrWatchStatusRule(input) {
  try {
    // The watch schema routes any supplied environmentId through a linked environment.
    if (!isDict(input) || input.environmentId !== undefined ||
        (input.until !== undefined && !["checks", "merged"].includes(input.until))) return false;
    if (input.threadId !== undefined && (typeof input.threadId !== "string" || !input.threadId.trim())) return false;
    const host = typeof input.host === "string" ? input.host.trim().toLowerCase() : input.host;
    if (host !== undefined && host !== "github.com") return false;

    let repository = typeof input.repository === "string" ? input.repository.trim() : undefined;
    let number = input.number;
    if (input.repository !== undefined && !PR_REPOSITORY.test(repository ?? "")) return false;
    if (number !== undefined && (!Number.isSafeInteger(number) || number <= 0)) return false;
    if (input.url !== undefined) {
      const match = typeof input.url === "string" && GITHUB_PR_URL.exec(input.url.trim());
      if (!match) return false;
      repository = match[1];
      number = Number(match[2]);
    }
    if (!PR_REPOSITORY.test(repository ?? "") || !Number.isSafeInteger(number) || number <= 0) return false;

    // When the caller omits the host, assume GitHub without inspecting the target thread's project.
    const result = spawnSync("gh", ["pr", "view", String(number), "--repo", `github.com/${repository}`,
      "--json", PR_STATUS_FIELDS], {
      encoding: "utf8", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 16 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    if (result.status !== 0) return false;
    const status = JSON.parse(result.stdout);
    if (!isDict(status) || !["OPEN", "CLOSED", "MERGED"].includes(status.state) ||
        typeof status.isDraft !== "boolean" || !["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(status.mergeable)) return false;
    // A new watch defaults to checks. Without an explicit until, the hook cannot infer a merge watch.
    const observed = { ...status, until: input.until };
    return PR_WATCH_STATUS_RULE.blocked.some((match) =>
      Object.entries(match).every(([field, value]) => observed[field] === value));
  } catch {
    return false;
  }
}

// Full-access sessions accept "ask" without showing a prompt, so an approval-gated dispatch is denied
// until its brief records where the approval came from.
function gate(approval, brief) {
  if (!approval) return [undefined, undefined];
  if (hasL3Approval(String(brief ?? ""))) return [undefined, undefined];
  return ["deny", `${approval} ${APPROVAL_LINE}`, RULE.dispatchApproval];
}

function workersArgument(argv) {
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--workers" && index + 1 < argv.length) return argv[index + 1];
    if (argv[index].startsWith("--workers=")) return argv[index].slice("--workers=".length);
  }
  return null;
}

function hostArgument(argv) {
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--host" && index + 1 < argv.length) return argv[index + 1];
    if (argv[index].startsWith("--host=")) return argv[index].slice("--host=".length);
  }
  return "claude";
}

function isProfileId(value) {
  return typeof value === "string" && /^\S+$/.test(value) && !["default", "incognito", "__proto__"].includes(value);
}

function browserToolName(tool) {
  return typeof tool === "string" ? BROWSER_TOOL.exec(tool.toLowerCase().replaceAll("-", "_"))?.[1] : undefined;
}

function browserGrants(prompt) {
  const ids = new Set();
  for (const line of prompt.split("\n")) {
    const match = /^Browser task: (\S+) (https:\/\/\S+)\s*$/.exec(line);
    if (match && isProfileId(match[1]) && browserUrl(match[2])) ids.add(match[1]);
  }
  return [...ids];
}

function browserUrl(value) {
  if (typeof value !== "string" || !/^https:\/\/[^/?#@\\\s]+(?=[/?#]|$)/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url;
  } catch {}
  return null;
}

function matchesBrowserUrl(value, prefixes) {
  const url = browserUrl(value);
  return url !== null && prefixes.some((prefix) => {
    const allowed = browserUrl(prefix);
    if (!allowed || url.origin !== allowed.origin) return false;
    const base = allowed.pathname;
    return url.pathname === base || url.pathname.startsWith(base.endsWith("/") ? base : `${base}/`);
  });
}

function browserProfiles(workers, event) {
  try {
    const bundle = JSON.parse(fs.readFileSync(workers, "utf8"));
    return selectWorkerProfile(bundle, event).config.policy.browser?.profiles ?? {};
  } catch {
    return {};
  }
}

function previewDecision(tool, input, state, stateFile, workers, event) {
  const open = tool === "preview_open";
  const { profileId = "default", url } = input;
  const personal = profileId === "default" || profileId === "incognito";
  const profile = state.botProfile ?? (open && !personal ? profileId : undefined);
  if (profile === undefined) return null;

  const profiles = browserProfiles(workers, event);
  const urls = isProfileId(profile) && Object.hasOwn(profiles, profile) ? profiles[profile]?.urls : null;
  if (!Array.isArray(urls)) return ["This bot browser profile is not configured.", "browser-profile"];
  if (!state.approved || !state.browser?.includes(profile)) {
    return ["This bot browser profile needs a Browser task grant in the current approved Manager turn.", "browser-grant"];
  }
  if (tool === "preview_evaluate") return ["Script evaluation is blocked in a bot browser session.", "browser-evaluate"];
  if (open && (input.reuseExistingTab !== false || Object.hasOwn(input, "tabId") || Object.hasOwn(input, "target"))) {
    return ["Bot session opens require reuseExistingTab: false with no tabId or target.", "browser-tab"];
  }
  if ((tool === "preview_navigate" || (open && url !== undefined)) && !matchesBrowserUrl(url, urls)) {
    return ["The URL is outside this bot browser profile’s allowed HTTPS prefixes.", "browser-url"];
  }
  if (open && !personal) {
    if (state.botProfile && state.botProfile !== profileId) return ["Use a fresh session to open a different bot browser profile.", "browser-profile-switch"];
    try {
      updateManagerState(stateFile, (current) => {
        if (current.turn !== state.turn || current.invalidBrowser || (current.botProfile && current.botProfile !== profile)) {
          throw new Error("browser session changed");
        }
        return current.botProfile === profile ? current : { ...current, botProfile: profile };
      });
    } catch {
      return ["Could not record the bot browser profile for this session.", "browser-state"];
    }
  }
  return null;
}

function auditBrowserCall(stateFile, event, input, profile, tool, decision, worker) {
  if (!stateFile || !isProfileId(profile)) return;
  try {
    const directory = path.dirname(path.dirname(stateFile));
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!windows) fs.chmodSync(directory, 0o700);
    const entry = {
      ts: new Date().toISOString(), session_id: event.session_id, agent_id: event.agent_id ?? null,
      role: worker ? "worker" : "manager", cwd: event.cwd ?? process.cwd(), profile,
      tool, decision: decision ? "deny" : "allow",
    };
    for (const field of ["url", "tabId", "locator", "action", "key"]) {
      if (typeof input[field] === "string") entry[field] = input[field];
    }
    // A denied URL can contain credentials; don't write them to disk.
    if (entry.url) entry.url = entry.url.replace(/^(\s*[a-z][a-z0-9+.-]*:[/\\]*)([^/?#\\]*@)/i, "$1[redacted]@");
    // A single printable key can insert literal text, unlike a named key such as Enter.
    if (entry.action === "press" && entry.key && [...entry.key].length === 1) entry.key = "[redacted]";
    const fd = openAuditFile(path.join(directory, "browser-audit.jsonl"));
    try {
      if (!windows) fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(entry) + "\n");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Audit is best-effort and cannot change the policy decision.
  }
}

function openAuditFile(file, flags = 0) {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
  if (windows && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Refusing a symlinked audit file");
  }
  return fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | (windows ? 0 : O_NOFOLLOW) | flags, 0o600);
}

function policyStateDirectory() {
  const root = process.env.AGENT_WORKBENCH_STATE_HOME || process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(root, "agent-workbench");
}

function appendPolicyEvent(entry) {
  const directory = path.join(policyStateDirectory(), "denials");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = openAuditFile(path.join(directory, `${entry.time.slice(0, 10)}.jsonl`));
  try {
    fs.writeFileSync(fd, JSON.stringify(entry) + "\n");
  } finally {
    fs.closeSync(fd);
  }
}

function managerTurnCapMode(workers, event) {
  try {
    const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(workers, "utf8")), event);
    return config.policy.manager_turn_cap_mode === "advisory" ? "advisory" : "block";
  } catch {
    return "block";
  }
}

async function promptTriageContext(workers, thread, prompt) {
  if (!workers || typeof thread !== "string" || !/^\S+$/.test(thread)) return;
  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(workers, "utf8")).base.policy;
  } catch {
    return;
  }
  const chief = policy?.chief_pm;
  if (policy?.prompt_triage !== true || thread !== chief?.thread ||
      typeof chief.environment !== "string" || !/^\S+$/.test(chief.environment)) return;
  try {
    const { advisePrompt } = await import("../../workbench-setup/scripts/prompt-triage.mjs");
    return advisePrompt(prompt, { stateDirectory: policyStateDirectory() });
  } catch {
    return "awb triage: keep (guard: advisory-error)";
  }
}

const isSessionId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);
const isT3ThreadId = (value) => typeof value === "string" && value.length > 0 && value === value.trim();

async function appendDenial(host, tool, rule, role, { cwd, rawModel, workers, event, callId }) {
  try {
    let model = denialModel(rawModel);
    if (model === null && typeof rawModel === "string" && workers) {
      try {
        const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(workers, "utf8")), event);
        model = denialModel(rawModel, config);
      } catch {
        // An unavailable configuration cannot supply a model match.
      }
    }
    const lane = denialLane(cwd, os.homedir());
    const time = new Date().toISOString();
    // Standalone skill installs may omit package.json. Read the setup release without loading the CLI.
    const awbVersion = await fs.promises.readFile(new URL("../../workbench-setup/scripts/workbench.mjs", import.meta.url), "utf8")
      .then((source) => /^export const RELEASE = "(\d+\.\d+\.\d+)";\r?$/m.exec(source)?.[1] ?? null, () => null);
    appendPolicyEvent({
      time, host, tool: typeof tool === "string" ? tool : "unknown", rule, role, model, lane,
      call_id: typeof callId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(callId) ? callId : null, awb_version: awbVersion,
    });
  } catch {
    // A logging failure must never affect a tool decision.
  }
}

function appendRepositoryObservation(host, observation) {
  try {
    const time = new Date().toISOString();
    appendPolicyEvent({ time, host, ...observation, scope: "repository" });
  } catch {
    // Observation is best-effort and cannot affect the tool decision.
  }
}

async function observeWorkerDispatch(host, event, tool, workers) {
  const canonicalTool = typeof tool === "string"
    ? tool.replaceAll("-", "_").replace(/^mcp__t3_code_direct__/, "mcp__t3_code__")
    : tool;
  if (!OBSERVED_DISPATCH_TOOLS.has(canonicalTool)) return;
  if (typeof event?.cwd !== "string" || !event.cwd.trim()) return;
  const warn = (warning, file) => appendRepositoryObservation(host, { decision: "repository-warning", warning, file });
  try {
    const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(workers, "utf8")), event);
    const { evaluateActionAtRepository } = await import("../../workbench-setup/scripts/rules-test.mjs");
    const { RepositoryConfigConflict, RepositoryConfigError } = await import("../../workbench-setup/scripts/repository-config.mjs");
    try {
      const result = evaluateActionAtRepository(event.cwd, "worker.dispatch", {
        policy: config.policy, warn: (_message, { code, file }) => warn(code, file), allowSubdirectory: true,
      });
      if (!result.matched || result.rule.decide !== "deny") return;
      const origin = result.rule.shadowed ? "repository" : "user";
      appendRepositoryObservation(host, { rule: result.rule.id, decision: "would-deny", origin });
    } catch (error) {
      if (error instanceof RepositoryConfigError) {
        if (!error.cause && error.message === `${error.file}: repositoryRoot must name a Git worktree`) return;
        const file = path.basename(error.file);
        warn(error instanceof RepositoryConfigConflict ? "conflict" : "invalid",
          [".awb.yml", "config.yml"].includes(file) ? file : null);
      }
    }
  } catch {
    // Observation is best-effort and cannot affect the tool decision.
  }
}

async function isObserverThread(workers, event, thread, sessionDriver) {
  try {
    const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(workers, "utf8")), event);
    const threads = config.policy.observer_threads;
    if (!Array.isArray(threads) || !threads.length) return false;
    if (sessionDriver) {
      const row = await t3Thread(event.session_id, { sessionDriver });
      return topLevelT3Thread(row) && (!thread || thread === row.threadId) && threads.includes(row.threadId);
    }
    if (thread) return threads.includes(thread);
  } catch {
    // Missing or unreadable policy leaves the counted-work limit in effect.
  }
  return false;
}

function managerStatePath(event) {
  return isSessionId(event.session_id) ? path.join(policyStateDirectory(), "manager-turns", `${event.session_id}.json`) : null;
}

// Codex 0.172 includes these markers on UserPromptSubmit and PreToolUse for spawned agents.
const topLevelCodex = (event) => isSessionId(event.session_id) && event.agent_id == null && event.agent_type == null;

function codexManagerEnrolment() {
  try {
    return JSON.parse(fs.readFileSync(path.join(policyStateDirectory(), "codex-managers.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function antigravityManager(thread, row) {
  if (!topLevelT3Thread(row)) return false;
  try {
    const { threads } = JSON.parse(fs.readFileSync(path.join(policyStateDirectory(), "antigravity-managers.json"), "utf8"));
    return Array.isArray(threads) && threads.every(isT3ThreadId) &&
      threads.includes(thread);
  } catch {
    return false;
  }
}

function shadowRoster(stateDirectory) {
  if (readIdentityMode(path.join(stateDirectory, "identity-mode.json")).mode !== "shadow") return null;
  try {
    return decodeRosterSnapshot(readBoundedRosterState(path.join(stateDirectory, "roster.json"), 40 * 1024));
  } catch {
    // A missing or unusable roster is counted separately from a disagreement.
  }
  return {};
}

function rosterOwner(snapshot, environment, thread) {
  if (!snapshot || !environment || !topLevelT3Thread(thread)) return undefined;
  return snapshot.lanes.find((lane) => lane.state === "active" && lane.role !== "observer" &&
    lane.env === environment && lane.thread === thread.threadId);
}

function recordShadowIdentity(stateDirectory, field, snapshot, lane, legacy, roster, live) {
  const row = { at: new Date().toISOString(), field, lane: lane?.id ?? "unmatched",
    generation: snapshot?.generation ?? null, unavailable: !snapshot,
    agreement: Boolean(snapshot) && legacy === roster, legacy, roster: snapshot ? roster : null, live };
  const bytes = Buffer.from(JSON.stringify(row) + "\n");
  if (bytes.length > ROSTER_SHADOW_MAX_ROW_BYTES) throw new Error("shadow record exceeds the row limit");
  fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(stateDirectory).isDirectory()) throw new Error("shadow state must be a directory");
  const file = path.join(stateDirectory, "roster-shadow.jsonl");
  // Serialize the size check and append across hook processes. A short wait keeps this
  // best-effort; status exposes a leftover lock if a writer was interrupted.
  const lock = `${file}.lock`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || attempt === 10) throw error;
      sleep(5);
    }
  }
  try {
    const fd = openAuditFile(file, fs.constants.O_NONBLOCK ?? 0);
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile()) return;
      if (!windows) fs.fchmodSync(fd, 0o600);
      if (info.size < ROSTER_SHADOW_STOP_BYTES) fs.writeSync(fd, bytes);
    } finally { fs.closeSync(fd); }
  } finally { fs.rmdirSync(lock); }
}

async function readOnlyWorker(workers, event, agy, agyManager, workerThread) {
  if (agy) {
    if (agyManager) return false;
    const tier = t3WorkerTier(workers, event, workerThread);
    return !tier || tier.access === "read-only";
  }
  // A resolved T3 delegated tier takes precedence over hook markers, which can be
  // partial or stale. If T3 cannot resolve a tier, retain native marker checks.
  const mappedTier = workerThread ? t3WorkerTier(workers, event, workerThread) : undefined;
  if (mappedTier) return mappedTier.access === "read-only";
  if (event.agent_type != null || event.agent_id != null) {
    if (typeof event.agent_type === "string") {
      try {
        const { config } = selectWorkerProfile(JSON.parse(fs.readFileSync(workers, "utf8")), event);
        const tier = config.tiers[event.agent_type];
        if (tier) return !tier.provider && tier.access === "read-only";
      } catch {
        return false;
      }
    }
    return false;
  }
  // A mapped child owns its own T3 identity. Do not substitute the hook's
  // ambient thread when that child has no native markers or resolvable tier.
  if (workerThread) return false;
  const row = await t3Thread(process.env.T3CODE_THREAD_ID?.trim());
  return t3WorkerTier(workers, event, row)?.access === "read-only";
}

function resetManagerTurn(previous, prompt, turn, worker = previous.worker || /^Role: Worker\r?$/m.test(prompt)) {
  const approved = /^Manager work approval: \S/m.test(prompt);
  const browser = approved && !worker ? browserGrants(prompt) : [];
  return {
    worker, count: 0, approved, turn,
    ...(browser.length ? { browser } : {}),
    ...(isProfileId(previous.botProfile) ? { botProfile: previous.botProfile } : {}),
    ...(previous.invalidBrowser && !isProfileId(previous.botProfile) ? { invalidBrowser: true } : {}),
  };
}

function readManagerState(file) {
  const fresh = { worker: false, count: 0, approved: false };
  if (!file) return fresh;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isDict(value) || typeof value.worker !== "boolean" || !Number.isSafeInteger(value.count) ||
        value.count < 0 || typeof value.approved !== "boolean") throw new Error("invalid state");
    if ((value.browser !== undefined && (!Array.isArray(value.browser) || !value.browser.every(isProfileId))) ||
        (value.botProfile !== undefined && !isProfileId(value.botProfile)) ||
        (value.turn !== undefined && (typeof value.turn !== "string" || !value.turn))) {
      return { ...value, invalidBrowser: true };
    }
    return value;
  } catch (error) {
    return error.code === "ENOENT" ? fresh : { ...fresh, invalidBrowser: true };
  }
}

function writeManagerState(file, state) {
  if (!file) return;
  const temporary = uniqueName(file, "turn");
  try {
    fs.writeFileSync(temporary, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function updateManagerState(file, update) {
  if (!file) return update(readManagerState(file));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withLock(`${file}.lock`, () => {
    const current = readManagerState(file);
    const state = update(current);
    if (state !== current) writeManagerState(file, state);
    return state;
  });
}

function managerGateReason(what, file, workLimit = false) {
  return `${what} is blocked. ${workLimit ? "Batch small reads before reaching the limit. " : ""}` +
    "Send this step to an L1/L2 Worker (luna first, then sol). " +
    `A turn whose first message has \`${MANAGER_APPROVAL}\` passes the gate. State file: ${file ?? "invalid session_id"}.`;
}

function isMemoryEdit(file, cwd) {
  if (typeof file !== "string" || !file.trim() || file.includes("\0")) return false;
  const resolved = path.resolve(cwd, file);
  const relative = path.relative(path.join(os.homedir(), ".claude", "projects"), resolved);
  const parts = relative.split(path.sep);
  return !path.isAbsolute(relative) && parts.length >= 3 && parts[0] !== ".." && parts[1] === "memory";
}

function patchPaths(command) {
  if (typeof command !== "string") return undefined;
  const lines = command.trim().split(/\r?\n/);
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return undefined;
  const files = [];
  let operation;
  let canMove = false;
  for (const line of lines) {
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(line);
    if (header) {
      const [, kind, file] = header;
      files.push(file);
      operation = kind;
      canMove = kind === "Update";
      continue;
    }
    if (canMove && line.startsWith("*** Move to: ")) {
      files.push(line.slice("*** Move to: ".length));
    } else if (operation === "Add" ? !line.startsWith("+") : operation !== "Update" ||
        !/^(?:[ +\-]|@@(?: |$)|\*\*\* End of File$)/.test(line)) {
      return undefined;
    }
    canMove = false;
  }
  return files.length ? files : undefined;
}

function isMemoryPatch(command, cwd) {
  return patchPaths(command)?.every((file) => isMemoryEdit(file, cwd)) ?? false;
}

const OUTPUT_REDIRECT = /(?:&>>?|<>|>>?[&|]?)/;
function hasOutputRedirect(tokens, allowMemoryRedirect) {
  return tokens.some(({ token, operator, substitutionRedirect }, index) => {
    if (substitutionRedirect) return true;
    if (!operator) return false;
    const redirect = OUTPUT_REDIRECT.exec(token);
    if (!redirect) return false;
    const target = tokens[index + 1];
    if (redirect.index + redirect[0].length !== token.length || !target || target.operator) return true;
    const output = target.token;
    if (redirect[0] === ">&" && /^(?:[0-9]+-?|-)$/.test(output)) return false;
    if (output === "/dev/null") return false;
    if (!allowMemoryRedirect || !output || /[$`*?{}\[\]]/.test(output) || output.split("/").includes("..")) return true;
    // Absolute and ~/ targets cannot be redirected by a preceding cd.
    const file = target.leadingTilde && !target.escaped && output.startsWith("~/")
      ? path.join(os.homedir(), output.slice(2)) : output;
    return !path.isAbsolute(file) || !isMemoryEdit(file, process.cwd()) || !isMemoryEdit(resolvePath(file), process.cwd());
  });
}

function expandHome(file) {
  const prefix = windows ? /^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)/i : /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;
  return file.replace(prefix, () => os.homedir());
}

function registeredPath(file, cwd) {
  const expanded = expandHome(file);
  return resolvePath(path.resolve(cwd, expanded));
}

function containsPath(root, file) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isStartupSkillRead(tool, args, cwd, host) {
  if (host === "claude" && tool === "Skill") return !(isDict(args) && args.skill === "loop");
  let resolvedTarget;
  const filePath = isDict(args) ? args[host === "claude" ? "file_path" : "Path"] : undefined;
  if (host === "claude" && tool === "Read") {
    if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) return false;
    const expanded = /^~[\\/]/.test(filePath) ? expandHome(filePath) : filePath;
    resolvedTarget = resolvePath(path.resolve(cwd, expanded));
  } else if (host === "antigravity" && tool === "read_file") {
    if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0") || !path.isAbsolute(filePath)) return false;
    resolvedTarget = resolvePath(filePath);
  } else return false;
  const home = os.homedir();
  const envDir = (name, fallback) => {
    const value = process.env[name];
    return typeof value === "string" && value.trim() && !value.includes("\0") && path.isAbsolute(value) ? value : fallback;
  };
  const roots = [
    resolvePath(path.join(home, ".agents", "skills")),
    resolvePath(path.join(envDir("CLAUDE_CONFIG_DIR", path.join(home, ".claude")), "skills")),
    resolvePath(path.join(envDir("CODEX_HOME", path.join(home, ".codex")), "skills")),
  ];
  return roots.some((root) => resolvedTarget !== root && containsPath(root, resolvedTarget));
}

function resolveJobPath(file, cwd = process.cwd()) {
  // POSIX follows links before processing `..`. Windows normalizes the path first.
  let absolute = windows ? path.resolve(cwd, file) : file;
  if (!path.isAbsolute(absolute)) absolute = `${cwd || "."}/${absolute}`;
  if (!path.isAbsolute(absolute)) absolute = `${process.cwd()}/${absolute}`;
  const separator = windows ? /[\\/]/ : "/";
  let resolved = path.parse(absolute).root;
  let remaining = absolute.slice(resolved.length).split(separator);
  let hops = 0;
  try {
    while (remaining.length) {
      const component = remaining.shift();
      if (!component || component === ".") continue;
      if (component === "..") {
        resolved = path.dirname(resolved);
        continue;
      }
      const candidate = path.join(resolved, component);
      // lstat sees a link even when its target has yet to be created.
      if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
        resolved = candidate;
        continue;
      }
      if (++hops > 40) return null;
      let target = fs.readlinkSync(candidate);
      if (windows) target = path.resolve(resolved, target);
      const { root } = path.parse(target);
      if (root) resolved = root;
      remaining = [...target.slice(root.length).split(separator), ...remaining];
    }
    return resolved;
  } catch {
    return null;
  }
}

function protectedPolicyPaths(workers) {
  const realHome = path.resolve(os.homedir());
  const statePath = path.join(".local", "state", "agent-workbench");
  const installedWorkers = workers && path.resolve(workers);
  const selectedHome = installedWorkers && path.resolve(path.dirname(installedWorkers), "../../..");
  const home = selectedHome && path.relative(path.join(selectedHome, statePath, "workers.json"), installedWorkers) === ""
    ? selectedHome : realHome;
  const xdg = process.env.XDG_CONFIG_HOME;
  const defaultConfig = path.join(home, ".config", "agent-workbench");
  const customConfig = xdg && path.isAbsolute(xdg) ? path.join(xdg, "agent-workbench") : null;
  const installed = path.join(home, statePath);
  const skills = path.join(home, ".agents/skills");
  let personalPaths;
  try {
    personalPaths = JSON.parse(fs.readFileSync(workers, "utf8")).personalPolicyPaths;
  } catch {}
  if (!Array.isArray(personalPaths) || !personalPaths.every((file) => typeof file === "string" && path.isAbsolute(file))) {
    // Older installed bundles do not record the personal skill. Keep protecting
    // the policy files in installed skills until the bundle is regenerated.
    let entries = [];
    try { entries = fs.readdirSync(skills, { withFileTypes: true }); } catch {}
    personalPaths = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .flatMap(({ name }) => ["workers.yml", "workers.d", "automations.yml", "automations.d"]
        .map((file) => path.join(skills, name, file)));
  }
  return {
    jobs: matchProtectedPaths([workers, path.join(installed, "workers.json"), path.join(installed, "one-shot-claims"),
      path.join(skills, "orchestrate-harnesses/workers.yml"), ...personalPaths,
      path.join(defaultConfig, "operator.json"), path.join(defaultConfig, "workers.yml"),
      path.relative(home, realHome) === "" && customConfig && path.join(customConfig, "workers.yml")]),
    exceptions: matchProtectedPaths([
      path.join(defaultConfig, "exceptions.yml"),
      customConfig && path.join(customConfig, "exceptions.yml"),
      path.join(installed, "exception-claims"),
      ...[process.env.XDG_STATE_HOME, process.env.AGENT_WORKBENCH_STATE_HOME]
        .filter((root) => root && path.isAbsolute(root))
        .map((root) => path.join(root, "agent-workbench", "exception-claims")),
    ]),
  };
}

function protectedPathKey(file) {
  return windows || process.platform === "darwin" ? file.normalize("NFC").toLowerCase() : file;
}

function matchProtectedPaths(files) {
  const paths = files.filter(Boolean).flatMap((file) => [path.resolve(file), resolveJobPath(file)])
    .filter(Boolean).map(protectedPathKey);
  return (file, cwd, includeAncestor = false) => {
    if (typeof file !== "string" || !file || file.includes("\0")) return false;
    const expanded = expandHome(file);
    const targets = [path.resolve(cwd, expanded), resolveJobPath(expanded, cwd)].filter(Boolean).map(protectedPathKey);
    return targets.some((target) => paths.some((entry) => {
      if (containsPath(entry, target) || (includeAncestor && containsPath(target, entry))) return true;
      if (!/[*?\[{]/.test(target)) return false;
      // Check a literal glob against protected names without expanding directories.
      for (let candidate = entry; ; candidate = path.dirname(candidate)) {
        if (path.matchesGlob(candidate, target)) return true;
        if (!includeAncestor || candidate === path.dirname(candidate)) return false;
      }
    }));
  };
}

const FILE_MUTATIONS = new Set(["chmod", "chown", "chgrp", "mkdir", "mv", "rm", "rmdir", "tee", "touch", "truncate", "unlink"]);
function literalFileCopyDestination(args, cwd) {
  if (args.length !== 2 || args.some((arg) => arg.startsWith("-") || /[*?\[\]{}$\x60%\r\n]/.test(arg))) return null;
  const [source, directory] = args.map((arg) => {
    const file = expandHome(arg);
    return path.isAbsolute(file) ? file : cwd + path.sep + file;
  });
  try {
    if (fs.statSync(source).isFile() && fs.statSync(directory).isDirectory()) {
      return directory + path.sep + path.basename(source);
    }
  } catch {
    // Keep the directory-level check if the actual destination cannot be determined.
  }
  return null;
}

function shellWritesProtectedPath(command, cwd, isProtected, nativeWindows = false, exactCopy = false) {
  try {
    const directories = new Set([cwd]);
    for (const words of shellCommands(command, nativeWindows)) {
      const statement = afterCdPrefix(words);
      const here = statement === words ? cwd : registeredPath(words[1], cwd);
      directories.add(here);
      const [program, ...args] = commandWords(statement);
      const name = executableName(program);
      if (name === "cd" && args.length === 1) {
        cwd = registeredPath(args[0], here);
        directories.add(cwd);
      }
      const body = literalShellBody(statement);
      if (body && shellWritesProtectedPath(body, here, isProtected, false, exactCopy)) return true;
      if (["cp", "install", "ln"].includes(name)) {
        const directoryFlag = args.findIndex((arg) => /^(?:-t|--target-directory)(?:=|$)/.test(arg));
        let destination = args.at(-1);
        if (directoryFlag !== -1) {
          const equals = args[directoryFlag].indexOf("=");
          destination = equals === -1 ? args[directoryFlag + 1] : args[directoryFlag].slice(equals + 1);
        }
        if (isProtected(destination, here, true)) {
          const copy = exactCopy && name === "cp" ? literalFileCopyDestination(args, here) : null;
          if (!copy || isProtected(copy, here, true)) return true;
        }
      } else if (FILE_MUTATIONS.has(name) || (name === "sed" && args.some((arg) => /^(-i|--in-place)/.test(arg)))) {
        if (args.some((file) => !file.startsWith("-") && isProtected(file, here, ["mv", "rm", "rmdir"].includes(name)))) return true;
      }
    }
    const tokens = shlex(command, true, true, true, nativeWindows);
    return tokens.some(({ token, operator }, index) => operator && OUTPUT_REDIRECT.test(token) &&
      !tokens[index + 1]?.operator && [...directories].some((directory) => isProtected(tokens[index + 1]?.token, directory)));
  } catch {
    // Only restrict writes with an identifiable target; this is not a general shell sandbox.
    return false;
  }
}

const GITHUB_API_PREFIX = /^[ \t]*gh[ \t]+api(?=[ \t\r\n<>;|&()]|$)/;
// Allow query punctuation and jq operators inside quotes on POSIX.
const GITHUB_API_LITERAL = /^[ \t]*gh[ \t]+api(?:[ \t]+(?:[A-Za-z0-9._/:=,@+-]+|'[^'\\$\x60\x00-\x1f\x7f]*'|"[^"\\$\x60!\x00-\x1f\x7f]*"))+[ \t]*(?![\s\S])/;
const GITHUB_API_READ_FLAGS = new Set(["--paginate", "--slurp", "--include", "-i", "--silent"]);
const GITHUB_API_SENSITIVE_JQ = /(?<![.\w$])(?:env|input|inputs|debug|stderr|input_filename|input_line_number|halt_error|halt|import|include|get_search_list)\b|\$(?:\s*ENV|__loc__|__prog_args)\b/;
const GITHUB_API_ACCEPT_TYPES = new Set([
  "application/vnd.github+json",
  "application/vnd.github.raw+json",
  "application/vnd.github.v3+json",
  "application/vnd.github.diff",
  "application/vnd.github.patch",
  "application/json",
]);

function readOnlyGithubApiHeader(header) {
  const match = /^accept: ?(\S+)$/i.exec(header);
  return Boolean(match && GITHUB_API_ACCEPT_TYPES.has(match[1]));
}

function readOnlyGithubApi(command, nativeWindows = false) {
  // cmd.exe can interpret operators inside single quotes.
  if (!GITHUB_API_LITERAL.test(command) || (nativeWindows && /[&|<>()^%‘’“”]/.test(command))) return false;
  const args = shlex(command, true).slice(2);
  let hasPath = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (!word.startsWith("-")) {
      const endpoint = word.split("?", 1)[0];
      if (hasPath || !/^\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*(?:\?[A-Za-z0-9._~/%?:=,@+&-]*)?$/.test(word) ||
          /^\/?graphql$/i.test(endpoint) ||
          endpoint.split("/").some((segment) => segment === "." || segment === "..")) return false;
      hasPath = true;
      continue;
    }
    if (GITHUB_API_READ_FLAGS.has(word)) continue;

    // Only long options may use the --flag=value form.
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    const flag = equals === -1 ? word : word.slice(0, equals);
    const value = equals === -1 ? args[++index] : word.slice(equals + 1);
    if (!value || value.startsWith("-")) return false;
    switch (flag) {
      case "-X": case "--method":
        if (value !== "GET") return false;
        break;
      case "--jq": case "-q":
        // GITHUB_API_LITERAL rejects backslashes, dollar signs (including shell expansion), and newlines.
        // Skip jq strings and single-field shorthand like {env}, which reads .env.
        if (GITHUB_API_SENSITIVE_JQ.test(value.replace(/"[^"]*"|\{[ \t]*[A-Za-z_]\w*[ \t]*\}/g, '""'))) return false;
        break;
      case "--cache":
        if (!/^(?:[0-9]+(?:ns|us|ms|s|m|h))+$/.test(value)) return false;
        break;
      case "-H":
        if (!readOnlyGithubApiHeader(value)) return false;
        break;
      default:
        return false;
    }
  }
  return hasPath;
}

function isOneShotGithubRead(command, nativeWindows, defaultShell) {
  if (GITHUB_API_PREFIX.test(command)) return defaultShell && readOnlyGithubApi(command, nativeWindows);
  // Accept only plain words and quoted literals so the shell and shlex see the same arguments.
  if (!/^[ \t]*gh(?:[ \t]+(?:[A-Za-z0-9._/:=,@+-]+|'[A-Za-z0-9 ._/:=,@+-]*'|"[A-Za-z0-9 ._/:=,@+-]*"))+[ \t]*(?![\s\S])/.test(command)) return false;
  try {
    const [, group, operation, ...args] = shlex(command, true);
    for (const [index, word] of args.entries()) {
      if (word === "--") {
        // A preceding option can consume `--` as its value, leaving later flags active.
        const previous = args[index - 1] ?? "";
        if (index + 1 < args.length && /^-.+/.test(previous) && !previous.includes("=")) return false;
        break;
      }
      if (/^(?:--(?:watch|web)(?:=|$)|-(?!-)[^=]*w)/.test(word)) return false;
    }
    return (group === "pr" && ["view", "checks", "list"].includes(operation)) ||
      ((group === "issue" || group === "run") && ["view", "list"].includes(operation));
  } catch {
    return false;
  }
}

// A skills-only update can leave an older CLI installed that still sends messages.
const WORKBENCH_GLOBAL_VALUE_OPTIONS = new Set(["--home", "--skills-cmd", "--cwd", "--workspace"]);
const WORKBENCH_GLOBAL_BOOLEAN_OPTIONS = new Set(["--json", "--antigravity", "--help", "-h"]);
const ESCALATION_VALUE_OPTIONS = new Set(["--kind", "--summary", "--option", "--deadline", "--lane", "--source-thread", "--re", "--home", "--to", "--reason"]);

function hasEscalationSend(args) {
  let index = 0;
  while (index < args.length) {
    const word = args[index];
    const [flag] = word.split("=", 1);
    if (WORKBENCH_GLOBAL_VALUE_OPTIONS.has(flag)) index += word === flag ? 2 : 1;
    else if (WORKBENCH_GLOBAL_BOOLEAN_OPTIONS.has(word)) index++;
    else break;
  }
  if (args[index++] !== "escalate") return false;
  for (; index < args.length; index++) {
    const word = args[index];
    if (word === "--") break;
    if (word === "--send" || word.startsWith("--send=")) return true;
    if (ESCALATION_VALUE_OPTIONS.has(word)) {
      if (args[index + 1] === "--") break;
      index++;
    }
  }
  return false;
}

function isReadOnlyWorkbenchCommand(command, nativeWindows) {
  if (/^[ \t]*(?:agent-workbench|awb)[ \t]+(?:workers|version|(?:status|lanes)(?:[ \t]+--json)?|ops[ \t]+thermal[ \t]+now)[ \t]*(?![\s\S])/.test(command)) return true;
  const escalation = nativeWindows ? WINDOWS_ESCALATION_READ : ESCALATION_READ;
  return escalation.test(command) && !hasEscalationSend(shlex(command, true, false, false, nativeWindows).slice(1));
}

// Reject shell-specific expansion and escaping. In this subset shlex returns
// the same argv as the shell, including spaces and URL punctuation in quotes.
const SHARE_LITERAL = String.raw`(?:~?[A-Za-z0-9_./+@-][A-Za-z0-9_./+=@-]*|'[^'\\\r\n\x00]*'|"[^"\\$\x60!\r\n\x00]*")`;
const STANDALONE_SHARE = new RegExp(String.raw`^[ \t]*(?:awb|agent-workbench)[ \t]+share(?:[ \t]+${SHARE_LITERAL})+[ \t]*(?![\s\S])`);
const SHARE_HELP = /^[ \t]*(?:awb|agent-workbench)[ \t]+(?:help[ \t]+share|share(?:[ \t]+(?:help|--help|-h))?)[ \t]*(?![\s\S])/;
const SHARE_TRANSFER_HELP = /^[ \t]*(?:awb|agent-workbench)[ \t]+share[ \t]+(?:put|get)[ \t]+--help[ \t]*(?![\s\S])/;
const SHARE_COMMAND_REASON = "Use one canonical standalone `awb share put|get` command with literal arguments.";
const READ_ONLY_WRITE_REASON = "Read-only Workers cannot edit files or run shell commands that change files or state.";
const SHARE_PATH_REASON = "Use a literal path to an existing regular file for put, or an unoccupied destination under " +
  "~/.local/share/agent-workbench/share/ for get. Use a literal absolute path or one relative to the shell working directory.";
const SHARE_STAGING_REASON = "Worker uploads and default downloads require ~/.local/share/agent-workbench/share/ staging.";
const SHARE_WINDOWS_REASON = "Share requires POSIX file permissions and is unsupported on Windows.";
const SHARE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function shareId(source) {
  if (typeof source !== "string") return undefined;
  // The CLI accepts only literal UUIDs, including in the last path segment of a URL.
  const id = source.startsWith("https://") ? source.split("?", 1)[0].split("/").at(-1) : source;
  return SHARE_ID.test(id) ? id : undefined;
}

function mentionsShareTransfer(command, nativeWindows) {
  try {
    return shellCommands(command, nativeWindows).some((words) => {
      const launcher = words.findIndex((word) =>
        /^(?:(?:awb|agent-workbench)(?:\.cmd|@.+)?|(?:awb|workbench)\.mjs)$/.test(executableName(word)));
      if (launcher !== -1 && words.some((word, index) =>
        index > launcher && word === "share" && ["put", "get"].includes(words[index + 1]))) return true;
      const body = literalShellBody(afterCdPrefix(words));
      return Boolean(body && mentionsShareTransfer(body, nativeWindows));
    });
  } catch {
    return false;
  }
}

function standaloneShare(command) {
  if (!STANDALONE_SHARE.test(command)) return null;
  const [, , operation, source, out, destination, ...extra] = shlex(command, true);
  if (!source || !["put", "get"].includes(operation) ||
      (out !== undefined && !(operation === "get" && out === "--out" && destination && !extra.length))) return null;
  return { operation, source, destination };
}

// The hook also runs when the setup skill is absent.
function shareDownloadRoot(home, allowMissing = false) {
  if (!path.isAbsolute(home)) throw new Error("Expected an absolute home directory");
  let directory = fs.realpathSync.native(home);
  if (!fs.lstatSync(directory).isDirectory()) throw new Error("Expected a home directory");
  for (const part of [".local", "share", "agent-workbench", "share"]) {
    directory = path.join(directory, part);
    const entry = fs.lstatSync(directory, { throwIfNoEntry: !allowMissing });
    if (entry && !entry.isDirectory()) throw new Error("Expected a share directory without symlinks");
  }
  return directory;
}

function sharePathDenial({ operation, source, destination }, cwd, manager, workers) {
  const invalidPath = [SHARE_PATH_REASON, RULE.managerSharePath];
  if (source.startsWith("~") || destination?.startsWith("~")) return invalidPath;
  try {
    const home = os.homedir();
    const workingDirectory = fs.realpathSync.native(cwd);
    if (operation === "put") {
      const filename = path.resolve(workingDirectory, source);
      const parent = fs.realpathSync.native(path.dirname(filename));
      const file = path.join(parent, path.basename(filename));
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!entry?.isFile()) return invalidPath;
      const configPath = path.join(home, ".config", "agent-workbench", "share.json");
      const config = fs.statSync(configPath, { throwIfNoEntry: false });
      if (config && entry.dev === config.dev && entry.ino === config.ino) {
        return ["Share uploads cannot include the local share credential file.", RULE.managerSharePath];
      }
      if (!manager && !containsPath(shareDownloadRoot(home), parent)) return [SHARE_STAGING_REASON, RULE.managerSharePath];
      fs.accessSync(file, fs.constants.R_OK);
      return [];
    }

    const defaultGet = destination === undefined;
    const id = defaultGet ? shareId(source) : undefined;
    if (defaultGet && !id) return invalidPath;
    const filename = defaultGet ? path.join(shareDownloadRoot(home, manager), id) : path.resolve(workingDirectory, destination);
    const { jobs, exceptions } = protectedPolicyPaths(workers);
    if (exceptions(filename, workingDirectory)) return [EXCEPTION_WRITE_REASON, RULE.exceptionState];
    if (jobs(filename, workingDirectory)) {
      return ["Share downloads cannot change the installed one-shot job policy, registry, or claims.", RULE.oneShotState];
    }
    const root = defaultGet ? path.dirname(filename) : shareDownloadRoot(home);
    if (defaultGet) {
      if (!manager && !containsPath(root, workingDirectory)) return [SHARE_STAGING_REASON, RULE.managerSharePath];
      return fs.lstatSync(filename, { throwIfNoEntry: false }) === undefined ? [] : invalidPath;
    }
    const parent = fs.realpathSync.native(path.dirname(filename));
    if (!containsPath(root, parent) || !fs.statSync(parent).isDirectory()) return invalidPath;
    return fs.lstatSync(path.join(parent, path.basename(filename)), { throwIfNoEntry: false }) === undefined ? [] : invalidPath;
  } catch {
    return invalidPath;
  }
}

// A single argv-style command. Quoted text may contain shell punctuation, but
// the shell must not be able to run another command or change its redirections.
const STANDALONE_SHELL_WORD = String.raw`(?:[^ \t\r\n'"\\$\x60<>;&|()*?\[\]{}#!]|\\[^\r\n]|'[^']*'|"(?:[^"\\$\x60]|\\[^\r\n])*")`;
const STANDALONE_SHELL = new RegExp(String.raw`^[ \t]*([a-z-]+)(?:[ \t]+${STANDALONE_SHELL_WORD}+)*[ \t]*(?![\s\S])`);
const ESCALATION_READ = new RegExp(String.raw`^[ \t]*(?:awb|agent-workbench)[ \t]+escalate(?:[ \t]+${STANDALONE_SHELL_WORD}+)*[ \t]*(?![\s\S])`);
// Git and ripgrep can run helpers configured outside the command line.
const LOCAL_READS = new Set(["cat", "grep", "head", "ls", "pwd", "tail", "wc"]);

// Use a small literal subset for native Windows shells. A Bash parse cannot
// establish that PowerShell expressions or cmd.exe expansions are read-only.
const WINDOWS_LITERAL_WORD = String.raw`(?:[A-Za-z0-9_./\\:~+=-]+|'[A-Za-z0-9 _./\\:~+=,?-]*'|"[A-Za-z0-9 _./\\:~+=,?-]*")`;
const WINDOWS_STANDALONE = new RegExp(String.raw`^[ \t]*([a-z.-]+)(?:[ \t]+${WINDOWS_LITERAL_WORD})*[ \t]*(?![\s\S])`, "i");
const WINDOWS_ESCALATION_READ = new RegExp(String.raw`^[ \t]*(?:awb|agent-workbench)(?:\.cmd|\.exe)?[ \t]+escalate(?:[ \t]+${WINDOWS_LITERAL_WORD})*[ \t]*(?![\s\S])`, "i");
const WINDOWS_READS = new Set([...LOCAL_READS, "get-content", "get-childitem", "get-location"]);

// Match whole raw arguments identically on POSIX and Windows. The quoted form
// adds spaces, while shell metacharacters are excluded from both forms.
const MANAGER_LITERAL_CHAR = String.raw`[\p{L}\p{M}\p{N}_./:+=-]`;
const MANAGER_LITERAL_WORD = String.raw`(?:${MANAGER_LITERAL_CHAR}+|'(?:${MANAGER_LITERAL_CHAR}| )*')`;
const CHECKPOINT_LITERAL_ARG = String.raw`(?:--json|--(?:lane|kind|summary|owner-line|evidence|ref|since|limit)(?:=${MANAGER_LITERAL_CHAR}+)?|(?!'?--)${MANAGER_LITERAL_WORD})`;
const CHECKPOINT_READ = new RegExp(String.raw`^[ \t]*ostrom[ \t]+checkpoint[ \t]+(?:list|show)(?:[ \t]+${CHECKPOINT_LITERAL_ARG})*[ \t]*(?![\s\S])`, "u");

function checkpointValue(quotedChar = String.raw`(?:${MANAGER_LITERAL_CHAR}| )`, doubleQuoted = false) {
  const quoted = String.raw`'${quotedChar}*'` + (doubleQuoted ? String.raw`|"${quotedChar}*"` : "");
  return String.raw`(?:=${MANAGER_LITERAL_CHAR}+|[ \t]+(?!['"]?--)(?:${MANAGER_LITERAL_CHAR}+|${quoted}))`;
}

const CHECKPOINT_ADD_PREFIX = String.raw`^[ \t]*ostrom[ \t]+checkpoint[ \t]+add`;
const CHECKPOINT_ADD_HELP = new RegExp(CHECKPOINT_ADD_PREFIX + String.raw`[ \t]+--help[ \t]*(?![\s\S])`);
const CHECKPOINT_ADD_SUFFIX = String.raw`[ \t]*(?![\s\S])`;
const CHECKPOINT_ADD_COMMON = String.raw`(?:[ \t]+(?:--json|--(?:lane|kind|evidence|ref)${checkpointValue()}))`;
const CHECKPOINT_ADD_LITERAL = new RegExp(CHECKPOINT_ADD_PREFIX +
  String.raw`(?:${CHECKPOINT_ADD_COMMON}|[ \t]+--(?:summary|owner-line)${checkpointValue()})*` + CHECKPOINT_ADD_SUFFIX, "u");

// Commas, parentheses and semicolons are literal inside a quoted summary. Keep every
// unquoted word and the other flags within the original character set.
const POSIX_SUMMARY_CHAR = String.raw`(?:${MANAGER_LITERAL_CHAR}|[ ,();])`;
const POSIX_SUMMARY_VALUE = checkpointValue(POSIX_SUMMARY_CHAR, true);
const POSIX_OWNER_VALUE = checkpointValue(undefined, true);
const CHECKPOINT_POSIX_ARG = String.raw`(?:${CHECKPOINT_ADD_COMMON}|[ \t]+--summary${POSIX_SUMMARY_VALUE})`;
const CHECKPOINT_ADD_POSIX = new RegExp(CHECKPOINT_ADD_PREFIX +
  String.raw`(?:${CHECKPOINT_POSIX_ARG}|[ \t]+--owner-line${POSIX_OWNER_VALUE})*` + CHECKPOINT_ADD_SUFFIX, "u");
// The comma form must have exactly one owner flag and one separate quoted value.
const OWNER_LINE_WITH_COMMA = String.raw`'(?!--)(?:${MANAGER_LITERAL_CHAR}| )*,(?:${MANAGER_LITERAL_CHAR}|[ ,])*'`;
const CHECKPOINT_WITH_OWNER_COMMA = new RegExp(CHECKPOINT_ADD_PREFIX +
  String.raw`${CHECKPOINT_POSIX_ARG}*[ \t]+--owner-line[ \t]+${OWNER_LINE_WITH_COMMA}${CHECKPOINT_POSIX_ARG}*` +
  CHECKPOINT_ADD_SUFFIX, "u");
const CHECKPOINT_LITERAL_REASON = "Use a standalone Ostrom checkpoint command with literal arguments and default runtime settings. " +
  "For status, run `ostrom checkpoint add --kind status --summary 'Short status update' --owner-line 'Short owner update'`.";

const OSTROM_BOOKKEEPING_FLAGS = new Map([
  ["checkpoint add", new Set(["--json", "--lane", "--kind", "--summary", "--owner-line", "--evidence", "--ref"])],
  ["lane checkin", new Set(["--json", "--silent-hours", "--include-parked", "--limit"])],
  ["wait list", new Set(["--limit", "--json"])],
  ["decision create", new Set(["--json", "--title", "--authority", "--category", "--urgency", "--recommendation",
    "--requested-by", "--lane", "--evidence", "--options", "--expires-at"])],
  ["goal set", new Set(["--json", "--statement", "--metric", "--target", "--current", "--unit", "--week", "--plan",
    "--approved-decision", "--metric-source"])],
  ["goal complete", new Set(["--json", "--week", "--current"])],
]);
const LEGACY_GOAL_FLAGS = new Map([
  ["goal set", new Set(["--thread", "--statement", "--metric", "--target", "--current", "--unit", "--week", "--plan",
    "--approved-decision", "--metric-source"])],
  ["goal complete", new Set(["--thread", "--week", "--current"])],
]);

function windowsBookkeepingWords(command, checkpoint, powerShell) {
  // The full-command match guarantees these are complete literal words.
  if (!checkpoint && !WINDOWS_STANDALONE.test(command)) return [];
  const literalWord = checkpoint ? MANAGER_LITERAL_WORD : WINDOWS_LITERAL_WORD;
  const words = Array.from(command.matchAll(new RegExp(literalWord, "gu")), ([word]) => word);
  for (const [index, word] of words.entries()) {
    if (word[0] !== "'" && word[0] !== '"') continue;
    const value = word.slice(1, -1);
    // Native argument passing can drop empty quoted words or interpret a
    // backslash at the closing quote. cmd.exe also leaves single quotes literal.
    if (!value || value.endsWith("\\") || (!powerShell && word[0] === "'" && / -/.test(value))) return [];
    words[index] = value;
  }
  return words;
}

function isOstromBookkeeping(command, checkpoint, windowsShell, powerShell) {
  let words;
  if (windowsShell) {
    words = windowsBookkeepingWords(command, checkpoint, powerShell);
  } else {
    if (!STANDALONE_SHELL.test(command)) return false;
    try {
      words = shlex(command, true);
    } catch {
      return false;
    }
  }
  const program = windowsShell ? words[0]?.toLowerCase() : words[0];
  const legacy = !windowsShell && program === "ostrom-goal";
  if (legacy ? words.length < 2 : program !== "ostrom" || words.length < 3) return false;
  const key = legacy ? `goal ${words[1]}` : words.slice(1, 3).join(" ");
  // Checkpoint add must still satisfy the existing checkpoint shell policy.
  if (key === "checkpoint add" && !checkpoint) return false;
  const allowed = (legacy ? LEGACY_GOAL_FLAGS : OSTROM_BOOKKEEPING_FLAGS).get(key);
  return Boolean(allowed && words.slice(legacy ? 2 : 3).every((word) =>
    !word.startsWith("-") || allowed.has(word.split("=", 1)[0])));
}
const ESCALATION_JSON_LITERAL = new RegExp(String.raw`^[ \t]*awb[ \t]+escalate[ \t]+--json(?:[ \t]+${MANAGER_LITERAL_WORD})*[ \t]*(?![\s\S])`, "u");
const ESCALATION_HELP_OR_SEND = /[ \t]'?(?:-h[^ \t']*|--(?:help|send))(?=[= \t']|$)/;

// This only identifies recognizable checkpoint text for rejection. Shell
// parsing and command substitution are never used to authorize a checkpoint.
const OSTROM_NAME = String.raw`ostrom(?:\.(?:cmd|exe))?`;
const OSTROM_ADDRESS = String.raw`(?:(?:[^ \t\r\n'";&|()<>\x60]*[\\/])?${OSTROM_NAME}|(['"])(?:[^\r\n'"]*[\\/])?${OSTROM_NAME}\1)`;
const CHECKPOINT_ADDRESS = new RegExp(
  String.raw`(?:^|[ \t\r\n;&|()<>\x60]|(?:[ \t](?:-[a-z]*c|-command|/c)|\beval)[ \t]+['"])` +
  String.raw`${OSTROM_ADDRESS}(?:[ \t]+|[ \t]*(?:&>|\d*[<>]\|?|[ \t]-)[^;\r\n|()\x60]*?[ \t]+)` +
  String.raw`['"]?checkpoint(?=[ \t\r\n'";&|()<>\x60]|$)`, "i");

function mutatingBash(command, allowMemoryRedirect = false, defaultShell = true) {
  if (GITHUB_API_PREFIX.test(command)) return !defaultShell || !readOnlyGithubApi(command, windows);
  let commands;
  try {
    if (hasOutputRedirect(shlex(command, true, true), allowMemoryRedirect)) return true;
    commands = shellCommands(command);
  } catch {
    return true; // A parse failure cannot establish that the command is read-only.
  }
  for (const words of commands) {
    const statement = commandWords(afterCdPrefix(words));
    const [argv] = gitCommand(statement);
    if (argv && MUTATING_GIT.has(argv[0])) return true;
    const [executable, operation, ...args] = statement;
    const program = executableName(executable);
    if (["tee", "rm", "mv", "cp", "mkdir", "touch", "chmod"].includes(program) ||
        program === "ostrom-goal" ||
        (program === "sed" && words.some((word) => word === "-i" || word.startsWith("-i"))) ||
        (["npm", "pnpm", "yarn"].includes(program) && ["install", "publish"].includes(operation)) ||
        (program === "pip" && operation === "install") ||
        (program === "gh" && (operation === "api" || (operation === "run" && args[0] === "download"))) ||
        (["awb", "agent-workbench"].includes(program) && hasEscalationSend(statement.slice(1))) ||
        (program === "ssh" && words.length > 2)) return true;
  }
  return false;
}

const OSTROM_GLOBAL_VALUE_FLAGS = new Set(["--db", "--socket"]);
const OSTROM_CONNECT_DENIAL = "Direct `ostrom connect` (pairing or daemon) is disabled in the shell hook. Use the approved connection workflow.";

function ostromConnectReason(command, nativeWindows = false) {
  let commands;
  try {
    commands = shellCommands(command, nativeWindows);
  } catch {
    return /(?:^|[;&|][ \t]*)(?:[^ \t\r\n;&|]*[\\/])?ostrom(?:\.(?:cmd|exe))?\b[^\r\n]*\bconnect\b/i.test(command)
      ? OSTROM_CONNECT_DENIAL
      : null;
  }
  for (const words of commands) {
    const statement = commandWords(afterCdPrefix(words));
    const program = path.win32.basename(statement[0] ?? "").toLowerCase().replace(/\.(?:cmd|exe)$/, "");
    if (program !== "ostrom") continue;
    let index = 1;
    while (index < statement.length && statement[index].startsWith("-")) {
      const flag = statement[index++];
      if (flag === "--json") continue;
      if (OSTROM_GLOBAL_VALUE_FLAGS.has(flag)) {
        if (!statement[index] || statement[index].startsWith("-")) return "Direct Ostrom connection commands with unparsed global options are disabled in the shell hook.";
        index++;
        continue;
      }
      if (statement.slice(index).includes("connect")) return OSTROM_CONNECT_DENIAL;
      break;
    }
    if (statement[index] !== "connect") continue;
    return OSTROM_CONNECT_DENIAL;
  }
  return null;
}

function classifyBash(command, event, manager, nativeWindows) {
  const ostrom = ostromConnectReason(command, nativeWindows);
  if (ostrom) return [ostrom, RULE.ostromConnect];
  try {
    const branch = protectedBranchGit(command, event, nativeWindows);
    if (branch) return [branch, RULE.protectedBranch];
    const polling = pollsGithub(command, nativeWindows);
    if (polling) return [polling, RULE.polling];
  } catch {
    // A tokenization error leaves the text-based decision in place.
  }
  // Scan the full text for waits and artifact downloads, including shell substitutions.
  if (LOOP_WORD.test(command) && SLEEP_WORD.test(command.toLowerCase())) return [`${SLEEP_LOOP} Use watch_pull_request for GitHub waits.`, RULE.sleepLoop];
  if (manager && GH_RUN_DOWNLOAD.test(command.toLowerCase().replace(/["']/g, ""))) return [CI_DOWNLOAD, RULE.ciDownload];
  return [];
}

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function copilotPreToolUse() {
  try {
    const event = JSON.parse(fs.readFileSync(0, "utf8"));
    if (!isDict(event)) throw new TypeError();
    const claudeFormat = event.hook_event_name === "PreToolUse";
    const tool = claudeFormat ? event.tool_name : event.toolName;
    if (typeof tool !== "string" || !tool) throw new TypeError();
    if (!(claudeFormat ? ["Bash"] : ["bash", "powershell"]).includes(tool)) return;

    const rawArgs = claudeFormat ? event.tool_input : event.toolArgs;
    const args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
    if (!isDict(args) || typeof args.command !== "string" || !args.command.trim() ||
        typeof event.cwd !== "string" || !event.cwd) throw new TypeError();
    const reason = protectedBranchGit(args.command, event, tool === "powershell" || (claudeFormat && windows));
    // No output leaves the tool in Copilot's normal permission flow.
    if (reason) emit({ permissionDecision: "deny", permissionDecisionReason: reason });
  } catch {
    console.error("agent-workbench: Could not evaluate the Copilot preToolUse shell event.");
    process.exitCode = 2;
  }
}

async function shouldBlockQuestion(text, classifier) {
  if (!text) return false;
  if (!classifier) return endsWithUserQuestion(text);
  try {
    const response = await fetch(classifier.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: classifier.model,
        state: { message: text },
        questions: { asks: {
          type: "choice",
          instructions: "Does this final agent message end by asking the user for a decision, confirmation or answer before work can continue?",
          criteria: {
            yes: "The agent directly asks the user to choose, confirm or answer, and waits for that reply. An unpunctuated request like 'Let me know whether' can qualify.",
            no: "The agent reports results or explains. Third-party requests (such as 'It asks you to decide'), quotes, code, and lists describing decisions or follow-ups are not direct asks from the agent to the user.",
          },
        } },
      }),
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return endsWithUserQuestion(text);
    const body = await response.json();
    const answer = body?.answers?.asks;
    const probabilities = answer?.probabilities;
    if (!isDict(answer) || !["yes", "no"].includes(answer.choice) || !Number.isFinite(answer.confidence) ||
        !isDict(probabilities) || !Number.isFinite(probabilities.yes) || !Number.isFinite(probabilities.no) ||
        probabilities.yes < 0 || probabilities.yes > 1 || probabilities.no < 0 || probabilities.no > 1) {
      return endsWithUserQuestion(text);
    }
    if (probabilities.yes >= 0.7) return true;
    if (probabilities.no >= 0.7) return false;
  } catch {}
  return endsWithUserQuestion(text);
}

async function main() {
  const argv = process.argv.slice(2);
  const host = hostArgument(argv);
  if (host === "copilot") {
    if (argv.includes("--print-config")) {
      emit({ version: 1, hooks: { preToolUse: [{
        type: "command",
        matcher: "bash|powershell",
        exec: process.execPath,
        args: [fileURLToPath(import.meta.url), "--host", "copilot"],
      }] } });
    } else copilotPreToolUse();
    return;
  }
  const workers = workersArgument(argv);
  const codex = host === "codex";
  const agy = host === "antigravity";
  let event;
  let logTool;
  let logCwd;
  let logModel;
  let logCallId;
  let denialLog;
  let role = "unknown";
  let enrolmentHint;
  const emitPreToolUse = (decision, reason, rule, additionalContext) => {
    // Antigravity and Codex cannot present approval prompts for this hook.
    if ((agy || codex) && decision === "ask") {
      decision = "deny";
      if (codex) reason += " Get the user's approval, then retry.";
    }
    if (decision === "deny") {
      denialLog = appendDenial(agy || codex ? host : "claude", logTool, rule, role, {
        cwd: logCwd, rawModel: logModel, workers, event, callId: logCallId,
      });
      if (enrolmentHint) reason += ` ${enrolmentHint}`;
    }
    emit(agy ? { decision, ...(reason ? { reason } : {}) } : additionalContext && decision !== "deny" ? {
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext },
    } : {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason,
      },
    });
  };
  const emitUpdate = (input, overwrite, advisory) => {
    const context = [advisory, turnCapAdvisory].filter(Boolean).join(" ");
    return emit(agy ? { decision: "allow", overwrite, ...(context ? { reason: context } : {}) } : {
    hookSpecificOutput: { hookEventName: "PreToolUse", ...(codex ? { permissionDecision: "allow" } : {}), updatedInput: input,
      ...(context ? { additionalContext: context } : {}) },
    });
  };
  let decision = null;
  let reason = null;
  let rule;
  let turnCapAdvisory;
  let agyRoleResolved = false;
  try {
    event = JSON.parse(fs.readFileSync(0, "utf8"));
    if (!isDict(event)) return;
    logCwd = typeof event.cwd === "string" ? event.cwd : undefined;
    logModel = event.model;
    logCallId = agy ? event.toolCall?.id : event.tool_use_id;
    const thread = process.env.T3CODE_THREAD_ID?.trim();
    let agyManager = false;
    let agyThread;
    let agyTurn;
    let agyStateFile;
    if (agy) {
      const toolCall = isDict(event.toolCall) ? event.toolCall : {};
      const { toolSummary: ignored, ...args } = isDict(toolCall.args) ? toolCall.args : {};
      const tool = typeof toolCall.name === "string" ? toolCall.name.replace(/^mcp_t3-code_/, "mcp__t3_code__") : undefined;
      logTool = toolCall.name;
      if (tool === "mcp__t3_code__delegate_task" && !isDict(args.target)) args.target = {};
      if (tool === "call_mcp_tool" && args.ServerName !== "t3-code") {
        emitPreToolUse("allow");
        return;
      }
      agyThread = await t3Thread(thread);
      logModel ??= agyThread?.model;
      agyManager = antigravityManager(thread, agyThread);
      agyRoleResolved = true;
      if (!agyManager && topLevelT3Thread(agyThread)) {
        enrolmentHint = "This top-level Antigravity thread is not enrolled as a Manager, so Worker rules apply. " +
          `To use Manager rules, ask the harness owner to enrol thread ${thread}.`;
      }
      role = agyManager ? "manager" : agyThread?.relationship ? "worker" : "unknown";
      if (tool === "schedule") {
        emitPreToolUse("deny", "Antigravity's native schedule tool keeps T3 turns running until the timer fires and bypasses the automation registry; use a registered T3 schedule_task instead.",
          agyManager ? RULE.schedule : RULE.workerAutomation);
        return;
      }
      if (AGY_SUBAGENTS.has(tool)) {
        emitPreToolUse("deny", "Antigravity's own subagent tools skip the Worker ladder; dispatch Workers with T3 delegate_task.", RULE.nativeSubagent);
        return;
      }
      if (agyManager) {
        // Hash the prompt and thread separately; neither raw prompts nor paths from IDs go on disk.
        const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
        const prompt = typeof event.lastUserInput === "string" ? event.lastUserInput : "";
        agyTurn = typeof agyThread?.activeRunId === "string" && agyThread.activeRunId
          ? hash(JSON.stringify([agyThread.activeRunId, prompt]))
          : hash(prompt);
        agyStateFile = managerStatePath({ session_id: `antigravity-${hash(thread)}` });
      }
      event = {
        hook_event_name: "PreToolUse", tool_name: tool, tool_input: args,
        session_id: thread, cwd: event.cwd, lastUserInput: event.lastUserInput,
      };
    }
    const stateFile = agy ? agyStateFile : managerStatePath(event);
    const codexTopLevel = codex && topLevelCodex(event);
    const enrolment = codexTopLevel ? codexManagerEnrolment() : undefined;
    const sessions = enrolment?.sessions;
    const threads = enrolment?.threads;
    const sessionEnrolled = Array.isArray(sessions) && sessions.every(isSessionId) && sessions.includes(event.session_id);
    // Resolve T3 lineage for every Codex session. Hook marker fields are incomplete on some
    // delegated calls, while T3's native session mapping provides the trusted parent relation.
    const codexThread = codex && isSessionId(event.session_id)
      ? await t3Thread(event.session_id, { sessionDriver: "codex" }) : undefined;
    logModel ??= codexThread?.model;
    const codexWorker = codexThread?.relationship === "subagent";
    const workerThread = agyThread ?? (codexWorker ? codexThread : undefined);
    const threadEnrolled = codexTopLevel && topLevelT3Thread(codexThread) && Array.isArray(threads) && threads.every(isT3ThreadId) &&
      threads.includes(codexThread.threadId);
    // A mapped native identity is eligible for either enrollment form only when
    // its unique T3 row explicitly represents a top-level thread. Preserve
    // legacy session enrollment for standalone Codex sessions with no mapping.
    const codexManager = codexThread
      ? topLevelT3Thread(codexThread) && (sessionEnrolled || threadEnrolled)
      : sessionEnrolled;
    if (codexTopLevel && !codexManager && (!codexThread || topLevelT3Thread(codexThread))) {
      enrolmentHint = "This top-level Codex session is not enrolled as a Manager. " +
        "To use Manager rules, ask the harness owner to " + (codexThread
          ? `enrol T3 thread ${codexThread.threadId} under threads in codex-managers.json.`
          : `enrol session ${event.session_id}.`);
    }
    if (event.hook_event_name === "UserPromptSubmit") {
      if (codexManager || (host === "claude" && event.agent_id == null)) {
        const nativeTurn = codexManager && typeof event.turn_id === "string" ? event.turn_id || undefined : undefined;
        try {
          // Codex can submit more input while the same native turn is running.
          updateManagerState(stateFile, (previous) => nativeTurn && previous.turn === nativeTurn
            ? previous
            : resetManagerTurn(previous, typeof event.prompt === "string" ? event.prompt : "",
              codexManager ? nativeTurn : crypto.randomUUID()));
        } catch {
          // Block the new prompt if old turn grants may still be on disk.
          emit({ decision: "block", reason: "Could not reset the Manager turn state." });
          return;
        }
      }
      if (host === "claude" && event.agent_id == null) {
        const context = await promptTriageContext(workers, process.env.T3CODE_THREAD_ID, event.prompt);
        if (context) emit({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } });
      }
      return;
    }
    if (event.hook_event_name === "PostToolUse") {
      let context;
      if (event.tool_name === "Agent" || event.tool_name === "Task") {
        context = postToolModelContext(workers, event);
      } else {
        const { CLAUDE_T3_SEND_MATCHER } = await import("../../workbench-setup/scripts/claude-hook-matchers.mjs").catch(() => ({}));
        if (CLAUDE_T3_SEND_MATCHER?.test(event.tool_name)) context = sentMessageId(event.tool_input?.message);
      }
      if (context) emit({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } });
      return;
    }
    if (event.hook_event_name === "Stop") {
      if (event.stop_hook_active) return;
      try {
        const text = lastAssistantText(event);
        const managerReply = host === "claude" ? event.agent_id == null : codex && codexManager;
        const warning = managerReply && hasFinalWbMsgFooter(text) ? WB_MSG_REPLY_WARNING : undefined;
        let classifier = null;
        if (workers) {
          try {
            const bundle = JSON.parse(fs.readFileSync(workers, "utf8"));
            classifier = selectWorkerProfile(bundle, event).config.policy.stop_classifier;
          } catch {}
        }
        if (await shouldBlockQuestion(text, classifier)) {
          emit({ decision: "block", reason: stopReason(codex), ...(warning ? { systemMessage: warning } : {}) });
        } else if (warning) emit({ systemMessage: warning });
      } catch {
        return;
      }
      return;
    }
    if (event.hook_event_name != null && event.hook_event_name !== "PreToolUse") return;
    const tool = event.tool_name;
    if (!agy) logTool = tool;
    const args = "tool_input" in event ? event.tool_input : {};
    const mainLoop = agy ? agyManager : codex ? codexManager : !event.agent_id;
    // An unenrolled session must not keep using state from its time as a Manager.
    let managerState = readManagerState(codex && !codexManager ? null : stateFile);
    if (agyManager && managerState.turn !== agyTurn) {
      const prompt = typeof event.lastUserInput === "string" ? event.lastUserInput : "";
      try {
        managerState = updateManagerState(stateFile, (current) => current.turn === agyTurn
          ? current : resetManagerTurn(current, prompt, agyTurn, false));
      } catch {
        emitPreToolUse("deny", "Could not reset the Manager turn state.", RULE.managerTurnReset);
        return;
      }
    }
    // Only enrolled top-level sessions receive Manager rules. Unknown Codex identity therefore
    // takes the Worker path; prompt text and partial native role markers cannot grant Manager status.
    const workerContext = (agy && !agyManager) || codexWorker || managerState.worker ||
      Boolean(event.agent_id) || (codex && (event.agent_type != null || !codexManager));
    let shadow;
    try {
      const stateDirectory = policyStateDirectory();
      const roster = shadowRoster(stateDirectory);
      if (roster) {
        const nativeWorker = event.agent_id != null || event.agent_type != null;
        let rosterThread;
        if (roster.snapshot && !nativeWorker) {
          rosterThread = agy ? agyThread : codex ? codexThread :
            (await t3Thread(event.session_id, { sessionDriver: "claudeAgent" })) ?? await t3Thread(thread);
        }
        const owner = rosterOwner(roster.snapshot, t3Identity()?.[0], rosterThread);
        const rosterManager = Boolean(owner) && !managerState.worker;
        shadow = { stateDirectory, snapshot: roster.snapshot, rosterManager };
        const legacyManager = mainLoop && !workerContext;
        recordShadowIdentity(stateDirectory, "caller_role", roster.snapshot, owner, legacyManager, rosterManager, legacyManager);
      }
    } catch {
      // Shadow comparison and recording are best-effort; continue through the live rules.
    }
    if (!agy) role = workerContext ? "worker" : mainLoop ? "manager" : "unknown";
    const observationTool = typeof tool === "string" ? tool.replaceAll("-", "_") : "";
    const observationDenial = threadObservationDenial(observationTool, args, workers, event);
    if (observationDenial) {
      emitPreToolUse("deny", observationDenial, RULE.threadObservation);
      return;
    }
    if (agy && mainLoop && !workerContext && tool === "ask_question") {
      if (await t3HasActiveBackgroundWork(thread)) {
        emitPreToolUse("deny", "Cannot call ask_question in native Antigravity while an async delegated task or watched PR is active (T3 #44729: completion notices steer and break the session). End your turn and ask after it finishes.",
          RULE.antigravityAskQuestion);
      } else {
        emitPreToolUse("allow");
      }
      return;
    }
    // Never carry an approval or browser grant over to a different native Codex turn.
    const codexTurnMatches = () => !codexManager || Boolean(managerState.turn && managerState.turn === event.turn_id);
    const workApproved = () => managerState.approved && codexTurnMatches();
    const powerShell = tool === "PowerShell" || tool === "powershell";
    const nativeWindowsShell = powerShell || (windows && codex && tool === "exec_command");
    const isShell = powerShell || (agy ? tool === "run_command" : tool === "Bash" || (codexManager && tool === "exec_command"));
    const shellTool = isShell || (codex && tool === "exec_command");
    const shellInput = isDict(args) ? args : {};
    const command = agy && !powerShell ? shellInput.CommandLine
      : codex && tool === "exec_command" ? shellInput.command ?? shellInput.cmd : shellInput.command;
    const shellCommand = typeof command === "string" ? command : "";
    const defaultShell = shellInput.shell === undefined && shellInput.login === undefined;
    const defaultPosix = !windows && !nativeWindowsShell && defaultShell;
    const conflictingCommands = codex && tool === "exec_command" && shellInput.command != null &&
      shellInput.cmd != null && shellInput.command !== shellInput.cmd;
    const githubDefaultShell = defaultShell && !conflictingCommands;
    const literalHelp = shellTool && githubDefaultShell &&
      (CHECKPOINT_ADD_HELP.test(shellCommand) || SHARE_TRANSFER_HELP.test(shellCommand));
    const checkpoint = shellTool && (CHECKPOINT_READ.test(shellCommand) || (defaultPosix
      ? CHECKPOINT_ADD_POSIX.test(shellCommand) || CHECKPOINT_WITH_OWNER_COMMA.test(shellCommand)
      : CHECKPOINT_ADD_LITERAL.test(shellCommand)));
    const escalationJson = isShell && ESCALATION_JSON_LITERAL.test(shellCommand) && !ESCALATION_HELP_OR_SEND.test(shellCommand);
    const windowsBookkeepingShell = nativeWindowsShell || (windows && agy && tool === "run_command");
    const ostromBookkeepingCandidate = shellTool && shellInput.shell === undefined && shellInput.login === undefined &&
      isOstromBookkeeping(shellCommand, checkpoint, windowsBookkeepingShell, powerShell);
    const managerShellException = (checkpoint || escalationJson || ostromBookkeepingCandidate) && mainLoop && !workerContext &&
      !conflictingCommands && event.agent_id == null && event.agent_type == null &&
      typeof managerState.turn === "string" && codexTurnMatches() &&
      (host !== "claude" || !thread || topLevelT3Thread(await t3Thread(thread)));
    const managerCheckpointCommand = checkpoint && managerShellException;
    const managerOstromBookkeepingCommand = ostromBookkeepingCandidate && managerShellException;
    const managerEscalationCommand = escalationJson && managerShellException;
    if (checkpoint && !managerCheckpointCommand) {
      emitPreToolUse("deny", "Only an enrolled Manager in the current turn can run standalone Ostrom checkpoint commands.", RULE.ostromCheckpoint);
      return;
    }
    if ((!checkpoint && !escalationJson && !literalHelp && shellTool && CHECKPOINT_ADDRESS.test(shellCommand)) ||
        (conflictingCommands && typeof shellInput.cmd === "string" && CHECKPOINT_ADDRESS.test(shellInput.cmd))) {
      const connect = ostromConnectReason(shellCommand, nativeWindowsShell);
      if (connect) emitPreToolUse("deny", connect, RULE.ostromConnect);
      else emitPreToolUse("deny", CHECKPOINT_LITERAL_REASON, RULE.ostromCheckpoint);
      return;
    }
    const suppliedCwd = shellInput.workdir ?? shellInput.Cwd ?? event.cwd;
    const callCwd = typeof suppliedCwd === "string" ? suppliedCwd : process.cwd();
    let share;
    if (shellTool && !literalHelp && mentionsShareTransfer(shellCommand, nativeWindowsShell)) {
      if (windows || nativeWindowsShell) {
        emitPreToolUse("deny", SHARE_WINDOWS_REASON, RULE.managerSharePath);
        return;
      }
      share = standaloneShare(shellCommand);
      if (!share) {
        emitPreToolUse("deny", SHARE_COMMAND_REASON, RULE.managerSharePath);
        return;
      }
      if (await readOnlyWorker(workers, event, agy, agyManager, workerThread)) {
        emitPreToolUse("deny", READ_ONLY_WRITE_REASON, RULE.readOnlyWorker);
        return;
      }
      const manager = mainLoop && !workerContext && event.agent_type == null &&
        (host !== "claude" || !thread || topLevelT3Thread(await t3Thread(thread)));
      const [denial, shareRule] = sharePathDenial(share, callCwd, manager, workers);
      if (denial) {
        emitPreToolUse("deny", denial, shareRule);
        return;
      }
    }
    const oneShot = shellTool && ONE_SHOT_CALL.exec(shellCommand);
    if (oneShot || (shellTool && mentionsOneShotCall(shellCommand))) {
      try {
        if (oneShot && event.agent_id == null && event.agent_type == null &&
            shellInput.run_in_background !== true && shellInput.Blocking !== false) {
          const { authorizedOneShot } = await import("../../workbench-setup/scripts/run-once.mjs");
          if (await authorizedOneShot(workers, oneShot[1])) {
            if (agy) emitPreToolUse("allow");
            return;
          }
        }
      } catch {
        // An unavailable runner or missing caller evidence cannot authorize execution.
      }
      emitPreToolUse("deny", "Use a standalone `agent-workbench ops run-once <job-id>` call in the foreground " +
        "from an eligible T3 Worker for an unexpired job registered to this host and parent thread.", RULE.oneShotJob);
      return;
    }
    // Read-only Antigravity Workers retain the shipped shell and dispatch policy.
    const legacyCodex = agy && !agyManager && shellTool && shellCommand.includes("codex") &&
      await readOnlyWorker(workers, event, agy, agyManager, agyThread);
    const codexCall = shellTool ? readCodexExecCommand(shellCommand, legacyCodex, nativeWindowsShell) : undefined;
    const shellEvent = { ...event, cwd: callCwd };
    if (codexCall?.unsafeSandbox) {
      emitPreToolUse(...codexExecDispatch(codexCall, workers, shellEvent));
      return;
    }
    const windowsProgram = nativeWindowsShell ? WINDOWS_STANDALONE.exec(shellCommand)?.[1].toLowerCase() : undefined;
    const cleanCodexReview = mainLoop && !workerContext && (!nativeWindowsShell ||
      (/^codex(?:\.exe)?$/.test(windowsProgram ?? "") && !shellCommand.includes("\\"))) &&
      isCleanReadOnlyCodexExec(codexCall, workers, shellEvent);
    const standaloneProgram = nativeWindowsShell ? windowsProgram : isShell ? STANDALONE_SHELL.exec(shellCommand)?.[1] : undefined;
    const localRead = (nativeWindowsShell ? WINDOWS_READS : LOCAL_READS).has(standaloneProgram);
    const managerGoalCommand = mainLoop && !workerContext && standaloneProgram === "ostrom-goal";
    const managerShareCommand = mainLoop && !workerContext && isShell &&
      (Boolean(share) || (!windows && !nativeWindowsShell && SHARE_HELP.test(shellCommand)));
    const managerGithubRead = mainLoop && !workerContext && isShell &&
      isOneShotGithubRead(shellCommand, windows || nativeWindowsShell, githubDefaultShell);
    if (codexManager && isShell && !managerState.worker && !workApproved() && !managerGoalCommand && !managerGithubRead &&
        !managerCheckpointCommand && !managerOstromBookkeepingCommand && !managerEscalationCommand &&
        !cleanCodexReview && !isReadOnlyWorkbenchCommand(shellCommand, nativeWindowsShell) && !managerShareCommand && !literalHelp && !localRead) {
      const [shellReason, shellRule] = classifyBash(shellCommand, shellEvent, false, nativeWindowsShell);
      if (shellReason) emitPreToolUse("deny", shellReason, shellRule);
      else emitPreToolUse("deny", "Enrolled Codex Managers need `Manager work approval: <link>` at the start " +
        "of the turn for other shell work. Allowed standalone commands are cat, grep, head, ls, pwd, tail, wc, ostrom-goal, " +
        "ostrom checkpoint add/list/show, " +
        "awb or agent-workbench with workers, status [--json], version, lanes [--json], ops thermal now, or escalate, " +
        "awb share put|get with literal arguments, " +
        "and gh pr view/checks/list, gh issue view/list, gh run view/list, or read-only gh api. " +
        "A verified standalone codex exec -s read-only invocation can dispatch a Worker. " +
        "Use a single command without pipes or &&. Send shell work such as rg or git to an L1/L2 Worker.", RULE.codexShellApproval);
      return;
    }
    const isEdit = (agy ? AGY_EDITS : NATIVE_EDITS).has(tool);
    const agyManagementTool = agy && (tool === "manage_task" || tool === "manage_subagents");
    const agyActions = agyManagementTool ? [args.Action, args.action].filter((action) => action !== undefined) : [];
    const [agyAction] = agyActions;
    const agyManagementRead = agyActions.length === 1 &&
      (agyAction === "list" || (tool === "manage_task" && agyAction === "status"));
    const agyManagementWrite = agyManagementTool && !agyManagementRead;
    const agyStateWrite = agyManagementWrite;
    const isPatch = codex && tool === "apply_patch";
    const shellWrite = shellTool && !cleanCodexReview && !literalHelp && (nativeWindowsShell
      ? !localRead && !isReadOnlyWorkbenchCommand(shellCommand, nativeWindowsShell) &&
        !((GITHUB_API_PREFIX.test(shellCommand) || /^[ \t]*gh[ \t]+(?:pr|issue|run)[ \t]/.test(shellCommand)) &&
          isOneShotGithubRead(shellCommand, nativeWindowsShell, githubDefaultShell))
      : mutatingBash(shellCommand, false, githubDefaultShell));
    if ((isEdit || agyStateWrite || isPatch || shellWrite) &&
        await readOnlyWorker(workers, event, agy, agyManager, workerThread)) {
      emitPreToolUse("deny", READ_ONLY_WRITE_REASON, RULE.readOnlyWorker);
      return;
    }
    let protectedPaths;
    const writesProtectedPath = (kind) => {
      const matches = (...values) => (protectedPaths ??= protectedPolicyPaths(workers))[kind](...values);
      return isPatch
        ? patchPaths(typeof args === "string" ? args : shellInput.command)?.some((file) => matches(file, callCwd))
        : isEdit ? [shellInput.file_path, shellInput.notebook_path, shellInput.TargetFile, shellInput.Path, shellInput.path]
          .some((file) => matches(file, callCwd, true))
          : shellTool && shellWritesProtectedPath(shellCommand, callCwd, matches, nativeWindowsShell, kind === "exceptions");
    };
    if (writesProtectedPath("exceptions")) {
      emitPreToolUse("deny", EXCEPTION_WRITE_REASON, RULE.exceptionState);
      return;
    }
    if (writesProtectedPath("jobs") && (workerContext || !mainLoop ||
        (agyThread ?? await t3Thread(process.env.T3CODE_THREAD_ID?.trim()))?.relationship === "subagent")) {
      emitPreToolUse("deny", "Workers cannot change the installed one-shot job policy, registry, or claims.", RULE.oneShotState);
      return;
    }
    const normalizedTool = typeof tool === "string" ? tool.replaceAll("-", "_") : tool;
    const canonicalTool = codex && typeof normalizedTool === "string"
      ? normalizedTool.replace(/^mcp__t3_code_direct__/, "mcp__t3_code__") : normalizedTool;
    const isSecretRequest = /^(?:mcp__t3_code(?:_direct)?__)?request_secret$/.test(canonicalTool);
    const isEnvironmentLink = /^(?:mcp__t3_code(?:_direct)?__)?t3_environment_(?:un)?link$/.test(canonicalTool);
    if ((isSecretRequest || isEnvironmentLink) &&
        (!mainLoop || workerContext || (!codex && (agyThread ?? await t3Thread(thread))?.relationship === "subagent"))) {
      if (isEnvironmentLink) {
        emitPreToolUse("deny", "Workers cannot link or unlink environments. Report the needed machine to your Manager.", RULE.workerEnvironmentLink);
      } else {
        emitPreToolUse("deny", "Only Managers can request secrets from the user. Report which secret is needed to your Manager.", RULE.workerSecret);
      }
      return;
    }
    const isDelegateTask = /^mcp__t3_code(?:_direct)?__delegate_task$/.test(normalizedTool);
    const previewTool = browserToolName(tool);
    const browserWorker = () => (agy ? !agyManager : !codexManager && (host !== "claude" || event.agent_id != null)) ||
      managerState.worker || !managerState.turn || managerState.invalidBrowser || !codexTurnMatches();
    if (previewTool === "preview_status") {
      auditBrowserCall(stateFile, event, isDict(args) ? args : {}, managerState.botProfile, "status", null, browserWorker());
      if (agy) emitPreToolUse("allow");
      return;
    }
    const isScheduleTask = /^mcp__t3_code(?:_direct)?__schedule_task$/.test(canonicalTool);
    const isThreadLaunch = canonicalTool === "mcp__t3_code__t3_thread_launch";
    const isThreadConfigure = canonicalTool === "mcp__t3_code__t3_thread_configure";
    const isCreateThreads = canonicalTool === "mcp__t3_code__create_threads";
    const isPrWatch = canonicalTool === "watch_pull_request" || canonicalTool === "mcp__t3_code__watch_pull_request";
    const isLocalWakeup = tool === "CronCreate" || (tool === "Skill" && isDict(args) && args.skill === "loop");
    const isLocalAutomation = isLocalWakeup ||
      (shellTool && !managerGoalCommand && isAutomationShellCommand(shellCommand));
    const localAutomationWorker = isLocalAutomation && !workerContext &&
      (agyThread ?? await t3Thread(process.env.T3CODE_THREAD_ID?.trim()))?.relationship === "subagent";
    const configureModelSelection = isThreadConfigure && isDict(args) && Object.hasOwn(args, "modelSelection");
    if (isScheduleTask) {
      const input = isDict(args) ? args : {};
      const safePauseKeys = new Set(["scheduledTaskId", "enabled", "environmentId"]);
      const pauseOnly = typeof input.scheduledTaskId === "string" && input.scheduledTaskId.trim() &&
        input.enabled === false && Object.keys(input).every((key) => safePauseKeys.has(key)) &&
        (input.environmentId === undefined || (typeof input.environmentId === "string" && input.environmentId.trim()));
      if (!pauseOnly) {
        const scheduleManager = agyManager || codexManager || (host === "claude" && event.agent_id == null);
        let allowed = false;
        if (scheduleManager && managerState.worker === false && managerState.turn &&
            !managerState.invalidBrowser && codexTurnMatches()) {
          let thread;
          if (codex) {
            if (topLevelT3Thread(codexThread)) thread = codexThread.threadId;
          } else {
            thread = process.env.T3CODE_THREAD_ID?.trim();
          }
          allowed = registeredScheduleAllowed(workers, event, input, { thread, codex });
        }
        if (!allowed) [decision, reason, rule] = ["deny", SCHEDULE_TASK, RULE.schedule];
      }
    } else if (isPrWatch && !hasPrWatchTarget(args)) {
      [decision, reason, rule] = ["deny", "Bind a PR watch to a repository and pull request, URL, or explicit threadId.", RULE.prWatchTarget];
    } else if ((isThreadLaunch || isCreateThreads || configureModelSelection || (agy && isThreadConfigure)) && workerContext) [decision, reason, rule] = ["deny", THREAD_LAUNCH, RULE.threadLaunch];
    else if ((isThreadLaunch || isCreateThreads || configureModelSelection) && codex && !codexManager) {
      [decision, reason, rule] = ["deny", "Codex hook events do not expose reliable standalone Manager/Worker role metadata; top-level thread creation and model changes are denied here.", RULE.threadLaunch];
    } else if (isThreadLaunch) {
      const input = isDict(args) ? args : {};
      const selection = isDict(input.modelSelection) ? input.modelSelection : {};
      const model = selection.model;
      const validIds = [input.environmentId, input.projectId].every((value) => typeof value === "string" && value.trim());
      const approved = hasL3Approval(input.message) || hasL3Approval(input.prompt);
      if (!validIds || !launchModelAllowed(workers, event, model, { approved })) [decision, reason, rule] = ["deny", THREAD_LAUNCH, RULE.threadLaunch];
    } else if (configureModelSelection) {
      const selection = isDict(args.modelSelection) ? args.modelSelection : {};
      const { threadId } = args;
      if (!isT3ThreadId(threadId) || !launchModelAllowed(workers, event, selection.model, { threadId, provider: selection.provider })) {
        [decision, reason, rule] = ["deny", THREAD_LAUNCH, RULE.threadLaunch];
      }
    } else if (isCreateThreads) {
      const threads = isDict(args) && Array.isArray(args.threads) ? args.threads : [];
      if (!threads.length || threads.some((thread) => {
        const target = isDict(thread) && isDict(thread.target) ? thread.target : {};
        return ![target.environmentId, target.projectId].every((value) => typeof value === "string" && value.trim()) ||
          !launchModelAllowed(workers, event, target.model, { approved: hasL3Approval(thread?.prompt) });
      })) [decision, reason, rule] = ["deny", THREAD_LAUNCH, RULE.threadLaunch];
    } else if ((workerContext && (isPrWatch || isLocalAutomation)) || localAutomationWorker) {
      [decision, reason, rule] = ["deny", "Workers cannot create automation or initiate new watches. Use the current Manager thread for follow-up work.", RULE.workerAutomation];
    }
    if (!decision && isPrWatch && matchesPrWatchStatusRule(args)) {
      emitPreToolUse("deny", PR_WATCH_STATUS_RULE.reason, PR_WATCH_STATUS_RULE.id);
      return;
    }
    const workLimit = agy ? 8 : 5;
    const wrappedSend = deferredSend(tool, args, agy);
    const nativeSend = wrappedSend || /^(?:mcp__t3_code(?:_direct)?__)?t3_thread_send$/.test(normalizedTool);
    const claudeCaller = nativeSend && host === "claude" ? await t3Thread(thread) : undefined;
    const claudeManagerSend = mainLoop && !workerContext && event.agent_id == null && event.agent_type == null &&
      topLevelT3Thread(claudeCaller);
    const enrolledSend = Boolean(nativeSend && (agyManager || codexManager || claudeManagerSend));
    const validWrappedSend = wrappedSend && validDeferredSend(wrappedSend.input, enrolledSend);
    const turnCapMode = managerTurnCapMode(workers, event);
    const approvalForCap = workApproved();
    if (!decision && mainLoop && !managerState.worker && (turnCapMode === "advisory" || !approvalForCap) && typeof tool === "string" &&
        (turnCapMode !== "advisory" || codexTurnMatches()) &&
        !isStartupSkillRead(tool, args, typeof event.cwd === "string" && event.cwd ? event.cwd : process.cwd(), host) &&
        !isScheduleTask && !validWrappedSend && !COUNT_EXEMPT.test(previewTool ?? (codex ? canonicalTool : tool)) &&
        !OBSERVATION_COUNT_EXEMPT.test(tool) && !isLocalWakeup && (!agyManagementTool || agyManagementWrite) &&
        !await isObserverThread(workers, event, thread, agy ? undefined : codex ? "codex" : "claudeAgent") &&
        !managerOstromBookkeepingCommand) {
      let escalationOverLimit = false;
      let incremented = false;
      const countedTurn = managerState.turn;
      try {
        let incrementRequested = false;
        managerState = updateManagerState(stateFile, (current) => {
          if ((turnCapMode === "advisory" && !countedTurn) || current.turn !== countedTurn ||
              (turnCapMode === "advisory" && codexManager && current.turn !== event.turn_id)) return current;
          escalationOverLimit = managerEscalationCommand && !current.worker && current.count >= workLimit;
          if (escalationOverLimit) return current;
          incrementRequested = true;
          return { ...current, count: current.count + 1 };
        });
        incremented = incrementRequested && managerState.turn === countedTurn;
      } catch (error) {
        if (turnCapMode === "advisory") {
          // Advisory accounting is optional; let independent policy gates run.
        } else if (!previewTool && !agy) throw error;
        else [decision, reason, rule] = ["deny", "Could not update the Manager turn state.", RULE.managerTurnUpdate];
      }
      if (!decision && (turnCapMode === "block" || (incremented && managerState.turn === countedTurn)) &&
          !escalationOverLimit && managerState.count > workLimit) {
        const capMessage = `Manager turn cap exceeded: ${managerState.count} counted calls; limit ${workLimit} for ${agy ? "Antigravity" : "Claude or enrolled Codex"}.`;
        if (turnCapMode === "advisory") {
          try {
            appendPolicyEvent({ time: new Date().toISOString(), host: agy || codex ? host : "claude",
              rule: RULE.managerWorkLimit, event: "manager_turn_cap_exceeded", count: managerState.count,
              limit: workLimit, mode: turnCapMode, approved: approvalForCap, tool: String(tool), scope: "turn",
              decision: "would-deny" });
          } catch { /* Best-effort measurement must not change the tool decision. */ }
        }
        if (turnCapMode === "block") {
          decision = "deny";
          rule = RULE.managerWorkLimit;
          reason = managerGateReason(`The ${agy ? "ninth" : "sixth"} counted work call (${tool})`, stateFile, true);
        } else if (!approvalForCap) {
          turnCapAdvisory = capMessage;
        }
      }
    }
    if (previewTool) {
      const input = isDict(args) ? args : {};
      if (!decision) {
        [reason, rule] = browserWorker()
          ? [(agy ? BROWSER_MANAGER.replace("Claude Manager", "enrolled Antigravity Manager")
            : codexManager ? BROWSER_MANAGER.replace("Claude Manager", "enrolled Codex Manager") : BROWSER_MANAGER), RULE.browserManager]
          : previewDecision(previewTool, input, managerState, stateFile, workers, event) ?? [];
        if (reason) decision = "deny";
      }
      const profile = previewTool === "preview_open" && !decision && isProfileId(input.profileId)
        ? input.profileId : managerState.botProfile;
      auditBrowserCall(stateFile, event, input, profile, previewTool.replace(/^preview_/, ""), decision, browserWorker());
    }
    const enforceManager = mainLoop && !managerState.worker && !workApproved();
    if (enforceManager && !decision && codexManager && isPatch &&
        !isMemoryPatch(isDict(args) ? args.command : undefined, typeof event.cwd === "string" ? event.cwd : process.cwd())) {
      [decision, reason, rule] = ["deny", managerGateReason("apply_patch to a file", stateFile), RULE.managerEdit];
    }
    if (enforceManager && !decision && (isEdit || agyStateWrite)) {
      // Only the legacy Antigravity editors document TargetFile as the destination.
      const filePath = agy ? (AGY_TARGET_FILE_EDITS.has(tool) ? args.TargetFile : undefined)
        : dict(args).file_path ?? dict(args).notebook_path;
      if (!isMemoryEdit(filePath, agy ? event.cwd || process.cwd() : process.cwd())) {
        decision = "deny";
        rule = RULE.managerEdit;
        reason = managerGateReason(agyStateWrite ? tool : `${tool} to ${filePath || "a file"}`, stateFile);
      }
    }
    if (enforceManager && !decision && isShell && shellWrite && !managerGoalCommand && !managerGithubRead &&
        !managerOstromBookkeepingCommand &&
        !managerCheckpointCommand && !managerEscalationCommand && !managerShareCommand &&
        (host !== "claude" || nativeWindowsShell || mutatingBash(shellCommand, true, githubDefaultShell))) {
      decision = "deny";
      rule = RULE.managerShellWrite;
      reason = managerGateReason(nativeWindowsShell ? "A shell command outside the Windows read allowlist" :
        "A Bash command that changes files or state", stateFile);
    }
    if (!decision && wrappedSend && !validWrappedSend) {
      emitPreToolUse("deny", "Pass valid t3_thread_send arguments as an object in the deferred call.", RULE.deferredSendInput);
      return;
    }
    if (!decision && (wrappedSend || (typeof tool === "string" && tool.endsWith("t3_thread_send")))) {
      const input = wrappedSend ? wrappedSend.input : args;
      let caller;
      let target;
      let queueInbox = false;
      let intakeRules;
      let chief;
      let toChief = false;
      let environment;
      let coordinator;
      let auditFailover = false;
      let managerInboxResult = false;
      let resultCheckpointRoute;
      const identity = t3Identity();
      const parsed = readFooter(input?.message, enrolledSend);
      if (nativeSend) {
        caller = agyThread ?? (codexThread?.threadId ? codexThread : undefined) ?? claudeCaller;
        if (codex && !codexTopLevel) {
          const mappedCaller = await t3Thread(event.session_id, { sessionDriver: "codex" });
          caller = mappedCaller?.threadId ? mappedCaller : undefined;
        }
        if (!agy && host !== "claude" && (!codex || !mainLoop || workerContext)) caller ??= await t3Thread(thread);
        const sendingWorker = !mainLoop || workerContext || caller?.relationship === "subagent";
        target = typeof input?.threadId === "string" ? input.threadId.trim() : "";
        const { policy = {}, routing } = readInboxConfig(workers);
        intakeRules = policy.rules;
        chief = policy.chief_pm;
        environment = explicitSendEnvironment(input) || identity?.[0];
        toChief = targetsInbox(chief, target, environment);
        const couldTargetChief = toChief || (!environment && chief?.thread === target);
        if (couldTargetChief && routing && ["chief", "failover"].some((key) =>
          Object.hasOwn(routing, key) && !Array.isArray(routing[key]))) {
          if (!environment) {
            emitPreToolUse("deny", "Could not verify the Chief PM destination environment. Send through the Coordinator.", RULE.chiefRouting);
            return;
          }
          let chiefRouting;
          let chiefFailoverReason;
          try {
            const evaluator = await import("../../workbench-setup/scripts/chief-routing.mjs");
            chiefRouting = evaluator.validateChiefRouting(routing);
            chiefFailoverReason = evaluator.chiefFailoverReason;
          } catch {
            emitPreToolUse("deny", "Could not load or validate installed Chief PM routing. Check workers.yml and rerun awb install.", RULE.chiefRouting);
            return;
          }
          const nativeCaller = agy ? agyThread : codex
            ? codexThread ?? await t3Thread(event.session_id, { sessionDriver: "codex" })
            : await t3Thread(event.session_id, { sessionDriver: "claudeAgent" });
          const nativeTopLevel = topLevelT3Thread(nativeCaller);
          if (event.agent_id != null || event.agent_type != null ||
              nativeCaller?.relationship === "subagent" || caller?.relationship === "subagent" || !nativeTopLevel) {
            emitPreToolUse("deny", "Direct Chief PM routing requires a verified top-level T3 caller. Send through the Coordinator.", RULE.chiefRouting);
            return;
          }
          if (!mainLoop || workerContext) {
            emitPreToolUse("deny", "Direct Chief PM routing requires an enrolled Manager main loop. Send through the Coordinator.", RULE.chiefRouting);
            return;
          }
          if (!enrolledSend || !identity || identity[1] !== nativeCaller.threadId ||
              nativeCaller.threadId !== caller?.threadId) {
            emitPreToolUse("deny", "Could not verify the enrolled T3 sender and Chief PM address. Send through the Coordinator.", RULE.chiefRouting);
            return;
          }
          const allowed = chiefRouting.senders.some((address) => targetsInbox(address, nativeCaller.threadId, identity[0]));
          auditFailover = !allowed && chiefRouting.audit && Boolean(chiefFailoverReason(input.message)) &&
            ["decision-request", "blocked", "alert"].includes(parsed?.fields.kind);
          if (!allowed && !auditFailover) {
            emitPreToolUse("deny", "Send this message through the Coordinator. Direct Chief PM delivery requires a configured sender or explicit audited failover.", RULE.chiefRouting);
            return;
          }
        }
        coordinator = policy.inbox_intake?.coordinator;
        const toInbox = Boolean(coordinator && targetsInbox(coordinator, target, environment));
        queueInbox = Boolean(coordinator && (toChief || toInbox));
        if (sendingWorker && target && input.mode !== "queue" &&
            (queueInbox || isManagerSendTarget(workers, event, input, target, caller))) {
          role = "worker";
          emitPreToolUse("deny", 'Worker sends to a Manager must use mode: "queue" so they never steer a Manager turn ' +
            'or cancel an open question. Retry with mode: "queue".', RULE.workerSendMode);
          return;
        }
        if (!sendingWorker && (toChief || toInbox) && parsed?.final) {
          if (parsed.fields.kind === "ack") {
            emitPreToolUse("deny", CHECKPOINT_INBOX_REASON, RULE.chiefInbox);
            return;
          }
          managerInboxResult = parsed.fields.kind === "result";
          resultCheckpointRoute = policy.manager_result_checkpoint;
        }
      }
      if (enrolledSend) {
        const footerDenial = enrolledFooterDenial(parsed);
        if (footerDenial) {
          emitPreToolUse("deny", footerDenial, RULE.wbMsgFooter);
          return;
        }
      }
      const sender = enrolledSend
        ? (identity && caller?.threadId ? [identity[0], caller.threadId] : null)
        : queueInbox && identity ? [identity[0], caller?.threadId ?? identity[1]] : identity;
      if (managerInboxResult && (!enrolledSend || !sender)) {
        emitPreToolUse("deny", "Send this inbox result from a native enrolled Manager session with a T3 sender identity.", RULE.wbMsgFooter);
        return;
      }
      const { eta, advisory } = resolveEta(input?.message, parsed, sender);
      const routineDenial = await routineIntakeDenial(intakeRules, queueInbox, parsed?.fields.kind);
      if (routineDenial) {
        emitPreToolUse("deny", routineDenial.reason, routineDenial.id);
        return;
      }
      if (shadow && nativeSend) {
        try {
          const rosterChief = shadow.snapshot?.lanes.find((lane) => lane.state === "active" && lane.role === "chief_pm");
          const rosterTargetsChief = rosterChief && rosterChief.thread === target && rosterChief.env === environment;
          if (toChief || rosterTargetsChief) {
            const legacyAdmission = !toChief || !mainLoop || workerContext || Boolean(chiefInboxAdmits(chief, parsed, eta, !queueInbox));
            const rosterAdmission = !rosterTargetsChief || !shadow.rosterManager ||
              Boolean(chiefInboxAdmits(rosterChief, parsed, eta, !coordinator, rosterChief.previous_threads));
            // The result checkpoint route can skip the live Chief footer correlation check.
            recordShadowIdentity(shadow.stateDirectory, "chief_footer", shadow.snapshot, rosterChief, legacyAdmission, rosterAdmission,
              legacyAdmission || managerInboxResult);
          }
        } catch {
          // Shadow comparison and recording are best-effort; continue through the live rules.
        }
      }
      if (mainLoop && !workerContext && toChief && !managerInboxResult && !chiefInboxAdmits(chief, parsed, eta, !queueInbox)) {
        const replyKinds = queueInbox ? "or kind=result with re in Chief PM's WB_MSG ID format." :
          "kind=result with re in Chief PM's WB_MSG ID format, or kind=status with the same re format and a valid UTC ETA (YYYY-MM-DDTHH:MMZ).";
        emitPreToolUse("deny", `Chief PM requires a final WB_MSG footer with ${CHIEF_DIRECT_KINDS}, ` +
          replyKinds + " Record routine status and heartbeats in Ostrom or your own thread.", RULE.chiefInbox);
        return;
      }
      if (queueInbox && !validSendMode(input.mode)) {
        emitPreToolUse("deny", "Pass a valid t3_thread_send mode.", RULE.chiefInbox);
        return;
      }
      let resultHint;
      if (managerInboxResult) {
        const fallbackReason = resultCheckpointRoute === "ostrom"
          ? await resultCheckpointFallbackReason()
          : "checkpoint routing is off.";
        if (!fallbackReason) {
          emitPreToolUse("deny", CHECKPOINT_INBOX_REASON, RULE.chiefInbox);
          return;
        }
        resultHint = `Using the inbox for this result because ${fallbackReason}`;
      }
      const sendAdvisory = [resultHint, advisory].filter(Boolean).join(" ");
      const defaultRequest = mainLoop && !workerContext && target &&
        isManagerSendTarget(workers, event, input, target, caller);
      const needsStamp = Boolean(parsed || defaultRequest);
      const sendInput = queueInbox ? { ...input, mode: "queue" } : input;
      let updated;
      try {
        if (needsStamp) {
          updated = stampFooter(sendInput, workers ? path.dirname(workers) : null, sender, { parsed, eta, defaultRequest, enrolled: enrolledSend });
        } else if (queueInbox && input.mode !== "queue") updated = sendInput;
      } catch (error) {
        if (!queueInbox && !enrolledSend) throw error;
      }
      if (updated && needsStamp && target && mainLoop && !workerContext && event.agent_id == null &&
          caller?.relationship !== "subagent" &&
          identity?.[1] && identity[1] === sender[1] &&
          (input.environmentId === undefined || explicitSendEnvironment(input))) {
        const footer = readFooter(updated.message);
        if (footer?.final) {
          updated.message = await shadowSignWbMsg(updated.message, {
            stateDirectory: policyStateDirectory(),
            harness: host,
            sender,
            recipient: [explicitSendEnvironment(input) || identity[0], target],
            footerEnd: footer.match.index + footer.match[0].length,
            observeCaller: () => host === "claude"
              ? t3Thread(event.session_id, { sessionDriver: "claudeAgent" })
              : caller,
          });
        }
      }
      if (updated && auditFailover) {
        try {
          const lane = denialLane(event.cwd, os.homedir());
          appendPolicyEvent({ time: new Date().toISOString(), host, rule: RULE.chiefFailover,
            decision: "exception-used", origin: "user", scope: "host", ...(lane && { lane }) });
        } catch {
          emitPreToolUse("deny", "Could not record the Chief PM failover audit event. Send through the Coordinator.", RULE.chiefFailover);
          return;
        }
      }
      if (updated && wrappedSend) {
        const overwrite = wrappedSend.wrap(updated);
        emitUpdate({ ...args, ...overwrite }, overwrite, sendAdvisory);
      } else if (updated) {
        const overwrite = { ...(queueInbox && { mode: "queue" }), ...(needsStamp && { message: updated.message }),
          ...(enrolledSend && { clientRequestId: updated.clientRequestId }) };
        emitUpdate(updated, overwrite, sendAdvisory);
      } else if (enrolledSend) {
        emitPreToolUse("deny", "Could not stamp the WB_MSG footer with its native T3 sender identity and ID.", RULE.wbMsgFooter);
      } else if (queueInbox && needsStamp) {
        emitPreToolUse("deny", "Could not stamp the intake message with its native T3 sender identity.", RULE.chiefInbox);
      } else if (agy || turnCapAdvisory) {
        emitPreToolUse("allow", turnCapAdvisory, rule, agy ? undefined : turnCapAdvisory);
      }
      return;
    }
    if (!decision && shellTool && !managerGoalCommand && !cleanCodexReview) {
      [decision, reason, rule] = codexExecDispatch(codexCall, workers, shellEvent, legacyCodex);
    }
    if (!decision && isDelegateTask) {
      const input = isDict(args) ? args : {};
      const result = checkDelegation(workers, event, input, { stampRole: agy || mainLoop, requireTier: agy, codex, agy });
      if (result.decision) ({ decision, reason, rule } = result);
      else {
        await observeWorkerDispatch(agy || codex ? host : "claude", event, normalizedTool, workers);
        if (Object.keys(result).length) {
          emitUpdate({ ...input, ...result }, result);
          return;
        }
      }
    } else if (!decision && tool === "spawn_agent") {
      const input = isDict(args) ? args : {};
      const { model, message, reasoning_effort, agent_type: agentType } = input;
      [decision, reason, rule] = workerDispatch(workers, event, { model, brief: message, forceOpus: true, role: agentType });
      if (!decision && codex) {
        const match = delegateTier(workers, event, { model }, false);
        const result = solEffort(match, reasoning_effort, "reasoning_effort", true);
        if (result.decision) ({ decision, reason, rule } = result);
        else if (result.effort) {
          emitUpdate({ ...input, reasoning_effort: result.effort });
          return;
        }
      }
    } else if (!decision && (tool === "Agent" || tool === "Task")) {
      const { subagent_type: subagentType, model, prompt, isolation } = isDict(args) ? args : {};
      const usesNamed = !INHERITING_AGENT_TYPES.has(subagentType) && subagentType !== "fork";
      if (model && usesNamed) {
        [decision, reason, rule] = ["deny", MODEL_OVERRIDE, RULE.modelOverride];
      } else [decision, reason, rule] = workerDispatch(workers, event, {
        model, named: usesNamed ? subagentType : undefined, brief: prompt, forceOpus: true, isolation,
      });
    } else if (!decision && shellTool && !managerGoalCommand) {
      [reason, rule] = classifyBash(shellCommand, shellEvent, mainLoop, nativeWindowsShell);
      if (reason) decision = "deny";
    }
    if (decision || agy || turnCapAdvisory) emitPreToolUse(decision ?? "allow", reason ?? turnCapAdvisory, rule,
      agy ? undefined : turnCapAdvisory);
  } catch {
    if (agyRoleResolved) emitPreToolUse("deny", "Could not evaluate the Antigravity tool policy.", RULE.policyError);
  } finally {
    await denialLog;
  }
}

main();
