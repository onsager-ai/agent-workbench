import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { denialLane } from "./denial-metadata.mjs";

const SCHEMA = "awb-hook/v1";
const unavailable = { source_kind: null, source_revision: null, linkage_status: "unavailable" };
const source = (source_kind, linkage_status, source_revision = SCHEMA) =>
  ({ source_kind, source_revision, linkage_status });
const credentialPrefix = /^(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA[A-Z0-9]{16}$|eyJ[^.]*\.eyJ)/i;
const identifier = (value, pattern = /^[A-Za-z0-9_.:-]{1,128}$/) =>
  typeof value === "string" && value.length <= 128 && pattern.test(value) &&
    !/[\r\n]/.test(value) && !credentialPrefix.test(value) ? value : null;
const toolName = (value) => identifier(value, /^[A-Za-z0-9_-]{1,128}$/);

const receipt = /^[0-9a-f]{8}:[1-9]\d{0,15}$/;
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const threadRef = new RegExp(`^t3-thread:(${uuid}):(${uuid})$`);
const threadLink = new RegExp(`^t3-thread://v2/(${uuid})/(${uuid})$`);

function decisionReference(value) {
  if (typeof value !== "string" || value.length > 128 || /[\r\n\u2028\u2029]/.test(value)) return null;
  const ref = value.toLowerCase();
  const ordinal = /^decision(?::| #?)([1-9]\d{0,15})$/.exec(ref)?.[1];
  if (ordinal) return `decision:${ordinal}`;
  if (receipt.test(ref) || threadRef.test(ref)) return ref;
  const thread = threadLink.exec(ref);
  return thread ? `t3-thread:${thread[1]}:${thread[2]}` : null;
}

export function approvalReference(text, lines) {
  const [first, second] = text.matchAll(lines);
  if (!first) return undefined;
  if (second) return null;
  const citation = first[1].trimEnd();
  const link = /^(?:<([^<>]+)>|\[[^\[\]]*\]\(([^()]+)\))$/.exec(citation);
  return decisionReference(link ? link[1] ?? link[2] : citation);
}

function namespace(tool, t3Wrapper) {
  if (t3Wrapper || /^mcp_t3-code_/.test(tool)) return "t3_code";
  const server = /^mcp__([A-Za-z0-9_-]+?)__/.exec(tool)?.[1];
  if (["t3-code", "t3_code", "t3-code-direct", "t3_code_direct"].includes(server)) return "t3_code";
  if (server) return toolName(server);
  if (tool && !tool.startsWith("mcp_") && tool !== "call_mcp_tool") return "native";
  return null;
}

export function readMetadataPrefix(file, limit) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) return "";
    const data = Buffer.alloc(limit);
    return data.toString("utf8", 0, fs.readSync(fd, data, 0, data.length, 0));
  } finally {
    fs.closeSync(fd);
  }
}

function release() {
  try {
    const cli = new URL("../../workbench-setup/scripts/workbench.mjs", import.meta.url);
    return /^export const RELEASE = "(\d+\.\d+\.\d+)";\r?$/m.exec(readMetadataPrefix(cli, 4096))?.[1] ?? null;
  } catch {
    // Standalone skill installs may omit the setup CLI.
    return null;
  }
}

