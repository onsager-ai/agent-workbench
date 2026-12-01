import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runEscalate } from "../skills/workbench-setup/scripts/escalate.mjs";

const cli = fileURLToPath(new URL("../bin/awb.mjs", import.meta.url));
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
  const env = { ...process.env, T3CODE_HOME: t3Home, T3_THREAD_ID: "thread-sender" };
  const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
  const run = (...args) => runCli("escalate", "--home", home, ...args);
  return { home, cwd, identity, workers, env, runCli, run };
}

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
    { kind: "blocker", footerKind: "blocked", options: [], flags: [], sourceThreadId: "thread-sender" },
    { kind: "alert", footerKind: "alert", options: ["Inspect", "Wait"],
      flags: ["--option", "Inspect", "--option", "Wait"], sourceThreadId: null },
  ];
  for (const { kind, footerKind, options, flags, sourceThreadId } of cases) {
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

test("--send invokes local T3 with exact arguments and reports unavailable delivery", (t) => {
  const { home, identity, env } = fixture(t);
  const previousT3Home = process.env.T3CODE_HOME;
  process.env.T3CODE_HOME = env.T3CODE_HOME;
  t.after(() => {
    if (previousT3Home === undefined) delete process.env.T3CODE_HOME;
    else process.env.T3CODE_HOME = previousT3Home;
  });
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  const args = ["--kind", "alert", ...summary, "--source-thread", "thread-sender", "--json", "--send"];
  const execT3 = t.mock.fn(() => ({ status: 0 }));
  const run = () => runEscalate(args, { home, realHome: home, execT3 });

  assert.equal(run(), 0);
  const { message } = JSON.parse(stdout.mock.calls[0].arguments[0]);
  assert.deepEqual(execT3.mock.calls[0].arguments, ["t3", ["thread", "send", target.threadId, message]]);

  execT3.mock.mockImplementation(() => ({ status: 23 }));
  assert.equal(run(), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /exit 23.*t3_thread_send \(environmentId=env-chief threadId=thread-chief\)/);

  execT3.mock.mockImplementation(() => ({ error: { code: "ENOENT" } }));
  assert.equal(run(), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /ENOENT.*t3_thread_send/);

  execT3.mock.resetCalls();
  fs.writeFileSync(identity, "env-other");
  assert.equal(run(), 1);
  assert.match(stderr.mock.calls.at(-1).arguments[0], /cannot verify.*t3_thread_send/);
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
