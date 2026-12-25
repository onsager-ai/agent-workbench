// Enforce protected actions, report policy advisories, and stamp WB_MSG footers.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { denialModel } from "./denial-metadata.mjs";
import { approvalReference, createHookAudit, readMetadataPrefix } from "./hook-audit.mjs";
import { expandHome, protectedPolicyPaths } from "./protected-paths.mjs";
import { mentionsWorkbenchInvocation, thermalGateCommand, workbenchInvocation } from "./operator-invocation.mjs";
import { shadowSignWbMsg } from "./wb-msg-signing.mjs";
import { CONFIG_MISSING, delegateTier, resolvePath, selectWorkerProfile, t3HasActiveBackgroundWork, t3ScheduleSnapshot, t3Thread, topLevelT3Thread, t3WorkerTier } from "./worker-context.mjs";
import { decodeRosterSnapshot, readBoundedRosterState, readIdentityMode,
  ROSTER_SHADOW_MAX_ROW_BYTES, ROSTER_SHADOW_STOP_BYTES } from "./roster-identity.mjs";

const windows = process.platform === "win32";

const APPROVAL = "L3 Opus Worker needs the user's approval for this task (orchestrate-harnesses Worker ladder).";
const PROTECTED_BRANCH_REASON = "Prefer a task branch based on origin/main.";
const PROTECTED_PUSH_REASON = "Push changes to a task branch and use the repository's merge process.";
const PROTECTED_BRANCHES = new Set(["main", "master"]);
const POLLING = "This command waits on GitHub and may consume API quota. Use the PR watcher when available.";
const EXCEPTION_WRITE_REASON = "Agent tools cannot change the AWB exception configuration or claims.";
const ONE_SHOT_CALL = /^[ \t]*agent-workbench[ \t]+ops[ \t]+run-once[ \t]+([a-z][a-z0-9-]{0,63})[ \t]*(?![\s\S])/;
const ONE_SHOT_LAUNCHERS = new Set(["agent-workbench", "awb", "workbench.mjs", "workbench.py", "awb.mjs"]);
const ONE_SHOT_MENTION = /\b(?:agent-workbench|awb|workbench\.(?:mjs|py))\b[\s\S]*\brun-once\b/;
const RULE = {
  protectedBranch: "protected-branch", protectedPush: "protected-branch-push",
  protectedReset: "protected-branch-reset", forcePush: "force-push", protectedConfig: "protected-config-write",
  polling: "github-polling", githubApiShape: "github-api-shape", githubJqSecret: "github-jq-secret",
  delegationModel: "delegation-model", delegationTier: "delegation-tier",
  delegationIsolation: "delegation-isolation", reviewerIsolation: "reviewer-isolation", l3Approval: "l3-approval",
  workerConfig: "worker-config", workerConfigUnavailable: "worker-config-unavailable",
  workerEffort: "worker-effort", workerSandbox: "worker-sandbox",
  threadLaunch: "thread-launch", threadLaunchAuthority: "thread-launch-authority",
  schedule: "schedule", scheduleAuthority: "schedule-authority", browserManager: "browser-manager",
  scheduleScope: "schedule-scope", scheduleDuplicate: "schedule-duplicate", scheduleLoop: "schedule-loop", scheduleOverlap: "schedule-overlap",
  managerWorkLimit: "manager-work-limit", managerEdit: "manager-edit", managerShellWrite: "manager-shell-write",
  managerSharePath: "manager-share-path", shareSafety: "share-safety",
  modelOverride: "model-override", inheritedModel: "inherited-model",
  nativeSubagent: "native-subagent", managerTurnGrant: "manager-turn-grant", browserGrant: "browser-grant",
  browserEvaluate: "browser-evaluate", browserProfile: "browser-profile", browserProfileSwitch: "browser-profile-switch",
  browserState: "browser-state", browserTab: "browser-tab", browserUrl: "browser-url",
  nodeRuntime: "node-runtime", prWatchStatus: "pr-watch-status",
  readOnlyWorker: "read-only-worker", workerSecret: "worker-secret", prWatchTarget: "pr-watch-target", workerAutomation: "worker-automation",
  workerPersistentAutomation: "worker-persistent-automation", unknownAutomation: "unknown-automation",
  workerEnvironmentLink: "worker-environment-link",
  oneShotJob: "one-shot-job", oneShotState: "one-shot-state", hostJobAdmission: "host-job-admission", policyError: "policy-error",
  exceptionState: "exception-state",
  chiefInbox: "chief-inbox", chiefRouting: "chief-routing", chiefFailover: "chief-routing-failover", workerSendMode: "worker-send-mode",
  wbMsgFooter: "wb-msg-footer",
  antigravityAskQuestion: "antigravity-ask-question",
  ostromConnect: "ostrom-connect",
  operatorCommand: "operator-command", operatorCommandError: "operator-command-error",
  ostromCheckpoint: "ostrom-checkpoint",
  threadObservation: "thread-observation",
};
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 20)) {
  const audit = createHookAudit(hostArgument(process.argv.slice(2)), appendPolicyEvents);
  audit.context.outcome = "error";
  audit.advisory(RULE.nodeRuntime, "monitored");
  audit.finish();
  console.error("agent-workbench: Node 22.20 or newer is required (found " + process.versions.node + ").");
  process.exit(1);
}
const THREAD_LIMIT_MAXIMA = { list_limit: 25, read_limit: 20, run_limit: 3 };
const PR_WATCH_STATUS_RULE = {
  id: RULE.prWatchStatus,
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
const BROWSER_TOOL = /^mcp__t3_code(?:_direct)?__(preview_.+|t3_preview_.+)$/;
const NATIVE_EDITS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const OPENCODE_EDITS = new Set(["write", "edit", "patch"]);
const AGY_TARGET_FILE_EDITS = new Set(["write_to_file", "replace_file_content", "multi_replace_file_content"]);
const AGY_EDITS = new Set([
  ...AGY_TARGET_FILE_EDITS, "generate_image", "write_file", "edit_file", "create_file", "delete_file", "file_delete", "client_edit_file",
]);
const AGY_SUBAGENTS = new Set(["invoke_subagent", "define_subagent", "swarm", "run_workflow"]);
const OBSERVATION_COUNT_EXEMPT = /^mcp__t3[-_]code__(?:t3_thread_list|t3_thread_read|t3_thread_search|t3_environment_links)$/;
const OBSERVED_DISPATCH_TOOLS = new Set(["mcp__t3_code__delegate_task"]);
const COUNT_EXEMPT = /^(?:mcp__t3[-_]code__)?(?:t3_thread_send|t3_thread_configure|schedule_task|list_scheduled_tasks|delete_scheduled_task|CronDelete|(?:t3_)?preview_list|(?:t3_)?preview_close|watch_pull_request|t3_queue|send_to_user|t3_pending_request|t3_background_wait|orchestrator_capabilities|task_status|task_cancel|t3_thread_wait|SendMessage|TaskStop|Agent|Task|spawn_agent|delegate_task|AskUserQuestion|ToolSearch|pull_request_merge|pull_request_review|pull_request_respond|link_pull_requests?|unwatch_pull_request|pull_request_create)$/;
const MUTATING_GIT = new Set(["commit", "push", "fetch", "tag", "merge", "rebase", "reset", "checkout", "switch", "stash", "add"]);
const APPROVAL_LINE = "Get it first (through the Chief PM when one is registered), then add a line " +
  "`L3 approval: <link to the approval>` to the brief and retry.";

const INHERITING_AGENT_TYPES = new Set([undefined, null, "general-purpose", "Plan", "Explore", "claude"]);
const MODEL_OVERRIDE = "An explicit model overrides the named Worker's configured model.";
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
const WB_MSG_ID = /^[A-Za-z0-9_:-]{1,8}:[1-9]\d{0,15}$/;
const DEFERRED_T3_CALL = /^mcp__t3[-_]code(?:_direct)?__tool_call$/;
// Deferred names come from tool input. Only allowlisted routes may supply names or browser fields to audit logs.
// Browser enforcement still covers the preview namespace, including future tools.
const AUDITED_T3_ROUTES = new Set([
  "delegate_task", "t3_thread_list", "t3_thread_read", "t3_thread_send", "t3_thread_launch", "t3_thread_configure",
  "create_threads", "schedule_task", "run_scheduled_task_now", "delete_scheduled_task", "watch_pull_request", "request_secret", "t3_environment_link", "t3_environment_unlink",
  "preview_act", "preview_close", "preview_dialog", "preview_evaluate", "preview_list", "preview_navigate", "preview_open",
  "preview_recording_start", "preview_recording_stop", "preview_resize", "preview_set_appearance", "preview_snapshot",
  "preview_status", "preview_wait_for", "t3_preview_close", "t3_preview_list",
]);
const DEFERRED_SEND_FIELDS = new Set(["threadId", "message", "environmentId", "mode", "freshContext", "outputSchema", "clientRequestId"]);

const isDict = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function dict(value) {
  if (!isDict(value)) throw new TypeError("expected an object");
  return value;
}

const inputObject = (value) => isDict(value) ? value : {};

function threadObservationDenial(tool, input, workers, event) {
  if (!/^mcp__t3_code(?:_direct)?__t3_thread_(?:list|read)$/.test(tool)) return undefined;
  const isList = tool.endsWith("_list");
  const inputArgs = isDict(input) ? input : {};
  let limits = THREAD_LIMIT_MAXIMA;
  try {
    const bundle = workers.read();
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

let localT3Identity;
function t3Identity() {
  if (localT3Identity !== undefined) return localT3Identity;
  const thread = (process.env.T3CODE_THREAD_ID || "").trim();
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  let environment;
  try {
    const raw = readMetadataPrefix(path.join(home, "userdata/environment-id"), 1024);
    if (Buffer.byteLength(raw) < 1024) environment = raw.trim();
  } catch {
    // T3 can be absent in a standalone harness session.
  }
  return localT3Identity = environment ? [environment, thread] : null;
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

function deferredCall(tool, args, agy) {
  // A returned descriptor identifies the T3 wrapper even when no route name is usable.
  const name = (call) => typeof call?.name === "string" ? call.name.trim() : undefined;
  if (agy && tool === "call_mcp_tool" && args.ServerName === "t3-code") {
    const target = typeof args.ToolName === "string" ? args.ToolName.trim() : undefined;
    if (target === "tool_call") {
      return { name: name(args.Arguments), input: args.Arguments?.arguments, wrap: (input) => ({
        Arguments: { ...args.Arguments, arguments: input },
      }) };
    }
    return { name: target, input: args.Arguments, wrap: (input) => ({ Arguments: input }) };
  }
  if (DEFERRED_T3_CALL.test(tool)) {
    return { name: name(args), input: args.arguments, wrap: (input) => ({ arguments: input }) };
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

function readBaseConfig(workers) {
  if (!workers.file) return {};
  try { return workers.read().base ?? {}; } catch { return {}; }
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
  if (!workers.file) return false;
  try {
    const { config } = selectWorkerProfile(workers.read(), event);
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
const SHELL_OPERATORS = new Set(["&&", "||", "|&", "<<", "<<<", "<&", "<>", ">>", ">&", ">|", "&>", "&>>"]);

function readShellExpansion(open, read) {
  const close = open === "(" ? ")" : "}";
  let expansion = "";
  let depth = 1;
  let quote = "";
  while (depth) {
    const character = read();
    if (!character) throw new Error("Unclosed shell expansion");
    expansion += character;
    if (character === "\\" && quote !== "'") expansion += read();
    else if (quote) {
      if (character === quote) quote = "";
    } else if (["'", '"', "`"].includes(character)) quote = character;
    else if (character === open) depth++;
    else if (character === close) depth--;
  }
  return expansion.slice(0, -1);
}

function shlex(text, whitespaceSplit, redirects = false, withMetadata = redirects, nativeWindows = false, heredocs, operatorScan) {
  const punctuation = (redirects ? PUNCTUATION + "<>" : PUNCTUATION) + (operatorScan && nativeWindows ? "{}" : "");
  const wordChar = (char) => WORDCHARS.has(char) || (nativeWindows && (char === "\\" || char === ":"));
  const chars = Array.from(text);
  const pushback = [];
  let position = 0;
  const tokens = [];
  const pendingHeredocs = [];
  let heredocOperator;
  const read = () => (pushback.length ? pushback.pop() : position < chars.length ? chars[position++] : "");
  const skipLine = () => {
    let character;
    while ((character = read()) !== "" && character !== "\n");
    if (character === "\n") pushback.push(character);
  };
  const shellExpansion = () => {
    const open = read();
    if (open !== "(" && open !== "{") {
      if (open) pushback.push(open);
      return "$";
    }
    return "$" + open + readShellExpansion(open, read) + (open === "(" ? ")" : "}");
  };
  for (;;) {
    let state = " ";
    let escapedState = " ";
    let quoted = false;
    let token = "";
    let eof = false;
    let operator = false;
    let attachedFd = false;
    let leadingTilde = false;
    let escaped = false;
    let substitutionRedirect = false;
    let dynamic = false;
    for (;;) {
      const next = read();
      if (operatorScan && next && [" ", "a", '"'].includes(state)) {
        if (next === "$") {
          dynamic = true;
          const expansion = shellExpansion();
          if (expansion.startsWith("$(") && !expansion.startsWith("$((")) operatorScan.scripts.push(expansion.slice(2, -1));
          else if (expansion.length > 1) operatorScan.scripts.push(...heredocExpansions(expansion.slice(2, -1)));
          token += expansion;
          if (state === " ") state = "a";
          continue;
        }
        if (next === "\x60" && !operatorScan.cmdStyle) {
          if (nativeWindows) {
            const literal = read();
            if (!literal) throw new Error("No escaped character");
            if (literal === "\n") continue;
            token += literal;
          } else {
            let script = "";
            let character;
            while ((character = read()) && character !== "\x60") {
              if (character === "\\") {
                const escapedCharacter = read();
                script += escapedCharacter && "\\$\x60".includes(escapedCharacter) ? escapedCharacter : character + escapedCharacter;
              } else script += character;
            }
            if (!character) throw new Error("Unclosed shell substitution");
            operatorScan.scripts.push(script);
            token += "\x60" + script + "\x60";
          }
          dynamic = true;
          if (state === " ") state = "a";
          continue;
        }
        if (operatorScan.cmdStyle && next === "^" && state !== '"' && chars[position]) {
          token += read();
          dynamic = true;
          state = "a";
          continue;
        }
        if ((state !== '"' && "*?[".includes(next)) || (nativeWindows && "%!".includes(next))) dynamic = true;
      }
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
          attachedFd = /[<>]/.test(next) && /[0-9]/.test(chars[position - pushback.length - 2] ?? "");
          if (heredocs && next === "\n") break;
        } else if ((next === "'" && !operatorScan?.cmdStyle) || next === '"') {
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
        if (operatorScan && next === "\n") {
          state = token || escapedState === '"' ? escapedState : " ";
          continue;
        }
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
          if (heredocs && token === "<<" && next === "-") {
            token += next;
            break;
          }
          if (punctuation.includes(next) && (!heredocs || SHELL_OPERATORS.has(token + next))) token += next;
          else {
            pushback.push(next);
            break;
          }
        } else if ((next === "'" && !operatorScan?.cmdStyle) || next === '"') {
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
    if (eof && !token && !quoted) {
      if (operatorScan && pendingHeredocs.length) operatorScan.incomplete = true;
      return tokens;
    }
    const word = { token, operator, quoted, leadingTilde, escaped, substitutionRedirect, attachedFd };
    if (operatorScan) {
      word.dynamic = dynamic;
      operatorScan.words.push(word);
    }
    tokens.push(withMetadata ? word : token);
    if (heredocs && !nativeWindows) {
      if (heredocOperator && !operator) pendingHeredocs.push({ redirect: heredocOperator, delimiter: token, quoted: quoted || escaped });
      heredocOperator = operator && (token === "<<" || token === "<<-") ? word : undefined;
      if (operator && token === "\n" && pendingHeredocs.length) {
        const headerEnd = position - pushback.length - 1;
        position = headerEnd + 1;
        pushback.length = 0;
        for (const { redirect, delimiter, quoted } of pendingHeredocs.splice(0)) {
          const stripTabs = redirect.token === "<<-";
          const start = position;
          while (position < chars.length) {
            const lineEnd = chars.indexOf("\n", position);
            const end = lineEnd === -1 ? chars.length : lineEnd;
            const line = chars.slice(position, end).join("");
            const bodyEnd = position;
            position = lineEnd === -1 ? end : end + 1;
            if ((stripTabs ? line.replace(/^\t+/, "") : line) !== delimiter) continue;
            const rawBody = chars.slice(start, bodyEnd).join("").replace(/\n$/, "");
            const body = stripTabs ? rawBody.replace(/^\t+/gm, "") : rawBody;
            redirect.heredoc = { headerEnd, start, end: position, body, delimiter, quoted, literal: quoted || !/[$`]/.test(body) };
            heredocs.push(redirect.heredoc);
            break;
          }
          if (operatorScan && !redirect.heredoc) operatorScan.incomplete = true;
        }
      }
    }
    if (eof) {
      if (operatorScan && pendingHeredocs.length) operatorScan.incomplete = true;
      return tokens;
    }
  }
}

function shellSource(command, nativeWindows, operatorScan) {
  if (!operatorScan && (nativeWindows || !command.includes("<<"))) return { source: command, heredocs: [] };
  const heredocs = [];
  let tokens;
  try {
    tokens = shlex(command, true, true, true, nativeWindows, heredocs, operatorScan);
  } catch (error) {
    if (operatorScan) throw error;
    // Keep completed documents available when a later statement has a parse error.
  }
  if (!heredocs.length) return { source: command, heredocs, tokens };
  const chars = Array.from(command);
  const source = [];
  let start = 0;
  for (const doc of heredocs) {
    source.push(chars.slice(start, doc.start).join(""));
    start = doc.end;
  }
  source.push(chars.slice(start).join(""));
  return { source: source.join(""), heredocs, chars, tokens };
}

const punctuationOnly = (token) => [...token].every((char) => PUNCTUATION.includes(char));
const SHELL_WORD_SEPARATOR = /[\s;|&()$`"']/.source;
const shellWords = (pattern) => new RegExp(`(?:^|${SHELL_WORD_SEPARATOR})${pattern}(?=$|${SHELL_WORD_SEPARATOR})`);
const SLEEP_WORD = shellWords("sleep(?:\\.exe)?");
const GH_WORD = shellWords("gh(?:\\.exe)?");
const executableName = (word) => path.win32.basename(word ?? "").toLowerCase().replace(/\.exe$/, "");
const ENV_UNSET = new Set(["-u", "--unset"]);
const changesEnvironment = (word) => ["-i", "--ignore-environment", "-"].includes(word) ||
  ENV_UNSET.has(word) || word?.startsWith("--unset=");

function commandWords(words) {
  let start = 0;
  while (start < words.length) {
    const word = words[start];
    if (word === "env") {
      start++;
      while (changesEnvironment(words[start])) start += ENV_UNSET.has(words[start]) ? 2 : 1;
      if (words[start] === "--") start++;
    } else if (ASSIGNMENT.test(word) || word === "command" || word === "exec") {
      start++;
      if (word === "command" && words[start] === "-p") start++;
      if (words[start] === "--") start++;
    }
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
      if (contains("sleep", SLEEP_WORD) && contains("gh", GH_WORD)) return POLLING;
    }
  }
  return null;
}

const SHELL_CONTROL_START = new Map([["if", "fi"], ["while", "done"], ["until", "done"], ["for", "done"], ["select", "done"]]);
const SHELL_CONTROL_WORDS = new Set(["then", "elif", "else", "fi", "do", "done", "}", "!"]);
const SHELL_PIPE = new Set(["|", "|&"]);
const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const CAT_PROGRAMS = new Set(["cat", "/bin/cat", "/usr/bin/cat"]);
const CODEX_PROGRAMS = new Set(["codex", "/usr/bin/codex", "/usr/local/bin/codex"]);

function shellStatements(shell, nativeWindows = false, operatorScan) {
  if (typeof shell === "string") shell = shellSource(shell, nativeWindows);
  const tokens = shell.tokens ?? shlex(shell.source, true, false, true, nativeWindows).flatMap((word) => word.operator
    ? word.token.match(/&&|\|[|&]|./gs).map((token) => ({ token, operator: true })) : [word]);
  const commands = [];
  const control = [];
  let current = [];
  let documents = [];
  let hereStrings = [];
  let depth = 0;
  let before;
  const finish = (after) => {
    if (current.length || documents.length) commands.push({ words: current.map(({ token }) => token),
      documents, before, after, controlled: control.some(({ conditional }) => conditional),
      ...(operatorScan && { tokens: current, hereStrings, nested: depth > 0 }) });
    current = [];
    documents = [];
    hereStrings = [];
  };
  for (let index = 0; index < tokens.length; index++) {
    const word = tokens[index];
    const { token, operator, quoted, escaped } = word;
    if (operator && /[<>]/.test(token)) {
      const fd = current.at(-1);
      if (word.attachedFd && fd && !fd.quoted && !fd.escaped && /^\d+$/.test(fd.token)) current.pop();
      if (word.heredoc) documents.push(word.heredoc);
      if (operatorScan && token === "<<<" && !tokens[index + 1]?.operator && tokens[index + 1]) {
        hereStrings.push(tokens[index + 1].token);
      }
      if (operatorScan && (!tokens[index + 1] || tokens[index + 1].operator)) operatorScan.incomplete = true;
      if (tokens[index + 1] && !tokens[index + 1].operator) index++;
      continue;
    }
    // Reserved words only have shell meaning in command position and when unquoted.
    if (!operator && !current.length && !quoted && !escaped && !nativeWindows) {
      if (SHELL_CONTROL_START.has(token)) {
        control.push({ end: SHELL_CONTROL_START.get(token), conditional: true });
        if (!["for", "select"].includes(token)) continue;
      } else if (token === "{") {
        control.push({ end: "}", conditional: ["&&", "||"].includes(before) });
        continue;
      } else if (control.at(-1)?.end === token) {
        control.pop();
        continue;
      } else if (SHELL_CONTROL_WORDS.has(token)) continue;
    }
    if (operator) {
      const continuation = !current.length && !documents.length && ["&&", "||", "|", "|&"].includes(before);
      finish(token);
      if (operatorScan && (token === "(" || (nativeWindows && token === "{"))) depth++;
      if (operatorScan && (token === ")" || (nativeWindows && token === "}"))) depth--;
      if (token === "(" || token === ")") commands.push({ words: [], after: token });
      if (token !== "\n" || !continuation) before = token;
    } else current.push(word);
  }
  finish();
  for (const [index, command] of commands.entries()) {
    if (!command.documents?.length) continue;
    const [program, group, operation, ...options] = commandWords(command.words);
    if (CAT_PROGRAMS.has(program)) {
      let end = index;
      while (SHELL_PIPE.has(commands[end].after) && commands[end + 1]?.words.length) end++;
      command.dataInput = !commands.slice(index + 1, end + 1).some(({ words }) =>
        SHELL_INTERPRETERS.has(executableName(commandWords(words)[0])));
    } else {
      const endOfOptions = options.indexOf("--");
      const flags = endOfOptions === -1 ? options : options.slice(0, endOfOptions);
      command.dataInput = CODEX_PROGRAMS.has(program) ||
        (executableName(program) === "gh" && group === "pr" && operation === "create" &&
          flags.some((flag, index) => flag === "--body-file=-" ||
            (flag === "--body-file" && flags[index + 1] === "-")));
    }
  }
  return commands;
}

// Global Git path options are relative to the directory selected by -C.
function gitCommand(words) {
  if (executableName(words[0]) !== "git") return [];
  let index = 1;
  let directory = null;
  let gitDir;
  const contextOptions = [];
  while (index < words.length) {
    const flag = words[index];
    if (flag === "-C" && index + 1 < words.length) {
      const next = expandHome(words[index + 1]);
      if (next) directory = directory && !path.isAbsolute(next) ? `${directory}${path.sep}${next}` : next;
      index += 2;
    } else if (flag === "--git-dir") {
      gitDir = words[index + 1];
      index += 2;
    } else if (flag.startsWith("--git-dir=")) {
      gitDir = flag.slice("--git-dir=".length);
      index++;
    } else if (["-c", "--work-tree", "--config-env", "--namespace"].includes(flag)) {
      contextOptions.push(flag, words[index + 1]);
      index += 2;
    } else if (/^--(?:work-tree|config-env|namespace)=/.test(flag) || flag === "--bare") {
      contextOptions.push(flag);
      index++;
    } else if (flag.startsWith("--") || flag === "-p" || flag === "-P") index++;
    else break;
  }
  return [words.slice(index), directory, gitDir, contextOptions];
}

function resolveGitContext(cwd, gitCwd) {
  if (!gitCwd) return cwd;
  if (path.isAbsolute(gitCwd)) return gitCwd;
  // Preserve Git's symlink lookup order for a relative -C with parent components.
  return cwd === null ? null : `${cwd}${path.sep}${gitCwd}`;
}

function cdMaySearchPath(directory, cdpath) {
  return Boolean(cdpath && directory && !path.isAbsolute(directory) && !/^\.{1,2}(?:\/|$)/.test(directory));
}

function directoryAfterCd(cwd, directory, cdpath, physical) {
  const expanded = expandHome(directory);
  if (!expanded || /^[-~]/.test(expanded) || SHELL_EXPANSION.test(expanded) || cdMaySearchPath(directory, cdpath)) return null;
  const target = resolveGitContext(cwd, expanded);
  if (!target) return null;
  try {
    const resolved = physical ? fs.realpathSync.native(target) : path.resolve(target);
    return fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function* shellLocations(shell, nativeWindows, cwd, cdpath = !nativeWindows && Boolean(process.env.CDPATH),
  resolveDirectory = directoryAfterCd) {
  const subshells = [];
  let conditionalCd = false;
  let previousCdSucceeded = false;
  for (const command of shellStatements(shell, nativeWindows)) {
    const { words, before, after, controlled } = command;
    if (conditionalCd && before !== "&&") {
      cwd = null;
      conditionalCd = false;
    }
    if (!words.length && !command.documents?.length) {
      if (after === "(") subshells.push({ cwd, cdpath, conditionalCd });
      else if (subshells.length) ({ cwd, cdpath, conditionalCd } = subshells.pop());
      previousCdSucceeded = false;
      continue;
    }
    const statement = commandWords(words);
    const assignments = words.slice(0, words.length - statement.length);
    const [program, ...args] = statement;
    const settings = program === "export" ? args : assignments;
    const cdOverride = !nativeWindows ? settings.find((word) => word.startsWith("CDPATH=")) : undefined;
    const effectiveCdpath = cdOverride === undefined ? cdpath : cdOverride !== "CDPATH=";
    yield { command, statement, assignments, cwd, cdpath: effectiveCdpath, settings };
    if (program === "export" || !program) cdpath = effectiveCdpath;
    const name = nativeWindows ? executableName(program) : program;
    if (["cd", "chdir", "set-location"].includes(name)) {
      const option = args[0];
      const operands = ["--", "-L", "-P", "-LiteralPath", "-Path"].includes(option) ? args.slice(1) : args;
      // A fallback, conditional body, or pipeline need not leave the shell in its cd target.
      const target = controlled || ["||", "|", "|&"].includes(before) ||
        ["||", "|", "|&", "&"].includes(after) || operands.length !== 1
        ? null : resolveDirectory(cwd, operands[0], effectiveCdpath, option === "-P");
      conditionalCd ||= before === "&&" && !previousCdSucceeded && cwd !== target;
      previousCdSucceeded = target !== null;
      cwd = target;
    } else {
      previousCdSucceeded = false;
      if (["pushd", "popd", "push-location", "pop-location", "eval"].includes(name)) cwd = null;
    }
  }
}

function readGitHead(gitDir) {
  const head = `${gitDir}${path.sep}HEAD`;
  if (!fs.statSync(head, { throwIfNoEntry: false })?.isFile()) return null;
  const contents = fs.readFileSync(head, "utf8").trim();
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(contents)) return "";
  return /^ref: (refs\/heads\/.+)$/.exec(contents)?.[1] ?? null;
}

function branchFromHead(directory, gitDir) {
  try {
    // The JS realpath implementation normalizes `..` before following symlinks.
    const resolved = fs.realpathSync.native(directory);
    if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) return null;
    if (gitDir !== undefined) return readGitHead(path.isAbsolute(gitDir) ? gitDir : `${resolved}${path.sep}${gitDir}`);
    for (let candidate = resolved;; candidate = path.dirname(candidate)) {
      const dotGit = path.join(candidate, ".git");
      const entry = fs.statSync(dotGit, { throwIfNoEntry: false });
      if (entry?.isDirectory()) return readGitHead(dotGit);
      if (entry?.isFile()) {
        const target = /^gitdir: (.+)$/.exec(fs.readFileSync(dotGit, "utf8").trim())?.[1];
        return target ? readGitHead(path.isAbsolute(target) ? target : `${candidate}${path.sep}${target}`) : null;
      }
      if (entry || candidate === path.dirname(candidate)) return null;
    }
  } catch {
    return null;
  }
}

const GIT_CONTEXT_ENV = /^(?:HOME|USERPROFILE|XDG_CONFIG_HOME|GIT_(?:DIR|WORK_TREE|COMMON_DIR|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG_(?:SYSTEM|GLOBAL|NOSYSTEM|COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)))$/;
const SHELL_EXPANSION = /[$`*?[{}]/;

function windowsGitExecutable(directory) {
  // Windows may look in the hook's current directory before PATH for a bare executable.
  // Resolve only native Git from absolute entries in the hook's inherited PATH.
  const canonical = (value) => {
    try { return fs.realpathSync.native(value).toLowerCase(); }
    catch { return path.resolve(value).toLowerCase(); }
  };
  const excluded = [process.cwd(), directory].map(canonical);
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    const parent = entry.replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(parent) || path.parse(parent).root.length === 1 || excluded.includes(canonical(parent))) continue;
    const candidate = path.join(parent, "git.exe");
    try {
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    } catch {
      // Continue through PATH if this entry is inaccessible.
    }
  }
}

function localGit(directory, gitDir, options, assignments) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
  // Git push ignores GIT_CONFIG, which overrides the file read by git config.
  delete env.GIT_CONFIG;
  for (const word of assignments) {
    const separator = word.indexOf("=");
    if (separator === -1) continue;
    const key = word.slice(0, separator);
    if (!GIT_CONTEXT_ENV.test(key)) {
      if (options.some((option) => option.endsWith("=" + key))) return null;
      continue;
    }
    const value = expandHome(word.slice(separator + 1));
    if (SHELL_EXPANSION.test(value)) return null;
    env[key] = value;
  }
  if ([directory, gitDir, ...options].some((item) => item !== undefined && SHELL_EXPANSION.test(item))) return null;
  if (gitDir !== undefined) options = [...options, `--git-dir=${gitDir}`];
  const executable = windows ? windowsGitExecutable(directory) : "git";
  // Only built-in metadata reads use this context. Git never opens a push transport here.
  const read = (...args) => executable
    ? spawnSync(executable, ["-C", directory, ...options, ...args], { env, encoding: "utf8", timeout: 2000, shell: false })
    : { error: { code: "ENOENT" } };
  return { read, gitDir: gitDir ?? env.GIT_DIR };
}

function currentBranch(directory, git) {
  if (!git) return null;
  const result = git.read("symbolic-ref", "--quiet", "HEAD");
  if (result.error?.code === "ENOENT") return branchFromHead(directory, git.gitDir);
  if (result.error) return null;
  if (result.status === 1) return ""; // A detached HEAD has no branch to protect.
  return result.status === 0 && result.stdout.startsWith("refs/heads/") ? result.stdout.trim() : null;
}

const GIT_PUSH_OPTIONS_WITH_VALUE = new Set(["--repo", "--receive-pack", "--exec", "--push-option", "-o"]);
const GIT_PUSH_SWITCHES = new Set(["--atomic", "--no-atomic", "--delete", "--no-delete", "--dry-run", "--no-dry-run",
  "--follow-tags", "--no-follow-tags", "--ipv4", "--ipv6", "--no-verify", "--verify", "--porcelain", "--no-porcelain",
  "--progress", "--no-progress", "--quiet", "--verbose", "--set-upstream", "--no-set-upstream",
  "--signed", "--no-signed", "--tags", "--no-tags", "--thin", "--no-thin",
  "--no-all", "--no-branches", "--no-prune", "--no-force", "--no-force-with-lease", "--no-force-if-includes", "--no-mirror"]);
const protectedRef = (ref) => PROTECTED_BRANCHES.has(ref?.replace(/^refs\/heads\//, ""));
const forcePush = ["Remote history rewrites require the repository's authorization path.", RULE.forcePush];
const unresolvedPush = [PROTECTED_PUSH_REASON, RULE.protectedPush];
const symbolicRef = (ref) => ref === "HEAD" || ref === "@";

function pushDestinationViolation(target) {
  if (!target || PROTECTED_BRANCHES.has(target.replace(/^(?:refs\/)?heads\//, "")) ||
      /[\s$\x60*?[\]{}^~\\]/.test(target) || symbolicRef(target)) return unresolvedPush;
}

function pushRefViolation(ref) {
  if (ref.startsWith("+")) return forcePush;
  const [source, destination, extra] = ref.split(":");
  return extra === undefined ? pushDestinationViolation(destination ?? source) : unresolvedPush;
}

function localPushRef(git, name) {
  // Match get_local_heads and count_refspec_match in Git's remote.c.
  const candidates = [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`,
    `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`].filter((ref) => /^refs\/[^/]+\/.+/.test(ref));
  const result = git.read("for-each-ref", "--format=%(refname)%00%(symref)", "--", ...candidates);
  if (result.error || result.status !== 0) return null;
  const matches = result.stdout.split(/\r?\n/).map((line) => line.split("\0"))
    .filter(([ref]) => candidates.includes(ref));
  const strong = matches.filter(([ref]) => ref === name || ref === `refs/${name}` || /^refs\/(heads|tags)\//.test(ref));
  const selected = strong.length ? strong : matches;
  if (selected.length > 1) return null;
  if (selected.length === 1) {
    const [ref, symref] = selected[0];
    return { ref, symref };
  }
}

function applyPushRefspec(pattern, source, destination = source) {
  const star = pattern.indexOf("*");
  if (star === -1) return pattern === source ? destination : undefined;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  const end = source.length - suffix.length;
  if (end >= prefix.length && source.startsWith(prefix) && source.endsWith(suffix)) {
    return destination.replace("*", () => source.slice(prefix.length, end));
  }
}

function configuredPushMapping(refspecs, source) {
  const positive = [];
  const negative = [];
  for (const refspec of refspecs) {
    const force = refspec.startsWith("+");
    const excluded = refspec.startsWith("^");
    const spec = force || excluded ? refspec.slice(1) : refspec;
    const colon = spec.lastIndexOf(":");
    const name = colon === -1 ? spec : spec.slice(0, colon);
    const pattern = name === "@" ? "HEAD" : name;
    if (excluded) negative.push(pattern);
    else positive.push({ pattern, destination: colon === -1 ? undefined : spec.slice(colon + 1), force });
  }

  // refspec_find_match checks negatives against the reverse of positive mappings first.
  if (negative.length && positive.some(({ pattern, destination }) => {
    const matching = !pattern && destination === "";
    const reversed = matching ? source : applyPushRefspec(destination && pattern.includes("*") ? destination : pattern,
      source, pattern);
    return reversed !== undefined && negative.some((excluded) => applyPushRefspec(excluded, reversed) !== undefined);
  })) return;

  for (const { pattern, destination, force } of positive) {
    if (destination === undefined) continue;
    const target = applyPushRefspec(pattern, source, destination);
    if (target !== undefined) return { target, force };
  }
}

function unmappedPushViolation(name, matched, current) {
  if (matched === undefined && symbolicRef(name)) return pushDestinationViolation(current);
  if (!matched || (matched.symref && !matched.symref.startsWith("refs/heads/"))) return unresolvedPush;
  return pushDestinationViolation(matched.symref || matched.ref);
}

function gitPushConfig(git) {
  const result = git.read("config", "--null", "--includes", "--get-regexp",
    "^(branch\\..*\\.(remote|pushremote|merge)|remotes?\\..*|push\\.(default|autosetupremote)|includeif\\.onbranch:.*\\.path)$");
  if (result.error || ![0, 1].includes(result.status)) return null;
  const config = new Map();
  for (const entry of result.stdout.split("\0").filter(Boolean)) {
    const separator = entry.indexOf("\n");
    const key = separator === -1 ? entry : entry.slice(0, separator);
    const value = separator === -1 ? "" : entry.slice(separator + 1);
    if (!config.has(key)) config.set(key, []);
    config.get(key).push(value);
  }
  return config;
}

function unresolvedLegacyRemote(git, remote) {
  // Older repositories may define push refspecs in $GIT_DIR/remotes or branches.
  if (!remote || remote === "." || remote === ".." || /[\\/]/.test(remote)) return false;
  const result = git.read("rev-parse", "--path-format=absolute", "--git-path", "remotes/" + remote, "--git-path", "branches/" + remote);
  if (result.error || result.status !== 0) return true;
  const files = result.stdout.trimEnd().split(/\r?\n/);
  try {
    return files.length !== 2 || files.some((file) => fs.statSync(file, { throwIfNoEntry: false }));
  } catch {
    return true;
  }
}

function protectedPush(args, git, branch, metadata, readConfig) {
  const operands = [];
  let repoOption;
  let options = true;
  let tags = false;
  let deleting = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (options && arg === "--") options = false;
    else if (!options || arg === "-" || !arg.startsWith("-")) operands.push(arg);
    else if (arg.startsWith("--")) {
      const name = arg.split("=", 1)[0];
      if (["--force", "--force-with-lease", "--force-if-includes", "--mirror"].includes(name)) return forcePush;
      if (["--all", "--branches", "--prune"].includes(name)) return unresolvedPush;
      if (name === "--recurse-submodules") {
        const mode = name === arg ? args[++index] : arg.slice(name.length + 1);
        if (mode !== "check" && mode !== "no") return unresolvedPush;
      } else if (GIT_PUSH_OPTIONS_WITH_VALUE.has(name)) {
        const value = name === arg ? args[++index] : arg.slice(name.length + 1);
        if (name === "--repo") repoOption = value;
      } else if (!GIT_PUSH_SWITCHES.has(name)) return unresolvedPush;
      else if (["--tags", "--no-tags"].includes(name)) tags = name === "--tags";
      else if (["--delete", "--no-delete"].includes(name)) deleting = name === "--delete";
    } else {
      const switches = arg.slice(1).split("o", 1)[0];
      if (switches.includes("f")) return forcePush;
      if (!/^[nquvd46]*$/.test(switches)) return unresolvedPush;
      if (switches.includes("d")) deleting = true;
      if (arg === "-" + switches + "o") index++;
    }
  }

  // Git treats a positional repository as overriding --repo.
  const [repository = repoOption, ...refs] = operands;
  if (repoOption !== undefined && operands.length && !refs.length) return unresolvedPush;
  if (repository && SHELL_EXPANSION.test(repository)) return unresolvedPush;
  const sourceOnly = [];
  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index];
    if (SHELL_EXPANSION.test(ref)) return unresolvedPush;
    if (ref === "tag") {
      if (pushRefViolation("refs/tags/" + (refs[++index] ?? "*"))) return unresolvedPush;
    } else if (deleting || ref.includes(":") || ref.startsWith("+")) {
      const violation = pushRefViolation(deleting ? ":" + ref : ref);
      if (violation) return violation;
    } else sourceOnly.push(ref);
  }
  if (!git) return unresolvedPush;
  const config = readConfig();
  if (!config) return unresolvedPush;
  const values = (key) => config.get(key) ?? [];
  const value = (key) => values(key).at(-1);
  const current = branch();
  const explicitDestinations = !sourceOnly.length && (refs.length || tags);
  // An explicit remote and destination bypass branch tracking. A changed HEAD
  // can also change which conditional config is active, including mirror mode.
  if ((metadata & GIT_UPSTREAM) && !(repository && explicitDestinations)) return unresolvedPush;
  if (current === null && !((metadata & GIT_REFS) && repository && explicitDestinations &&
      ![...config.keys()].some((key) => key.startsWith("includeif.onbranch:")))) return unresolvedPush;
  const branchKey = (ref) => "branch." + ref.replace(/^refs\/heads\//, "");
  const remotes = new Set([...config.keys()].flatMap((key) => /^remote\.(.+)\.[^.]+$/.exec(key)?.[1] ?? []));
  const remote = repository ?? value(branchKey(current) + ".pushremote") ?? value("remote.pushdefault") ??
    value(branchKey(current) + ".remote") ?? (remotes.size === 1 ? remotes.values().next().value : "origin");
  const remoteKey = "remote." + remote;
  if (!values(remoteKey + ".url").length && !values(remoteKey + ".pushurl").length &&
      unresolvedLegacyRemote(git, remote)) return unresolvedPush;
  const mirror = value(remoteKey + ".mirror");
  if (mirror !== undefined && !/^(?:false|no|off|0)$/i.test(mirror)) return forcePush;
  if (explicitDestinations) return;

  const mappings = values(remoteKey + ".push");
  const mode = value("push.default") ?? "simple";
  const upstream = mode === "upstream" || mode === "tracking";
  if (!sourceOnly.length) {
    if (mappings.length) {
      for (const mapping of mappings) {
        const name = mapping === "@" ? "HEAD" : mapping;
        const violation = /[:*]/.test(name) || /^[+^]/.test(name) ? pushRefViolation(name)
          : unmappedPushViolation(name, localPushRef(git, name), current);
        if (violation) return violation;
      }
      return;
    }
    if (!current || !["simple", "current", "upstream", "tracking"].includes(mode)) return unresolvedPush;
    if (!upstream) return pushDestinationViolation(current);
    const mergeRefs = values(branchKey(current) + ".merge");
    if (mergeRefs.length === 1) return pushDestinationViolation(mergeRefs[0]);
    if (mergeRefs.length === 0 && /^(?:true|yes|on|1)$/i.test(value("push.autosetupremote") ?? "")) {
      return pushDestinationViolation(current);
    }
    return unresolvedPush;
  }

  for (const ref of sourceOnly) {
    // set_refspecs only applies remote.push and upstream mapping to a unique local ref.
    const matched = localPushRef(git, ref);
    if (matched === null) return unresolvedPush;
    if (matched) {
      const mapped = configuredPushMapping(mappings, matched.ref);
      if (mapped) {
        const violation = mapped.force ? forcePush : pushDestinationViolation(mapped.target);
        if (violation) return violation;
        continue;
      }
      const source = matched.ref === "refs/heads/HEAD" ? current : matched.ref;
      if (upstream && source.startsWith("refs/heads/") && value(branchKey(source) + ".remote")) {
        const mergeRefs = values(branchKey(source) + ".merge");
        if (mergeRefs.length === 1) {
          const violation = pushDestinationViolation(mergeRefs[0]);
          if (violation) return violation;
          continue;
        }
      }
    }
    const violation = unmappedPushViolation(ref, ref === "@" ? localPushRef(git, "HEAD") : matched, current);
    if (violation) return violation;
  }
}

const GIT_CONFIG = 1;
const GIT_REFS = 2;
const GIT_UPSTREAM = 4;
const GIT_TRACKING_REFS = 8;
const GIT_TRUE = /^(?:true|yes|on|1)$/i;

function fetchUpdatesTrackingRefs(git, args) {
  const [remote] = args;
  if (!git || args.length !== 1 || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(remote)) return false;
  const config = gitPushConfig(git);
  if (!config || config.has("remotes." + remote.toLowerCase()) ||
      !config.get(`remote.${remote}.url`)?.some(Boolean)) return false;
  const mapping = config.get(`remote.${remote}.fetch`);
  const tracking = `refs/heads/*:refs/remotes/${remote}/*`;
  return mapping?.length === 1 && (mapping[0] === tracking || mapping[0] === "+" + tracking);
}

function gitMetadataChange(operation, args, resetsBranch) {
  if (operation === "config") {
    const reading = args.some((arg) => /^--(?:get(?:-all|-regexp|-urlmatch)?|list)$/.test(arg) || arg === "-l") ||
      ["get", "list"].includes(args[0]);
    return reading ? 0 : GIT_CONFIG;
  }
  if (operation === "remote" && ["add", "remove", "rm", "rename", "set-url", "set-branches"].includes(args[0])) return GIT_CONFIG;
  if (["init", "clone"].includes(operation)) return GIT_CONFIG;
  if (operation === "branch") {
    if (args.some((arg) => /^(?:-u|--set-upstream-to(?:=|$)|--unset-upstream$)/.test(arg))) return GIT_UPSTREAM;
    if (args.some((arg) => /^(?:-[mMcCdD]|--move|--copy|--delete)$/.test(arg))) return GIT_REFS | GIT_UPSTREAM;
  }
  if (operation === "fetch" && args.includes("--set-upstream")) return GIT_REFS | GIT_UPSTREAM;
  if (resetsBranch || ["switch", "rebase", "am", "update-ref", "fetch", "pull"].includes(operation) ||
      (operation === "checkout" && (args.indexOf("--") === -1 || args.at(-1) === "--")) ||
      (operation === "worktree" && ["add", "move", "remove", "repair"].includes(args[0])) ||
      (operation === "symbolic-ref" && (args.includes("-d") || args.includes("--delete") || args.includes("HEAD") &&
        args.some((arg) => arg.startsWith("refs/"))))) return GIT_REFS;
  return 0;
}

function gitRepository(git) {
  const result = git?.read("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (result?.status !== 0 || !result.stdout.trim()) return null;
  try {
    return fs.realpathSync.native(result.stdout.trimEnd());
  } catch {
    return null;
  }
}

function protectedBranchGit(shell, cwd, nativeWindows, observe, cdpath, changed = new Map(), gitEnvChanged = false) {
  let violation;
  try {
    for (const { command, statement, assignments, cwd: here, cdpath: effectiveCdpath, settings } of shellLocations(shell, nativeWindows, cwd, cdpath)) {
      const [program, ...operands] = statement;
      if (!program || program === "export" || program === "unset") {
        const variables = program === "unset" ? operands : settings;
        gitEnvChanged ||= variables.some((word) => GIT_CONTEXT_ENV.test(word.split("=", 1)[0]));
      }
      try {
        for (const body of shellBodies(command)) {
          const nested = protectedBranchGit(body, here, false, observe, effectiveCdpath, changed, gitEnvChanged);
          violation ??= nested;
        }
      } catch {
        observe(RULE.policyError, "monitored", "Could not evaluate part of the AWB policy.");
      }
      const [argv, gitCwd, explicitGitDir, options] = gitCommand(statement);
      if (!argv?.length) continue;
      const [operation, ...args] = argv;
      const separator = args.indexOf("--");
      const resetsBranch = operation === "reset" && (separator === -1 || separator === args.length - 1);
      const writingLocal = ["commit", "merge", "rebase", "cherry-pick", "revert", "am"].includes(operation);
      let change = gitMetadataChange(operation, args, resetsBranch);
      const changesSharedConfig = operation === "config" &&
        args.some((arg) => /^(?:--(?:global|system|file)(?:=|$)|-f)/.test(arg));
      const directory = resolveGitContext(here, gitCwd);
      const gitDir = explicitGitDir === undefined ? undefined : expandHome(explicitGitDir);
      const envChanges = assignments.includes("env") && assignments.some(changesEnvironment);
      const needsMetadata = change || writingLocal || operation === "push";
      const git = !needsMetadata || directory === null || gitEnvChanged || envChanges
        ? null : localGit(directory, gitDir, options, assignments);
      let repository;
      if (needsMetadata && changed.size) repository = gitRepository(git);
      const metadata = !changed.size ? 0 : repository === null
        ? [...changed.values()].reduce((combined, entry) => combined | entry, 0)
        : (changed.get(repository) ?? 0) | (changed.get(null) ?? 0);
      const configChanged = metadata & GIT_CONFIG;
      const refsChanged = metadata & (GIT_REFS | GIT_TRACKING_REFS);
      const branch = (ignoreTrackingRefs = false) => configChanged ||
        (ignoreTrackingRefs ? metadata & GIT_REFS : refsChanged) ? null : currentBranch(directory, git);
      if (operation === "fetch" && !configChanged && !(metadata & GIT_REFS) && fetchUpdatesTrackingRefs(git, args)) {
        change = GIT_TRACKING_REFS;
      }
      if (operation === "push") {
        let config;
        const readConfig = () => config ??= gitPushConfig(git);
        const push = protectedPush(args, configChanged ? null : git, branch,
          metadata | (refsChanged ? GIT_REFS : 0), readConfig);
        violation ??= push;
        if (!push && (args.slice(0, separator === -1 ? undefined : separator).some((arg) =>
          arg === "--set-upstream" || /^-[nquvd46]*u/.test(arg)) ||
          GIT_TRUE.test(config?.get("push.autosetupremote")?.at(-1) ?? ""))) change |= GIT_UPSTREAM;
      }
      if (change) {
        const affected = changesSharedConfig ? null : repository === undefined ? gitRepository(git) : repository;
        changed.set(affected, (changed.get(affected) ?? 0) | change);
      }
      if (operation === "push") {
        continue;
      }
      // A conventional fetch can add refs and tags. A mixed reset to HEAD only needs
      // the checked-out branch, which that refspec leaves in place.
      const mixedResetToHead = resetsBranch && args.length === 2 && args[0] === "--mixed" && args[1] === "HEAD";
      const resetBranch = resetsBranch && !args.includes("--hard") ? branch(mixedResetToHead) : undefined;
      if ((resetsBranch && (args.includes("--hard") || resetBranch === null || protectedRef(resetBranch))) ||
          (["checkout", "switch"].includes(operation) && args.some((arg, index) =>
            ["-B", "-C", "--force-create"].includes(arg) && protectedRef(args[index + 1]))) ||
          (operation === "worktree" && args[0] === "add" && args.some((arg, index) =>
            arg === "-B" && protectedRef(args[index + 1])))) {
        violation ??= ["This Git operation could discard work or rewrite protected history.", RULE.protectedReset];
        continue;
      }
      const switching = ["checkout", "switch"].includes(operation) && !args.some((arg) => ["-b", "-c", "--create", "--"].includes(arg));
      const worktree = operation === "worktree" && args[0] === "add" && !args.includes("-b");
      if (writingLocal && (directory === null || gitEnvChanged || envChanges || configChanged || refsChanged)) {
        observe(RULE.policyError, "monitored", "Could not determine Git's repository or branch after an earlier shell command.");
      }
      if ((switching && protectedRef(args.at(-1))) || (worktree && protectedRef(args.at(-1))) ||
          (writingLocal && protectedRef(branch()))) {
        observe(RULE.protectedBranch, "default", PROTECTED_BRANCH_REASON);
      }
    }
  } catch (error) {
    if (!violation) throw error;
    observe(RULE.policyError, "monitored", "Could not evaluate part of the AWB policy.");
  }
  return violation;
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
    if (typeof agentType !== "string" || !workers.file) return null;
    const bundle = workers.read();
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

function workerProfile(workers, event) {
  const bundle = workers.read();
  if (bundle === undefined) return undefined;
  const { config } = selectWorkerProfile(bundle, event);
  const validTier = (tier) => isDict(tier) && typeof tier.model === "string" && tier.model.trim() &&
    (tier.access === undefined || ["read-only", "write"].includes(tier.access)) &&
    (tier.isolation === undefined || (Array.isArray(tier.isolation) && tier.isolation.length &&
      tier.isolation.every((mode) => mode === "shared" || (mode === "worktree" && tier.access !== "read-only"))));
  if (!isDict(config?.tiers) || !Object.values(config.tiers).every(validTier) ||
      !Array.isArray(config.ladder) || !config.ladder.length || !isDict(config.policy) ||
      !config.ladder.every((entry) => isDict(entry) && typeof entry.level === "string" && entry.level.trim() &&
        (entry.approval === undefined || entry.approval === "required") &&
        Array.isArray(entry.tiers) && entry.tiers.length &&
        entry.tiers.every((name) => typeof name === "string" && Object.hasOwn(config.tiers, name)))) {
    throw new TypeError("Invalid dispatch policy");
  }
  return config;
}

function l3Approval(config, model, names, brief, useApproval, { launch = false, threadId, provider } = {}) {
  const id = typeof model === "string" ? normalizeModel(model) : "";
  const { manager_models: models, manager_threads: threads, manager_model_pairs: pairs } = config?.policy ?? {};
  const listed = launch && models?.some((value) => normalizeModel(value) === id);
  if (threadId && (pairs?.some((pair) => pair.thread === threadId && pair.model === model) ||
      (Array.isArray(threads) && threads.includes(threadId) && models?.some((value) =>
        value === model || (provider === "codex" && value.replace(/^codex\//, "") === model.replace(/^codex\//, "")))))) return [];
  for (const { level, approval, tiers } of config?.ladder ?? []) {
    if (level !== "L3" && approval !== "required") continue;
    const selected = tiers.find((name) => {
      const tier = config.tiers[name];
      return names.includes(name) || [name, tier?.model, tier?.claude_route]
        .some((value) => typeof value === "string" && normalizeModel(value) === id);
    });
    if (selected) {
      return gate(`Worker ${selected} at level ${level} needs the user's approval for this task (configured Worker ladder).`, brief, useApproval);
    }
  }
  if (listed) return gate("This thread model requires the user's approval.", brief, useApproval);
  if (/^(?:claude-)?opus(?:-|$)/i.test(id)) return gate(APPROVAL, brief, useApproval);
  return [];
}

const usesInheritedModel = (model) =>
  typeof model !== "string" || !model.trim() || /^(?:default|inherit|auto)(?:\[1m\])?$/i.test(model);
const expandsRuntime = (mode) => ["full-access", "auto-accept-edits", "auto"].includes(mode);

function threadModelDecision(config, model, brief, { threadId, provider, runtimeMode }, observe, useApproval) {
  if (!config && expandsRuntime(runtimeMode)) return ["deny", CONFIG_MISSING, RULE.workerConfig];
  if (!config) observe(RULE.workerConfigUnavailable, "monitored", CONFIG_MISSING);
  if (typeof model !== "string" || !model.trim()) {
    return ["deny", "Could not verify the effective T3 model. Select the model explicitly.", RULE.workerConfig];
  }
  return l3Approval(config, model, [], brief, useApproval, { launch: true, threadId, provider });
}

function workerDispatch(workers, event, {
  model, named, providerTier, brief, role, isolation, codexExec, protectedCall, tierMismatchObserved,
}, observe, useApproval) {
  const config = workerProfile(workers, event);
  const definition = config?.tiers[named];
  const expected = definition && !definition.provider && (definition.harness === "codex" ? definition.claude_route : definition.model);
  const installed = named && installedClaudeModel(resolvePath(event.cwd || process.cwd()), named, expected);
  if (usesInheritedModel(model)) {
    model = installed || event.model;
    if (!installed) observe(RULE.inheritedModel, "monitored");
  }
  const id = typeof model === "string" ? normalizeModel(model) : undefined;
  const selected = named ?? providerTier ?? Object.keys(config?.tiers ?? {}).find((name) => {
    const tier = config.tiers[name];
    return !tier.provider && [name, tier.model, tier.claude_route]
      .some((value) => typeof value === "string" && normalizeModel(value) === id);
  });
  const reserved = l3Approval(config, model, [selected, role], brief, useApproval);
  if (reserved[0]) return reserved;
  if (!config || (definition?.access === "read-only" && !installed)) {
    if (protectedCall) return ["deny", CONFIG_MISSING, RULE.workerConfig];
    if (definition?.access === "read-only") {
      return ["deny", "Could not verify the installed native reviewer definition.", RULE.workerConfig];
    }
    observe(RULE.workerConfigUnavailable, "monitored", CONFIG_MISSING);
  }
  const tier = config?.tiers[role] ?? config?.tiers[selected];
  const readOnly = tier?.access === "read-only";
  if (readOnly && ((isolation && isolation !== "shared") || (codexExec && codexExec.sandbox !== "read-only"))) {
    return ["deny", `Read-only Worker ${selected} does not allow ${isolation ?? codexExec?.sandbox ?? "unspecified"} isolation; use shared or the read-only sandbox.`, RULE.reviewerIsolation];
  }
  if (isolation && tier?.isolation && !tier.isolation.includes(isolation)) observe(RULE.delegationIsolation, "default");
  if (!tierMismatchObserved && config && (!selected || (named && !installed))) observe(RULE.delegationTier, "default");
  if (codexExec && preferredCodexEffort(tier, codexExec.effort, false).override) {
    observe(RULE.workerEffort, "default");
  }
  return [];
}

const CODEX_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function preferredCodexEffort(tier, requested, canRewrite) {
  if (tier?.harness !== "codex" || !CODEX_EFFORTS.includes(tier.effort)) return {};
  if (requested == null && canRewrite) return { effort: tier.effort };
  return { override: requested != null && requested !== tier.effort };
}

function checkDelegation(workers, event, input, { stampRole, codex, agy, assignedReadOnly, observe, useApproval }) {
  const original = isDict(input.target) ? input.target : {};
  let target = original;
  const provider = target.providerInstanceId ?? target.driverKind;
  if (typeof target.model !== "string" || !target.model.trim()) {
    const config = workerProfile(workers, event);
    const preferred = config?.ladder.filter(({ approval, level }) => approval !== "required" && level !== "L3")
      .flatMap(({ tiers }) => tiers).map((name) => config.tiers[name]).find((tier) => tier && !tier.opt_in &&
        (assignedReadOnly ? tier.access === "read-only" : tier.access !== "read-only") &&
        (tier.provider ? tier.provider === provider : tier.harness === (provider ?? (codex ? "codex" : agy ? "antigravity" : "claude"))));
    if (preferred) target = { ...target, model: preferred.model };
    else observe(RULE.delegationModel, "default", T3_MODEL);
  }
  const { name, tier, denial } = delegateTier(workers.read, event, target, agy);
  const tierMismatch = Boolean(denial && denial !== CONFIG_MISSING);
  if (tierMismatch) observe(RULE.delegationTier, "default");
  const readOnly = tier?.access === "read-only";
  const isolation = tier?.isolation ?? (readOnly ? ["shared"] : ["shared", "worktree"]);
  const requestedIsolation = input.isolation ?? "shared";
  if (tier && !readOnly && !isolation.includes(requestedIsolation)) observe(RULE.delegationIsolation, "default");
  const protectedCall = assignedReadOnly || readOnly || expandsRuntime(input.runtimeMode);
  const [decision, reason, rule] = workerDispatch(workers, event, {
    model: target.model, providerTier: tier?.provider ? name : undefined, brief: input.task, protectedCall,
    tierMismatchObserved: tierMismatch,
  }, observe, useApproval);
  if (decision) return { decision, reason, rule };
  if ((readOnly && (requestedIsolation !== "shared" || !isolation.includes(requestedIsolation) ||
        expandsRuntime(input.runtimeMode))) || assignedReadOnly) {
    return { decision: "deny", reason: "This delegation cannot verify the assigned read-only scope.",
      rule: assignedReadOnly ? RULE.readOnlyWorker : RULE.reviewerIsolation };
  }
  const update = {};
  if (provider === "codex" || target.driverKind === "codex" ||
      (codex && provider === undefined && target.model === tier?.model)) {
    const options = target.options ?? {};
    const optionList = Array.isArray(options);
    const requested = optionList ? options.find((option) => option?.id === "reasoningEffort")?.value
      : options.reasoningEffort;
    const effort = preferredCodexEffort(tier, requested, true);
    if (effort.override) observe(RULE.workerEffort, "default");
    if (effort.effort) {
      target = { ...target, options: optionList
        ? [...options, { id: "reasoningEffort", value: effort.effort }]
        : { ...options, reasoningEffort: effort.effort } };
    }
  }
  if (target !== original) update.target = target;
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

const SCHEDULE_PAUSE_KEYS = new Set(["scheduledTaskId", "enabled", "environmentId"]);

function registeredClaudeManager(workers, event, caller) {
  if (!topLevelT3Thread(caller)) return false;
  try {
    const { policy } = selectWorkerProfile(workers.read(), event).config;
    return (Array.isArray(policy.manager_threads) && policy.manager_threads.includes(caller.threadId)) ||
      (typeof caller.model === "string" && caller.model.trim() && Array.isArray(policy.manager_model_pairs) &&
        policy.manager_model_pairs.some((pair) => pair?.thread === caller.threadId && pair.model === caller.model));
  } catch {
    return false;
  }
}

const TIME_BASED_CADENCES = new Set(["once", "fixed_time", "interval"]);
const SCHEDULE_SCOPE_REASON = "Use a task bound to your current T3 environment, project, and thread.";
const SCHEDULE_LOOP_REASON = "A scheduled turn can pause or clean up tasks. Use a separate Manager turn to schedule or run work.";

// Use the same cadence equivalence as T3's Schedule.ts when comparing timed tasks.
function scheduleCadence(schedule) {
  switch (schedule?.type) {
    case "interval":
      if (Number.isSafeInteger(schedule.everyMs)) return ["interval", Math.max(60_000, schedule.everyMs)];
      break;
    case "once": {
      const at = Date.parse(schedule.runAt);
      if (Number.isFinite(at)) return ["once", at];
      break;
    }
    case "fixed_time": {
      if (typeof schedule.timeOfDay !== "string" || (schedule.weekdays != null && !Array.isArray(schedule.weekdays))) break;
      const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(schedule.timeOfDay.trim());
      if (!match) break;
      const weekdays = [...new Set(schedule.weekdays ?? [])].sort((a, b) => a - b);
      return ["fixed_time", Number(match[1]), Number(match[2]), weekdays.length === 7 ? [] : weekdays];
    }
  }
}

async function checkT3Schedule(input, caller, ambientThread, runNow, observe) {
  const scopeDenial = ["deny", SCHEDULE_SCOPE_REASON, RULE.scheduleScope];
  const { threadId, projectId } = caller;
  if (!isT3ThreadId(projectId) || (ambientThread && ambientThread !== threadId) ||
      (input.environmentId != null && input.environmentId !== t3Identity()?.[0]) ||
      (input.projectId != null && input.projectId !== projectId) || input.bindToCurrentThread === false) return scopeDenial;
  const rawId = runNow ? input.taskId : input.scheduledTaskId;
  const taskId = typeof rawId === "string" ? rawId.trim() : undefined;
  if ((runNow || rawId !== undefined) && !taskId) return scopeDenial;
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : undefined;
  let requested = input.schedule;
  // T3 also accepts JSON text for clients that serialize nested MCP arguments.
  if (typeof requested === "string") {
    try { requested = JSON.parse(requested); } catch { return scopeDenial; }
  }
  const cadence = scheduleCadence(requested);
  const stableKey = taskId === undefined && prompt && cadence
    ? `awb-${crypto.createHash("sha256").update(JSON.stringify([
      threadId, projectId, prompt, cadence, input.freshSession === true, input.enabled !== false,
    ])).digest("hex")}` : undefined;
  const state = await t3ScheduleSnapshot(threadId, { projectId, taskId, prompt, createKey: stableKey });
  const own = (task) => task?.projectId === projectId && task.threadId === threadId;
  if (!state || (taskId !== undefined && !own(state.task)) || state.replays.some((task) => !own(task))) return scopeDenial;
  const previous = state.task && JSON.parse(state.task.cadence);
  const effective = requested ?? previous;
  const operation = runNow ? "run-now" : taskId === undefined ? "create" : input.enabled === true ? "enable" : "update";
  observe(RULE.scheduleAuthority, "monitored", undefined, { schedule_operation: operation,
    schedule_cadence: TIME_BASED_CADENCES.has(effective?.type) || effective?.type === "webhook" ? effective.type : null });
  if (previous?.type === "webhook" || effective?.type === "webhook") {
    return ["deny", "Manager scheduling supports time-based tasks. Use operator controls for webhook tasks.", RULE.scheduleScope];
  }
  if (state.scheduledRun) return ["deny", SCHEDULE_LOOP_REASON, RULE.scheduleLoop];
  if (runNow && (state.overlappingRun || state.task.pendingOutcome || state.task.lastRunStatus === "running")) {
    return ["deny", "This task already has an unfinished run. Wait for it to finish before running it again.", RULE.scheduleOverlap];
  }
  const enabled = input.enabled ?? (state.task ? state.task.enabled === 1 : true);
  const fresh = input.freshSession ?? (state.task?.freshSession === 1);
  const previousCadence = scheduleCadence(previous);
  const effectiveCadence = cadence ?? previousCadence;
  const changesEnabledTask = state.task?.enabled !== 1 || state.task.promptChanged ||
    (state.task.freshSession === 1) !== fresh || !isDeepStrictEqual(previousCadence, effectiveCadence);
  // When equivalent paused tasks are enabled concurrently, only the lowest ID can win.
  const competes = (task) => task.enabled === 1 || (state.task?.enabled === 0 && task.id < taskId);
  if (state.replays.length || (!runNow && enabled && changesEnabledTask && effectiveCadence && state.matching.some((task) =>
    competes(task) && (task.freshSession === 1) === fresh && isDeepStrictEqual(scheduleCadence(JSON.parse(task.cadence)), effectiveCadence)))) {
    return ["deny", "This schedule already has a task. Use the current thread's inventory and update the existing task by ID.", RULE.scheduleDuplicate];
  }
  return [undefined, undefined, undefined, stableKey];
}

function differsFromSchedulePreference(workers, event, input, thread) {
  if (!workers.file || !thread) return false;
  try {
    const { config } = selectWorkerProfile(workers.read(), event);
    const entries = config.policy.schedules?.filter((entry) => entry.thread === thread);
    const update = typeof input.scheduledTaskId === "string";
    const preference = entries?.find((entry) => update ? entry.task_id === input.scheduledTaskId : entry.name === input.title);
    return Boolean(preference && ((Object.hasOwn(input, "schedule") && !isDeepStrictEqual(preference.schedule, input.schedule)) ||
      (Object.hasOwn(input, "freshSession") && input.freshSession !== (preference.fresh_session ?? false))));
  } catch {
    return false;
  }
}

function literalShellBody(words) {
  const [program, ...args] = commandWords(words);
  const name = executableName(program);
  if (name === "eval") return args.join(" ");
  if (!SHELL_INTERPRETERS.has(name)) return undefined;
  const flag = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
  return flag === -1 ? undefined : args[flag + (args[flag + 1] === "--" ? 2 : 1)];
}

// Unquoted documents expand substitutions in the outer shell. Quotes inside
// the body are ordinary characters at that stage.
function* heredocExpansions(body) {
  let index = 0;
  const read = () => body[index++] ?? "";
  for (let character = read(); character; character = read()) {
    if (character === "\\" && "\\$`\n".includes(body[index])) index++;
    else if (character === "$" && body[index] === "(" && body[index + 1] !== "(") {
      index++;
      let script;
      try { script = readShellExpansion("(", read); }
      catch { return; }
      yield script;
    } else if (character === "`") {
      let script = "";
      for (let next = read(); next && next !== "`"; next = read()) {
        if (next === "\\" && "\\$`".includes(body[index])) next = read();
        script += next;
      }
      yield script;
    }
  }
}

function* shellBodies(command) {
  for (const doc of command.documents ?? []) {
    if (!doc.quoted) yield* heredocExpansions(doc.body);
  }
  const inline = literalShellBody(command.words);
  if (inline) yield inline;
  if (!command.dataInput) {
    for (const doc of command.documents ?? []) yield doc.body;
  }
}

const CODEX_EXEC_EXPLICIT_MODEL = "Set an explicit Worker model with standalone codex exec -m <model> before the brief.";
const CODEX_VALUE_FLAGS = new Set(["-c", "--config", "-s", "--sandbox", "-p", "--profile", "-o",
  "--output-last-message", "--add-dir", "--enable", "--disable", "-a", "--ask-for-approval"]);
const CODEX_SWITCHES = new Set(["--strict-config", "--skip-git-repo-check", "--ephemeral", "--json"]);
const CODEX_INFO_FLAGS = new Set(["-h", "--help", "-V", "--version"]);
const CODEX_BYPASS_FLAGS = new Set(["--dangerously-bypass-approvals-and-sandbox", "--yolo", "--full-auto"]);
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

function codexFlags(args) {
  let model;
  let configModel;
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
    const arg = args[index].replace(/^(-[mCsc])([^=].*)$/, "$1=$2");
    if (arg === "--" || !arg.startsWith("-") || arg === "-") break;
    if (arg === "-m" || arg === "--model") model = args[++index] ?? "";
    else if (arg.startsWith("--model=") || arg.startsWith("-m=")) model = arg.slice(arg.indexOf("=") + 1);
    else if (arg === "-C" || arg === "--cd") cwd = args[++index] ?? "";
    else if (arg.startsWith("--cd=") || arg.startsWith("-C=")) cwd = arg.startsWith("--cd=") ? arg.slice(5) : arg.slice(3);
    else if (CODEX_INFO_FLAGS.has(arg)) info = true;
    else if (CODEX_BYPASS_FLAGS.has(arg)) unsafeSandbox = true;
    else if (!CODEX_SWITCHES.has(arg)) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      if (!CODEX_VALUE_FLAGS.has(flag)) {
        uncertain = true;
        continue;
      }
      const value = equals === -1 ? args[++index] : arg.slice(equals + 1);
      if (!value) uncertain = true;
      if (flag === "-s" || flag === "--sandbox") {
        unsafeSandbox ||= !CODEX_SANDBOXES.has(value);
        sandboxConflict ||= sandbox !== undefined && sandbox !== value;
        sandbox = value;
      } else if (flag === "-c" || flag === "--config") {
        const raw = value ?? "";
        const keyPart = raw.split("=", 1)[0].trim();
        const setting = raw.slice(raw.indexOf("=") + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
        if (keyPart === "model_reasoning_effort") {
          effort = setting;
          clean &&= CODEX_EFFORTS.includes(effort);
        } else {
          if (keyPart === "sandbox_mode") unsafeSandbox ||= !CODEX_SANDBOXES.has(setting);
          if (keyPart === "model") configModel = setting;
          clean &&= CODEX_DISABLE_MCP_SERVER.test(raw);
        }
      } else if (flag === "--disable" && CODEX_MCP_FEATURES.includes(value)) {
        disabled.push(value);
      } else clean = false; // Profiles, feature overrides, and output paths can change execution.
    }
  }
  return { model, configModel, cwd, sandbox, sandboxConflict, effort, unsafeSandbox,
    clean, disabled, uncertain, info, rest: args.slice(index) };
}

function readCodexExec(tokens) {
  const words = tokens.map(({ token }) => token);
  const cdPrefix = words[0] === "cd" && tokens[2]?.operator;
  const offset = cdPrefix ? 3 : 0;
  const [program, ...args] = commandWords(withoutTimeout(commandWords(words.slice(offset))));
  const isExec = (word) => word === "exec" || word === "e";
  if (!isCodexProgram(program)) {
    if (executableName(program) === "timeout" && args.some(isCodexProgram)) {
      return { uncertain: true, dispatch: args.some(isExec) };
    }
    return undefined;
  }
  const root = codexFlags(args);
  const operators = tokens.slice(offset).some(({ operator }) => operator);
  const info = (flags, subcommands) => flags.info || flags.rest[0] === "help" ||
    (subcommands.has(flags.rest[0]) && codexFlags(flags.rest.slice(1)).info);
  if (!isExec(root.rest[0])) {
    const dispatch = (root.uncertain || root.unsafeSandbox) && args.some(isExec);
    return { dispatch, info: info(root, CODEX_INFO_SUBCOMMANDS), shellCwd: cdPrefix ? words[1] : undefined,
      uncertain: operators || dispatch, unsafeSandbox: root.unsafeSandbox };
  }
  const child = codexFlags(root.rest.slice(1));
  const prompt = child.rest[0] === "--" ? child.rest.slice(1) : child.rest;
  const literal = cdPrefix ? words.slice(3) : words;
  const timeout = ["timeout", "/usr/bin/timeout"].includes(literal[0]) && TIMEOUT_DURATION.test(literal[1] ?? "");
  const executable = literal[timeout ? 2 : 0];
  const direct = CODEX_PROGRAMS.has(executable) ||
    (windows && /^codex(?:\.exe)?$/i.test(executable ?? ""));
  const mcpFeaturesDisabled = CODEX_MCP_FEATURES.every((feature) => child.disabled.includes(feature));
  const sandbox = child.sandbox ?? root.sandbox;
  const sandboxConflict = root.sandboxConflict || child.sandboxConflict ||
    (root.sandbox !== undefined && child.sandbox !== undefined && root.sandbox !== child.sandbox);
  return { dispatch: true, model: child.model ?? root.model ?? child.configModel ?? root.configModel, brief: prompt[0], cliCwd: child.cwd ?? root.cwd,
    shellCwd: cdPrefix ? words[1] : undefined, info: root.info || info(child, CODEX_EXEC_SUBCOMMANDS),
    sandbox, effort: child.effort ?? root.effort,
    unsafeSandbox: root.unsafeSandbox || child.unsafeSandbox || sandboxConflict,
    clean: direct && args[0] === "exec" && mcpFeaturesDisabled && child.clean && (!cdPrefix || !words[1].startsWith("-")),
    uncertain: root.uncertain || child.uncertain || prompt.length > 1 ||
      (cdPrefix && words[2] !== "&&") || operators };
}

const CODEX_INFO_SUBCOMMANDS = new Set(["review", "resume", "fork", "mcp", "mcp-server", "app-server", "sandbox", "features", "login", "logout", "completion", "apply"]);

function isCodexProgram(word) {
  return executableName(word).replace(/\.cmd$/, "") === "codex";
}

function readCodexExecCommand({ source: command, heredocs, chars }, nativeWindows) {
  let source = command.replace(/^[ \t\r\n]+/, "").replace(nativeWindows ? /(?:\r?\n)+$/ : /\n+(?![\s\S])/, "");
  if (nativeWindows) source = source.replace(/^&[ \t]*/, "");
  const [doc] = heredocs;
  if (doc) {
    const header = chars.slice(0, doc.headerEnd).join("").trimStart();
    try {
      const tokens = shlex(header, true, true, true, nativeWindows);
      const redirect = tokens.findIndex(({ operator, token }) => operator && token === "<<");
      const call = redirect !== -1 && readCodexExec(tokens.slice(0, redirect));
      if (call && !call.uncertain && tokens.length === redirect + 2) {
        const compound = chars.slice(doc.end).join("").trim() !== "" || heredocs.length !== 1;
        const quoted = /<<[ \t]*'([A-Za-z_][A-Za-z0-9_]*)'[ \t]*$/.exec(header);
        if (doc.literal && call.brief === "-") call.brief = doc.body;
        return { ...call, compound, uncertain: !doc.literal,
          clean: call.clean && doc.literal && !compound && quoted?.[1] === doc.delimiter &&
            CODEX_LITERAL_SHELL.test(header.slice(0, quoted.index)) };
      }
    } catch {
      // The individual shell statements still get checked below.
    }
  }
  try {
    const call = readCodexExec(shlex(source, true, true, true, nativeWindows));
    if (call?.clean) call.clean = CODEX_LITERAL_SHELL.test(source) && call.brief !== "-" && !CODEX_EXEC_SUBCOMMANDS.has(call.brief);
    return call;
  } catch {
    // The executable and subcommand can still be clear before a malformed brief.
    return /^(?:cd [^\n;&|]+ && )?(?:timeout [^\n;&|]+ )?(?:[^\s;&|]+\/)?codex\b[^\n;&|]*\b(?:exec|e)\b/.test(source)
      ? { uncertain: true, dispatch: true } : undefined;
  }
}

function codexDirectory(cwd, directory) {
  return directory && directory !== "-" && !/[$~*?[`]/.test(directory) ? path.resolve(cwd, directory) : cwd;
}

function readCodexExecCalls(shell, nativeWindows, cwd) {
  const leadingCall = readCodexExecCommand(shell, nativeWindows);
  if (leadingCall && !leadingCall.uncertain && !leadingCall.compound) {
    const cd = leadingCall.shellCwd;
    const here = cd ? directoryAfterCd(cwd, cd, !nativeWindows && Boolean(process.env.CDPATH)) : cwd;
    return [{ ...leadingCall, standalone: true, shellCwd: here ?? cwd, clean: leadingCall.clean && here !== null }];
  }
  const calls = [];
  try {
    for (const { command, statement, cwd: here } of shellLocations(shell, nativeWindows, cwd)) {
      for (const body of shellBodies(command)) {
        calls.push(...readCodexExecCalls(shellSource(body, false), false, here ?? cwd).map((call) => ({ ...call, clean: false })));
      }
      const call = readCodexExec(statement.map((token) => ({ token })));
      if (call) calls.push({ ...(leadingCall?.compound && !calls.length ? leadingCall : call), shellCwd: here ?? cwd, clean: false });
    }
  } catch {
    // Keep a recognizable invocation even when its brief cannot be parsed.
  }
  return calls.length ? calls : leadingCall ? [{ ...leadingCall, shellCwd: cwd }] : [];
}

function codexExecDispatch(call, workers, event, observe, useApproval) {
  if (!call.dispatch || call.info) return [];
  if (call.unsafeSandbox) return ["deny", "Codex exec sandbox policy denies unsafe sandbox or approval flags. " +
    "Use --sandbox read-only or workspace-write.", RULE.workerSandbox];
  if (call.uncertain) observe(RULE.inheritedModel, "monitored", CODEX_EXEC_EXPLICIT_MODEL);
  const cwd = codexDirectory(call.shellCwd ?? event.cwd ?? process.cwd(), call.cliCwd);
  return workerDispatch(workers, { ...event, cwd }, {
    model: call.model, brief: call.brief, codexExec: call, protectedCall: call.sandbox === "read-only",
  }, observe, useApproval);
}

const SUDO_VALUE_OPTIONS = new Set(["-C", "-D", "-g", "-h", "-p", "-R", "-r", "-t", "-T", "-u",
  "--chdir", "--chroot", "--close-from", "--command-timeout", "--group", "--host", "--prompt", "--role", "--type", "--user"]);

function withoutSudo(words, normalize = commandWords) {
  if (executableName(words[0]) !== "sudo") return words;
  let index = 1;
  while (words[index]?.startsWith("-")) {
    const flag = words[index++];
    if (flag === "--") break;
    if (["-l", "--list", "-v", "--validate", "-K", "--remove-timestamp"].includes(flag)) return [];
    if (SUDO_VALUE_OPTIONS.has(flag) || /^-[nSEk]+[CDghpRrtTu]$/.test(flag)) index++;
  }
  return normalize(words.slice(index));
}

const SYSTEMCTL_VALUE_OPTIONS = new Set([
  "--boot-loader-entry", "--boot-loader-menu", "--capsule", "--check-inhibitors", "--drop-in", "--host",
  "--image", "--image-policy", "--job-mode", "--kill-subgroup", "--kill-value", "--kill-who",
  "--kill-whom", "--legend", "--lines", "--machine", "--message", "--output", "--preset-mode", "--property",
  "--reboot-argument", "--root", "--signal", "--state", "--timestamp", "--type", "--what", "--when",
]);
const SYSTEMCTL_SWITCHES = new Set([
  "--after", "--all", "--before", "--dry-run", "--fail", "--failed", "--firmware-setup", "--force", "--full",
  "--global", "--help", "--ignore-dependencies", "--ignore-inhibitors", "--irreversible", "--marked", "--mkdir",
  "--no-ask-password", "--no-block", "--no-legend", "--no-pager", "--no-reload", "--no-wall", "--no-warn",
  "--now", "--plain", "--quiet", "--read-only", "--recursive", "--reverse", "--runtime", "--show-transaction",
  "--show-types", "--stdin", "--system", "--user", "--value", "--verbose", "--version", "--wait", "--with-dependencies",
]);
const SYSTEMCTL_PERSISTENT_VERBS = new Set([
  "enable", "reenable", "start", "restart", "reload-or-restart", "try-restart", "try-reload-or-restart",
  "reload-or-try-restart", "force-reload", "condrestart", "daemon-reload",
]);

function systemctlStartsAutomation(args) {
  // Work backward so each option can reuse the result with or without a separate value.
  let next = false;
  let afterValue = false;
  for (let index = args.length - 1; index >= 0; index--) {
    const arg = args[index];
    let persistent;
    if (arg === "--") {
      persistent = SYSTEMCTL_PERSISTENT_VERBS.has(args[index + 1]);
    } else if (arg.startsWith("--")) {
      if (SYSTEMCTL_VALUE_OPTIONS.has(arg)) persistent = afterValue;
      else if (arg.includes("=") || SYSTEMCTL_SWITCHES.has(arg)) persistent = next;
      else {
        const matchesValue = [...SYSTEMCTL_VALUE_OPTIONS].some((option) => option.startsWith(arg));
        const matchesSwitch = [...SYSTEMCTL_SWITCHES].some((option) => option.startsWith(arg));
        // Unknown prefixes and prefixes with mixed arities can leave or consume the next argument.
        if (matchesValue === matchesSwitch) persistent = next || afterValue;
        else persistent = matchesValue ? afterValue : next;
      }
    } else if (arg.startsWith("-") && arg !== "-") {
      // A required short option value can follow the flag in the cluster or in the next argument.
      // The optional value for "-." must be attached.
      const valueOption = /[CHMnopPst.]/.exec(arg);
      const takesNext = valueOption && valueOption[0] !== "." && valueOption.index === arg.length - 1;
      persistent = takesNext ? afterValue : next;
    } else {
      persistent = SYSTEMCTL_PERSISTENT_VERBS.has(arg);
    }
    afterValue = next;
    next = persistent;
  }
  return next;
}

function shellAutomation(commands, nativeWindows) {
  const result = { schedule: false, persistent: false, hostJob: false };
  for (const command of commands) {
    if (!/\b(?:crontab|at|batch|systemctl|systemd-run|nohup|daemonize|setsid)\b/i.test(command.source) &&
        !command.heredocs.length) continue;
    someShellCommand(command, nativeWindows, (words) => {
      const [program, ...args] = withoutSudo(words);
      const endOptions = args.indexOf("--");
      const options = endOptions === -1 ? args : args.slice(0, endOptions);
      if (["--help", "--version"].includes(args[0])) return false;
      switch (executableName(program)) {
        case "crontab":
          result.schedule ||= !options.some((arg) => ["-l", "-r", "-T"].includes(arg));
          break;
        case "at":
        case "batch":
          result.schedule ||= !options.some((arg) => ["-l", "-r", "-d", "-c", "-V"].includes(arg));
          break;
        case "systemctl":
          result.persistent ||= systemctlStartsAutomation(args);
          break;
        case "systemd-run":
          result.hostJob = true;
          result.schedule ||= options.some((arg) => /^--(?:on-(?:active|boot|startup|unit-active|unit-inactive|calendar)|timer-property)(?:=|$)/.test(arg));
          break;
        case "nohup":
        case "daemonize":
        case "setsid":
          result.persistent = true;
          break;
      }
      return false;
    }, () => {});
  }
  return result;
}

function mentionsOneShotCall(shell, nativeWindows = false) {
  if (!shell.heredocs.length && !ONE_SHOT_MENTION.test(shell.source)) return false;
  try {
    return someShellCommand(shell, nativeWindows, (_statement, words) => {
      const launcher = words.findIndex((word) => ONE_SHOT_LAUNCHERS.has(path.basename(word)));
      return launcher !== -1 && words.indexOf("run-once", launcher + 1) !== -1;
    });
  } catch {
    return ONE_SHOT_MENTION.test(shell.source);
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
function gate(approval, brief, useApproval) {
  const reference = approvalReference(String(brief ?? ""), /^L3 approval: (\S.*)/gm);
  if (reference !== undefined) {
    useApproval?.(RULE.l3Approval, "hard", reference);
    return [undefined, undefined];
  }
  return ["deny", `${approval} ${APPROVAL_LINE}`, RULE.l3Approval];
}

function workersArgument(argv) {
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--workers" && index + 1 < argv.length) return argv[index + 1];
    if (argv[index].startsWith("--workers=")) return argv[index].slice("--workers=".length);
  }
  return null;
}

// Every reader in a hook invocation sees the same compiled bytes, even if an
// install replaces the file while the hook is running.
function compiledWorkers(file) {
  let loaded = false;
  let bytes;
  let bundle;
  let parseError;
  let used = false;
  let revision;
  function forMetadata() {
    if (!loaded) {
      loaded = true;
      try { if (file) bytes = fs.readFileSync(file); } catch {}
      if (bytes) {
        try { bundle = JSON.parse(bytes.toString("utf8")); } catch (error) { parseError = error; }
      }
    }
    if (parseError) throw parseError;
    return bundle;
  }
  return {
    file,
    read() {
      const value = forMetadata();
      if (isDict(value)) used = true;
      return value;
    },
    forMetadata,
    revision: () => used ? (revision ??= crypto.createHash("sha256").update(bytes).digest("hex")) : null,
  };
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
    const bundle = workers.read();
    return selectWorkerProfile(bundle, event).config.policy.browser?.profiles ?? {};
  } catch {
    return {};
  }
}

function previewDecision(tool, input, state, stateFile, workers, event, useApproval) {
  const open = tool === "preview_open";
  const { profileId = "default", url } = input;
  const personal = profileId === "default" || profileId === "incognito";
  const profile = state.botProfile ?? (open && !personal ? profileId : undefined);
  if (profile === undefined) return null;

  const profiles = browserProfiles(workers, event);
  const urls = isProfileId(profile) && Object.hasOwn(profiles, profile) ? profiles[profile]?.urls : null;
  if (!Array.isArray(urls)) return ["This bot browser profile is not configured.", RULE.browserProfile];
  if (!state.approved || !state.browser?.includes(profile)) {
    return ["This bot browser profile needs a Browser task grant in the current approved Manager turn.", RULE.browserGrant];
  }
  if (tool === "preview_evaluate") return ["Script evaluation is blocked in a bot browser session.", RULE.browserEvaluate];
  if (open && (input.reuseExistingTab !== false || Object.hasOwn(input, "tabId") || Object.hasOwn(input, "target"))) {
    return ["Bot session opens require reuseExistingTab: false with no tabId or target.", RULE.browserTab];
  }
  if ((tool === "preview_navigate" || (open && url !== undefined)) && !matchesBrowserUrl(url, urls)) {
    return ["The URL is outside this bot browser profile’s allowed HTTPS prefixes.", RULE.browserUrl];
  }
  if (open && !personal) {
    if (state.botProfile && state.botProfile !== profileId) return ["Use a fresh session to open a different bot browser profile.", RULE.browserProfileSwitch];
    try {
      updateManagerState(stateFile, (current) => {
        if (current.turn !== state.turn || current.invalidBrowser || (current.botProfile && current.botProfile !== profile)) {
          throw new Error("browser session changed");
        }
        return current.botProfile === profile ? current : { ...current, botProfile: profile };
      });
    } catch {
      return ["Could not record the bot browser profile for this session.", RULE.browserState];
    }
  }
  useApproval(RULE.browserGrant, "hard", state.approval_ref);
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

function appendPolicyEvents(entries) {
  const [first] = entries;
  const directory = path.join(policyStateDirectory(), first.event_kind === "invocation" ? "invocations" : "denials");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = openAuditFile(path.join(directory, `${first.time.slice(0, 10)}.jsonl`), fs.constants.O_NONBLOCK ?? 0);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Policy audit must be a regular file");
    fs.writeFileSync(fd, entries.map((entry) => JSON.stringify(entry) + "\n").join(""));
  } finally {
    fs.closeSync(fd);
  }
}

async function promptTriageContext(workers, thread, prompt) {
  if (!workers.file || typeof thread !== "string" || !/^\S+$/.test(thread)) return;
  let policy;
  try {
    policy = workers.read().base.policy;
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

function denialModelForEvent(raw, workers, event) {
  let model = denialModel(raw);
  if (model === null && typeof raw === "string" && workers.file) {
    try {
      const { config } = selectWorkerProfile(workers.forMetadata(), event);
      model = denialModel(raw, config);
    } catch {
      // An unavailable configuration cannot supply a model match.
    }
  }
  return model;
}

async function observeWorkerDispatch(audit, event, tool, workers) {
  const canonicalTool = typeof tool === "string"
    ? tool.replaceAll("-", "_").replace(/^mcp__t3_code_direct__/, "mcp__t3_code__")
    : tool;
  if (!OBSERVED_DISPATCH_TOOLS.has(canonicalTool)) return;
  if (typeof event?.cwd !== "string" || !event.cwd.trim()) return;
  const warn = (warning, file) => audit.rule({ group: "monitored", outcome: "warn", decision: "repository-warning",
    warning, file: [".awb.yml", "config.yml"].includes(file) ? file : null, scope: "repository" });
  try {
    const { config } = selectWorkerProfile(workers.read(), event);
    const { evaluateActionAtRepository } = await import("../../workbench-setup/scripts/rules-test.mjs");
    const { RepositoryConfigConflict, RepositoryConfigError } = await import("../../workbench-setup/scripts/repository-config.mjs");
    try {
      const result = evaluateActionAtRepository(event.cwd, "worker.dispatch", {
        policy: config.policy, warn: (_message, { code, file }) => warn(code, file), allowSubdirectory: true,
      });
      if (!result.matched || result.rule.decide !== "deny") return;
      const origin = result.rule.shadowed ? "repository" : "user";
      audit.rule({ rule: result.rule.id, group: "monitored", outcome: "warn", decision: "would-deny", origin, scope: "repository" });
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

async function isObserverThread(workers, event, thread, nativeThread) {
  try {
    const { config } = selectWorkerProfile(workers.read(), event);
    const threads = config.policy.observer_threads;
    if (!Array.isArray(threads) || !threads.length) return false;
    if (nativeThread) {
      const row = await nativeThread();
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
    const tier = t3WorkerTier(workers.read, event, workerThread);
    return !tier || tier.access === "read-only";
  }
  // A resolved T3 delegated tier takes precedence over hook markers, which can be
  // partial or stale. If T3 cannot resolve a tier, retain native marker checks.
  const mappedTier = workerThread ? t3WorkerTier(workers.read, event, workerThread) : undefined;
  if (mappedTier) return mappedTier.access === "read-only";
  if (event.agent_type != null || event.agent_id != null) {
    if (typeof event.agent_type === "string") {
      try {
        const { config } = selectWorkerProfile(workers.read(), event);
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
  return t3WorkerTier(workers.read, event, row)?.access === "read-only";
}

function resetManagerTurn(previous, prompt, turn, worker = previous.worker || /^Role: Worker\r?$/m.test(prompt)) {
  const reference = approvalReference(prompt, /^Manager work approval: (\S.*)/gm);
  const approved = reference !== undefined;
  const forwarded = /^\s*\[T3 Code: (?:the agent in T3 thread |this message came through T3 Code's tools)/.test(prompt);
  const browser = approved && !worker && !forwarded ? browserGrants(prompt) : [];
  return {
    worker, count: 0, approved, turn,
    ...(approved ? { approved_at: new Date().toISOString(), approval_ref: reference } : {}),
    ...(browser.length ? { browser, grantPrompt: crypto.createHash("sha256").update(prompt).digest("hex") } : {}),
    ...(isProfileId(previous.botProfile) ? { botProfile: previous.botProfile } : {}),
    ...(previous.invalidBrowser && !isProfileId(previous.botProfile) ? { invalidBrowser: true } : {}),
  };
}

function claudeGrantMatchesTranscript(event, state) {
  if (typeof event.transcript_path !== "string") return false;
  try {
    const descriptor = fs.openSync(event.transcript_path, "r");
    let tail;
    try {
      const size = fs.fstatSync(descriptor).size;
      tail = Buffer.alloc(Math.min(size, TRANSCRIPT_TAIL_BYTES));
      fs.readSync(descriptor, tail, 0, tail.length, size - tail.length);
    } finally {
      fs.closeSync(descriptor);
    }
    for (const line of tail.toString("utf8").trimEnd().split("\n").reverse()) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type !== "user" || entry.isMeta || entry.isSidechain) continue;
      const content = entry.message?.content;
      const text = typeof content === "string" ? content :
        Array.isArray(content) ? content.filter((block) => block.type === "text").map((block) => block.text).join("\n") : "";
      if (text) return crypto.createHash("sha256").update(text).digest("hex") === state.grantPrompt;
    }
  } catch {}
  return false;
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

const FILE_MUTATIONS = new Set(["chmod", "chown", "chgrp", "mkdir", "mv", "rm", "rmdir", "tee", "touch", "truncate", "unlink",
  "add-content", "clear-content", "move-item", "new-item", "out-file", "remove-item", "rename-item", "set-acl", "set-content"]);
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

function shellWritesProtectedPath(shell, cwd, isProtected, nativeWindows = false, exactCopy = false) {
  try {
    const directories = new Set([cwd]);
    const lexicalDirectory = (from, target) => registeredPath(target, from ?? cwd);
    for (const { command, statement, cwd: current } of shellLocations(shell, nativeWindows, cwd, false, lexicalDirectory)) {
      const here = current ?? cwd;
      directories.add(here);
      const [program, ...args] = statement;
      const name = executableName(program);
      for (const body of shellBodies(command)) {
        if (shellWritesProtectedPath(shellSource(body, false), here, isProtected, false, exactCopy)) return true;
      }
      if (["cp", "install", "ln", "copy-item"].includes(name)) {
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
      } else if (name === "dd" && args.some((arg) => arg.startsWith("of=") && isProtected(arg.slice(3), here))) {
        return true;
      } else if (FILE_MUTATIONS.has(name) || (name === "sed" && args.some((arg) => /^(-i|--in-place)/.test(arg)))) {
        const ancestor = ["mv", "rm", "rmdir", "move-item", "remove-item", "rename-item"].includes(name);
        if (args.some((file) => !file.startsWith("-") && isProtected(file, here, ancestor))) return true;
      }
    }
    const tokens = shell.tokens ?? shlex(shell.source, true, true, true, nativeWindows);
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
const SHARE_PATH_REASON = "Use a literal absolute path or a path relative to the shell working directory.";
const SHARE_STAGING_REASON = "Prefer the private share staging directory for transfers.";

function mentionsShareTransfer(shell, nativeWindows) {
  try {
    return someShellCommand(shell, nativeWindows, (_statement, words) => {
      const launcher = words.findIndex((word) =>
        /^(?:(?:awb|agent-workbench)(?:\.cmd|@.+)?|(?:awb|workbench)\.mjs)$/.test(executableName(word)));
      return launcher !== -1 && words.some((word, index) =>
        index > launcher && word === "share" && ["put", "get"].includes(words[index + 1]));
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

function sharePathOutcome({ operation, source, destination }, cwd, workers, observe) {
  if (source.startsWith("~") || destination?.startsWith("~")) {
    observe(RULE.managerSharePath, "default", SHARE_PATH_REASON);
  }
  const home = os.homedir();
  const paths = protectedPolicyPaths(workers.file, home, cwd, workers.read);
  const root = path.join(fs.realpathSync.native(home), ".local", "share", "agent-workbench", "share");
  if (operation === "put") {
    const filename = registeredPath(source, cwd);
    const stat = fs.statSync(filename, { throwIfNoEntry: false });
    if (paths.secret(filename, cwd, stat)) {
      return ["Share uploads cannot include credential files.", RULE.shareSafety];
    }
    if (!containsPath(root, resolvePath(filename))) observe(RULE.managerSharePath, "default", SHARE_STAGING_REASON);
    return [];
  }
  const defaultGet = destination === undefined;
  if (defaultGet) {
    const id = source.split("?", 1)[0].split("/").at(-1);
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
      observe(RULE.managerSharePath, "default");
      return [];
    }
    destination = path.join(shareDownloadRoot(home, true), id);
  }
  if (paths.exceptions(destination, cwd)) return [EXCEPTION_WRITE_REASON, RULE.exceptionState];
  if (paths.jobs(destination, cwd)) return ["Share downloads cannot change the installed one-shot job policy or claims.", RULE.oneShotState];
  if (paths.config(destination, cwd)) return ["Share downloads cannot change trusted configuration.", RULE.protectedConfig];
  if (fs.lstatSync(registeredPath(destination, cwd), { throwIfNoEntry: false })) {
    return ["Share downloads cannot overwrite an existing path.", RULE.shareSafety];
  }
  if (!defaultGet && !containsPath(root, resolvePath(registeredPath(destination, cwd)))) {
    observe(RULE.managerSharePath, "default", SHARE_STAGING_REASON);
  }
  return [];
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

function mutatingBash(shell, allowMemoryRedirect = false, defaultShell = true) {
  const command = shell.source;
  let commands;
  try {
    if (GITHUB_API_PREFIX.test(command)) return !defaultShell || !readOnlyGithubApi(command, windows);
    if (hasOutputRedirect(shell.tokens ?? shlex(command, true, true), allowMemoryRedirect)) return true;
    commands = shellStatements(shell);
  } catch {
    return true; // A parse failure cannot establish that the command is read-only.
  }
  for (const command of commands) {
    const statement = commandWords(command.words);
    for (const body of shellBodies(command)) {
      if (mutatingBash(shellSource(body, false), allowMemoryRedirect)) return true;
    }
    const [argv] = gitCommand(statement);
    if (argv && MUTATING_GIT.has(argv[0])) return true;
    const [executable, operation, ...args] = statement;
    const program = executableName(executable);
    if (FILE_MUTATIONS.has(program) || ["cp", "ln", "install"].includes(program) ||
        (program === "dd" && statement.slice(1).some((word) => word.startsWith("of="))) ||
        program === "ostrom-goal" ||
        (program === "sed" && statement.slice(1).some((word) => /^(-i|--in-place)/.test(word))) ||
        (["npm", "pnpm", "yarn"].includes(program) && ["install", "publish"].includes(operation)) ||
        (program === "pip" && operation === "install") ||
        (program === "gh" && (operation === "api" || (operation === "run" && args[0] === "download"))) ||
        (["awb", "agent-workbench"].includes(program) && hasEscalationSend(statement.slice(1))) ||
        (program === "ssh" && command.words.length > 2)) return true;
  }
  return false;
}

const OSTROM_GLOBAL_VALUE_FLAGS = new Set(["--db", "--socket"]);
const OSTROM_CONNECT_DENIAL = "Direct `ostrom connect` (pairing or daemon) is disabled in the shell hook. Use the approved connection workflow.";

function ostromConnectReason(shell, nativeWindows = false) {
  let commands;
  try {
    commands = shellStatements(shell, nativeWindows);
  } catch {
    return /(?:^|[;&|][ \t]*)(?:[^ \t\r\n;&|]*[\\/])?ostrom(?:\.(?:cmd|exe))?\b[^\r\n]*\bconnect\b/i.test(shell.source)
      ? OSTROM_CONNECT_DENIAL
      : null;
  }
  for (const command of commands) {
    const statement = commandWords(command.words);
    for (const body of shellBodies(command)) {
      const nested = ostromConnectReason(shellSource(body, false));
      if (nested) return nested;
    }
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

function githubJqAccess(words) {
  const [program, operation, ...args] = words;
  if (executableName(program) !== "gh" || operation !== "api") return false;
  return args.some((arg, index) => {
    const filter = /^(?:--jq|-q)(?:=(.*))?$/.exec(arg);
    return filter && GITHUB_API_SENSITIVE_JQ.test((filter[1] ?? args[index + 1] ?? "")
      .replace(/"[^"]*"|\{[ \t]*[A-Za-z_]\w*[ \t]*\}/g, '""'));
  });
}

const OPERATOR_COMMAND_REASON = "Only an operator may change AWB policy, trust, identity mode, or the installed runtime.";
const OPERATOR_COMMAND_ERROR = "Could not verify the AWB command. Use literal AWB arguments and separate npm exec arguments with --.";
const WORKBENCH_READ = new RegExp(String.raw`^[ \t]*(?:awb|agent-workbench)(?:\.(?:bat|cmd|exe|ps1))?(?:[ \t]+${WINDOWS_LITERAL_WORD})*[ \t]*(?![\s\S])`, "i");
const operatorError = { kind: "error", violation: [OPERATOR_COMMAND_ERROR, RULE.operatorCommand] };
const operatorMutation = { kind: "mutation", violation: [OPERATOR_COMMAND_REASON, RULE.operatorCommand] };

function operatorCommandWords(words, nativeWindows) {
  while (words.length) {
    const name = executableName(words[0]);
    let next;
    if (name === "env") {
      let index = 1;
      while (words[index]?.startsWith("-")) {
        const flag = words[index++];
        if (flag === "--") break;
        if (ENV_UNSET.has(flag) || flag === "-C" || flag === "--chdir") index++;
        else if (!changesEnvironment(flag) && !/^(?:--chdir=.+|-C.+|-u.+)$/.test(flag)) return { words, opaque: true };
      }
      next = words.slice(index);
    } else if (name === "sudo") next = withoutSudo(words, (args) => args);
    else if (name === "timeout") next = withoutTimeout(words);
    else if (name === "command") {
      if (["-v", "-V"].includes(words[1])) return { words };
      const index = words[1] === "-p" ? 2 : 1;
      next = words.slice(index + (words[index] === "--" ? 1 : 0));
    } else if (name === "exec") {
      let index = 1;
      while (["-a", "-c", "-l"].includes(words[index])) index += words[index] === "-a" ? 2 : 1;
      next = words.slice(index + (words[index] === "--" ? 1 : 0));
    } else if (name === "time" || name === "nohup" || (nativeWindows && name === "call")) {
      next = words.slice(words[1] === "--" || (name === "time" && words[1] === "-p") ? 2 : 1);
    } else if (ASSIGNMENT.test(words[0])) next = words.slice(1);
    else return { words };
    if (next.length === words.length) return { words, opaque: name === "timeout" };
    words = next;
  }
  return { words };
}

const WINDOWS_INTERPRETERS = new Set(["cmd", "powershell", "pwsh"]);

function* operatorShellBodies(statement, words, nativeWindows) {
  const [program, ...args] = words;
  const name = executableName(program);
  if (WINDOWS_INTERPRETERS.has(name)) {
    const flag = args.findIndex((arg) => (name === "cmd" ? /^\/[ck]$/i : /^-(?:c|command|commandwithargs)$/i).test(arg));
    if (flag !== -1) yield { source: args.slice(flag + 1).join(" "), nativeWindows: true, cmdStyle: name === "cmd" };
  } else {
    const inline = literalShellBody(words);
    if (inline) yield { source: inline, nativeWindows: name === "eval" && nativeWindows };
  }
  const readsShellInput = SHELL_INTERPRETERS.has(name) || WINDOWS_INTERPRETERS.has(name) || statement.dataInput === false;
  for (const doc of statement.documents) {
    if (!doc.quoted) {
      for (const source of heredocExpansions(doc.body)) yield { source, nativeWindows: false };
    }
    if (readsShellInput) yield { source: doc.body, nativeWindows: WINDOWS_INTERPRETERS.has(name) };
  }
  if (readsShellInput) {
    for (const source of statement.hereStrings) yield { source, nativeWindows: WINDOWS_INTERPRETERS.has(name) };
  }
}

async function* operatorCommandLeaves(command, nativeWindows, isDynamic) {
  const pending = [{ command, candidate: false }];
  while (pending.length) {
    const current = pending.pop();
    const { words, opaque } = operatorCommandWords(current.command, nativeWindows);
    if (opaque && words.slice(1).some(mentionsWorkbenchInvocation)) {
      yield { words, kind: "invalid" };
      continue;
    }
    const call = workbenchInvocation(words);
    if (!call || call.kind) {
      yield { words, kind: current.candidate && call?.kind ? "invalid" : call?.kind };
      continue;
    }
    try {
      const { interpretWorkbenchCommand, workbenchThermalArgs } = await import("../../workbench-setup/scripts/operator-command.mjs");
      if (call.candidates) {
        // Check each possible AWB argv without treating the package as a known launcher.
        for (const argv of call.candidates) pending.push({ command: ["awb", ...argv], candidate: true });
        continue;
      }
      const child = thermalGateCommand(call.gate ?? workbenchThermalArgs(call.argv));
      if (child) {
        pending.push({ command: child, candidate: current.candidate });
        continue;
      }
      const parsed = call.argv && interpretWorkbenchCommand(call.argv, isDynamic);
      let kind = parsed?.kind;
      if (current.candidate && kind) kind = kind === "help" && parsed.topic === undefined ? undefined : "invalid";
      yield { words, kind };
    } catch {
      yield { words, kind: "invalid" };
    }
  }
}

async function workbenchShellPolicy(source, nativeWindows, cmdStyle = false) {
  const pending = [{ source, nativeWindows, cmdStyle, nested: false }];
  let result;
  while (pending.length) {
    const script = pending.pop();
    const scan = { scripts: [], words: [], cmdStyle: script.cmdStyle };
    try {
      const shell = shellSource(script.source, script.nativeWindows, scan);
      const statements = shellStatements(shell, script.nativeWindows, scan);
      const last = shell.tokens.at(-1);
      const incomplete = scan.incomplete || (last?.operator && ["&&", "||", "|", "|&"].includes(last.token));
      for (const statement of statements) {
        if (!statement.tokens) continue;
        const dynamic = new Set(statement.tokens.filter((word) => word.dynamic).map((word) => word.token));
        for await (const { words, kind } of operatorCommandLeaves(statement.words, script.nativeWindows, (word) => dynamic.has(word))) {
          if (kind) {
            if (kind === "invalid" || script.nested || statement.nested || dynamic.size || incomplete) return operatorError;
            if (kind === "mutation") result = operatorMutation;
            else if (!result && statements.length === 1 && WORKBENCH_READ.test(source)) result = { kind: "read" };
          }
          for (const body of operatorShellBodies(statement, words, script.nativeWindows)) pending.push({ ...body, nested: true });
        }
      }
    } catch {
      if (mentionsWorkbenchInvocation(script.source)) return operatorError;
      const words = scan.words.filter((word) => !word.operator).map((word) => word.token);
      for await (const { kind } of operatorCommandLeaves(words, script.nativeWindows, () => false)) {
        if (kind) return operatorError;
      }
    }
    for (const body of scan.scripts) pending.push({ ...script, source: body, nested: true });
  }
  return result;
}

function recordOperatorError(audit) {
  audit.rule({ rule: RULE.operatorCommandError, group: "hard", outcome: "error" });
}

function someShellCommand(shell, nativeWindows, match, onParseError) {
  let commands;
  try {
    commands = shellStatements(shell, nativeWindows);
  } catch (error) {
    if (!onParseError) throw error;
    onParseError();
    return false;
  }
  for (const command of commands) {
    if (match(commandWords(command.words), command.words)) return true;
    for (const body of shellBodies(command)) {
      try {
        if (someShellCommand(body, false, match, onParseError)) return true;
      } catch {
        onParseError?.();
      }
    }
  }
  return false;
}

function observeGithubPolling(shell, nativeWindows, observe) {
  const polling = pollsGithub(shell.source, nativeWindows);
  if (polling) observe(RULE.polling, "monitored", polling);
  if (!shell.heredocs.length) return;
  for (const command of shellStatements(shell, nativeWindows)) {
    for (const body of shellBodies(command)) observeGithubPolling(shellSource(body, false), false, observe);
  }
}

function classifyBash(shell, gitCwd, nativeWindows, observe) {
  let violation;
  let evaluationFailed = false;
  try {
    const ostrom = ostromConnectReason(shell, nativeWindows);
    if (ostrom) violation = [ostrom, RULE.ostromConnect];
  } catch {
    evaluationFailed = true;
  }
  try {
    observeGithubPolling(shell, nativeWindows, observe);
    if (GITHUB_API_PREFIX.test(shell.source) && !readOnlyGithubApi(shell.source, nativeWindows)) {
      observe(RULE.githubApiShape, "default");
    }
  } catch {
    evaluationFailed = true;
  }
  try {
    const branch = protectedBranchGit(shell, gitCwd, nativeWindows, observe);
    violation ??= branch;
  } catch {
    evaluationFailed = true;
  }
  try {
    if (!violation && someShellCommand(shell, nativeWindows, githubJqAccess, () => { evaluationFailed = true; })) {
      violation = ["GitHub API filters cannot read the shell environment or local jq inputs.", RULE.githubJqSecret];
    }
  } catch {
    evaluationFailed = true;
  }
  if (evaluationFailed) observe(RULE.policyError, "monitored", "Could not evaluate part of the AWB policy.");
  return violation;
}

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

async function copilotPreToolUse(audit) {
  try {
    const event = JSON.parse(fs.readFileSync(0, "utf8"));
    if (!isDict(event)) throw new TypeError();
    const claudeFormat = event.hook_event_name === "PreToolUse";
    audit.capture(event, claudeFormat);
    audit.context.ambientThread = process.env.T3CODE_THREAD_ID?.trim();
    const tool = claudeFormat ? event.tool_name : event.toolName;
    if (typeof tool !== "string" || !tool) throw new TypeError();
    const powerShell = tool.toLowerCase() === "powershell";
    if (!powerShell && tool !== (claudeFormat ? "Bash" : "bash")) return;

    const rawArgs = claudeFormat ? event.tool_input : event.toolArgs;
    const args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
    if (!isDict(args) || typeof args.command !== "string" || !args.command.trim() ||
        typeof event.cwd !== "string" || !event.cwd) throw new TypeError();
    const cwd = (args.workdir ?? event.cwd) || process.cwd();
    const nativeWindows = powerShell || (claudeFormat && windows);
    const workbench = await workbenchShellPolicy(args.command, nativeWindows);
    if (workbench?.kind === "error") recordOperatorError(audit);
    let violation = workbench?.violation;
    try {
      const git = protectedBranchGit(shellSource(args.command, nativeWindows), cwd, nativeWindows, (rule, group) => {
        try { audit.advisory(rule, group); } catch {} // Advice must leave the hard decision intact.
      });
      violation ??= git;
    } catch (error) {
      if (!violation) throw error;
    }
    // No output leaves the tool in Copilot's normal permission flow.
    if (violation) {
      const [reason, rule] = violation;
      audit.context.outcome = "block";
      audit.rule({ rule, group: "hard", outcome: "block", role: "unknown", model: null });
      emit({ permissionDecision: "deny", permissionDecisionReason: reason });
    }
  } catch {
    audit.context.outcome = "error";
    console.error("agent-workbench: Could not evaluate the Copilot preToolUse shell event.");
    process.exitCode = 2;
  } finally {
    audit.finish();
  }
}

function openCodeToolUse(audit, reviewer) {
  try {
    const event = JSON.parse(fs.readFileSync(0, "utf8"));
    if (!isDict(event) || !["PreToolUse", "PostToolUse"].includes(event.hook_event_name) ||
        !path.isAbsolute(event.cwd ?? "") || !event.tool_name || !event.session_id || !event.tool_use_id ||
        ![event.tool_name, event.session_id, event.tool_use_id].every((value) => typeof value === "string")) {
      throw new TypeError();
    }
    audit.capture(event);
    if (event.hook_event_name === "PostToolUse") return;

    let violation;
    if (reviewer && (event.tool_name === "shell" || OPENCODE_EDITS.has(event.tool_name))) {
      violation = [event.tool_name === "shell" ? "AWB OpenCode reviewers cannot run shell commands." : READ_ONLY_WRITE_REASON,
        RULE.readOnlyWorker];
    } else if (event.tool_name === "shell") {
      const { command, workdir } = event.tool_input ?? {};
      if (typeof command !== "string" || !command.trim() || Buffer.byteLength(command) > 256 * 1024 ||
          (workdir !== undefined && (typeof workdir !== "string" || !workdir || workdir.includes("\0")))) {
        throw new TypeError();
      }
      const directory = workdir === undefined ? event.cwd : expandHome(workdir);
      // OpenCode also accepts machine-qualified paths. This hook evaluates local Git state only.
      if (!path.isAbsolute(directory) && /^[^/\\]+:/.test(directory)) throw new TypeError();
      const cwd = path.resolve(event.cwd, directory);
      let failed = false;
      violation = classifyBash(shellSource(command, windows), cwd, windows, (rule, group) => {
        if (rule === RULE.policyError) failed = true;
        audit.advisory(rule, group);
      });
      if (!violation && failed) throw new Error();
    } else {
      throw new TypeError();
    }
    if (violation) {
      const [reason, rule] = violation;
      audit.context.outcome = "block";
      audit.rule({ rule, group: "hard", outcome: "block", role: reviewer ? "worker" : "unknown", model: null });
      emit({ decision: "deny", reason });
    } else {
      emit({ decision: "allow" });
    }
  } catch {
    audit.context.outcome = "error";
    console.error("agent-workbench: Could not evaluate the OpenCode tool event.");
    process.exitCode = 2;
  } finally {
    audit.finish();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const host = hostArgument(argv);
  if (host === "opencode") {
    openCodeToolUse(createHookAudit(host, appendPolicyEvents), argv.includes("--reviewer"));
    return;
  }
  if (host === "copilot") {
    if (argv.includes("--print-config")) {
      emit({ version: 1, hooks: { preToolUse: [{
        type: "command",
        matcher: "bash|powershell",
        exec: process.execPath,
        args: [fileURLToPath(import.meta.url), "--host", "copilot"],
      }] } });
    } else await copilotPreToolUse(createHookAudit(host, appendPolicyEvents, { t3Environment: () => t3Identity()?.[0] }));
    return;
  }
  const workers = compiledWorkers(workersArgument(argv));
  const audit = createHookAudit(host, appendPolicyEvents, { policyRevision: workers.revision, t3Environment: () => t3Identity()?.[0] });
  const codex = host === "codex";
  const agy = host === "antigravity";
  let event;
  let logModel;
  let codexNative;
  let claudeNative;
  const codexNativeThread = () => codexNative ??= t3Thread(event.session_id, { sessionDriver: "codex" });
  const claudeNativeThread = async () => {
    claudeNative ??= t3Thread(event.session_id, { sessionDriver: "claudeAgent" });
    const row = await claudeNative;
    // Claude native subagents can share their parent session ID.
    if (event.agent_id == null && event.agent_type == null) audit.context.nativeT3 = row;
    return row;
  };
  const warnings = [];
  let role = "unknown";
  let enrolmentHint;
  const observe = (rule, group, warning, details) => {
    try { audit.advisory(rule, group, details); } catch {} // Advice must leave the hard decision intact.
    if (warning && !warnings.includes(warning)) warnings.push(warning);
  };
  const emitPreToolUse = (decision, reason, rule) => {
    // Antigravity and Codex cannot present approval prompts for this hook.
    if ((agy || codex) && decision === "ask") {
      decision = "deny";
      if (codex) reason += " Get the user's approval, then retry.";
    }
    audit.context.outcome = decision === "deny" ? "block" : decision;
    if (decision === "deny") {
      const model = denialModelForEvent(logModel, workers, event);
      audit.rule({ rule, group: "hard", outcome: "block", role, model });
      if (enrolmentHint && rule !== RULE.operatorCommand) reason += ` ${enrolmentHint}`;
    }
    const additionalContext = decision === "deny" ? "" : warnings.join(" ");
    emit(agy ? { decision, ...((reason || additionalContext) ? { reason: reason || additionalContext } : {}) } : additionalContext ? {
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext },
    } : {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason,
      },
    });
  };
  const emitUpdate = (input, overwrite) => {
    const context = warnings.join(" ");
    return emit(agy ? { decision: "allow", overwrite, ...(context ? { reason: context } : {}) } : {
    hookSpecificOutput: { hookEventName: "PreToolUse", ...(codex ? { permissionDecision: "allow" } : {}), updatedInput: input,
      ...(context ? { additionalContext: context } : {}) },
    });
  };
  let decision = null;
  let reason = null;
  let rule;
  let protectedEvaluation;
  let approvalsEvaluated = true;
  try {
    event = JSON.parse(fs.readFileSync(0, "utf8"));
    if (!isDict(event)) {
      audit.context.outcome = "error";
      return;
    }
    audit.capture(event);
    logModel = event.model;
    const thread = process.env.T3CODE_THREAD_ID?.trim();
    audit.context.ambientThread = thread;
    let agyManager = false;
    let agyThread;
    let agyTurn;
    let agyStateFile;
    if (agy) {
      const toolCall = isDict(event.toolCall) ? event.toolCall : {};
      const { toolSummary: ignored, ...args } = isDict(toolCall.args) ? toolCall.args : {};
      const tool = typeof toolCall.name === "string" ? toolCall.name.replace(/^mcp_t3-code_/, "mcp__t3_code__") : undefined;
      if (tool === "mcp__t3_code__delegate_task" && !isDict(args.target)) args.target = {};
      if (tool === "call_mcp_tool" && args.ServerName !== "t3-code") {
        emitPreToolUse("allow");
        return;
      }
      agyThread = await t3Thread(thread);
      logModel ??= agyThread?.model;
      agyManager = antigravityManager(thread, agyThread);
      if (!agyManager && topLevelT3Thread(agyThread)) {
        enrolmentHint = "This top-level Antigravity thread is not enrolled as a Manager, so Worker rules apply. " +
          `To use Manager rules, ask the harness owner to enrol thread ${thread}.`;
      }
      role = agyManager ? "manager" : agyThread?.relationship ? "worker" : "unknown";
      if (AGY_SUBAGENTS.has(tool)) observe(RULE.nativeSubagent, "default");
      if (thread) {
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
        session_id: thread, cwd: event.cwd, lastUserInput: event.lastUserInput, model: logModel,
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
    const codexThread = codex && isSessionId(event.session_id) ? await codexNativeThread() : undefined;
    if (codex) audit.context.nativeT3 = codexThread;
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
      role = "manager";
      if (codexManager || (host === "claude" && event.agent_id == null)) {
        const nativeTurn = codexManager && typeof event.turn_id === "string" ? event.turn_id || undefined : undefined;
        try {
          // Codex can submit more input while the same native turn is running.
          updateManagerState(stateFile, (previous) => nativeTurn && previous.turn === nativeTurn
            ? previous
            : resetManagerTurn(previous, typeof event.prompt === "string" ? event.prompt : "",
              codexManager ? nativeTurn : crypto.randomUUID()));
        } catch {
          observe(RULE.policyError, "monitored");
          // Protected browser calls verify the current native turn before using a grant.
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
      if (context) {
        if (event.tool_name === "Agent" || event.tool_name === "Task") observe(RULE.inheritedModel, "monitored");
        emit({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } });
      }
      return;
    }
    if (event.hook_event_name === "Stop") {
      if (event.stop_hook_active) return;
      try {
        const text = lastAssistantText(event);
        const managerReply = host === "claude" ? event.agent_id == null : codex && codexManager;
        const warning = managerReply && hasFinalWbMsgFooter(text) ? WB_MSG_REPLY_WARNING : undefined;
        if (warning) {
          observe(RULE.wbMsgFooter, "default");
          emit({ systemMessage: warning });
        }
      } catch {
        return;
      }
      return;
    }
    if (event.hook_event_name != null && event.hook_event_name !== "PreToolUse") return;
    const outerTool = event.tool_name;
    const outerArgs = "tool_input" in event ? event.tool_input : {};
    const deferred = deferredCall(outerTool, inputObject(outerArgs), agy);
    audit.context.t3Wrapper = Boolean(deferred);
    const routed = typeof deferred?.name === "string" && /^[a-z][a-z0-9_]+$/.test(deferred.name)
      ? deferred : undefined;
    const auditedRoute = AUDITED_T3_ROUTES.has(routed?.name);
    const tool = routed ? `mcp__t3_code__${routed.name}` : outerTool;
    const args = routed ? routed.input : outerArgs;
    const powerShell = tool === "PowerShell" || tool === "powershell";
    const nativeWindowsShell = powerShell || (windows && codex && tool === "exec_command");
    const isShell = powerShell || (agy ? tool === "run_command" : tool === "Bash" || (codexManager && tool === "exec_command"));
    const shellTool = isShell || (codex && tool === "exec_command");
    const shellInput = isDict(args) ? args : {};
    const command = agy && !powerShell ? shellInput.CommandLine
      : codex && tool === "exec_command" ? shellInput.command ?? shellInput.cmd : shellInput.command;
    const shellCommand = typeof command === "string" ? command : "";
    const conflictingCommands = codex && tool === "exec_command" && shellInput.command != null &&
      shellInput.cmd != null && shellInput.command !== shellInput.cmd;
    const rawCommands = shellTool
      ? [shellCommand, ...(conflictingCommands && typeof shellInput.cmd === "string" ? [shellInput.cmd] : [])] : [];
    const suppliedCwd = shellInput.workdir ?? shellInput.Cwd ?? event.cwd;
    const callCwd = typeof suppliedCwd === "string" ? suppliedCwd : process.cwd();
    const workbenchWindows = nativeWindowsShell || (windows && agy && tool === "run_command");
    const explicitShell = typeof shellInput.shell === "string" ? executableName(shellInput.shell) : undefined;
    const operatorWindows = WINDOWS_INTERPRETERS.has(explicitShell) || (!SHELL_INTERPRETERS.has(explicitShell) && workbenchWindows);
    const workbench = await Promise.all(rawCommands.map((source) => workbenchShellPolicy(source, operatorWindows, explicitShell === "cmd")));
    const operatorFailure = workbench.find((result) => result?.kind === "error");
    const operatorViolation = (operatorFailure ?? workbench.find((result) => result?.violation))?.violation;
    if (operatorViolation) {
      [decision, reason, rule] = ["deny", ...operatorViolation];
      if (operatorFailure) recordOperatorError(audit);
    }

    const useApproval = (rule, group, reference) => audit.approvalUsed(rule, group, reference, auditedRoute ? tool : undefined);
    const emitRoutedUpdate = (input, overwrite) => {
      if (routed) {
        const nested = routed.wrap(input);
        emitUpdate({ ...outerArgs, ...nested }, nested);
      } else emitUpdate(input, overwrite);
    };
    const mainLoop = agy ? agyManager : codex ? codexManager : !event.agent_id;
    // An unenrolled session must not keep using state from its time as a Manager.
    const storedState = readManagerState(stateFile);
    let managerState = (agy && !agyManager) || (codex && !codexManager)
      ? { ...storedState, approved: false, turn: undefined } : storedState;
    if (agyManager && managerState.turn !== agyTurn) {
      const prompt = typeof event.lastUserInput === "string" ? event.lastUserInput : "";
      try {
        managerState = updateManagerState(stateFile, (current) => current.turn === storedState.turn
          ? resetManagerTurn(current, prompt, agyTurn, false) : current);
      } catch {
        managerState = { ...managerState, approved: false, turn: undefined };
        observe(RULE.policyError, "monitored", "Could not refresh the Manager turn state.");
      }
    }
    // Only enrolled top-level sessions receive Manager rules. Unknown Codex identity therefore
    // takes the Worker path; prompt text and partial native role markers cannot grant Manager status.
    const workerContext = (agy && !agyManager) || codexWorker || managerState.worker ||
      event.agent_id != null || event.agent_type != null || (codex && !codexManager);
    if (!agy) role = workerContext ? "worker" : mainLoop ? "manager" : "unknown";
    if (operatorViolation) {
      for (const [index, source] of rawCommands.entries()) {
        classifyBash(shellSource(source, nativeWindowsShell), callCwd, nativeWindowsShell, (id, ...details) => {
          if (id !== RULE.policyError || workbench[index]?.kind !== "error") observe(id, ...details);
        });
      }
      emitPreToolUse(decision, reason, rule);
      return;
    }
    let shadow;
    try {
      const stateDirectory = policyStateDirectory();
      const roster = shadowRoster(stateDirectory);
      if (roster) {
        const nativeWorker = event.agent_id != null || event.agent_type != null;
        let rosterThread;
        if (roster.snapshot && !nativeWorker) {
          rosterThread = agy ? agyThread : codex ? codexThread : (await claudeNativeThread()) ?? await t3Thread(thread);
        }
        const owner = rosterOwner(roster.snapshot, t3Identity()?.[0], rosterThread);
        const rosterManager = Boolean(owner) && !managerState.worker;
        if (rosterManager && rosterThread === audit.context.nativeT3) {
          audit.context.laneId = owner.id;
          audit.context.rosterGeneration = roster.snapshot.generation;
        }
        shadow = { stateDirectory, snapshot: roster.snapshot, rosterManager };
        const legacyManager = mainLoop && !workerContext;
        recordShadowIdentity(stateDirectory, "caller_role", roster.snapshot, owner, legacyManager, rosterManager, legacyManager);
      }
    } catch {
      // Shadow comparison and recording are best-effort; continue through the live rules.
    }
    const observationTool = typeof tool === "string" ? tool.replaceAll("-", "_") : "";
    const observationDenial = threadObservationDenial(observationTool, args, workers, event);
    if (observationDenial) observe(RULE.threadObservation, "default", observationDenial);
    if (agy && tool === "ask_question") {
      const active = await t3HasActiveBackgroundWork(thread);
      if (active === undefined) {
        observe(RULE.policyError, "monitored");
        emitPreToolUse("deny", "Could not verify whether background work can interrupt this question.", RULE.antigravityAskQuestion);
      } else if (active) {
        emitPreToolUse("deny", "Cannot call ask_question in native Antigravity while an async delegated task or watched PR is active (T3 #44729: completion notices steer and break the session). End your turn and ask after it finishes.",
          RULE.antigravityAskQuestion);
      } else {
        emitPreToolUse("allow");
      }
      return;
    }
    // A newer state can supply the browser assignment, but its grants belong to its own turn.
    const expectedTurn = agyManager ? agyTurn : managerState.turn;
    const currentTurn = (state) => typeof expectedTurn === "string" && expectedTurn.length > 0 &&
      state.turn === expectedTurn && (!codexManager || expectedTurn === event.turn_id);
    const defaultShell = shellInput.shell === undefined && shellInput.login === undefined;
    const defaultPosix = !windows && !nativeWindowsShell && defaultShell;
    const githubDefaultShell = defaultShell && !conflictingCommands;
    const commands = rawCommands.map((value) => shellSource(value, nativeWindowsShell));
    const codexInvocationsByCommand = commands.map((parsed) => readCodexExecCalls(parsed, nativeWindowsShell, callCwd));
    const codexInvocations = codexInvocationsByCommand.flat();
    const codexCall = codexInvocations.find((call) => call.dispatch && !call.info);
    const windowsBookkeepingShell = workbenchWindows;
    const shellPolicy = (index, useDefaultShell) => {
      const command = rawCommands[index] ?? "";
      const invocations = codexInvocationsByCommand[index];
      const standaloneCodex = useDefaultShell && invocations?.length === 1 ? invocations[0] : undefined;
      const codexReview = standaloneCodex?.dispatch && !standaloneCodex.info && standaloneCodex.clean &&
        !standaloneCodex.unsafeSandbox && !standaloneCodex.uncertain && standaloneCodex.sandbox === "read-only" &&
        standaloneCodex.brief?.trim();
      const codexHelp = standaloneCodex?.standalone && standaloneCodex.info;
      const literalHelp = shellTool && useDefaultShell &&
        (CHECKPOINT_ADD_HELP.test(command) || SHARE_TRANSFER_HELP.test(command));
      const checkpoint = shellTool && (CHECKPOINT_READ.test(command) || (defaultPosix
        ? CHECKPOINT_ADD_POSIX.test(command) || CHECKPOINT_WITH_OWNER_COMMA.test(command)
        : CHECKPOINT_ADD_LITERAL.test(command)));
      const escalation = isShell && ESCALATION_JSON_LITERAL.test(command) && !ESCALATION_HELP_OR_SEND.test(command);
      const bookkeeping = shellTool && defaultShell &&
        isOstromBookkeeping(command, checkpoint, windowsBookkeepingShell, powerShell);
      const standaloneProgram = nativeWindowsShell ? WINDOWS_STANDALONE.exec(command)?.[1].toLowerCase()
        : isShell ? STANDALONE_SHELL.exec(command)?.[1] : undefined;
      const githubRead = shellTool && isOneShotGithubRead(command, windows || nativeWindowsShell, useDefaultShell);
      const shellWrite = shellTool && !codexReview && !codexHelp && !literalHelp && (nativeWindowsShell
        ? !WINDOWS_READS.has(standaloneProgram) && !isReadOnlyWorkbenchCommand(command, nativeWindowsShell) &&
          !(useDefaultShell && workbench[index]?.kind === "read") &&
          !((GITHUB_API_PREFIX.test(command) || /^[ \t]*gh[ \t]+(?:pr|issue|run)[ \t]/.test(command)) && githubRead)
        : mutatingBash(commands[index], false, useDefaultShell));
      return { codexReview, literalHelp, checkpoint, escalation, bookkeeping, standaloneProgram, githubRead, shellWrite };
    };
    const primaryShell = shellPolicy(0, githubDefaultShell);
    const { codexReview, literalHelp, checkpoint, escalation: escalationJson, bookkeeping: ostromBookkeepingCandidate,
      shellWrite } = primaryShell;
    const managerShellAuthority = mainLoop && !workerContext && event.agent_id == null && event.agent_type == null &&
      currentTurn(managerState);
    const managerShellException = (checkpoint || escalationJson || ostromBookkeepingCandidate) &&
      !conflictingCommands && managerShellAuthority &&
      (host !== "claude" || !thread || topLevelT3Thread(await t3Thread(thread)));
    const managerCheckpointCommand = checkpoint && managerShellException;
    const managerOstromBookkeepingCommand = ostromBookkeepingCandidate && managerShellException;
    const managerEscalationCommand = escalationJson && managerShellException;
    if (checkpoint && !managerCheckpointCommand) observe(RULE.ostromCheckpoint, "default");
    if ((!checkpoint && !escalationJson && !literalHelp && shellTool && CHECKPOINT_ADDRESS.test(shellCommand)) ||
        (conflictingCommands && typeof shellInput.cmd === "string" && CHECKPOINT_ADDRESS.test(shellInput.cmd))) {
      observe(RULE.ostromCheckpoint, "default", CHECKPOINT_LITERAL_REASON);
    }
    const shareCommands = literalHelp ? [] : commands.filter((value) => mentionsShareTransfer(value, nativeWindowsShell));
    if (shareCommands.length) {
      protectedEvaluation = RULE.shareSafety;
      if (await readOnlyWorker(workers, event, agy, agyManager, workerThread)) {
        emitPreToolUse("deny", READ_ONLY_WRITE_REASON, RULE.readOnlyWorker);
        return;
      }
      for (const value of shareCommands) {
        const share = standaloneShare(value.source);
        if (!share) observe(RULE.managerSharePath, "default", SHARE_COMMAND_REASON);
        else if (!windows) {
          const [denial, shareRule] = sharePathOutcome(share, callCwd, workers, observe);
          if (denial) {
            emitPreToolUse("deny", denial, shareRule);
            return;
          }
        }
      }
      protectedEvaluation = undefined;
    }
    const oneShot = !conflictingCommands && shellTool && ONE_SHOT_CALL.exec(shellCommand);
    if (oneShot || commands.some((value) => mentionsOneShotCall(value, nativeWindowsShell))) {
      try {
        if (oneShot && event.agent_id == null && event.agent_type == null &&
            shellInput.run_in_background !== true && shellInput.Blocking !== false) {
          const { authorizedOneShot } = await import("../../workbench-setup/scripts/run-once.mjs");
          if (await authorizedOneShot(workers.file, oneShot[1], { readWorkers: workers.read })) {
            if (agy) emitPreToolUse("allow");
            return;
          }
        }
      } catch {
        observe(RULE.policyError, "monitored");
      }
      // The admission denial is final. Collect independent advice without evaluating dispatches or job claims.
      for (const value of commands) {
        try {
          observeGithubPolling(value, nativeWindowsShell, observe);
        } catch {
          observe(RULE.policyError, "monitored");
        }
      }
      emitPreToolUse("deny", "Use a standalone `agent-workbench ops run-once <job-id>` call in the foreground " +
        "from an eligible T3 Worker for an unexpired job registered to this host and parent thread.", RULE.oneShotJob);
      return;
    }
    const shellEvent = { ...event, cwd: callCwd };
    const isEdit = (agy ? AGY_EDITS : NATIVE_EDITS).has(tool);
    const agyManagementTool = agy && (tool === "manage_task" || tool === "manage_subagents");
    const agyActions = agyManagementTool ? [args.Action, args.action].filter((action) => action !== undefined) : [];
    const [agyAction] = agyActions;
    const agyManagementRead = agyActions.length === 1 &&
      (agyAction === "list" || (tool === "manage_task" && agyAction === "status"));
    const agyManagementWrite = agyManagementTool && !agyManagementRead;
    const agyStateWrite = agyManagementWrite;
    const isPatch = codex && tool === "apply_patch";
    const assignedReadOnly = () => readOnlyWorker(workers, event, agy, agyManager, workerThread);
    let protectedPaths;
    const writesProtectedPath = (kind) => {
      const baseCwd = typeof event.cwd === "string" ? event.cwd : callCwd;
      const matches = (...values) => (protectedPaths ??= protectedPolicyPaths(workers.file, os.homedir(), baseCwd, workers.read))[kind](...values);
      return isPatch
        ? patchPaths(typeof args === "string" ? args : shellInput.command)?.some((file) => matches(file, callCwd))
        : isEdit ? [shellInput.file_path, shellInput.notebook_path, shellInput.TargetFile, shellInput.Path, shellInput.path]
          .some((file) => matches(file, callCwd, true))
          : commands.some((value) => shellWritesProtectedPath(value, callCwd, matches, nativeWindowsShell, true));
    };
    const launchesCodex = agy ? codexInvocations.some((call) => !call.info) : codexCall && !codexReview;
    if ((isEdit || agyStateWrite || isPatch || shellWrite || conflictingCommands || launchesCodex) &&
        await assignedReadOnly()) {
      [decision, reason, rule] = ["deny", agy && codexReview
        ? `${READ_ONLY_WRITE_REASON} The hook cannot verify that this Codex launch disables MCP. Ask your Manager to dispatch a read-only reviewer.`
        : READ_ONLY_WRITE_REASON, RULE.readOnlyWorker];
    } else if (writesProtectedPath("exceptions")) [decision, reason, rule] = ["deny", EXCEPTION_WRITE_REASON, RULE.exceptionState];
    else if (writesProtectedPath("jobs")) {
      [decision, reason, rule] = ["deny", "Agent tools cannot change the installed one-shot job policy, registry, or claims.", RULE.oneShotState];
    } else if (writesProtectedPath("config")) {
      [decision, reason, rule] = ["deny", "Agent tools cannot change installed credentials, grants, or trusted harness configuration.", RULE.protectedConfig];
    }
    for (const value of commands) {
      const violation = classifyBash(value, callCwd, nativeWindowsShell, observe);
      // Continue collecting shell advisories while keeping the first blocking decision.
      if (!decision && violation) [decision, reason, rule] = ["deny", ...violation];
    }
    const commandApprovals = conflictingCommands ? commands.map(() => new Map()) : [];
    for (const [index, invocations] of codexInvocationsByCommand.entries()) {
      const recordApproval = !conflictingCommands ? useApproval : (rule, group, reference) => {
        // Two missing references cannot establish a common approval.
        if (reference) commandApprovals[index].set(`${rule}|${reference}`, [rule, group, reference]);
      };
      for (const call of invocations) {
        try {
          const dispatch = codexExecDispatch(call, workers, shellEvent, observe, recordApproval);
          if (!decision && dispatch[0]) [decision, reason, rule] = dispatch;
        } catch {
          observe(RULE.policyError, "monitored", "Could not evaluate part of the AWB policy.");
          if (!decision) [decision, reason, rule] = ["deny", "Could not verify this protected action.", RULE.workerConfig];
        }
      }
    }
    if (!decision && commandApprovals.length === 2) {
      const [first, second] = commandApprovals;
      for (const [key, approval] of first) {
        if (second.has(key)) useApproval(...approval);
      }
    }
    if (decision) {
      emitPreToolUse(decision, reason, rule);
      return;
    }
    const normalizedTool = typeof tool === "string" ? tool.replaceAll("-", "_") : tool;
    const canonicalTool = codex && typeof normalizedTool === "string"
      ? normalizedTool.replace(/^mcp__t3_code_direct__/, "mcp__t3_code__") : normalizedTool;
    const isSecretRequest = /^(?:mcp__t3_code(?:_direct)?__)?request_secret$/.test(canonicalTool);
    const isEnvironmentLink = /^(?:mcp__t3_code(?:_direct)?__)?t3_environment_(?:un)?link$/.test(canonicalTool);
    const nativeAuthority = async () => mainLoop && !workerContext &&
      (host !== "claude" || (isSessionId(event.session_id) &&
        (!thread || topLevelT3Thread(await claudeNativeThread()))));
    if ((isSecretRequest || isEnvironmentLink) && !await nativeAuthority()) {
      if (isEnvironmentLink) {
        emitPreToolUse("deny", "Workers cannot link or unlink environments. Report the needed machine to your Manager.", RULE.workerEnvironmentLink);
      } else {
        emitPreToolUse("deny", "Only Managers can request secrets from the user. Report which secret is needed to your Manager.", RULE.workerSecret);
      }
      return;
    }
    const isDelegateTask = /^mcp__t3_code(?:_direct)?__delegate_task$/.test(normalizedTool);
    const rawPreviewTool = browserToolName(tool);
    const previewTool = rawPreviewTool?.replace(/^t3_/, "");
    const auditPreview = !routed || auditedRoute;
    const browserWorker = (state) => workerContext || !mainLoop || !currentTurn(state);
    if (previewTool === "preview_status") {
      if (auditPreview) {
        auditBrowserCall(stateFile, event, inputObject(args), managerState.botProfile, "status", null, browserWorker(managerState));
      }
      if (agy) emitPreToolUse("allow");
      return;
    }
    const isScheduleTask = /^mcp__t3_code(?:_direct)?__schedule_task$/.test(canonicalTool);
    const isScheduledRun = /^mcp__t3_code(?:_direct)?__run_scheduled_task_now$/.test(canonicalTool);
    const isScheduleDelete = /^mcp__t3_code(?:_direct)?__delete_scheduled_task$/.test(canonicalTool);
    const isThreadLaunch = /^mcp__t3_code(?:_direct)?__t3_thread_launch$/.test(normalizedTool);
    const isThreadConfigure = /^mcp__t3_code(?:_direct)?__t3_thread_configure$/.test(normalizedTool);
    const isCreateThreads = /^mcp__t3_code(?:_direct)?__create_threads$/.test(normalizedTool);
    const isPrWatch = canonicalTool === "watch_pull_request" || canonicalTool === "mcp__t3_code__watch_pull_request";
    const isLocalWakeup = ["CronCreate", "ScheduleWakeup"].includes(tool) || (tool === "Skill" && args?.skill === "loop");
    const isNativeSchedule = agy && tool === "schedule";
    const automation = shellAutomation(commands, nativeWindowsShell);
    const isLocalAutomation = isLocalWakeup || isNativeSchedule || automation.schedule || automation.persistent || automation.hostJob;
    const input = inputObject(args);
    const pauseOnly = isScheduleTask && input.enabled === false && typeof input.scheduledTaskId === "string" &&
      input.scheduledTaskId.trim() && Object.keys(input).every((key) => SCHEDULE_PAUSE_KEYS.has(key));
    const writesSchedule = (isScheduleTask && !pauseOnly) || isScheduledRun;
    let scheduleKey;
    if (isScheduleTask || isScheduledRun || isScheduleDelete || isLocalAutomation) {
      protectedEvaluation = RULE.workerAutomation;
      const caller = agy ? agyThread : codex ? codexThread : await claudeNativeThread();
      const mappedWorker = caller?.relationship === "subagent" ? caller : workerThread;
      if (await readOnlyWorker(workers, event, agy, agyManager, mappedWorker)) {
        [decision, reason, rule] = ["deny", READ_ONLY_WRITE_REASON, RULE.readOnlyWorker];
      } else if (!pauseOnly && !isScheduleDelete) {
        const manager = mainLoop && !workerContext && (host !== "claude" || registeredClaudeManager(workers, event, caller));
        if (automation.hostJob && readBaseConfig(workers).policy?.one_shot_jobs?.some(({ host }) => host === os.hostname().split(".")[0])) {
          [decision, reason, rule] = ["deny", "Use the registered one-shot runner so this host can apply resource limits.", RULE.hostJobAdmission];
        } else if (!manager || (writesSchedule && !topLevelT3Thread(caller))) {
          const knownWorker = caller?.relationship === "subagent" || event.agent_id != null ||
            event.agent_type != null || managerState.worker;
          role = knownWorker ? "worker" : "unknown";
          observe(knownWorker ? RULE.workerPersistentAutomation : RULE.unknownAutomation, "monitored");
          [decision, reason, rule] = ["deny", "Only registered Managers can create, change, enable, or trigger schedules or persistent automation. Ask your Manager to schedule the work.", RULE.workerAutomation];
        } else if (writesSchedule) {
          [decision, reason, rule, scheduleKey] = await checkT3Schedule(input, caller, thread, isScheduledRun, observe);
          if (!decision && isScheduleTask && differsFromSchedulePreference(workers, event, input, caller.threadId)) {
            observe(RULE.schedule, "default");
          }
        } else {
          observe(RULE.scheduleAuthority, "monitored", undefined, { schedule_operation: "local" });
          const state = caller && await t3ScheduleSnapshot(caller.threadId);
          if (caller && !state) [decision, reason, rule] = ["deny", "Could not verify the current T3 run.", RULE.scheduleScope];
          else if (state?.scheduledRun) [decision, reason, rule] = ["deny", SCHEDULE_LOOP_REASON, RULE.scheduleLoop];
          if (isNativeSchedule) observe(RULE.schedule, "default", "Prefer T3 schedule_task for a reliable wakeup while no turn is active.");
        }
      }
      protectedEvaluation = undefined;
    }
    if (isThreadLaunch || isCreateThreads || isThreadConfigure) {
      protectedEvaluation = RULE.workerConfig;
      const input = inputObject(args);
      if (await assignedReadOnly()) [decision, reason, rule] = ["deny", READ_ONLY_WRITE_REASON, RULE.readOnlyWorker];
      else if (!isThreadConfigure || Object.hasOwn(input, "modelSelection")) {
        const selection = inputObject(input.modelSelection);
        const selections = isCreateThreads ? (Array.isArray(input.threads) ? input.threads : []).map((entry) => ({
          ...inputObject(entry?.target), brief: entry?.prompt, runtimeMode: entry?.runtimeMode,
        })) : [{ environmentId: input.environmentId, projectId: input.projectId, model: selection.model,
          provider: selection.provider, brief: isThreadLaunch ? input.message : undefined, runtimeMode: input.runtimeMode }];
        if (!isThreadConfigure && (!selections.length || selections.some(({ environmentId, projectId, model }) =>
          ![environmentId, projectId, model].every((value) => typeof value === "string" && value.trim())))) {
          observe(RULE.threadLaunch, "default");
        }
        observe(RULE.threadLaunchAuthority, "monitored");
        const config = workerProfile(workers, event);
        const caller = selections.some(({ model }) => model == null) || (isThreadConfigure && input.threadId == null)
          ? agyThread ?? codexThread ?? await t3Thread(thread) : undefined;
        for (const { model, provider, runtimeMode, brief } of selections) {
          const threadId = isThreadConfigure && (input.threadId ??
            (input.environmentId == null ? caller?.threadId : undefined));
          const effectiveModel = isThreadConfigure ? model : model ?? caller?.model;
          const selection = threadModelDecision(config, effectiveModel, brief, { threadId, provider, runtimeMode }, observe, useApproval);
          if (!decision && selection[0]) [decision, reason, rule] = selection;
        }
      }
      protectedEvaluation = undefined;
    } else if (isPrWatch) {
      if (!hasPrWatchTarget(args)) observe(RULE.prWatchTarget, "default");
      if (workerContext) observe(RULE.workerAutomation, "default");
      if (matchesPrWatchStatusRule(args)) observe(PR_WATCH_STATUS_RULE.id, "default", PR_WATCH_STATUS_RULE.reason);
    }
    const workLimit = agy ? 8 : 5;
    const wrappedSend = routed?.name === "t3_thread_send" ? routed : undefined;
    const nativeSend = /^(?:mcp__t3_code(?:_direct)?__)?t3_thread_send$/.test(normalizedTool);
    const claudeCaller = nativeSend && host === "claude" ? await t3Thread(thread) : undefined;
    const claudeManagerSend = mainLoop && !workerContext && event.agent_id == null && event.agent_type == null &&
      topLevelT3Thread(claudeCaller);
    const enrolledSend = Boolean(nativeSend && (agyManager || codexManager || claudeManagerSend));
    const validWrappedSend = wrappedSend && validDeferredSend(wrappedSend.input, enrolledSend);
    if (!decision && mainLoop && !workerContext && currentTurn(managerState) && typeof tool === "string" &&
        !isStartupSkillRead(tool, args, typeof event.cwd === "string" ? event.cwd : process.cwd(), host) &&
        !isScheduleTask && !validWrappedSend && !COUNT_EXEMPT.test(previewTool ?? (codex ? canonicalTool : tool)) &&
        !OBSERVATION_COUNT_EXEMPT.test(tool) && !isLocalWakeup && (!agyManagementTool || agyManagementWrite) &&
        !await isObserverThread(workers, event, thread, agy ? undefined : codex ? codexNativeThread : claudeNativeThread) &&
        !managerOstromBookkeepingCommand) {
      let counted = false;
      let countedState;
      try {
        countedState = updateManagerState(stateFile, (current) => {
          if (!currentTurn(current) || (managerEscalationCommand && current.count >= workLimit)) return current;
          counted = true;
          return { ...current, count: current.count + 1 };
        });
      } catch {
        counted = false;
        observe(RULE.policyError, "monitored", "Could not update the Manager work count.");
      }
      if (counted && countedState.count > workLimit) {
        observe(RULE.managerWorkLimit, "monitored",
          `Manager call count is advisory (${countedState.count} counted calls, threshold ${workLimit}). Continue authorized work. Separate permission checks still apply.`,
          { event: "manager_turn_cap_exceeded", count: countedState.count, limit: workLimit, mode: "advisory",
            approved: countedState.approved, tool: !routed || auditedRoute ? tool : undefined, scope: "turn" });
      }
    }
    const managerEdit = mainLoop && !workerContext && ((isPatch && !isMemoryPatch(inputObject(args).command, callCwd)) ||
      ((isEdit || agyStateWrite) && !isMemoryEdit(agy ? inputObject(args).TargetFile :
        inputObject(args).file_path ?? inputObject(args).notebook_path, callCwd)));
    const needsShellApproval = (policy, command, managerException) => policy.shellWrite &&
      policy.standaloneProgram !== "ostrom-goal" && !policy.githubRead &&
      !(managerException && (policy.checkpoint || policy.bookkeeping || policy.escalation)) &&
      !shareCommands.length && !SHARE_HELP.test(command);
    const managerShellWrite = mainLoop && !workerContext && isShell &&
      needsShellApproval(primaryShell, shellCommand, managerShellException) &&
      (host !== "claude" || nativeWindowsShell || mutatingBash(commands[0], true, githubDefaultShell));
    // The counter may have found a new turn, and some grant users skip counting.
    const approvalState = previewTool || managerEdit || managerShellWrite ? readManagerState(stateFile) : managerState;
    const workApproved = currentTurn(approvalState) && approvalState.approved;
    const useManagerApproval = (rule, group) => useApproval(rule, group, approvalState.approval_ref);
    if (previewTool) {
      const input = inputObject(args);
      const browserIsWorker = browserWorker(approvalState);
      const privateBrowser = approvalState.botProfile || (previewTool === "preview_open" && isProfileId(input.profileId));
      if (!decision) {
        if (approvalState.invalidBrowser) {
          [reason, rule] = ["Could not verify the browser session assignment.", RULE.managerTurnGrant];
        } else if (privateBrowser) {
          protectedEvaluation = RULE.managerTurnGrant;
          [reason, rule] = previewDecision(previewTool, input,
            { ...approvalState, approved: !browserIsWorker && workApproved && await nativeAuthority() &&
              (host !== "claude" || claudeGrantMatchesTranscript(event, approvalState)) },
            stateFile, workers, event, useApproval) ?? [];
          protectedEvaluation = undefined;
        } else if (browserIsWorker) {
          observe(RULE.browserManager, "default");
          if (await assignedReadOnly() || previewTool !== "preview_open") {
            // Implicit tab selection can fall back to another session's tab.
            [reason, rule] = ["Use a fresh incognito session for public browser work.", RULE.browserState];
          } else if (input.profileId !== "incognito" || input.reuseExistingTab !== false ||
                     Object.hasOwn(input, "tabId") || Object.hasOwn(input, "target")) {
            [reason, rule] = ["Use a fresh incognito session for public browser work.", RULE.browserTab];
          }
        }
        if (reason) decision = "deny";
      }
      const profile = previewTool === "preview_open" && !decision && isProfileId(input.profileId)
        ? input.profileId : approvalState.botProfile;
      if (auditPreview) {
        auditBrowserCall(stateFile, event, input, profile, rawPreviewTool.replace(/^preview_/, ""), decision, browserIsWorker);
      }
    }
    if (managerEdit) {
      if (workApproved) useManagerApproval(RULE.managerEdit, "default");
      else observe(RULE.managerEdit, "default");
    }
    if (managerShellWrite) {
      if (!workApproved) observe(RULE.managerShellWrite, "default");
      else if (!conflictingCommands || (rawCommands.length === 2 && typeof command === "string" &&
        rawCommands.every((value, index) => needsShellApproval(shellPolicy(index, defaultShell), value, managerShellAuthority)))) {
        useManagerApproval(RULE.managerShellWrite, "default");
      }
    }
    if (wrappedSend && !isDict(wrappedSend.input)) {
      // The deferred adapter and T3 validate their schema. There is nothing safe to rewrite here.
      if (agy || warnings.length) emitPreToolUse("allow");
      return;
    }
    if (!decision && nativeSend) {
      const input = inputObject(args);
      const identity = t3Identity();
      let caller = agyThread ?? (codexThread?.threadId ? codexThread : undefined) ?? claudeCaller;
      if (codex && !codexTopLevel) {
        const mapped = await codexNativeThread();
        if (mapped?.threadId) caller = mapped;
      }
      if (!caller && (workerContext || !mainLoop)) caller = await t3Thread(thread);
      const sendingWorker = !mainLoop || workerContext || caller?.relationship === "subagent";
      const target = typeof input.threadId === "string" ? input.threadId.trim() : "";
      const { policy = {}, routing } = readBaseConfig(workers);
      const { chief_pm: chief } = policy;
      const environment = explicitSendEnvironment(input) || identity?.[0];
      const toChief = targetsInbox(chief, target, environment);
      const toInbox = targetsInbox(policy.inbox_intake?.coordinator, target, environment);
      const queueInbox = Boolean(policy.inbox_intake?.coordinator && (toChief || toInbox));
      const managerTarget = target && isManagerSendTarget(workers, event, input, target, caller);
      let parsed = readFooter(input.message, enrolledSend);
      const footerIssue = enrolledSend && enrolledFooterDenial(parsed);
      if (footerIssue) observe(RULE.wbMsgFooter, "default", footerIssue);
      if (footerIssue && parsed) parsed = undefined;
      let auditFailover = false;
      if (toChief && routing && ["chief", "failover"].some((key) =>
        Object.hasOwn(routing, key) && !Array.isArray(routing[key]))) {
        try {
          const { validateChiefRouting, chiefFailoverReason } = await import("../../workbench-setup/scripts/chief-routing.mjs");
          const { senders, audit } = validateChiefRouting(routing);
          if (!senders.some((address) => targetsInbox(address, caller?.threadId, identity?.[0]))) {
            auditFailover = audit && Boolean(chiefFailoverReason(input.message)) &&
              ["decision-request", "blocked", "alert"].includes(parsed?.fields.kind);
            if (!auditFailover) observe(RULE.chiefRouting, "default");
          }
        } catch {
          observe(RULE.policyError, "monitored");
        }
      }
      if (sendingWorker && target && input.mode !== "queue" && (queueInbox || managerTarget)) {
        role = "worker";
        emitPreToolUse("deny", 'Worker sends to a Manager must use mode: "queue" to preserve pending questions. Retry with mode: "queue".', RULE.workerSendMode);
        return;
      }
      const sender = enrolledSend
        ? (identity && caller?.threadId ? [identity[0], caller.threadId] : null)
        : queueInbox && identity ? [identity[0], caller?.threadId ?? identity[1]] : identity;
      const { eta, advisory } = resolveEta(input.message, parsed, sender);
      if (advisory) observe(RULE.wbMsgFooter, "default", advisory);
      const routine = await routineIntakeDenial(policy.rules, queueInbox, parsed?.fields.kind);
      const managerInboxResult = !sendingWorker && (toChief || toInbox) && parsed?.fields.kind === "result";
      const legacyAdmission = !toChief || sendingWorker || Boolean(chiefInboxAdmits(chief, parsed, eta, !queueInbox));
      if (routine || (!legacyAdmission && !managerInboxResult) ||
          (managerInboxResult && policy.manager_result_checkpoint === "ostrom" && !await resultCheckpointFallbackReason())) {
        observe(RULE.chiefInbox, "default", routine?.reason ?? CHECKPOINT_INBOX_REASON);
      }
      if (shadow) {
        try {
          const rosterChief = shadow.snapshot?.lanes.find((lane) => lane.state === "active" && lane.role === "chief_pm");
          const rosterTargetsChief = rosterChief?.thread === target && rosterChief.env === environment;
          if (toChief || rosterTargetsChief) {
            const rosterAdmission = !rosterTargetsChief || !shadow.rosterManager ||
              Boolean(chiefInboxAdmits(rosterChief, parsed, eta, !policy.inbox_intake?.coordinator, rosterChief.previous_threads));
            // Footer admission is advisory. Any later denial is a separate check.
            recordShadowIdentity(shadow.stateDirectory, "chief_footer", shadow.snapshot, rosterChief,
              legacyAdmission, rosterAdmission, true);
          }
        } catch {
          // Shadow evidence must not affect the live send.
        }
      }
      // The deferred adapter and native service validate inputs. Preserve invalid fields for native rejection.
      const shouldQueue = queueInbox && validSendMode(input.mode) && input.mode !== "queue";
      const defaultRequest = Boolean(!sendingWorker && managerTarget && !footerIssue);
      const needsStamp = Boolean(parsed || defaultRequest);
      let stamped;
      let updated;
      if (!wrappedSend || validWrappedSend) {
        const sendInput = shouldQueue ? { ...input, mode: "queue" } : input;
        if (needsStamp) {
          try {
            stamped = stampFooter(sendInput, workers.file ? path.dirname(workers.file) : null, sender,
              { parsed, eta, defaultRequest, enrolled: enrolledSend });
          } catch {
            observe(RULE.policyError, "monitored");
          }
          if (!stamped) observe(RULE.wbMsgFooter, "default");
        }
        updated = stamped || (shouldQueue ? sendInput : undefined);
      } else if (shouldQueue) {
        updated = { ...input, mode: "queue" };
      }
      if (updated?.message !== input.message && sender && target && !sendingWorker &&
          identity?.[1] === sender[1] && (input.environmentId === undefined || explicitSendEnvironment(input))) {
        const footer = readFooter(updated?.message);
        if (footer?.final) {
          try {
            updated.message = await shadowSignWbMsg(updated.message, {
              stateDirectory: policyStateDirectory(), harness: host, sender,
              recipient: [explicitSendEnvironment(input) || identity[0], target],
              footerEnd: footer.match.index + footer.match[0].length,
              observeCaller: host === "claude" ? claudeNativeThread : () => caller,
            });
          } catch {
            observe(RULE.policyError, "monitored");
          }
        }
      }
      if (auditFailover && stamped && (!queueInbox || stamped.mode === "queue")) {
        try {
          audit.required({
            rule: RULE.chiefFailover, group: "default", outcome: "override",
            decision: "exception-used", origin: "user", scope: "host",
          });
        } catch {
          emitPreToolUse("deny", "Could not record the Chief PM failover audit event. Send through the Coordinator.", RULE.chiefFailover);
          return;
        }
      }
      if (updated) {
        const overwrite = Object.fromEntries(Object.entries(updated).filter(([key, value]) => value !== input[key]));
        emitRoutedUpdate(updated, overwrite);
      } else if (agy || warnings.length) {
        emitPreToolUse("allow");
      }
      return;
    }
    if (!decision && isDelegateTask) {
      protectedEvaluation = RULE.workerConfig;
      const input = inputObject(args);
      const result = checkDelegation(workers, event, input, {
        stampRole: agy || mainLoop, codex, agy, assignedReadOnly: await assignedReadOnly(), observe, useApproval,
      });
      if (result.decision) ({ decision, reason, rule } = result);
      else {
        await observeWorkerDispatch(audit, event, normalizedTool, workers);
        if (Object.keys(result).length) {
          emitRoutedUpdate({ ...input, ...result }, result);
          return;
        }
      }
    } else if (!decision && tool === "spawn_agent") {
      protectedEvaluation = RULE.workerConfig;
      const input = inputObject(args);
      const { model, message, reasoning_effort, agent_type: agentType } = input;
      if (await assignedReadOnly()) [decision, reason, rule] = ["deny", READ_ONLY_WRITE_REASON, RULE.readOnlyWorker];
      else [decision, reason, rule] = workerDispatch(workers, event, { model, brief: message, role: agentType }, observe, useApproval);
      if (!decision && codex) {
        const { tier } = delegateTier(workers.read, event, { model }, false);
        const result = preferredCodexEffort(tier, reasoning_effort, true);
        if (result.override) observe(RULE.workerEffort, "default");
        if (result.effort) {
          emitUpdate({ ...input, reasoning_effort: result.effort });
          return;
        }
      }
    } else if (!decision && agy && AGY_SUBAGENTS.has(tool)) {
      protectedEvaluation = RULE.workerConfig;
      if (await assignedReadOnly()) [decision, reason, rule] = ["deny", READ_ONLY_WRITE_REASON, RULE.readOnlyWorker];
      else [decision, reason, rule] = ["deny", "Could not verify the model or permissions of a native Antigravity child. Dispatch with T3 delegate_task.", RULE.workerConfig];
    } else if (!decision && (tool === "Agent" || tool === "Task")) {
      protectedEvaluation = RULE.workerConfig;
      const { subagent_type: subagentType, model, prompt, isolation } = inputObject(args);
      const usesNamed = !INHERITING_AGENT_TYPES.has(subagentType) && subagentType !== "fork";
      if (model && usesNamed) observe(RULE.modelOverride, "default", MODEL_OVERRIDE);
      if (await assignedReadOnly()) [decision, reason, rule] = ["deny", READ_ONLY_WRITE_REASON, RULE.readOnlyWorker];
      else [decision, reason, rule] = workerDispatch(workers, event, {
        model, named: usesNamed ? subagentType : undefined, brief: prompt, isolation,
        protectedCall: typeof subagentType === "string" && subagentType.endsWith("-review"),
      }, observe, useApproval);
    }
    if (!decision && scheduleKey) emitRoutedUpdate({ ...input, clientRequestId: scheduleKey }, { clientRequestId: scheduleKey });
    else if (decision || agy || warnings.length) emitPreToolUse(decision ?? "allow", reason, rule);
  } catch (error) {
    approvalsEvaluated = false;
    if (rule === RULE.operatorCommand && decision === "deny") {
      emitPreToolUse(decision, reason, rule);
      return;
    }
    audit.context.outcome = "error";
    if (!(error instanceof SyntaxError) || event) {
      observe(RULE.policyError, "monitored", "Could not evaluate part of the AWB policy.");
      if (decision) emitPreToolUse(decision, reason, rule);
      else if (protectedEvaluation) emitPreToolUse("deny", "Could not verify this protected action.", protectedEvaluation);
      else emitPreToolUse("allow");
    }
  } finally {
    audit.finish({ approvalsEvaluated });
  }
}

main();
