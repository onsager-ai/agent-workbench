import fs from "node:fs";
import path from "node:path";

const DAY_MS = 86_400_000;
const THREAD_ID = /^[A-Za-z0-9_:-]{1,160}$/;
const PROTECTED = new Set(["decision-request", "blocked", "review-request", "alert", "result"]);

// T3 Code withMessageSenderNote in packages/contracts/src/orchestrationV2.ts.
const AGENT = /^\[T3 Code: the agent in T3 thread "([A-Za-z0-9_:-]{1,160})"(?: on linked environment "[A-Za-z0-9_:-]{1,160}")? sent this message, not the user\.\]$/;
const TOOLS = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
const FOOTER_SOURCE = /^[A-Za-z0-9_:-]{1,160}\/([A-Za-z0-9_:-]{1,160})$/;
const FOOTER_ID = /^[A-Za-z0-9_:-]{1,8}:[1-9]\d{0,15}$/;

const ACKNOWLEDGMENT = /^(?:ack|acknowledged|got it|noted|received|thanks|thank you)[.!]?$/i;

function finalFooter(lines) {
  const markers = lines.filter((line) => /^[ \t]*-- WB_MSG\b/.test(line));
  if (markers.length !== 1 || markers[0] !== lines.at(-1)) return;
  const line = markers[0];
  if (!line.startsWith("-- WB_MSG ")) return;
  const fields = new Map();
  for (const token of line.slice("-- WB_MSG ".length).split(" ")) {
    const field = /^(from|kind|sent|id|re|scope)=(\S+)$/.exec(token);
    if (!field || fields.has(field[1])) return;
    fields.set(field[1], field[2]);
  }
  const source = FOOTER_SOURCE.exec(fields.get("from") ?? "")?.[1];
  const kind = fields.get("kind") ?? "";
  const id = fields.get("id") ?? "";
  const reply = fields.get("re") ?? "";
  if (fields.has("scope") && !["ops", "direct"].includes(fields.get("scope"))) return;
  if (!source || !/^[a-z][a-z-]{0,31}$/.test(kind) || !FOOTER_ID.test(id) ||
      !id.startsWith(source.slice(-8) + ":") || (reply !== "none" && !FOOTER_ID.test(reply))) return;
  const sent = fields.get("sent");
  if (sent !== undefined) {
    const time = Date.parse(sent);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 16) + "Z" !== sent) return;
  }
  return { id, kind, scope: fields.get("scope") };
}

function inspectPrompt(prompt) {
  const lines = typeof prompt === "string" ? prompt.split(/\r?\n/) : [];
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  const sender = AGENT.exec(lines[0] ?? "");
  const preamble = lines[1] === "" && (sender || lines[0] === TOOLS);
  const footer = finalFooter(lines);
  const ids = { message_id: footer?.id ?? null, sender_thread_id: preamble && sender ? sender[1] : null };
  if (!preamble) return { ...ids, reason: "owner/no-preamble" };
  if (!footer) return { ...ids, reason: "no-valid-footer" };
  if (footer.scope === "direct") return { ...ids, reason: "direct-scope" };
  if (PROTECTED.has(footer.kind)) return { ...ids, reason: "protected-kind" };

  const body = lines.slice(2, -1).join("\n").trim();
  const candidate = footer.kind === "status" || ACKNOWLEDGMENT.test(body);
  return { ...ids, reason: candidate ? null : "no-local-match" };
}

function auditFile(stateDirectory, day) {
  return path.join(stateDirectory, "prompt-triage", day + ".jsonl");
}

function privateAudit(file, flags, action) {
  const { O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const windows = process.platform === "win32";
  if (windows && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("audit must be a private regular file");
  }
  const fd = fs.openSync(file, flags | (windows ? 0 : O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (!windows && (stat.mode & 0o777) !== 0o600)) {
      throw new Error("audit must be a private regular file with mode 0600");
    }
    return action(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function appendAudit(stateDirectory, entry) {
  const file = auditFile(stateDirectory, entry.time.slice(0, 10));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const { O_WRONLY, O_APPEND, O_CREAT } = fs.constants;
  privateAudit(file, O_WRONLY | O_APPEND | O_CREAT, (fd) => fs.writeFileSync(fd, JSON.stringify(entry) + "\n"));
}

export function advisePrompt(prompt, { stateDirectory }) {
  const started = performance.now();
  const inspection = inspectPrompt(prompt);
  const entry = {
    ...inspection,
    action: inspection.reason ? "keep" : "drop-candidate",
    time: new Date().toISOString(),
    latency_ms: Math.round(performance.now() - started),
  };
  try {
    appendAudit(stateDirectory, entry);
  } catch {
    return "awb triage: keep (guard: audit-write)";
  }
  if (entry.reason) return `awb triage: keep (guard: ${entry.reason})`;
  return `awb triage: ${entry.action}`;
}

function reportRows(stateDirectory, day) {
  let text;
  try {
    text = privateAudit(auditFile(stateDirectory, day), fs.constants.O_RDONLY, (fd) => fs.readFileSync(fd, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

export const triageHelp = "Usage: awb [--home HOME] triage report\n\nShow today's UTC summary and the last seven UTC days ranked by sender.";

export function runTriageReport(args, home, env = process.env) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(triageHelp);
    return 0;
  }
  if (args.length !== 1 || args[0] !== "report") {
    console.error(triageHelp);
    return 2;
  }
  const now = Date.now();
  const dayAt = (offset) => new Date(now - offset * DAY_MS).toISOString().slice(0, 10);
  const root = env.AGENT_WORKBENCH_STATE_HOME || env.XDG_STATE_HOME || path.join(home, ".local", "state");
  const stateDirectory = path.join(root, "agent-workbench");
  try {
    const days = Array.from({ length: 7 }, (_, index) => reportRows(stateDirectory, dayAt(6 - index)));
    const today = days.at(-1);
    const candidate = (entry) => entry?.action === "drop-candidate";
    const ranked = new Map();
    for (const entry of days.flat()) {
      if (candidate(entry)) {
        const sender = typeof entry.sender_thread_id === "string" && THREAD_ID.test(entry.sender_thread_id)
          ? entry.sender_thread_id : "unknown";
        ranked.set(sender, (ranked.get(sender) ?? 0) + 1);
      }
    }
    const candidatesToday = today.filter(candidate).length;
    console.log(`${dayAt(0)} UTC · ${candidatesToday} drop candidates · ${today.length - candidatesToday} kept · ${today.length} audited`);
    console.log(`Drop candidates by sender · ${dayAt(6)} to ${dayAt(0)} UTC`);
    for (const [sender, count] of [...ranked].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))) {
      console.log(`  ${count}  ${sender}`);
    }
    if (!ranked.size) console.log("  No drop candidates");
    return 0;
  } catch {
    console.error("awb triage: could not read the private audit");
    return 1;
  }
}
