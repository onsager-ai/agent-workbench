import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runEscalate } from "../skills/workbench-setup/scripts/escalate.mjs";

const cli = fileURLToPath(new URL("../bin/awb.mjs", import.meta.url));
const target = { environmentId: "env-chief", threadId: "thread-chief" };
const coordinator = { environmentId: "env-coordinator", threadId: "thread-coordinator" };
const chiefPolicy = { environment: target.environmentId, thread: target.threadId };
const intakePolicy = { coordinator: { environment: coordinator.environmentId, thread: coordinator.threadId } };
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
  const policy = { chief_pm: chiefPolicy, inbox_intake: intakePolicy };
  fs.writeFileSync(workers, JSON.stringify({ base: { policy } }));
  const env = { ...process.env, T3CODE_HOME: t3Home, T3CODE_THREAD_ID: "thread-native", T3_THREAD_ID: "thread-sender" };
  const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
  const run = (...args) => runCli("escalate", "--home", home, ...args);
  return { home, workers, env, runCli, run };
}

test("decision JSON and plain text have the configured target, payload and matching footer", (t) => {
  const { run } = fixture(t);
  const args = [
    "--to", "chief", "--kind", "decision", "--summary", "  Choose the review date  ",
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
    { kind: "blocker", footerKind: "blocked", options: [], flags: ["--scope", "ops"], sourceThreadId: "thread-native", expected: coordinator },
    { kind: "blocker", footerKind: "blocked", options: [], flags: ["--scope=ops"], sourceThreadId: "thread-sender", expected: coordinator },
    { kind: "alert", footerKind: "alert", options: ["Inspect", "Wait"],
      flags: ["--to=chief", "--option", "Inspect", "--option", "Wait"], sourceThreadId: null, expected: target },
  ];
  for (const { kind, footerKind, options, flags, sourceThreadId, expected } of cases) {
    if (sourceThreadId !== "thread-native") delete env.T3CODE_THREAD_ID;
    if (sourceThreadId === null) delete env.T3_THREAD_ID;
    const result = run("--kind", kind, ...summary, ...flags, "--json");
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.deepEqual(envelope.target, expected);
    assert.equal(envelope.payload.kind, kind);
    assert.equal(envelope.payload.lane, "lane-example");
    assert.equal(envelope.payload.sourceThreadId, sourceThreadId);
    assert.equal(envelope.payload.deadline, null);
    assert.deepEqual(envelope.payload.options, options);
    assert.doesNotMatch(envelope.message, /^Deadline:/m);
    assert.match(envelope.message, new RegExp(`^-- WB_MSG .* kind=${footerKind} .* re=none$`, "m"));
    const plain = run("--kind", kind, ...summary, ...flags);
    assert.equal(plain.status, 0, plain.stderr);
    const recipient = expected === coordinator ? "Coordinator" : "Chief PM";
    assert.ok(plain.stdout.startsWith(`${recipient} target: environmentId=${expected.environmentId} threadId=${expected.threadId}\n\nEscalation (${kind}) for lane-example`));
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
    [[...blocker, "--to", "other"], /--to must be chief/],
    [[...blocker, "--reason", "Unavailable"], /--reason requires --failover/],
    [[...blocker, "--failover", "--reason", "Unavailable"], /--failover requires --to chief/],
    [[...blocker, "--to", "chief", "--failover"], /--failover requires --to chief/],
    [[...blocker, "--to", "chief", "--failover", "--reason", "  "], /single-line --reason/],
    [[...blocker, "--to", "chief", "--failover", "--reason", "line\nbreak"], /single-line --reason/],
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

test("only the selected route from installed base policy is accepted", (t) => {
  const { run, workers } = fixture(t);
  const args = ["--kind", "blocker", ...summary, "--scope", "ops", "--json"];
  const policy = { chief_pm: chiefPolicy, inbox_intake: intakePolicy };
  for (const [config, flags, error] of [
    [{ policy, base: {}, profiles: { sample: { policy } } }, [], /policy\.chief_pm/],
    [{ policy, base: {}, profiles: { sample: { policy } } }, ["--to=chief"], /policy\.chief_pm/],
    [{ base: { policy: { ...policy, inbox_intake: { coordinator: { environment: coordinator.environmentId } } } } },
      [], /policy\.inbox_intake\.coordinator/],
    [{ base: { policy: { inbox_intake: intakePolicy } } }, ["--to=chief"], /policy\.chief_pm/],
    [{ base: { policy: { ...policy, chief_pm: { environment: " ", thread: target.threadId } } } }, ["--to=chief"], /policy\.chief_pm/],
  ]) {
    fs.writeFileSync(workers, JSON.stringify(config));
    const result = run(...args, ...flags);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, error);
  }
  for (const inbox_intake of [undefined, false]) {
    fs.writeFileSync(workers, JSON.stringify({ base: { policy: { chief_pm: chiefPolicy, inbox_intake } } }));
    const chiefOnly = run("--kind", "blocker", ...summary, "--json");
    assert.equal(chiefOnly.status, 0, chiefOnly.stderr);
    assert.deepEqual(JSON.parse(chiefOnly.stdout).target, target);
    const opsFallback = run("--kind", "blocker", ...summary, "--scope", "ops", "--json");
    assert.equal(opsFallback.status, 0, opsFallback.stderr);
    assert.deepEqual(JSON.parse(opsFallback.stdout).target, target);
  }
  fs.rmSync(workers);
  const missing = run(...args);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot read installed workers\.json/);
});

test("explicit Coordinator destination fails when no Coordinator is configured", (t) => {
  const { run, workers } = fixture(t);
  fs.writeFileSync(workers, JSON.stringify({ base: { policy: { chief_pm: chiefPolicy } } }));
  const result = run("--kind", "blocker", ...summary, "--scope", "ops", "--to", "coordinator", "--json");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /policy\.inbox_intake\.coordinator is not configured/);
});

