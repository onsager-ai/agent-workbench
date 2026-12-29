import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { advisePrompt } from "../skills/workbench-setup/scripts/prompt-triage.mjs";
import { launcherName, runLauncher, windows } from "./fixtures/executables.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CHIEF = "example-chief-thread";
const SENDER = "example-same-thread";
const LINKED_SENDER = "example-linked-thread";
const LINKED_ENV = "example-linked-environment";
const FOOTER_SOURCE = "example-footer-source";
const MESSAGE_ID = FOOTER_SOURCE.slice(-8) + ":7";
const SAME = `[T3 Code: the agent in T3 thread "${SENDER}" sent this message, not the user.]`;
const LINKED = `[T3 Code: the agent in T3 thread "${LINKED_SENDER}" on linked environment "${LINKED_ENV}" sent this message, not the user.]`;
const TOOLS = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
const PRIVATE = ["ExampleInternalName", "https://example.test/secret", "git show 1234", "private-test-token", "/private/attachment.pdf"];
const STATUS = PRIVATE.join(" ");
const footer = (kind = "status") =>
  `-- WB_MSG from=example-footer-env/${FOOTER_SOURCE} kind=${kind} sent=2026-11-25T05:40Z id=${MESSAGE_ID} re=none`;
const prompt = (start = SAME, body = STATUS, end = footer()) => `${start}\n\n${body}\n\n${end}`;
const guard = (reason) => `awb triage: keep (guard: ${reason})`;
const CANDIDATE = "awb triage: drop-candidate";

test("WB_MSG attribution fields preserve triage decisions and message IDs", (t) => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "awb-triage-attribution-"));
  t.after(() => fs.rmSync(stateDirectory, { recursive: true, force: true }));
  const advise = (end) => advisePrompt(prompt(SAME, STATUS, end), { stateDirectory });
  const signature = ` sig_v=1 kid=ed25519-${"a".repeat(64)} sig=${"b".repeat(86)}`;
  const metadata = " eta=2026-11-25T06:40Z goal=example-goal";
  for (const [kind, expected] of [["status", CANDIDATE], ["result", guard("protected-kind")]]) {
    const stamped = footer(kind) + metadata;
    assert.equal(advise(stamped), expected);
    assert.equal(advise(stamped + signature), expected);
  }
  for (const end of [footer() + signature + " sig=duplicate", footer() + metadata + " goal=duplicate",
    footer() + signature + " unknown=field", footer().replace(/ re=\S+/, "") + signature]) {
    assert.equal(advise(end), guard("no-valid-footer"));
  }
  const audit = path.join(stateDirectory, "prompt-triage");
  const rows = fs.readdirSync(audit).sort()
    .flatMap((file) => fs.readFileSync(path.join(audit, file), "utf8").trim().split("\n").map(JSON.parse));
  assert.deepEqual(rows.map(({ message_id, action, reason }) => [message_id, action, reason]), [
    ...Array(2).fill([MESSAGE_ID, "drop-candidate", null]),
    ...Array(2).fill([MESSAGE_ID, "keep", "protected-kind"]),
    ...Array(4).fill([null, "keep", "no-valid-footer"]),
  ]);
});

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-triage-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const skills = path.join(home, ".agents", "skills");
  for (const name of ["orchestrate-harnesses", "workbench-setup"]) {
    fs.cpSync(path.join(ROOT, "skills", name), path.join(skills, name), { recursive: true });
  }
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, T3CODE_THREAD_ID: CHIEF, AGENT_WORKBENCH_STATE_HOME: "",
    XDG_STATE_HOME: "", XDG_CONFIG_HOME: "", CODEX_HOME: "", CLAUDE_CONFIG_DIR: "",
    PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
  };
  const config = path.join(home, ".awb");
  fs.mkdirSync(config, { recursive: true });
  const state = path.join(home, ".local", "state", "agent-workbench");
  const installer = path.join(skills, "workbench-setup", "scripts", "workbench.mjs");
  function install(enabled) {
    fs.writeFileSync(path.join(config, "config.yml"), JSON.stringify({
      version: 3,
      policy: { prompt_triage: enabled, chief_pm: { environment: "example-local-environment", thread: CHIEF } },
      profiles: { example: {} },
      profile: "example",
    }));
    const result = spawnSync(process.execPath, [installer, "--home", home, "install"], { cwd: home, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  async function submit(input, runtime = {}, event = {}) {
    const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    const { command, args } = settings.hooks.UserPromptSubmit[0].hooks[0];
    const child = args
      ? spawn(command, args, { env: { ...env, ...runtime }, cwd: home })
      : spawn("/bin/sh", ["-c", command], { env: { ...env, ...runtime }, cwd: home });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.stdin.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "example-session", prompt: input, ...event }));
    const [status] = await once(child, "close");
    assert.equal(status, 0, stderr);
    assert.equal(stderr, "");
    if (!stdout) return null;
    const result = JSON.parse(stdout);
    const context = result.hookSpecificOutput?.additionalContext;
    assert.equal(typeof context, "string");
    assert.doesNotMatch(context, /[\r\n]/);
    assert.deepEqual(result, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } });
    return context;
  }
  return { home, env, state, install, submit, audit: path.join(state, "prompt-triage") };
}

