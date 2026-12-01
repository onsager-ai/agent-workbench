import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runEscalate } from "../skills/workbench-setup/scripts/escalate.mjs";

const cli = fileURLToPath(new URL("../bin/awb.mjs", import.meta.url));
const hookScripts = new URL("../skills/orchestrate-harnesses/scripts/", import.meta.url);
const target = { environmentId: "env-chief", threadId: "thread-chief" };
const summary = ["--summary", "Review the release timing"];

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-escalate-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, "lane-example");
  const stateDir = path.join(home, ".local", "state", "agent-workbench");
  const t3Home = path.join(home, "t3");
  const identity = path.join(t3Home, "userdata", "environment-id");
  fs.mkdirSync(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.dirname(identity), { recursive: true });
  fs.writeFileSync(identity, target.environmentId);
  const workers = path.join(stateDir, "workers.json");
  const policy = { chief_pm: { environment: target.environmentId, thread: target.threadId } };
  fs.writeFileSync(workers, JSON.stringify({ base: { policy } }));
  const env = { ...process.env, T3CODE_HOME: t3Home, T3CODE_THREAD_ID: "thread-native", T3_THREAD_ID: "thread-sender" };
  const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
  const run = (...args) => runCli("escalate", "--home", home, ...args);
  const hookDir = path.join(home, ".agents", "skills", "orchestrate-harnesses", "scripts");
  return { home, cwd, identity, workers, env, runCli, run, hookDir };
}

