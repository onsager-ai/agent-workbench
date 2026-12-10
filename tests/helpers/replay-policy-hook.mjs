import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workerBundle } from "../../skills/workbench-setup/scripts/workbench.mjs";

const script = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const maxFixtureBytes = 256 * 1024;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonblank = (value) => typeof value === "string" && value.trim() && !value.includes("\0");
const sessionId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const shellTools = new Set(["Bash", "PowerShell", "powershell", "exec_command"]);
const editTools = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const nativeTools = new Set(["Agent", "Task", "spawn_agent", "request_secret", "watch_pull_request"]);
const failure = (error) => ({ error });

function readFixture() {
  const buffer = Buffer.alloc(maxFixtureBytes + 1);
  let size = 0;
  while (size < buffer.length) {
    const bytes = fs.readSync(0, buffer, size, buffer.length - size, null);
    if (bytes === 0) return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
    size += bytes;
  }
  throw new Error("fixture too large");
}

function validate(fixture) {
  if (!object(fixture) || !object(fixture.event)) return "malformed";
  if (fixture.context === undefined) return "missing-context";
  if (!object(fixture.context) || Object.keys(fixture).some((key) => !["context", "event"].includes(key))) return "malformed";
  const { context, event } = fixture;
  const { host, role, approved, workCount } = context;
  if (host === undefined || role === undefined || event.cwd === undefined || event.session_id === undefined) return "missing-context";
  if (Object.keys(context).some((key) => !["host", "role", "approved", "workCount"].includes(key)) ||
      !["claude", "codex"].includes(host) || !["manager", "worker", "standalone"].includes(role) ||
      (role === "standalone" && host !== "codex")) return "unsupported";
  if (!sessionId(event.session_id) || !nonblank(event.cwd) || !path.posix.isAbsolute(event.cwd)) return "malformed";
  if (!nonblank(event.hook_event_name) || !nonblank(event.tool_name)) return "malformed";
  if (event.hook_event_name !== "PreToolUse") return "unsupported";
  const tool = event.tool_name;
  if (!shellTools.has(tool) && !editTools.has(tool) && !nativeTools.has(tool) && tool !== "apply_patch" &&
      !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(tool)) return "unsupported";
  if ((tool === "exec_command" || tool === "apply_patch") && host !== "codex") return "unsupported";
  if (!object(event.tool_input) && !(host === "codex" && tool === "apply_patch" && nonblank(event.tool_input))) return "malformed";
  for (const key of ["agent_id", "agent_type", "model", "turn_id"]) {
    if (event[key] != null && !nonblank(event[key])) return "malformed";
  }
  const workerMarkers = Boolean(event.agent_id || (host === "codex" && event.agent_type));
  if (role === "worker" && !workerMarkers) return "missing-context";
  if (role !== "worker" && (event.agent_id != null || event.agent_type != null)) return "malformed";
  if (role === "manager") {
    if (approved === undefined || workCount === undefined || !event.turn_id) return "missing-context";
    if (typeof approved !== "boolean" || !Number.isSafeInteger(workCount) || workCount < 0) return "malformed";
  } else if (approved !== undefined || workCount !== undefined) return "malformed";

  const input = event.tool_input;
  if (shellTools.has(tool) && !nonblank(tool === "exec_command" ? input.command ?? input.cmd : input.command)) return "malformed";
  if (editTools.has(tool) && !nonblank(input.file_path ?? input.notebook_path)) return "malformed";
  for (const field of ["workdir", "Cwd"]) {
    if (input[field] != null && input[field] !== event.cwd) return "unsupported";
  }
}

function run(fixture, root) {
  const { context, event } = fixture;
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const state = path.join(home, ".local/state/agent-workbench");
  const workers = path.join(state, "workers.json");
  fs.mkdirSync(workspace);
  fs.mkdirSync(state, { recursive: true });
  const bundle = workerBundle(script("../../skills/orchestrate-harnesses/workers.yml"), [], home);
  fs.writeFileSync(workers, JSON.stringify(bundle));
  if (context.role === "manager") {
    const turns = path.join(state, "manager-turns");
    fs.mkdirSync(turns);
    fs.writeFileSync(path.join(turns, event.session_id + ".json"), JSON.stringify({
      worker: false, count: context.workCount, approved: context.approved, turn: event.turn_id,
    }));
    if (context.host === "codex") {
      fs.writeFileSync(path.join(state, "codex-managers.json"), JSON.stringify({ sessions: [event.session_id] }));
    }
  }

  const { hook_event_name, tool_name, session_id, agent_id, agent_type, model, turn_id } = event;
  const tool_input = object(event.tool_input) ? { ...event.tool_input } : event.tool_input;
  for (const field of ["workdir", "Cwd"]) {
    if (object(tool_input) && tool_input[field] === event.cwd) tool_input[field] = workspace;
  }
  const payload = { hook_event_name, tool_name, tool_input, session_id, agent_id, agent_type, model, turn_id, cwd: workspace };
  const child = script("./replay-policy-hook-child.mjs");
  const source = script("../../skills/");
  const result = spawnSync(process.execPath, [
    "--permission", `--allow-fs-read=${root}`, `--allow-fs-write=${state}`,
    `--allow-fs-read=${child}`, `--allow-fs-read=${source}`, child, "--host", context.host, "--workers", workers,
  ], {
    cwd: workspace,
    env: { HOME: home, T3CODE_HOME: path.join(root, "t3"), PATH: path.join(root, "empty-path") },
    input: JSON.stringify(payload), encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 512 * 1024,
  });
  if (result.status === 3) return failure("unsupported");
  if (result.error || result.status !== 0 || result.stderr) return failure("internal-error");
  if (!result.stdout) return { decision: "allow", ruleId: null };
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  if (output?.hookEventName !== "PreToolUse") return failure("internal-error");
  if (output.permissionDecision === "ask") return failure("unsupported");
  if (output.permissionDecision === "allow" || (output.permissionDecision === undefined && object(output.updatedInput))) {
    return { decision: "allow", ruleId: null };
  }
  if (output.permissionDecision !== "deny") return failure("internal-error");

  // The native response has no rule ID. Read the hook's audit record for this one call.
  const denials = path.join(state, "denials");
  const entries = fs.readdirSync(denials).flatMap((file) =>
    fs.readFileSync(path.join(denials, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
  const matches = entries.filter((entry) => entry.decision === undefined && entry.host === context.host && entry.tool === tool_name);
  if (matches.length !== 1 || !nonblank(matches[0].rule)) return failure("internal-error");
  return { decision: "deny", ruleId: matches[0].rule };
}

function replay() {
  if (process.argv.length !== 2 || process.platform === "win32") return failure("unsupported");
  let fixture;
  try {
    fixture = readFixture();
  } catch {
    return failure("malformed");
  }
  const error = validate(fixture);
  if (error) return failure(error);
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/awb-policy-replay-"));
  try {
    return run(fixture, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

let result;
try {
  result = replay();
} catch {
  result = failure("internal-error");
}
process.stdout.write(JSON.stringify(result) + "\n");
process.exitCode = result.error ? 1 : 0;