export function createHookAudit(host, append, { policyRevision = () => null, t3Environment = () => null } = {}) {
  const harness = ["claude", "codex", "antigravity", "copilot"].includes(host) ? host : "unknown";
  const invocationId = randomUUID();
  const time = new Date().toISOString();
  const pending = [];
  const recorded = new Set();
  const approvals = new Map();
  const context = { outcome: "unknown" };
  let captured = {};
  let version;

  function capture(event, copilotClaudeFormat = false) {
    const agy = harness === "antigravity";
    const copilot = harness === "copilot";
    const nativeTool = agy ? event.toolCall?.name : copilot && !copilotClaudeFormat ? event.toolName : event.tool_name;
    const hookEvent = agy && event.hookEventName === "PreInvocation" ? "PreInvocation"
      : agy || copilot ? "PreToolUse" : event.hook_event_name ?? "PreToolUse";
    const toolEvent = hookEvent === "PreToolUse" || hookEvent === "PostToolUse";
    captured = {
      lane: identifier(denialLane(event.cwd, os.homedir())),
      tool: toolEvent ? toolName(nativeTool) : null,
      hook_event: ["PreToolUse", "PostToolUse", "UserPromptSubmit", "PreInvocation", "Stop"].includes(hookEvent) ? hookEvent : null,
      harness_session_id: identifier(agy ? event.conversationId : copilot && !copilotClaudeFormat ? event.sessionId : event.session_id),
      turn_id: harness === "codex" ? identifier(event.turn_id) : null,
      call_id: toolEvent && !copilot ? identifier(agy ? event.toolCall?.id : event.tool_use_id) : null,
      parent_call_id: toolEvent && harness === "codex" ? identifier(event.parent_tool_use_id) : null,
    };
    context.outcome = hookEvent === "PreToolUse" ? "allow" : captured.hook_event ? "observed" : "unknown";
  }

  function metadata() {
    if (version === undefined) version = release();
    const tool = captured.tool ?? null;
    const lane = captured.lane ?? null;
    const nativeT3 = context.nativeT3;
    const ambientThread = identifier(context.ambientThread);
    const thread = nativeT3 ? identifier(nativeT3.threadId) : ambientThread;
    const environment = thread ? identifier(t3Environment()) : null;
    const laneId = environment && nativeT3?.threadId && thread ? identifier(context.laneId) : null;
    const revision = policyRevision();
    const toolNamespace = namespace(tool, context.t3Wrapper);
    const native = source("hook_stdin", "native");
    const t3Projection = source("t3_provider_projection", nativeT3?.ambiguous ? "ambiguous" : "verified", "v2");
    return {
      schema: SCHEMA,
      invocation_id: invocationId,
      time,
      machine: identifier(os.hostname()),
      host: harness,
      harness,
      lane,
      lane_id: laneId,
      tool,
      tool_namespace: toolNamespace,
      awb_version: version,
      hook_event: captured.hook_event ?? null,
      origin_id: null,
      harness_session_id: captured.harness_session_id ?? null,
      turn_id: captured.turn_id ?? null,
      call_id: captured.call_id ?? null,
      parent_call_id: captured.parent_call_id ?? null,
      t3_environment_id: environment,
      t3_thread_id: thread,
      t3_run_id: null,
      policy_revision: revision,
      provenance: {
        invocation_id: source("hook_runtime", "verified"),
        harness: harness === "unknown" ? unavailable : source("hook_registration", "verified"),
        origin_id: unavailable,
        lane: lane ? source("workspace_label", "ambient_hint") : unavailable,
        lane_id: laneId ? source("roster_snapshot", "verified", String(context.rosterGeneration)) : unavailable,
        harness_session_id: captured.harness_session_id ? native : unavailable,
        turn_id: captured.turn_id ? native : unavailable,
        call_id: captured.call_id ? native : unavailable,
        parent_call_id: captured.parent_call_id ? native : unavailable,
        t3_environment_id: environment ? source("t3_environment_file", nativeT3 ? "verified" : "ambient_hint", null) : unavailable,
        t3_thread_id: nativeT3?.ambiguous || (nativeT3 && thread) ? t3Projection
          : thread ? source("t3_environment_variable", "ambient_hint", null) : unavailable,
        t3_run_id: unavailable,
        tool_namespace: toolNamespace ? source("hook_tool_adapter", "native") : unavailable,
        policy_revision: revision ? source("compiled_workers", "verified", revision) : unavailable,
      },
    };
  }

  function ruleRow(base, { rule = null, group, outcome, tool, ...details }) {
    return {
      ...base, ...details, event_kind: "rule", rule, group, outcome,
      tool: toolName(tool) ?? base.tool ?? (outcome === "block" ? "unknown" : null),
    };
  }

  // Delaying optional writes lets early matches carry the same policy digest and
  // identity as the rest of the invocation. Required writes keep their ordering.
  function flush(includeInvocation) {
    if (!includeInvocation && !pending.length) return;
    try {
      const base = metadata();
      try {
        if (pending.length) append(pending.map((row) => ruleRow(base, row)));
      } finally {
        if (includeInvocation) {
          append([{ ...base, event_kind: "invocation", rule: null, group: null, outcome: context.outcome }]);
        }
      }
    } catch {
      // Metadata I/O must not change a hook decision.
    } finally {
      pending.length = 0;
    }
  }

  return {
    context,
    capture,
    rule: (record) => pending.push(record),
    advisory(rule, group, details) {
      const match = `${group}:${rule}`;
      if (recorded.has(match)) return;
      recorded.add(match);
      pending.push({ ...details, rule, group, outcome: group === "default" ? "override" : "warn", decision: "would-deny" });
    },
    approvalUsed(rule, group, reference, tool) {
      const decision_ref = decisionReference(reference);
      approvals.set(`${rule}|${decision_ref ?? ""}`, { rule, group, outcome: "override", decision: "approval-used", decision_ref, tool });
    },
    required(record) {
      flush(false);
      append([ruleRow(metadata(), record)]);
    },
    finish({ approvalsEvaluated = true } = {}) {
      if (approvalsEvaluated && context.outcome === "allow") {
        for (const approval of approvals.values()) pending.push(approval);
      }
      flush(true);
    },
  };
}