function sendFixture(t) {
  const { home, identity, workers, env, hookDir } = fixture(t);
  for (const name of ["T3CODE_HOME", "T3CODE_THREAD_ID", "T3_THREAD_ID"]) {
    const previous = process.env[name];
    process.env[name] = env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  const execT3 = t.mock.fn(() => ({ status: 0 }));
  const args = ["--kind", "alert", ...summary, "--json", "--send"];
  const send = (hookScript, ...extra) => runEscalate([...args, ...extra], { home, realHome: home, execT3, hookScript });
  return { home, identity, workers, hookDir, stdout, stderr, execT3, send };
}

const stampedAllow = `
import { readFileSync } from "node:fs";
const { tool_input } = JSON.parse(readFileSync(0, "utf8"));
const message = tool_input.message.replace(/ id=\\S+ re=none$/, " id=d-native:1 re=none");
console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: { message } } }));
`;

test("decision JSON and plain text have the configured target, payload and matching footer", (t) => {
  const { run } = fixture(t);
  const args = [
    "--kind", "decision", "--summary", "  Choose the review date  ",
    "--option", " Monday ", "--option", "Tuesday", "--deadline", "2028-02-29T08:00:00Z",
    "--lane", "lane-other", "--source-thread", "thread-other", "--re", "chief:3",
  ];
  const result = run(...args, "--json");
  assert.equal(result.status, 0, result.stderr);
  const envelope = JSON.parse(result.stdout);
  const { requestId, sentAt } = envelope.payload;
  assert.deepEqual(envelope.target, target);
  assert.deepEqual(envelope.payload, {
    schema: "awb-escalation/v1", requestId, kind: "decision", summary: "Choose the review date",
    options: ["Monday", "Tuesday"], deadline: "2028-02-29T08:00:00Z", lane: "lane-other",
    sourceThreadId: "thread-other", sentAt,
  });
  assert.match(requestId, /^ad-other:[1-9]\d*$/);
  assert.match(sentAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(JSON.parse(envelope.message.match(/\x60{3}json\n([\s\S]+)\n\x60{3}/)[1]), envelope.payload);
  assert.match(envelope.message, /^1\. Monday \(recommended\)\n2\. Tuesday\nDeadline: 2028-02-29T08:00:00Z$/m);
  assert.equal(envelope.message.match(/^-- WB_MSG\b/gm).length, 1);
  assert.equal(envelope.message.split("\n").at(-1),
    `-- WB_MSG from=env-chief/thread-other kind=decision-request sent=${sentAt} id=${requestId} re=chief:3`);
  const plain = run(...args);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^Chief PM target: environmentId=env-chief threadId=thread-chief\n\nEscalation \(decision\) for lane-other/);
});

test("blocker and alert work with and without optional flags", (t) => {
  const { run, env } = fixture(t);
  const cases = [
    { kind: "blocker", footerKind: "blocked", options: [], flags: [], sourceThreadId: "thread-native" },
    { kind: "blocker", footerKind: "blocked", options: [], flags: [], sourceThreadId: "thread-sender" },
    { kind: "alert", footerKind: "alert", options: ["Inspect", "Wait"],
      flags: ["--option", "Inspect", "--option", "Wait"], sourceThreadId: null },
  ];
  for (const { kind, footerKind, options, flags, sourceThreadId } of cases) {
    if (sourceThreadId !== "thread-native") delete env.T3CODE_THREAD_ID;
    if (sourceThreadId === null) delete env.T3_THREAD_ID;
    const result = run("--kind", kind, ...summary, ...flags, "--json");
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.deepEqual(envelope.target, target);
    assert.equal(envelope.payload.kind, kind);
    assert.equal(envelope.payload.lane, "lane-example");
    assert.equal(envelope.payload.sourceThreadId, sourceThreadId);
    assert.equal(envelope.payload.deadline, null);
    assert.deepEqual(envelope.payload.options, options);
    assert.doesNotMatch(envelope.message, /^Deadline:/m);
    assert.match(envelope.message, new RegExp(`^-- WB_MSG .* kind=${footerKind} .* re=none$`, "m"));
    const plain = run("--kind", kind, ...summary, ...flags);
    assert.equal(plain.status, 0, plain.stderr);
    assert.ok(plain.stdout.includes("Escalation (" + kind + ") for lane-example"));
  }
});

test("invalid input fails without a usable envelope", (t) => {
  const { run } = fixture(t);
  const decision = ["--kind", "decision", ...summary];
  const blocker = ["--kind", "blocker", ...summary];
  const cases = [
    [summary, /--kind/],
    [["--kind", "status", ...summary], /--kind/],
    [["--kind", "alert"], /--summary/],
    [["--kind", "alert", "--summary", " \t\n "], /--summary/],
    [["--kind", "alert", "--summary", "a".repeat(301)], /--summary/],
    [["--kind", "alert", "--summary", "Line\rbreak"], /--summary/],
    [["--kind", "alert", "--summary", "\x7fControl"], /--summary/],
    [decision, /2–5/],
    [[...decision, "--option", "One"], /2–5/],
    [[...decision, ...["One", "Two", "Three", "Four", "Five", "Six"].flatMap((label) => ["--option", label])], /2–5/],
    [[...decision, "--option", "One", "--option", "a".repeat(41)], /1–40/],
    [[...decision, "--option", "One", "--option", "  "], /1–40/],
    [[...decision, "--option", "One", "--option", " oNE "], /unique/],
    [[...blocker, "--option", "One"], /2–5/],
    [[...blocker, "--deadline", "2026-12-01T00:00Z"], /--deadline/],
    [[...blocker, "--deadline", "2026-02-30T00:00:00Z"], /--deadline/],
    [[...blocker, "--thread", "thread-other"], /--thread/],
    [[...blocker, "--environment", "env-other"], /--environment/],
    [[...blocker, "--t3-cmd", "other-command"], /--t3-cmd/],
  ];
  for (const control of ["\t", "\n", "\u0085"]) {
    cases.push(
      [["--kind", "alert", "--summary", `Line${control}break`], /--summary/],
      [[...decision, "--option", "One", "--option", `${control}Two`], /--option/],
    );
  }
  cases.push(
    [["--kind", "alert", "--summary", "Line\u2028break"], /--summary/],
    [[...decision, "--option", "One", "--option", "\u2029Two"], /--option/],
  );
  for (const [args, error] of cases) {
    const result = run(...args, "--json");
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, error);
  }
});