test("the installed Claude advisory applies local rules and audits in-scope prompts", async (t) => {
  const f = fixture(t);
  f.install(undefined);
  assert.equal(await f.submit(prompt()), null);
  assert.equal(fs.existsSync(f.audit), false);
  f.install(false);
  assert.equal(await f.submit(prompt()), null);
  assert.equal(fs.existsSync(f.audit), false);
  f.install(true);
  assert.equal(await f.submit(prompt(), { T3CODE_THREAD_ID: "other-thread" }), null);
  assert.equal(await f.submit(prompt(), { T3CODE_THREAD_ID: "" }), null);
  assert.equal(await f.submit(prompt(), { T3CODE_THREAD_ID: CHIEF + " " }), null);
  assert.equal(await f.submit(prompt(), {}, { agent_id: "example-agent" }), null);
  assert.equal(fs.existsSync(f.audit), false);

  const reset = path.join(f.state, "manager-turns", "example-session.json");
  const staleTurn = JSON.parse(fs.readFileSync(reset, "utf8")).turn;
  assert.equal(await f.submit(prompt()), CANDIDATE);
  const resetState = JSON.parse(fs.readFileSync(reset, "utf8"));
  assert.equal(resetState.count, 0);
  assert.notEqual(resetState.turn, staleTurn);
  assert.equal(await f.submit(prompt(LINKED, "Acknowledged.", footer("request").replace(/ sent=\S+/, ""))), CANDIDATE);
  assert.equal(await f.submit(prompt(TOOLS).replaceAll("\n", "\r\n")), CANDIDATE);

  for (const input of [prompt("Owner"), " " + prompt(), prompt(SAME.replace("not the user", "from the user")),
    prompt().replace("]\n\n", "]\n")]) {
    assert.equal(await f.submit(input), guard("owner/no-preamble"));
  }
  for (const end of ["", footer() + "\nextra", footer() + "\n" + footer(), footer() + " id=duplicat:1", footer() + " extra=field",
    footer() + " ", footer().replace("11-25", "02-31"), footer().replace(MESSAGE_ID, "bogus-id:1")]) {
    assert.equal(await f.submit(prompt(SAME, STATUS, end)), guard("no-valid-footer"));
  }
  for (const kind of ["decision-request", "blocked", "review-request", "alert", "result"]) {
    assert.equal(await f.submit(prompt(TOOLS, "Noted.", footer(kind))), guard("protected-kind"));
  }
  for (const body of [STATUS, "Status update: all clear", "Noted. Please review.", "Noted.\nPlease review."]) {
    assert.equal(await f.submit(prompt(SAME, body, footer("request"))), guard("no-local-match"));
  }

  const audit = fs.readdirSync(f.audit).sort().map((filename) => {
    const file = path.join(f.audit, filename);
    if (!windows) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    return fs.readFileSync(file, "utf8");
  }).join("");
  const rows = audit.trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.slice(0, 3).map(({ message_id, sender_thread_id, action, reason }) =>
    [message_id, sender_thread_id, action, reason]), [
    [MESSAGE_ID, SENDER, "drop-candidate", null],
    [MESSAGE_ID, LINKED_SENDER, "drop-candidate", null],
    [MESSAGE_ID, null, "drop-candidate", null],
  ]);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ["action", "latency_ms", "message_id", "reason", "sender_thread_id", "time"]);
    assert.ok(Number.isInteger(row.latency_ms) && row.latency_ms >= 0);
    assert.ok(Number.isFinite(Date.parse(row.time)));
  }
  assert.deepEqual(rows.find(({ reason }) => reason === "owner/no-preamble").message_id, MESSAGE_ID);
  assert.deepEqual(rows.find(({ reason }) => reason === "no-valid-footer").message_id, null);
  for (const text of [...PRIVATE, FOOTER_SOURCE, LINKED_ENV, CHIEF]) assert.ok(!audit.includes(text));

  const log = path.join(f.audit, new Date().toISOString().slice(0, 10) + ".jsonl");
  const saved = fs.existsSync(log);
  if (saved) fs.renameSync(log, log + ".saved");
  fs.mkdirSync(log);
  assert.equal(await f.submit(prompt()), guard("audit-write"));
  fs.rmdirSync(log);
  if (saved) fs.renameSync(log + ".saved", log);

  const earlier = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  for (const days of [1, 7]) {
    const time = earlier(days);
    const sender = days === 1 ? SENDER : "example-expired-thread";
    fs.appendFileSync(path.join(f.audit, time.slice(0, 10) + ".jsonl"),
      JSON.stringify({ ...rows[0], sender_thread_id: sender, time }) + "\n", { mode: 0o600 });
  }
  const installed = path.join(f.home, ".local", "bin", launcherName("agent-workbench"));
  const report = runLauncher(installed, ["triage", "report"], { encoding: "utf8", env: f.env });
  assert.equal(report.status, 0, report.stderr);
  const today = earlier(0).slice(0, 10);
  const todayRows = rows.filter(({ time }) => time.startsWith(today));
  const todayCandidates = todayRows.filter(({ action }) => action === "drop-candidate").length;
  assert.ok(report.stdout.includes(`${today} UTC · ${todayCandidates} drop candidates · ${todayRows.length - todayCandidates} kept · ${todayRows.length} audited`));
  assert.match(report.stdout, /  2  example-same-thread\r?\n  1  example-linked-thread\r?\n  1  unknown/);
  assert.doesNotMatch(report.stdout, /example-expired-thread|example-footer-source/);
});