test("reserved requests stay with Chief PM and fail closed on incompatible or missing routes", (t) => {
  const { run, workers } = fixture(t);
  const chiefReserved = run("--kind", "alert", ...summary, "--json");
  assert.equal(chiefReserved.status, 0, chiefReserved.stderr);
  assert.deepEqual(JSON.parse(chiefReserved.stdout).target, target);
  for (const args of [
    ["--kind", "blocker", ...summary, "--to", "coordinator"],
    ["--kind", "blocker", ...summary, "--scope", "owner", "--to", "coordinator"],
  ]) {
    const result = run(...args, "--json");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--scope|reserved requests/);
  }
  fs.writeFileSync(workers, JSON.stringify({ base: { policy: { inbox_intake: intakePolicy } } }));
  const noChief = run("--kind", "blocker", ...summary, "--json");
  assert.equal(noChief.status, 1);
  assert.equal(noChief.stdout, "");
  assert.match(noChief.stderr, /policy\.chief_pm/);
  const explicitMissingCoordinator = run("--kind", "blocker", ...summary, "--scope", "ops", "--to", "coordinator", "--json");
  assert.equal(explicitMissingCoordinator.status, 0);
  assert.deepEqual(JSON.parse(explicitMissingCoordinator.stdout).target, coordinator);
});

test("explicit failover keeps the reason and a final footer in the Chief message", (t) => {
  const { run } = fixture(t);
  const result = run("--json", "--kind", "blocker", ...summary, "--to", "chief",
    "--failover", "--reason", "  Coordinator unavailable  ");
  assert.equal(result.status, 0, result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.deepEqual(envelope.target, target);
  assert.match(envelope.message, /^AWB Chief failover: Coordinator unavailable\n\nEscalation/);
  assert.match(envelope.message, /\n-- WB_MSG .* kind=blocked .* re=none$/);
});

const sendGuidance = /--send is no longer supported.*awb escalate --json.*MCP t3_thread_send/;

test("--send exits with MCP guidance before validating other flags", (t) => {
  const { home, runCli } = fixture(t);
  for (const args of [
    ["escalate", "--send"],
    ["escalate", "--send", "--json"],
    ["escalate", "--send", "--help"],
    ["escalate", "--send", "--unknown"],
    ["escalate", "--send=true"],
    ["escalate", "--home", "", "--send"],
    ["--home", home, "escalate", "--send", "--json"],
    ["escalate", "--home", home, "--kind", "alert", ...summary, "--send", "--json"],
  ]) {
    const result = runCli(...args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, sendGuidance);
  }
});

test("only the --send flag triggers migration guidance", (t) => {
  const { run } = fixture(t);
  for (const value of ["--send", "--send=true"]) {
    const result = run("--kind", "alert", "--summary", value, "--json");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).payload.summary, value);
  }
  const positional = run("--kind", "alert", ...summary, "--", "--send");
  assert.equal(positional.status, 1);
  assert.match(positional.stderr, /Unexpected argument/);
  assert.doesNotMatch(positional.stderr, sendGuidance);
});

test("--send does not launch a subprocess", (t) => {
  const { home } = fixture(t);
  const error = t.mock.method(console, "error", () => {});
  const spawn = t.mock.method(childProcess, "spawnSync", () => {
    throw new Error("unexpected subprocess");
  });
  syncBuiltinESMExports();
  try {
    assert.equal(runEscalate(["--kind", "alert", ...summary, "--send", "--json"], { home }), 1);
    assert.equal(spawn.mock.callCount(), 0);
    assert.match(error.mock.calls[0].arguments[0], sendGuidance);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test("escalation help works with both CLI spellings and is listed in the command list", (t) => {
  const { home, runCli } = fixture(t);
  const general = runCli("help");
  assert.equal(general.status, 0, general.stderr);
  assert.match(general.stdout, /^  escalate\s+Prepare an escalation for the Coordinator or Chief PM$/m);
  const topic = runCli("--home", home, "help", "escalate");
  const direct = runCli("escalate", "--help");
  assert.equal(topic.status, 0, topic.stderr);
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /^Usage: awb escalate/);
  assert.equal(topic.stdout, direct.stdout);
  assert.doesNotMatch(direct.stdout, /--send/);
});