test("only a complete Chief PM route from installed base policy is accepted", (t) => {
  const { run, workers } = fixture(t);
  const args = ["--kind", "blocker", ...summary, "--json"];
  const route = { environment: target.environmentId, thread: target.threadId };
  for (const config of [
    { policy: { chief_pm: route }, base: {}, profiles: { sample: { policy: { chief_pm: route } } } },
    { base: { policy: { chief_pm: { environment: " ", thread: target.threadId } } } },
    { base: { policy: { chief_pm: { environment: target.environmentId } } } },
  ]) {
    fs.writeFileSync(workers, JSON.stringify(config));
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /policy\.chief_pm/);
  }
  fs.rmSync(workers);
  const missing = run(...args);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot read installed workers\.json/);
});

test("--send rejects a home override before or after the subcommand", (t) => {
  const { home, runCli } = fixture(t);
  const args = ["--kind", "alert", ...summary, "--json", "--send"];
  for (const prefix of [["--home", home, "escalate"], ["escalate", "--home", home]]) {
    const result = runCli(...prefix, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--send requires the current user's home directory/);
  }
});

test("--send uses the installed policy hook to stamp Manager messages and deny subagents", (t) => {
  const { hookDir, identity, workers, stdout, stderr, execT3, send } = sendFixture(t);
  fs.mkdirSync(hookDir, { recursive: true });
  for (const file of ["policy-hook.mjs", "denial-metadata.mjs", "worker-context.mjs"]) {
    fs.copyFileSync(new URL(file, hookScripts), path.join(hookDir, file));
  }
  const db = new DatabaseSync(path.join(path.dirname(identity), "statev2.sqlite"));
  try {
    db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)");
    insert.run("thread-native", '{"lineage":{"relationshipToParent":null,"parentThreadId":null}}');
    insert.run("thread-worker", '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"thread-native"}}');
  } finally {
    db.close();
  }

  for (const ordinal of [1, 2]) {
    assert.equal(send(undefined, "--source-thread", "thread-native"), 0, stderr.mock.calls.at(-1)?.arguments[0]);
    const { message, payload } = JSON.parse(stdout.mock.calls[ordinal - 1].arguments[0]);
    assert.equal(payload.sourceThreadId, "thread-native");
    const footer = new RegExp(`^-- WB_MSG from=env-chief/thread-native kind=alert sent=\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\dZ id=d-native:${ordinal} re=none$`, "m");
    assert.match(message, footer);
    assert.deepEqual(execT3.mock.calls[ordinal - 1].arguments, ["t3", ["thread", "send", target.threadId, message]]);
  }
  process.env.T3CODE_THREAD_ID = "thread-worker";
  assert.equal(send(), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /requires a top-level T3 Manager thread/);

  process.env.T3CODE_THREAD_ID = "thread-native";
  const counters = path.join(path.dirname(workers), "wbmsg");
  const [counter] = fs.readdirSync(counters);
  fs.writeFileSync(path.join(counters, counter), "invalid");
  assert.equal(send(), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /cannot verify send policy/);
  assert.equal(execT3.mock.callCount(), 2);
  assert.equal(stdout.mock.callCount(), 2);
});

test("--send reports local T3 delivery failures", (t) => {
  const { home, identity, stderr, execT3, send } = sendFixture(t);
  const hook = path.join(home, "allow.mjs");
  fs.writeFileSync(hook, stampedAllow);

  execT3.mock.mockImplementation(() => ({ status: 23 }));
  assert.equal(send(hook), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /exit 23.*t3_thread_send \(environmentId=env-chief threadId=thread-chief\)/);

  execT3.mock.mockImplementation(() => ({ error: { code: "ENOENT" } }));
  assert.equal(send(hook), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /ENOENT.*t3_thread_send/);

  execT3.mock.resetCalls();
  fs.writeFileSync(identity, "env-other");
  assert.equal(send(hook), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /cannot verify.*t3_thread_send/);
  assert.equal(execT3.mock.callCount(), 0);
});

test("--send stops on policy denial or failed policy evaluation", (t) => {
  const { home, workers, stdout, stderr, execT3, send } = sendFixture(t);
  const hook = path.join(home, "test-hook.mjs");
  const deny = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const event = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(["--workers", workers, "--escalation"])});
assert.deepEqual(event, {
  hook_event_name: "PreToolUse",
  tool_name: "mcp__t3_code__t3_thread_send",
  cwd: process.cwd(),
  tool_input: { ...${JSON.stringify(target)}, message: event.tool_input.message },
});
assert.match(event.tool_input.message, /kind=alert/);
console.log(JSON.stringify({ hookSpecificOutput: {
  hookEventName: "PreToolUse",
  permissionDecision: "deny",
  permissionDecisionReason: "Chief PM inbox rejected the escalation",
} }));
`;
  for (const [script, reason] of [
    [deny, /Chief PM inbox rejected the escalation/],
    ['console.error("hook failed"); process.exit(2);', /cannot verify send policy.*hook failed/],
    ['console.log("not JSON");', /cannot verify send policy/],
    ["", /cannot verify send policy/],
    ['console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow" } }));', /cannot verify send policy/],
    [stampedAllow.replace('permissionDecision: "allow", ', ""), /cannot verify send policy/],
    [stampedAllow.replace("updatedInput: { message }", 'updatedInput: { message: " " }'), /cannot verify send policy/],
    [stampedAllow.replace("updatedInput: { message }", "updatedInput: tool_input"), /cannot verify send policy/],
  ]) {
    fs.writeFileSync(hook, script);
    assert.equal(send(hook), 1);
    assert.match(stderr.mock.calls.at(-1).arguments[0], reason);
  }
  assert.equal(stdout.mock.callCount(), 0);
  assert.equal(execT3.mock.callCount(), 0);
});

test("--send requires the native T3 identity and rejects a mismatched source override", (t) => {
  const { home, stderr, execT3, send } = sendFixture(t);
  const hook = path.join(home, "allow.mjs");
  fs.writeFileSync(hook, stampedAllow);
  assert.equal(send(hook, "--source-thread", "thread-sender"), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /--source-thread must match T3CODE_THREAD_ID/);
  for (const missing of [undefined, " \t "]) {
    if (missing === undefined) delete process.env.T3CODE_THREAD_ID;
    else process.env.T3CODE_THREAD_ID = missing;
    assert.equal(send(hook, "--source-thread", "thread-sender"), 1);
    assert.match(stderr.mock.calls.at(-1).arguments[0], /--send requires T3CODE_THREAD_ID/);
  }
  assert.equal(execT3.mock.callCount(), 0);
});

test("--send accepts the Windows home with different casing", { skip: process.platform !== "win32" }, (t) => {
  const { home, stderr, execT3, send } = sendFixture(t);
  const hook = path.join(home, "allow.mjs");
  fs.writeFileSync(hook, stampedAllow);
  const alternateCase = home === home.toUpperCase() ? home.toLowerCase() : home.toUpperCase();
  assert.equal(send(hook, "--home", alternateCase), 0, stderr.mock.calls.at(-1)?.arguments[0]);
  assert.equal(execT3.mock.callCount(), 1);
});

test("--send refuses a missing hook or a hook linked outside the current home", (t) => {
  const { hookDir, stderr, execT3, send } = sendFixture(t);
  assert.equal(send(), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /cannot verify send policy.*awb escalate --json/);

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "awb-hook-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "policy-hook.mjs"), "");
  fs.mkdirSync(path.dirname(hookDir), { recursive: true });
  fs.symlinkSync(outside, hookDir, process.platform === "win32" ? "junction" : "dir");
  assert.equal(send(), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /cannot verify send policy/);
  assert.equal(execT3.mock.callCount(), 0);
});

test("escalation help works with both CLI spellings and is listed in the command list", (t) => {
  const { home, runCli } = fixture(t);
  const general = runCli("help");
  assert.equal(general.status, 0, general.stderr);
  assert.match(general.stdout, /^  escalate\s/m);
  const topic = runCli("--home", home, "help", "escalate");
  const direct = runCli("escalate", "--help");
  assert.equal(topic.status, 0, topic.stderr);
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /^Usage: awb escalate/);
  assert.equal(topic.stdout, direct.stdout);
});
