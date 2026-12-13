import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { windows, writeNodeTool } from "./fixtures/executables.mjs";
import { ROSTER_SHADOW_MAX_BYTES, ROSTER_SHADOW_STOP_BYTES } from "../skills/orchestrate-harnesses/scripts/roster-identity.mjs";
import { rosterStatus } from "../skills/workbench-setup/scripts/roster-sync.mjs";
import { warnRepositoryDiscoveryTimeout } from "../skills/workbench-setup/scripts/shared-config.mjs";
import { RELEASE, workerBundle } from "../skills/workbench-setup/scripts/workbench.mjs";

const sampleMessageRef = (threadSuffix, ordinal) => [threadSuffix, ordinal].join(":");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = path.join(ROOT, "skills/orchestrate-harnesses/scripts/policy-hook");
const WORKERS = path.join(ROOT, "skills/orchestrate-harnesses/workers.yml");
const NEUTRAL_OVERRIDE = path.join(ROOT, "tests/fixtures/neutral-workers.yml");
const SHARE_ID = "12345678-1234-4234-8234-123456789abc";
const PR_WATCH_DENIAL = "Watch only PRs waiting on checks or reviews; mark ready / rebase first.";
const temporaries = [];

const tmp = () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "policy-hook-")));
  temporaries.push(directory);
  return directory;
};
after(() => temporaries.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));

const shellQuote = (value) => `'${value.replaceAll("'", `'"'"'`)}'`;

test("the Git discovery timeout warning carries only a code", () => {
  const warnings = [];
  warnRepositoryDiscoveryTimeout((_message, details) => warnings.push(details));
  assert.deepEqual(warnings, [{ code: "timeout" }]);
});

describe("policy hook", () => {
  let workers;
  let bundle;
  let directory;

  function installClaudeTier(name, model) {
    const agents = path.join(directory, "claude", "agents");
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, `${name}.md`), `---\nname: ${name}\nmodel: ${JSON.stringify(model)}\n---\n`);
  }

  function writeBundle(overlays = []) {
    bundle = workerBundle(WORKERS, overlays);
    for (const name of ["luna", "sol", "terra"]) {
      const tier = bundle.profiles.codex.tiers[name];
      tier.claude_route = `onsager/codex/${tier.model}`;
    }
    fs.writeFileSync(workers, JSON.stringify(bundle));
  }

  function setManagerTurnCapMode(mode) {
    const overlay = path.join(directory, "manager-turn-cap-workers.yml");
    fs.writeFileSync(overlay, JSON.stringify({ policy: { manager_turn_cap_mode: mode } }));
    writeBundle([overlay]);
  }

  beforeEach(() => {
    directory = tmp();
    workers = path.join(directory, "workers.json");
    writeBundle();
    for (const name of ["luna", "sol", "terra"]) installClaudeTier(name, bundle.profiles.codex.tiers[name].claude_route);
    for (const name of ["haiku", "haiku-review", "sonnet", "sonnet-review", "opus"]) {
      installClaudeTier(name, bundle.base.tiers[name].model);
    }
  });

  function run(payload, { env, args = ["--workers", workers], hook = HOOK } = {}) {
    const result = spawnSync(process.execPath, [hook, ...args], { input: payload, encoding: "utf8",
      env: { ...(env ?? process.env), CLAUDE_CONFIG_DIR: env?.CLAUDE_CONFIG_DIR ?? path.join(directory, "claude") } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return result;
  }

  const invoke = (payload, env) => {
    let event;
    try { event = JSON.parse(payload); } catch {}
    if (event && typeof event === "object" && !Array.isArray(event)) {
      if ([undefined, "PreToolUse"].includes(event.hook_event_name) && !event.session_id) {
        event.session_id = "legacy-test-session";
        event.agent_id = "legacy-test-worker";
      }
      payload = JSON.stringify(event);
    }
    const stateHome = env?.AGENT_WORKBENCH_STATE_HOME ?? path.join(directory, "state");
    const hookEnv = { ...(env ?? process.env), AGENT_WORKBENCH_STATE_HOME: stateHome };
    const result = run(payload, { env: hookEnv });
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
  };

  function mockPrStatus() {
    const log = path.join(directory, "gh-calls.jsonl");
    writeNodeTool(directory, "gh", `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.AWB_TEST_PR_STATUS === "outage") process.exit(1);
process.stdout.write(process.env.AWB_TEST_PR_STATUS);
`);
    return {
      env: (status) => ({
        PATH: directory + path.delimiter + process.env.PATH,
        AWB_TEST_PR_STATUS: typeof status === "string" ? status : JSON.stringify(status),
      }),
      calls: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [],
    };
  }

  const invokeStop = (event) => {
    const result = run(JSON.stringify(event), { args: [] });
    return result.stdout ? JSON.parse(result.stdout) : null;
  };

  function shareStaging(home = directory) {
    const staging = path.join(home, ".local", "share", "agent-workbench", "share");
    fs.mkdirSync(staging, { recursive: true });
    return staging;
  }

  test("Claude share exceptions require a top-level Manager", { skip: windows }, () => {
    const staging = shareStaging();
    const stagedFile = path.join(staging, "staged.txt");
    const source = path.join(directory, "original.txt");
    fs.writeFileSync(source, "fixture");
    fs.writeFileSync(stagedFile, "fixture");
    const manager = { ...t3Env("share-manager"), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(manager.T3CODE_HOME, "share-manager", { relationshipToParent: null, parentThreadId: null }, [], "claude");
    mapT3Sessions(manager.T3CODE_HOME, "share-worker",
      { relationshipToParent: "subagent", parentThreadId: "share-manager" }, [], "claude");
    const shell = (command, cwd, thread = "share-manager") => invoke(JSON.stringify({
      session_id: "share-session", tool_name: "Bash", tool_input: { command }, cwd,
    }), { ...manager, HOME: directory, T3CODE_THREAD_ID: thread });
    const get = `awb share get ${SHARE_ID}`;
    const put = `awb share put ${shellQuote(source)}`;
    assert.equal(shell(get, directory), null);
    assert.equal(shell(put, directory), null);
    assert.equal(shell(put, directory, ""), null);
    for (const command of [get, put]) {
      assert.match(shell(command, directory, "share-worker").permissionDecisionReason, /require .*staging/);
    }
    assert.equal(shell(get, staging, "share-worker"), null);
    assert.equal(shell("awb share put staged.txt", staging, "share-worker"), null);
  });

  const invokeHookAsync = (event, { env, args = ["--workers", workers] } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => {
      if (status !== 0) reject(new Error(stderr || `hook exited ${status}`));
      else resolve(stdout ? JSON.parse(stdout) : null);
    });
    child.stdin.end(JSON.stringify(event));
  });

  function t3Env(thread = "mcp:launch:5f9a6b10-be25-429c-abb6-1ebda0000004") {
    const home = path.join(directory, "t3");
    fs.mkdirSync(path.join(home, "userdata"), { recursive: true });
    fs.writeFileSync(path.join(home, "userdata/environment-id"), "env-1\n");
    return { PATH: process.env.PATH ?? "", T3CODE_HOME: home, T3CODE_THREAD_ID: thread };
  }

  const send = (message, env) => invoke(JSON.stringify({
    hook_event_name: "PreToolUse", tool_name: "mcp__t3-code__t3_thread_send",
    tool_input: { threadId: "peer", mode: "auto", message },
  }), env);

  function counterPath(thread) {
    return path.join(directory, "wbmsg", createHash("sha256").update(thread).digest("hex") + ".seq");
  }

  function configureChief(chief, manager_threads, inbox_intake, manager_result_checkpoint) {
    const overlay = path.join(directory, "chief-workers.yml");
    fs.writeFileSync(overlay, JSON.stringify({ policy: { chief_pm: chief, manager_threads, inbox_intake, manager_result_checkpoint } }));
    bundle = workerBundle(WORKERS, [overlay]);
    fs.writeFileSync(workers, JSON.stringify(bundle));
  }

  function configureObservers(...observer_threads) {
    const overlay = path.join(directory, "observer-workers.yml");
    fs.writeFileSync(overlay, JSON.stringify({ policy: { observer_threads } }));
    bundle = workerBundle(WORKERS, [overlay]);
    fs.writeFileSync(workers, JSON.stringify(bundle));
  }

  function mapT3Sessions(home, thread, lineage, sessions, driver, ownerNodeId = null, threadDetails = {}) {
    const file = path.join(home, "userdata/statev2.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_threads (
          thread_id TEXT NOT NULL, driver TEXT NOT NULL, owner_node_id TEXT, payload_json TEXT NOT NULL
        );
      `);
      db.prepare("INSERT OR IGNORE INTO orchestration_v2_projection_threads VALUES (?, ?)").run(thread, JSON.stringify({ lineage, ...threadDetails }));
      const insert = db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)");
      for (const nativeId of sessions) insert.run(thread, driver, ownerNodeId, JSON.stringify({ nativeThreadRef: { nativeId } }));
    } finally {
      db.close();
    }
  }

  const rosterLane = (id, thread, harness, fields = {}) => ({ id, name: id, thread, harness, state: "active",
    role: "lane", host: "example-host", env: "env-1", previous_threads: [], paths: [], repos: [], ...fields });
  const rosterBytes = (lanes, generation = 1) => JSON.stringify({ schema: "ostrom-roster/v1", generation,
    as_of: "2026-12-08T00:00:00Z", generated_at: "2026-12-08T00:00:00Z", lanes });

  function writeRosterMode(root, mode) {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "identity-mode.json"), JSON.stringify({ mode }));
  }

  function shadowRows(root) {
    return fs.readFileSync(path.join(root, "roster-shadow.jsonl"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  }

  for (const host of ["claude", "codex", "antigravity"]) {
    test(`${host} legacy authority and denial order survive roster shadow and rollback`, () => {
      const manager = "example-manager";
      const worker = "example-worker";
      const chief = "example-chief";
      const env = { ...t3Env(manager), AGENT_WORKBENCH_STATE_HOME: path.join(directory, ".local", "state"),
        NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
      const root = path.join(env.AGENT_WORKBENCH_STATE_HOME, "agent-workbench");
      writeRosterMode(root, "legacy");
      configureChief({ environment: "env-1", thread: chief }, [manager], { coordinator: { environment: "env-1", thread: "coord-thread" } });
      const driver = host === "claude" ? "claudeAgent" : host;
      mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, ["manager-session"], driver);
      mapT3Sessions(env.T3CODE_HOME, worker, { relationshipToParent: "subagent", parentThreadId: manager }, ["worker-session"], driver);
      fs.writeFileSync(path.join(root, "codex-managers.json"), JSON.stringify({ sessions: ["manager-session", "worker-session"] }));
      fs.writeFileSync(path.join(root, "antigravity-managers.json"), JSON.stringify({ threads: [manager, worker] }));
      const roster = path.join(root, "roster.json");
      fs.writeFileSync(roster, rosterBytes([
        rosterLane("chief", chief, host, { role: "chief_pm" }),
        rosterLane("manager", manager, host, { env: "other-env" }),
        rosterLane("worker", worker, host),
      ]));
      const log = path.join(root, "roster-shadow.jsonl");
      const call = (actor, deferred, kind, nativeWorker = false, extraEnv = {}) => {
        const args = { threadId: chief, environmentId: "env-1", mode: "auto", message: `Example.\n\n-- WB_MSG kind=${kind} re=none` };
        const operation = deferred ? "tool_call" : "t3_thread_send";
        const input = deferred ? { name: "t3_thread_send", arguments: args } : args;
        const event = host === "antigravity" ? { toolCall: { name: `mcp_t3-code_${operation}`, args: input } } : {
          hook_event_name: "PreToolUse", tool_name: `mcp__t3_code__${operation}`, tool_input: input,
          session_id: actor === manager ? "manager-session" : "worker-session", ...(nativeWorker && { agent_id: "worker" }),
        };
        const result = run(JSON.stringify(event), { env: { ...env, T3CODE_THREAD_ID: actor, ...extraEnv },
          args: ["--workers", workers, "--host", host] });
        const { decision, reason, hookSpecificOutput } = JSON.parse(result.stdout);
        assert.equal(decision ?? hookSpecificOutput.permissionDecision, "deny");
        return reason ?? hookSpecificOutput.permissionDecisionReason;
      };

      const legacyReason = call(manager, false, "plan");
      assert.match(legacyReason, /^Chief PM requires a final WB_MSG footer/);
      const legacyWorkerReason = call(worker, true, "status");
      assert.match(legacyWorkerReason, /Retry with mode: "queue"/);
      assert.equal(fs.existsSync(log), false);

      writeRosterMode(root, "roster");
      assert.equal(call(manager, true, "plan"), legacyReason, "a mode file from the earlier draft cannot promote authority");
      assert.equal(fs.existsSync(log), false);

      writeRosterMode(root, "shadow");
      fs.mkdirSync(log);
      assert.equal(call(manager, true, "plan"), legacyReason, "a log open failure preserves the first live denial");
      assert.equal(call(worker, true, "status"), legacyWorkerReason);
      const blocked = rosterStatus(directory).roster_shadow;
      assert.equal(blocked.log_byte_coverage.state, "error");
      assert.equal(blocked.observation.state, "unverified");
      fs.rmdirSync(log);

      if (host === "claude" && !windows) {
        const target = path.join(directory, "shadow-link-target.jsonl");
        fs.writeFileSync(target, "preserve this file\n");
        fs.symlinkSync(target, log);
        assert.equal(call(manager, true, "plan"), legacyReason);
        assert.equal(fs.readFileSync(target, "utf8"), "preserve this file\n");
        fs.unlinkSync(log);
      }

      if (host === "antigravity") {
        const fault = path.join(directory, "shadow-fault.mjs");
        fs.writeFileSync(fault, `const find = Array.prototype.find;
let rosterFinds = 0;
Array.prototype.find = function (...args) {
  if (this[0]?.id === "chief" && this[0]?.role === "chief_pm" &&
      ++rosterFinds === Number(process.env.AWB_TEST_SHADOW_THROW_ON)) throw new Error("injected roster lookup error");
  return find.apply(this, args);
};\n`);
        const failOnLookup = (lookup) => call(manager, true, "plan", false, {
          NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${pathToFileURL(fault).href}`,
          AWB_TEST_SHADOW_THROW_ON: String(lookup),
        });
        assert.equal(failOnLookup(1), legacyReason, "an exception in caller shadow evaluation preserves the first live denial");
        assert.equal(fs.existsSync(log), false);
        assert.equal(failOnLookup(2), legacyReason, "an exception in Chief shadow evaluation preserves the first live denial");
        assert.deepEqual(shadowRows(root).map(({ field }) => field), ["caller_role"]);
        const partial = rosterStatus(directory).roster_shadow;
        assert.equal(partial.log_byte_coverage.state, "complete");
        assert.equal(partial.observation.state, "unverified");
        fs.unlinkSync(log);
      }

      assert.equal(call(manager, true, "plan"), legacyReason);
      const [caller, admission] = shadowRows(root);
      assert.deepEqual([caller.field, caller.lane, caller.agreement, caller.legacy, caller.roster, caller.live],
        ["caller_role", "unmatched", false, true, false, true]);
      assert.deepEqual([admission.field, admission.lane, admission.agreement, admission.legacy, admission.roster, admission.live],
        ["chief_footer", "chief", false, false, true, false]);
      for (const marked of host === "antigravity" ? [false] : [false, true]) {
        assert.equal(call(worker, true, "status", marked), legacyWorkerReason);
        assert.equal(shadowRows(root).at(-1).roster, false, "a roster match cannot promote a T3 child");
      }
      assert.doesNotMatch(fs.readFileSync(log, "utf8"), /Example\.|WB_MSG/);

      const validRoster = fs.readFileSync(roster);
      fs.writeFileSync(roster, '{"schema":"ostrom-roster/v1","lanes":null}');
      const observations = shadowRows(root).length;
      assert.equal(call(manager, true, "plan"), legacyReason, "an unusable roster preserves the first live denial");
      assert.equal(call(worker, true, "status"), legacyWorkerReason);
      assert.deepEqual(shadowRows(root).slice(observations).map(({ field, unavailable }) => [field, unavailable]),
        [["caller_role", true], ["chief_footer", true], ["caller_role", true]]);
      fs.writeFileSync(roster, validRoster);

      const bytes = fs.readFileSync(log);
      if (host === "claude") {
        const lock = `${log}.lock`;
        fs.mkdirSync(lock);
        try {
          const before = rosterStatus(directory).roster_shadow;
          assert.equal(before.log_byte_coverage.state, "partial");
          assert.equal(before.log_byte_coverage.writer_locked, true);
          assert.equal(before.log_byte_coverage.capped, false);
          // The synchronous hook finishes while the lock is held, exhausting its retry.
          assert.equal(call(manager, true, "plan"), legacyReason);
          assert.deepEqual(fs.readFileSync(log), bytes);
        } finally { fs.rmdirSync(lock); }
        const after = rosterStatus(directory).roster_shadow;
        assert.equal(after.log_byte_coverage.state, "complete");
        assert.equal(after.log_byte_coverage.writer_locked, false);
        assert.equal(after.observation.state, "unverified");
      }
      writeRosterMode(root, "legacy");
      assert.equal(call(manager, false, "plan"), legacyReason);
      assert.deepEqual(fs.readFileSync(log), bytes);
      assert.ok(fs.existsSync(roster));
    });
  }

  test("concurrent shadow appends preserve earlier rows and stop at the cap", async () => {
    const home = path.join(directory, "cap-home");
    const stateHome = path.join(home, ".local", "state");
    const root = path.join(stateHome, "agent-workbench");
    writeRosterMode(root, "shadow");
    const log = path.join(root, "roster-shadow.jsonl");
    const prior = Buffer.alloc(ROSTER_SHADOW_STOP_BYTES - 1, " ");
    prior.write(JSON.stringify({ field: "caller_role", lane: "earlier", generation: 1, unavailable: false, agreement: true }));
    prior[prior.length - 1] = 10;
    fs.writeFileSync(log, prior);
    const env = { ...t3Env(), AGENT_WORKBENCH_STATE_HOME: stateHome, CLAUDE_CONFIG_DIR: path.join(directory, "claude") };
    const event = { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: log }, session_id: "example-session" };
    const options = { env, args: ["--workers", workers, "--host", "claude"] };
    const outcomes = await Promise.all([1, 2, 3].map(() => invokeHookAsync(event, options)));
    assert.deepEqual(outcomes, [null, null, null]);

    const shadow = rosterStatus(home).roster_shadow;
    const { log_byte_coverage: coverage } = shadow;
    assert.equal(shadow.observation.state, "unverified");
    assert.equal(coverage.state, "partial");
    assert.equal(coverage.capped, true);
    assert.equal(coverage.writer_locked, false);
    assert.ok(coverage.file_bytes <= ROSTER_SHADOW_MAX_BYTES);
    assert.equal(coverage.to_byte, coverage.file_bytes);
    assert.equal(coverage.invalid_rows, 0);
    assert.equal(shadow.by_field.caller_role.agreements, 1);
    assert.equal(shadow.by_field.caller_role.unavailable, 1);
    assert.deepEqual(fs.readFileSync(log).subarray(0, prior.length), prior);
    if (!windows) assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  });

  test("Claude shadow resolves native child lineage ahead of the ambient Manager thread", () => {
    const manager = "example-manager";
    const worker = "example-worker";
    const env = { ...t3Env(manager), AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state"),
      NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    const root = path.join(env.AGENT_WORKBENCH_STATE_HOME, "agent-workbench");
    writeRosterMode(root, "legacy");
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, ["manager-session"], "claudeAgent");
    mapT3Sessions(env.T3CODE_HOME, worker, { relationshipToParent: "subagent", parentThreadId: manager }, ["worker-session"], "claudeAgent");
    fs.writeFileSync(path.join(root, "roster.json"), rosterBytes([rosterLane("manager", manager, "claude")]));
    const call = (session) => run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read",
      tool_input: { file_path: path.join(directory, "example.txt") }, session_id: session }),
    { env, args: ["--workers", workers, "--host", "claude"] }).stdout;

    const legacy = call("worker-session");
    writeRosterMode(root, "shadow");
    assert.equal(call("worker-session"), legacy);
    call("manager-session");
    const [child, parent] = shadowRows(root);
    assert.deepEqual([child.field, child.lane, child.legacy, child.roster, child.live],
      ["caller_role", "unmatched", true, false, true]);
    assert.deepEqual([parent.field, parent.lane, parent.legacy, parent.roster, parent.live],
      ["caller_role", "manager", true, true, true]);
  });

  test("installed hook observes previous Chief correlation and unavailable snapshots without Setup", () => {
    const home = path.join(directory, "hook-only-home");
    const skill = path.join(home, ".agents/skills/orchestrate-harnesses");
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.cpSync(path.join(ROOT, "skills/orchestrate-harnesses"), skill, { recursive: true });
    const root = path.join(home, ".local/state/agent-workbench");
    writeRosterMode(root, "shadow");
    const chief = "current-chief";
    const previous = "previous-chief";
    const manager = "example-manager";
    configureChief({ environment: "env-1", thread: chief }, [manager]);
    const env = { ...t3Env(manager), HOME: home, USERPROFILE: home, NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, ["manager-session"], "claudeAgent");
    const call = (ref) => {
      const event = { hook_event_name: "PreToolUse", session_id: "manager-session", tool_name: "mcp__t3_code__t3_thread_send",
        tool_input: { threadId: chief, environmentId: "env-1", mode: "auto",
          message: `Forecast.\n\n-- WB_MSG kind=status re=${sampleMessageRef(ref.slice(-8), 42)} eta=2026-12-09T14:30Z` } };
      const result = run(JSON.stringify(event), { env, hook: path.join(skill, "scripts/policy-hook"), args: ["--workers", workers, "--host", "claude"] });
      return JSON.parse(result.stdout).hookSpecificOutput;
    };
    const roster = path.join(root, "roster.json");
    const publish = (days, generation) => fs.writeFileSync(roster, rosterBytes([
      rosterLane("chief", chief, "claude", { role: "chief_pm", previous_threads: [
        { env: "previous-env", thread: previous, moved_at: new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString() },
      ] }), rosterLane("manager", manager, "claude"),
    ], generation));

    publish(5, 1);
    assert.equal(call(previous).permissionDecision, "deny", "previous owner correlation is shadow only");
    const comparison = () => {
      const { generation, agreement, unavailable, legacy, roster, live } = shadowRows(root).at(-1);
      return { generation, agreement, unavailable, legacy, roster, live };
    };
    assert.deepEqual(comparison(), { generation: 1, agreement: false, unavailable: false, legacy: false, roster: true, live: false });
    assert.notEqual(call(chief).permissionDecision, "deny");
    assert.deepEqual(comparison(), { generation: 1, agreement: true, unavailable: false, legacy: true, roster: true, live: true });
    publish(31, 2);
    assert.equal(call(previous).permissionDecision, "deny");
    assert.deepEqual(comparison(), { generation: 2, agreement: true, unavailable: false, legacy: false, roster: false, live: false });
    fs.writeFileSync(roster, "invalid snapshot");
    assert.equal(call(previous).permissionDecision, "deny");
    assert.deepEqual(comparison(), { generation: null, agreement: false, unavailable: true, legacy: false, roster: null, live: false });
    const { roster_shadow: totals } = rosterStatus(home);
    assert.equal(totals.by_lane_generation["chief@1"].disagreements, 1);
    assert.equal(totals.unavailable, 2);
    assert.equal(totals.by_field.chief_footer.by_lane_generation["chief@1"].disagreements, 1);
    assert.equal(totals.by_field.chief_footer.unavailable, 1);
    assert.equal(totals.by_field.caller_role.unavailable, 1);
  });

  const sendChief = { environment: "env-1", thread: "chief-thread" };
  const sendPeer = "manager-peer";
  const sendParent = "manager-parent";
  const sendInput = (threadId, mode) => ({
    threadId, ...(mode === undefined ? {} : { mode }), message: "Finished.\n\n-- WB_MSG kind=alert re=none",
  });

  function assertSendAllowed(result, mode) {
    assert.equal(result?.permissionDecision ?? result?.decision ?? "allow", "allow");
    const input = result?.updatedInput ?? result?.overwrite;
    assert.match(input?.message, /-- WB_MSG from=env-1\//);
    if (result.updatedInput) assert.equal(result.updatedInput.mode, mode);
  }

  function assertWorkerSendModes(sendTool, target) {
    for (const mode of [undefined, "auto", "steer", "restart"]) {
      const result = sendTool(sendInput(target, mode));
      assert.equal(result?.permissionDecision ?? result?.decision, "deny", `${target}: ${mode}`);
      assert.match(result.permissionDecisionReason ?? result.reason, /Retry with mode: "queue"\./);
      assert.equal(denialEntries().at(-1).rule, "worker-send-mode");
    }
    assertSendAllowed(sendTool(sendInput(target, "queue")), "queue");
  }

  for (const [host, prefix, limit] of [
    ["claude", "mcp__t3-code__", 5], ["codex", "mcp__t3_code__", 5], ["antigravity", "mcp_t3-code_", 8],
  ]) {
    test(`${host} deferred T3 sends share direct send stamping, admission and counting`, () => {
      const manager = "example-manager";
      const worker = "example-worker";
      const env = { ...t3Env(manager), NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
        AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state") };
      configureChief(sendChief, [manager, sendPeer]);
      const driver = host === "claude" ? "claudeAgent" : host;
      mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, ["manager-session"], driver);
      mapT3Sessions(env.T3CODE_HOME, worker, { relationshipToParent: "subagent", parentThreadId: manager }, ["worker-session"], driver);
      const enrolment = path.join(env.AGENT_WORKBENCH_STATE_HOME, "agent-workbench");
      fs.mkdirSync(enrolment, { recursive: true });
      fs.writeFileSync(path.join(enrolment, "antigravity-managers.json"), JSON.stringify({ threads: [manager] }));
      fs.writeFileSync(path.join(enrolment, "codex-managers.json"), JSON.stringify({ sessions: ["manager-session"] }));

      const sessions = new Map([[manager, "manager-session"], [worker, "worker-session"]]);
      const call = ([name, args], thread = manager, hook_event_name = "PreToolUse", nativeWorker = thread === worker,
        config = workers, launchThread = thread) => {
        const payload = host === "antigravity" ? { toolCall: { name, args }, lastUserInput: "Review the result." } : {
          hook_event_name, session_id: sessions.get(thread), turn_id: "example-turn",
          tool_name: name, tool_input: args, ...(nativeWorker && { agent_id: "native-worker" }),
        };
        const result = run(JSON.stringify(payload), {
          env: { ...env, T3CODE_THREAD_ID: launchThread }, args: ["--workers", config, "--host", host],
        });
        const output = result.stdout ? JSON.parse(result.stdout) : {};
        return host === "antigravity" ? output : output.hookSpecificOutput ?? {};
      };
      if (host !== "antigravity") call([undefined, undefined], manager, "UserPromptSubmit");
      const direct = (input) => [prefix + "t3_thread_send", input];
      const dispatch = (input, name = " t3_thread_send ") => [prefix + "tool_call", { name, arguments: input }];
      const updates = (result) => result.overwrite ?? result.updatedInput;
      const disposition = (result) => result.decision ?? result.permissionDecision;
      const reason = (result) => result.reason ?? result.permissionDecisionReason;
      const referral = sampleMessageRef(sendChief.thread.slice(-8), "42");
      const input = {
        threadId: sendChief.thread, environmentId: sendChief.environment, mode: "steer", clientRequestId: "example-request",
        freshContext: true, outputSchema: { type: "object" },
        message: `Finished.\n\n-- WB_MSG from=example/forged kind=review id=forged:1 re=${referral} eta=2026-12-04T13:15Z`,
      };
      const stamped = (fields, thread) => {
        assert.match(fields.message, new RegExp(`^Finished.\\n\\n-- WB_MSG from=env-1/${thread} kind=review sent=\\S+ id=${thread.slice(-8)}:[1-9]\\d* re=${referral} eta=2026-12-04T13:15Z$`));
        return fields.message;
      };
      const receipt = (message) => ({ clientRequestId: / id=(\S+)/.exec(message)[1] });
      const directUpdate = updates(call(direct(input)));
      stamped(directUpdate, manager);
      assert.deepEqual(directUpdate, {
        ...(host === "antigravity" ? {} : input), message: directUpdate.message, ...receipt(directUpdate.message),
      });

      const lazy = (tool, args, ServerName = "t3-code") => ["call_mcp_tool", { ServerName, ToolName: tool, Arguments: args }];
      const transports = [{
        wrap: (args) => dispatch(args),
        nested: (update) => update.arguments,
        expected: (args) => host === "antigravity" ? { arguments: args } : dispatch(args)[1],
      }];
      if (host === "antigravity") transports.push({
        wrap: (args) => lazy("tool_call", dispatch(args)[1]),
        nested: (update) => update.Arguments.arguments,
        expected: (args) => ({ Arguments: dispatch(args)[1] }),
      }, {
        wrap: (args) => lazy("t3_thread_send", args),
        nested: (update) => update.Arguments,
        expected: (args) => ({ Arguments: args }),
      });

      for (const { wrap, nested, expected } of transports) {
        const changed = updates(call(wrap(input)));
        const message = stamped(nested(changed), manager);
        assert.deepEqual(changed, expected({ ...input, message, ...receipt(message) }));

        const routine = call(wrap({ ...input, message: "Routine update.\n\n-- WB_MSG kind=status re=none" }));
        assert.equal(disposition(routine), "deny");
        assert.match(reason(routine), /Chief PM requires/);
        const workerSteer = call(wrap({ ...input, threadId: manager }), worker);
        assert.equal(disposition(workerSteer), "deny");
        assert.match(reason(workerSteer), /Retry with mode: "queue"/);
        const workerQueue = updates(call(wrap({ ...input, threadId: manager, mode: "queue" }), worker));
        const workerMessage = stamped(nested(workerQueue), worker);
        assert.deepEqual(workerQueue, expected({ ...input, threadId: manager, mode: "queue", message: workerMessage }));

        const planToChief = call(wrap({ ...input, message: "Committed delivery.\n\n-- WB_MSG kind=plan re=none eta=2026-12-09T14:30Z" }));
        assert.equal(disposition(planToChief), "deny");
        assert.match(reason(planToChief), /Chief PM requires/);
        const peerPlan = call(wrap({ ...input, threadId: sendPeer,
          message: "Committed delivery.\n\n-- WB_MSG kind=plan re=task:7 eta=2026-12-09T14:30Z" }));
        assert.notEqual(disposition(peerPlan), "deny");
        assert.match(nested(updates(peerPlan)).message,
          /kind=plan sent=\S+ id=\S+ re=task:7 eta=2026-12-09T14:30Z$/);
      }

      const coordinator = { environment: "coordinator-env", thread: "coordinator-thread" };
      const toCoordinator = { ...input, threadId: coordinator.thread, environmentId: coordinator.environment };
      const routineStatus = "Lane update.\n\n-- WB_MSG kind=status re=none";
      const { environmentId: omitted, ...localChief } = input;
      const forecast = { ...localChief, message: `Forecast. ETA: 2026-12-04T13:15Z\n\n-- WB_MSG kind=status re=${referral}` };
      const prose = "Status and ETA are available in Ostrom.";
      const request = "Please check the delivery window.\n\n-- WB_MSG kind=request re=none";
      const directOverwrite = ({ message, mode, clientRequestId }) => ({
        message, ...(mode === undefined ? {} : { mode }),
        ...(clientRequestId === / id=(\S+)/.exec(message)?.[1] && clientRequestId ? { clientRequestId } : {}),
      });
      const directTransport = {
        wrap: direct, nested: (update) => update,
        expected: (args) => host === "antigravity" ? directOverwrite(args) : args,
      };
      const allTransports = [directTransport, ...transports];

      {
        const arbitrary = { ...input, threadId: "unregistered-target", environmentId: "other-environment" };
        const launchThread = host === "codex" ? "stale-launch-thread" : manager;
        const directAlias = {
          ...directTransport,
          wrap: (args) => ["mcp__t3_code_direct__t3_thread_send", args],
        };
        for (const { wrap, nested } of [...allTransports, ...(host === "codex" ? [directAlias] : [])]) {
          const counter = counterPath(manager);
          const next = Number(fs.readFileSync(counter, "utf8")) + 1;
          for (const [index, reference, authoredId, requestId] of [
            [next, "none", "draft:41", { retry: true }],
            [next + 1, "prior:42", sampleMessageRef(manager.slice(-8), next + 1), sampleMessageRef(manager.slice(-8), next + 1)],
          ]) {
            const args = { ...arbitrary, clientRequestId: requestId, message: `Finished.\n\n-- WB_MSG from=wrong/actor kind=review id=${authoredId} re=${reference}` };
            const update = nested(updates(call(wrap(args), manager, "PreToolUse", false, workers, launchThread)));
            const id = sampleMessageRef(manager.slice(-8), index);
            assert.equal(update.clientRequestId, id);
            assert.match(update.message, new RegExp(`^Finished.\\n\\n-- WB_MSG from=env-1/${manager} kind=review sent=\\S+ id=${id} re=${reference}$`));
            assert.equal(Number(fs.readFileSync(counter, "utf8")), index);
          }

          const footer = "-- WB_MSG kind=request re=none";
          for (const [message, diagnostic] of [
            ["Finished.", /exactly one final WB_MSG footer/],
            [`Finished.\n${footer}\nMore.`, /exactly one final WB_MSG footer/],
            [`Finished.\n  ${footer}\n${footer}`, /exactly one final WB_MSG footer/],
            ["Finished.\n-- WB_MSG: kind=request re=none", /Malformed WB_MSG footer/],
            [`Finished.\n${footer} garbage`, /Malformed WB_MSG footer/],
            ["Finished.\n-- WB_MSG re=none", /one defined kind/],
            ["Finished.\n-- WB_MSG kind=other re=none", /one defined kind/],
            [`Finished.\n${footer} kind=`, /duplicate kind/],
            ["Finished.\n-- WB_MSG kind=request", /requires re=none/],
            [`Finished.\n${footer} re=`, /duplicate re/],
            ["Finished.\n-- WB_MSG kind=request re=", /Invalid WB_MSG re=""/],
            ["Finished.\n-- WB_MSG kind=request re=loose:0", /Invalid WB_MSG re="loose:0"/],
            [`Finished.\n-- WB_MSG kind=request re=bad\x1b${"x".repeat(80)}`, /Invalid WB_MSG re="bad\\u001b.{60}"…/],
          ]) {
            const result = call(wrap({ ...arbitrary, message }));
            assert.equal(disposition(result), "deny");
            assert.match(reason(result), diagnostic);
            assert.equal(updates(result), undefined);
          }
          assert.equal(Number(fs.readFileSync(counter, "utf8")), next + 1);
        }
      }

      const legacyConfig = path.join(directory, "legacy-workers.json");
      const witnessConfig = path.join(directory, "witness-workers.json");
      const witnessReason = "Typed intake fixture reached the send guard.";
      const routineReason = "Record routine status, ETAs, progress, and acknowledgments in your Ostrom lane record.";
      const workerModeReason = 'Worker sends to a Manager must use mode: "queue" so they never steer a Manager turn ' +
        'or cancel an open question. Retry with mode: "queue".';
      const admissionReason = "Chief PM requires a final WB_MSG footer with kind=decision-request, kind=blocked, kind=alert, kind=review, kind=decision, kind=handover, or kind=result with re in Chief PM's WB_MSG ID format. Record routine status and heartbeats in Ostrom or your own thread.";
      const snapshot = (result) => JSON.parse(JSON.stringify({ ...result,
        rule: disposition(result) === "deny" ? denialEntries(env.AGENT_WORKBENCH_STATE_HOME).at(-1)?.rule : undefined,
      }, (key, value) => key === "message" ? value.replace(/ sent=\S+ id=\S+/g, " sent=<time> id=<stamp>") :
        key === "clientRequestId" ? "<stamp>" : value));

      configureChief(sendChief, [manager], { coordinator });
      const witness = structuredClone(bundle);
      const candidateRule = witness.base.policy.rules?.find((row) => row.id === "chief-inbox");
      assert.ok(candidateRule, `${host} parity setup: distributed intake row did not compile`);
      candidateRule.reason = witnessReason;
      fs.writeFileSync(witnessConfig, JSON.stringify(witness));
      const witnessInput = direct({ ...toCoordinator, mode: "queue", message: routineStatus });
      assert.equal(reason(call(witnessInput, manager, "PreToolUse", false, witnessConfig)), witnessReason,
        `${host} parity setup: the hook did not use the compiled rule and shared evaluator`);

      for (const setting of [{ coordinator }, false, undefined]) {
        configureChief(sendChief, [manager], setting);
        const legacy = structuredClone(bundle);
        for (const config of [legacy.base, ...Object.values(legacy.profiles)]) delete config.policy.rules;
        fs.writeFileSync(legacyConfig, JSON.stringify(legacy));
        const cases = setting ? [
          ...[input, toCoordinator].flatMap((target) => ["status", "eta", "progress", "ack"].map((kind) => ({
            args: { ...target, mode: "queue", message: `Lane update.\n\n-- WB_MSG kind=${kind} re=none` },
            expectedReason: kind === "ack"
              ? "Record routine results and acknowledgments with `ostrom checkpoint add`."
              : routineReason,
            rule: "chief-inbox",
          }))),
          { args: { ...input, mode: "queue", message: `${routineStatus}\nFurther details.` },
            expectedReason: "Add exactly one final WB_MSG footer after the message body.", rule: "wb-msg-footer" },
          { args: { ...input, message: routineStatus }, actor: worker, nativeWorker: host !== "claude",
            expectedReason: workerModeReason, rule: "worker-send-mode" },
          { args: { ...input, mode: "queue", message: routineStatus },
            actor: host === "claude" ? worker : manager, nativeWorker: false, expectedReason: routineReason, rule: "chief-inbox" },
          { args: { ...input, mode: "queue", message: prose },
            actor: host === "claude" ? worker : manager, nativeWorker: false,
            expectedReason: host === "claude" ? admissionReason : "Add exactly one final WB_MSG footer after the message body.",
            rule: host === "claude" ? "chief-inbox" : "wb-msg-footer" },
          ...[input, toCoordinator].map((target) => ({ args: { ...target, environmentId: "other-env", message: routineStatus },
            mode: "steer" })),
          { args: input, mode: "queue" },
          { args: { ...toCoordinator, message: request }, mode: "queue" },
        ] : [{ args: forecast, mode: "steer" }, { args: { ...toCoordinator, message: routineStatus }, mode: "steer" }];
        for (const transport of allTransports) {
          for (const { args, actor, nativeWorker, expectedReason, rule, mode } of cases) {
            const envelope = transport.wrap(args);
            const label = JSON.stringify({ host, envelope, actor, nativeWorker, intake: setting ?? "absent" });
            const baseline = snapshot(call(envelope, actor, "PreToolUse", nativeWorker, legacyConfig));
            const candidate = snapshot(call(envelope, actor, "PreToolUse", nativeWorker));
            assert.deepEqual(candidate, baseline, `intake parity mismatch ${label}`);
            if (expectedReason) {
              assert.equal(disposition(candidate), "deny", label);
              assert.equal(reason(candidate), expectedReason, label);
              assert.equal(candidate.rule, rule, label);
              assert.equal(updates(candidate), undefined, label);
            } else {
              assert.notEqual(disposition(candidate), "deny", label);
              const update = updates(candidate);
              const message = transport.nested(update).message;
              const expected = { ...args, mode, message, ...receipt(message) };
              assert.deepEqual(update, transport === directTransport && host === "antigravity" && mode === args.mode
                ? directOverwrite({ ...expected, mode: undefined }) : transport.expected(expected), label);
            }
          }
        }
      }

      if (host === "claude") {
        configureChief(sendChief, [manager], { coordinator });
        const routine = "Routine status.\n\n-- WB_MSG kind=status";
        const withoutAdmission = "Important result without an admitted footer.";
        const claudeChild = (transport, args) => call(transport.wrap(args), worker, "PreToolUse", false);
        for (const transport of allTransports) {
          const unadmitted = claudeChild(transport, { ...input, mode: "queue", message: withoutAdmission });
          assert.equal(disposition(unadmitted), "deny");
          assert.equal(reason(unadmitted), admissionReason);

          const steeringRoutine = claudeChild(transport, { ...input, mode: "steer", message: routine });
          assert.equal(disposition(steeringRoutine), "deny");
          assert.equal(reason(steeringRoutine), workerModeReason);

          const queuedRoutine = claudeChild(transport, { ...input, mode: "queue", message: routine });
          assert.equal(disposition(queuedRoutine), "deny");
          assert.equal(reason(queuedRoutine), routineReason);
        }
      }

      // Exercise the opt-in rule through the same installed send envelopes.
      const routingCoordinator = { environment: "env-1", thread: "routing-coordinator" };
      const routing = { chief: { allowed_senders: [routingCoordinator] }, failover: { audit: true } };
      configureChief(sendChief, [manager, routingCoordinator.thread], { coordinator: routingCoordinator });
      const laneInput = { threadId: sendChief.thread, message:
        `Request review.\n\n-- WB_MSG from=env-1/${routingCoordinator.thread} kind=alert re=none` };
      assert.notEqual(disposition(call(direct(laneInput))), "deny", "legacy intake alone leaves this route open");
      const coordinatorSession = "routing-coordinator-session";
      sessions.set(routingCoordinator.thread, coordinatorSession);
      mapT3Sessions(env.T3CODE_HOME, routingCoordinator.thread, { relationshipToParent: null }, [coordinatorSession], driver);
      mapT3Sessions(env.T3CODE_HOME, sendChief.thread, { relationshipToParent: null }, ["chief-session"], driver);
      sessions.set(sendChief.thread, "chief-session");
      fs.writeFileSync(path.join(enrolment, "antigravity-managers.json"),
        JSON.stringify({ threads: [manager, routingCoordinator.thread, sendChief.thread] }));
      fs.writeFileSync(path.join(enrolment, "codex-managers.json"),
        JSON.stringify({ sessions: ["manager-session", coordinatorSession, "chief-session"] }));
      bundle.base.routing = routing;
      fs.writeFileSync(workers, JSON.stringify(bundle));
      const marked = { ...laneInput, message: `AWB Chief failover: Coordinator unavailable\n\n${laneInput.message}` };
      const routedTransports = [...allTransports, ...(host === "codex" ? [{
        ...directTransport, wrap: (args) => ["mcp__t3_code_direct__t3_thread_send", args],
      }] : [])];
      const auditRows = () => denialEntries(env.AGENT_WORKBENCH_STATE_HOME).filter((row) => row.decision === "exception-used");
      for (const { wrap, nested } of routedTransports) {
        const send = (args, ...actor) => call(wrap(args), ...actor);
        for (const mode of [undefined, "auto", "steer", "restart", "queue"]) {
          assert.match(reason(send({ ...laneInput, mode })), /Direct Chief PM delivery requires/);
        }
        assert.match(reason(send({ ...marked, message: marked.message.replace("kind=alert", "kind=result") })),
          /Direct Chief PM delivery requires/, "a result with checkpoint routing off still requires an allowlisted sender");
        for (const marker of ["AWB Chief failover:   \n\n", "Reason: Coordinator unavailable\n\n",
          "Quoted text\nAWB Chief failover: Coordinator unavailable\n\n"]) {
          assert.equal(disposition(send({ ...laneInput, message: marker + laneInput.message })), "deny", marker);
        }
        assert.equal(disposition(send({ ...marked, mode: "queue" }, worker, "PreToolUse", true)), "deny");
        if (host !== "antigravity") {
          assert.equal(disposition(send({ ...marked, mode: "queue" }, worker, "PreToolUse", false, workers, routingCoordinator.thread)), "deny");
        }
        if (host === "codex" || host === "antigravity") {
          const unenrolled = `unenrolled-${host}`;
          const unenrolledSession = `session-${unenrolled}`;
          sessions.set(unenrolled, unenrolledSession);
          mapT3Sessions(env.T3CODE_HOME, unenrolled, { relationshipToParent: null }, [unenrolledSession], driver);
          const denied = send({ ...marked, mode: "queue" }, unenrolled, "PreToolUse", false);
          assert.equal(disposition(denied), "deny", `${host} unenrolled top-level caller`);
          assert.match(reason(denied), /enrolled Manager main loop/);
          assert.equal(updates(denied), undefined);
        }
        if (host === "claude") {
          // The native event has no child marker, but T3 records this caller as a delegated child.
          const markerlessWorker = send({ ...marked, mode: "queue" }, worker, "PreToolUse", false);
          assert.equal(disposition(markerlessWorker), "deny");
          assert.match(reason(markerlessWorker), /verified top-level T3 caller/);
          assert.equal(updates(markerlessWorker), undefined);
        }
        const coordinatorSend = send(laneInput, routingCoordinator.thread);
        assert.match(nested(updates(coordinatorSend)).message, /-- WB_MSG from=env-1\/routing-coordinator kind=alert/);
        assert.notEqual(disposition(send({ ...laneInput, environmentId: "other-env" })), "deny");
        assert.notEqual(disposition(send({ ...laneInput, threadId: manager }, sendChief.thread)), "deny");
        assert.notEqual(disposition(send({ ...laneInput, threadId: routingCoordinator.thread })), "deny");
        const count = auditRows().length;
        const accepted = nested(updates(send(marked)));
        assert.match(accepted.message, /^AWB Chief failover: Coordinator unavailable\n/);
        assert.match(accepted.message, /\n-- WB_MSG from=env-1\/example-manager kind=alert .* re=none$/);
        assert.equal(accepted.clientRequestId, / id=(\S+)/.exec(accepted.message)[1]);
        assert.equal(auditRows().length, count + 1);
        assert.deepEqual(auditRows().at(-1), { host, rule: "chief-routing-failover", decision: "exception-used", origin: "user", scope: "host" });
      }
      const environmentFile = path.join(env.T3CODE_HOME, "userdata", "environment-id");
      fs.renameSync(environmentFile, environmentFile + ".missing");
      try {
        const count = auditRows().length;
        for (const { wrap } of routedTransports) {
          const unresolved = call(wrap(marked));
          assert.equal(disposition(unresolved), "deny");
          assert.match(reason(unresolved), /Could not verify the Chief PM destination environment/);
          assert.equal(updates(unresolved), undefined);
          const differentDestination = call(wrap({ ...marked, environmentId: "other-env" }));
          assert.equal(disposition(differentDestination), "deny");
          assert.match(reason(differentDestination), /native T3 sender identity/);
          assert.equal(updates(differentDestination), undefined);
        }
        assert.equal(auditRows().length, count);
      } finally {
        fs.renameSync(environmentFile + ".missing", environmentFile);
      }
      routing.failover.audit = false;
      routing.chief.allowed_senders = [{ ...routingCoordinator, environment: "other-env" }];
      fs.writeFileSync(workers, JSON.stringify(bundle));
      assert.equal(disposition(call(direct(marked))), "deny");
      assert.match(reason(call(direct(laneInput), routingCoordinator.thread)), /Direct Chief PM delivery requires/);
      if (host !== "antigravity") {
        const ownerInput = call([undefined, undefined], sendChief.thread, "UserPromptSubmit");
        assert.notEqual(disposition(ownerInput), "deny");
      }

      for (const setting of [undefined, false]) {
        configureChief(sendChief, [manager], setting);
        const off = updates(call(dispatch({ ...toCoordinator, message: routineStatus })));
        assert.equal(off.arguments.mode, "steer");
        assert.match(off.arguments.message, /kind=status/);
        const forecastUpdate = updates(call(dispatch(forecast)));
        assert.equal(forecastUpdate.arguments.mode, "steer");
        assert.ok(forecastUpdate.arguments.message.endsWith(` re=${referral} eta=2026-12-04T13:15Z`));
      }

      function assertWorkerQueueContract({ wrap, nested, expected }) {
        for (const args of [input, toCoordinator]) {
          const unfooted = call(wrap({ ...args, mode: "queue", message: prose }), worker);
          assert.notEqual(disposition(unfooted), "deny");
          assert.equal(updates(unfooted), undefined);

          const queuedRequest = { ...args, mode: "queue", message: request };
          const update = updates(call(wrap(queuedRequest), worker));
          const message = nested(update).message;
          assert.match(message, new RegExp(`\\n-- WB_MSG from=env-1/${worker} kind=request .* re=none$`));
          assert.deepEqual(update, expected({ ...queuedRequest, message }));
        }
        if (host === "claude") {
          // Without native agent fields a T3 child still hits the legacy Chief admission check.
          for (const message of [prose, request]) {
            const result = call(wrap({ ...input, mode: "queue", message }), worker, "PreToolUse", false);
            assert.equal(disposition(result), "deny");
            assert.match(reason(result), /Chief PM requires/);
          }
        }
      }
      const offDirectTransport = {
        ...directTransport,
        expected: (args) => host === "antigravity" ? directOverwrite({ ...args, mode: undefined }) : args,
      };
      for (const transport of [offDirectTransport, ...transports]) assertWorkerQueueContract(transport);

      configureChief(sendChief, [manager], { coordinator });
      const cliHome = path.join(directory, "escalate-home");
      const cliState = path.join(cliHome, ".local", "state", "agent-workbench");
      fs.mkdirSync(cliState, { recursive: true });
      fs.copyFileSync(workers, path.join(cliState, "workers.json"));
      const deadline = "2028-02-29T08:00:00Z";
      const { target, payload, message: escalation } = JSON.parse(execFileSync(process.execPath, [
        path.join(ROOT, "bin", "awb.mjs"), "escalate", "--home", cliHome, "--json", "--to", "chief", "--kind", "blocker",
        "--summary", "Review the delivery window", "--deadline", deadline, "--re", referral,
        "--source-thread", "authored-sender", "--lane", "example-lane",
      ], { env: { ...process.env, ...env }, encoding: "utf8" }));
      assert.equal(payload.deadline, deadline);
      assert.deepEqual(target, { threadId: sendChief.thread, environmentId: sendChief.environment });

      for (const transport of allTransports) {
        const { wrap, nested, expected } = transport;
        for (const args of [input, toCoordinator]) {
          const queued = updates(call(wrap(args)));
          const message = stamped(nested(queued), manager);
          assert.deepEqual(queued, expected({ ...args, mode: "queue", message, ...receipt(message) }));

          const standalone = { ...args, message: "Finished.\n\n-- WB_MSG kind=result re=none" };
          const sent = call(wrap(standalone));
          assert.notEqual(disposition(sent), "deny");
          assert.equal(host === "antigravity" ? sent.reason : sent.additionalContext,
            "Using the inbox for this result because checkpoint routing is off.");
          const resultMessage = nested(updates(sent)).message;
          assert.match(resultMessage, new RegExp(`^Finished.\\n\\n-- WB_MSG from=env-1/${manager} kind=result sent=\\S+ id=${manager.slice(-8)}:[1-9]\\d* re=none$`));
          assert.deepEqual(updates(sent), expected({ ...standalone, mode: "queue", message: resultMessage, ...receipt(resultMessage) }));
        }

        const acknowledgment = "Lane update.\n\n-- WB_MSG kind=ack re=none";
        for (const message of [
          ...["status", "eta", "progress"].map((kind) => `Lane update.\n\n-- WB_MSG kind=${kind} re=none`),
          acknowledgment,
          forecast.message,
          `${routineStatus}\nFurther details.`,
          `Lane update.\n-- WB_MSG kind=alert\n-- WB_MSG kind=progress`,
        ]) {
          for (const args of [input, toCoordinator]) {
            const routine = call(wrap({ ...args, mode: "queue", message }));
            assert.equal(disposition(routine), "deny");
            const expectedReason = message.split("\n").filter(Boolean).length > 2
              ? /exactly one final WB_MSG footer/ : /in your Ostrom lane record/;
            assert.match(reason(routine), message === acknowledgment ? /ostrom checkpoint add/ : expectedReason);
            assert.equal(updates(routine), undefined);
          }
        }
        assert.match(reason(call(wrap(forecast))), /in your Ostrom lane record/);
        assert.match(reason(call(wrap({ ...toCoordinator, mode: "queue", message: `${routineStatus}\nFurther details.` }), worker)),
          /in your Ostrom lane record/);

        assertWorkerQueueContract(transport);
        for (const args of [input, toCoordinator, { ...input, threadId: manager }]) {
          for (const mode of [undefined, "auto", "steer", "restart"]) {
            const blocked = call(wrap({ ...args, mode, message: prose }), worker);
            assert.equal(disposition(blocked), "deny");
            assert.match(reason(blocked), /Retry with mode: "queue"/);
            assert.equal(updates(blocked), undefined);
          }
        }
        const invalidMode = call(wrap({ ...toCoordinator, mode: "invalid", message: prose }), worker);
        assert.equal(disposition(invalidMode), "deny");
        assert.equal(updates(invalidMode), undefined);

        const unfooted = call(wrap({ ...toCoordinator, message: prose }));
        assert.match(reason(unfooted), /exactly one final WB_MSG footer/);

        for (const message of [prose, request]) {
          const blocked = call(wrap({ ...input, mode: "queue", message }));
          assert.equal(disposition(blocked), "deny");
          assert.match(reason(blocked), message === prose ? /exactly one final WB_MSG footer/ : /Chief PM requires/);
          assert.doesNotMatch(reason(blocked), /kind=status/);
          assert.equal(updates(blocked), undefined);
        }

        const escalated = updates(call(wrap({ ...input, ...target, message: escalation })));
        const escalatedMessage = nested(escalated).message;
        assert.equal(escalatedMessage.split("\n").slice(0, -1).join("\n"), escalation.split("\n").slice(0, -1).join("\n"));
        assert.match(escalatedMessage, new RegExp(`\\n-- WB_MSG from=env-1/${manager} kind=blocked .* re=${referral}$`));
        assert.deepEqual(escalated, expected({ ...input, ...target, mode: "queue", message: escalatedMessage, ...receipt(escalatedMessage) }));
      }

      if (!windows) {
        const { privateKey, publicKey } = generateKeyPairSync("ed25519");
        const keyFile = path.join(directory, "shadow.pem");
        fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
        fs.writeFileSync(path.join(enrolment, "wb-msg-signing.json"), JSON.stringify({
          version: 1, enabled: true,
          bindings: [manager, worker].map((thread) => ({ harness: host, environment: "env-1", thread, key_file: keyFile })),
        }), { mode: 0o600 });
        const kid = "ed25519-" + createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
        const assertSigned = ({ wrap, nested, expected }, args, mode) => {
          const result = call(wrap(args));
          assert.notEqual(disposition(result), "deny");
          const update = updates(result);
          const { message } = nested(update);
          const signature = / sig_v=1 kid=(ed25519-[0-9a-f]{64}) sig=([\w-]{86})$/.exec(message);
          assert.ok(signature, "the hook appends a signature to the final stamp");
          assert.equal(signature[1], kid);
          stamped({ message: message.slice(0, signature.index) }, manager);
          const payload = ["awb-wb-msg/v1", args.environmentId ?? "env-1", args.threadId,
            message.slice(0, message.lastIndexOf(" sig="))].join("\n");
          assert.equal(verify(null, Buffer.from(payload), publicKey, Buffer.from(signature[2], "base64url")), true);
          assert.deepEqual(update, expected({ ...args, mode, message, ...receipt(message) }));
          return message;
        };
        configureChief(sendChief, [manager]);
        const signed = assertSigned(offDirectTransport, localChief, "steer");
        if (host === "claude") {
          const receipt = call(direct({ ...localChief, message: signed }), manager, "PostToolUse");
          assert.equal(receipt.additionalContext, / id=(\S+)/.exec(signed)[1]);
        }
        for (const transport of transports) assertSigned(transport, toCoordinator, "steer");

        configureChief(sendChief, [manager], { coordinator });
        for (const transport of allTransports) {
          assertSigned(transport, toCoordinator, "queue");
          const denied = call(transport.wrap({ ...input, message: routineStatus }));
          assert.equal(disposition(denied), "deny");
          assert.match(reason(denied), /in your Ostrom lane record/);
        }
        const fromWorker = { ...toCoordinator, mode: "queue" };
        const workerUpdate = updates(call(dispatch(fromWorker), worker, "PreToolUse", host !== "claude"));
        const workerMessage = stamped(workerUpdate.arguments, worker);
        assert.deepEqual(workerUpdate, transports[0].expected({ ...fromWorker, message: workerMessage }));
      }

      configureChief(sendChief, [manager, coordinator.thread], { coordinator });
      const enrolledCoordinator = { ...toCoordinator, environmentId: "other-env", message: prose };
      assert.match(reason(call(dispatch(enrolledCoordinator), worker)), /Retry with mode: "queue"/);
      const defaultRequest = call(dispatch({ ...toCoordinator, message: prose }));
      assert.match(reason(defaultRequest), /exactly one final WB_MSG footer/);

      const counter = counterPath(worker);
      fs.writeFileSync(counter, "invalid counter\n");
      const stampFailure = call(dispatch({ ...toCoordinator, mode: "queue", message: request }), worker);
      assert.equal(disposition(stampFailure), "deny");
      assert.match(reason(stampFailure), /Could not stamp the intake message/);
      assert.equal(updates(stampFailure), undefined);

      for (const args of [
        { ...input, environmentId: "other-env" }, { ...toCoordinator, environmentId: sendChief.environment },
        { ...input, threadId: "unrelated-thread" },
      ]) {
        const unrelated = updates(call(dispatch({ ...args, message: routineStatus })));
        assert.equal(unrelated.arguments.mode, "steer");
        assert.match(unrelated.arguments.message, /kind=status/);
      }

      const malformed = call(dispatch({ ...input, threadId: 42 }));
      assert.equal(disposition(malformed), "deny");
      assert.equal(updates(malformed), undefined);
      for (const args of [null, [input], JSON.stringify(input)]) {
        const result = call(dispatch(args), worker);
        assert.equal(disposition(result), "deny");
        assert.equal(updates(result), undefined);
      }
      if (host === "antigravity") {
        assert.deepEqual(call(lazy("tool_call", dispatch(input)[1], "other-server")), { decision: "allow" });
      }
      assert.equal(updates(call([prefix + "tool_call_extra", dispatch(input)[1]], worker)), undefined);
      for (let i = 1; i < limit; i++) {
        const unrelated = call(dispatch(input, "t3_thread_send_extra"));
        assert.notEqual(disposition(unrelated), "deny");
        assert.equal(updates(unrelated), undefined);
      }
      assert.ok(updates(call(dispatch(input))), "a valid send stays exempt at the work limit");
      const unrelatedDispatch = dispatch(input, "t3_thread_read");
      const overLimit = call(host === "antigravity" ? lazy("tool_call", unrelatedDispatch[1]) : unrelatedDispatch);
      assert.equal(disposition(overLimit), "deny");
      assert.match(reason(overLimit), /counted work call/);
    });
  }

  test("Claude direct alias requires native Manager lineage and no Worker context to enforce the footer", () => {
    const manager = "alias-manager";
    const child = "alias-child";
    const env = { ...t3Env(manager), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, [], "claudeAgent");
    mapT3Sessions(env.T3CODE_HOME, child, { relationshipToParent: "subagent", parentThreadId: manager }, [], "claudeAgent");
    const call = (message, thread = manager, event = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "alias-manager-session", tool_name: "mcp__t3_code_direct__t3_thread_send",
      tool_input: { threadId: "unregistered-peer", clientRequestId: "authored-request", message }, ...event,
    }), { ...env, T3CODE_THREAD_ID: thread });
    const prose = "Handoff complete.";
    const legacyMessage = prose + "\n\n-- WB_MSG kind=handover";
    assert.match(call(legacyMessage).permissionDecisionReason, /requires re=none/);
    const reference = sampleMessageRef("prior", 3);
    const id = sampleMessageRef(manager.slice(-8), 1);
    const { updatedInput } = call(legacyMessage + " re=" + reference);
    assert.equal(updatedInput.clientRequestId, id);
    assert.match(updatedInput.message, new RegExp(`from=env-1/${manager} kind=handover sent=\\S+ id=${id} re=${reference}$`));

    const workerSession = "alias-brief-worker";
    invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id: workerSession, prompt: "Role: Worker\nFinish the handoff.",
    }), env);
    for (const [thread, event] of [
      [manager, { session_id: "alias-native-agent", agent_id: "native-agent" }],
      [manager, { session_id: "alias-native-type", agent_type: "sonnet" }],
      [manager, { session_id: workerSession }],
      [child, { session_id: "alias-t3-child" }],
      ["unmapped", { session_id: "alias-unmapped" }],
      ["", { session_id: "alias-standalone" }],
    ]) {
      assert.equal(call(prose, thread, event), null, event.session_id);
      if (!thread) continue;
      const legacy = call(legacyMessage, thread, event).updatedInput;
      assert.equal(legacy.clientRequestId, "authored-request", event.session_id);
      assert.match(legacy.message, /kind=handover .*re=none$/);
    }
  });

  test("The enrolled footer defines kinds used in both Chief admission decisions", () => {
    const manager = "catalog-manager";
    const env = { ...t3Env(manager), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, [], "claudeAgent");
    configureChief(sendChief, [sendPeer]);
    const call = (kind, threadId, fields = "re=none") => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "catalog-session", tool_name: "mcp__t3_code__t3_thread_send",
      tool_input: { threadId, message: `Message.\n\n-- WB_MSG kind=${kind} ${fields}` },
    }), env);
    const denied = call("request", sendChief.thread);
    assert.equal(denied.permissionDecision, "deny");
    for (const kind of ["decision-request", "blocked", "alert", "review", "decision", "handover"]) {
      assert.match(call(kind, sendChief.thread).updatedInput.message, new RegExp(`kind=${kind} `));
      assert.match(denied.permissionDecisionReason, new RegExp(`kind=${kind}(?:,|$)`));
    }
    const reply = "re=" + sampleMessageRef(sendChief.thread.slice(-8), 4);
    assert.match(call("result", sendChief.thread, reply).updatedInput.message, /kind=result/);
    assert.ok(call("status", sendChief.thread, reply + " eta=2026-12-04T14:00Z").updatedInput);
    for (const kind of ["review", "decision", "handover"]) {
      assert.match(call(kind, sendPeer).updatedInput.message, new RegExp(`kind=${kind} `));
    }
  });

  test("Claude Worker sends to configured Managers and a T3 parent require queue mode", () => {
    const env = { ...t3Env("claude-child"), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, "claude-child", { relationshipToParent: "subagent", parentThreadId: sendParent }, [], "claude");
    const call = (tool_name, hookEnv, agent_id) => (tool_input) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "claude-session", tool_name, tool_input, agent_id,
    }), hookEnv);
    const worker = call("mcp__t3-code__t3_thread_send", env, "native-worker");
    configureChief(sendChief, [sendPeer]);
    for (const target of [sendPeer, sendChief.thread]) assertWorkerSendModes(worker, target);
    assertSendAllowed(worker(sendInput("unrelated-thread", "auto")), "auto");
    const manager = call("t3_thread_send", { ...t3Env("claude-manager"), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" });
    for (const mode of [undefined, "auto", "steer"]) assertSendAllowed(manager(sendInput(sendPeer, mode)), mode);
    configureChief(sendChief, []);
    assertWorkerSendModes(worker, sendParent);
    assertWorkerSendModes(call("t3_thread_send", env), sendParent);
  });

  test("Worker sends match the Chief and T3 parent in their own environments", () => {
    const env = { ...t3Env("claude-child"), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, "claude-child", { relationshipToParent: "subagent", parentThreadId: sendParent }, [], "claude");
    const send = (environmentId) => (input) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "claude-session", tool_name: "mcp__t3-code__t3_thread_send",
      agent_id: "native-worker", tool_input: { ...input, environmentId },
    }), env);
    const remoteChief = { ...sendChief, environment: "chief-env" };
    configureChief(remoteChief, [sendPeer]);

    assertWorkerSendModes(send(remoteChief.environment), remoteChief.thread);
    assertSendAllowed(send("other-env")(sendInput(remoteChief.thread, "auto")), "auto");
    assertWorkerSendModes(send("other-env"), sendPeer);

    assertWorkerSendModes(send(), sendParent);
    assertWorkerSendModes(send(sendChief.environment), sendParent);
    assertSendAllowed(send("other-env")(sendInput(sendParent, "auto")), "auto");
  });

  test("the Chief inbox requires one final footer and leaves other destinations alone", () => {
    const env = t3Env("manager-thread");
    const call = (message, input = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "manager-session", tool_name: "mcp__t3-code__t3_thread_send",
      tool_input: { threadId: "chief-thread", mode: "queue", message, ...input },
    }), env);
    const status = "Routine status.\n\n-- WB_MSG kind=status";
    assert.match(call(status).updatedInput.message, /kind=status/);
    configureChief({ environment: "env-1", thread: "chief-thread" });
    for (const kind of ["decision-request", "blocked", "alert", "decision"]) {
      const result = call(`Important item.\n\n-- WB_MSG kind=${kind}`);
      assert.equal(result.updatedInput.mode, "queue");
      assert.match(result.updatedInput.message, new RegExp(`kind=${kind}`));
    }
    for (const message of [status, "Digest without a footer.",
      `Routine status.\n\n-- WB_MSG kind=status re=${sampleMessageRef("a0000001", "1")}`,
      "ETA: 2026-12-04T14:00Z\n\n-- WB_MSG kind=status",
      "Ambiguous.\n-- WB_MSG kind=alert kind=status", "Digest.\n-- WB_MSG kind=alert\nFurther status.",
      "Digest.\n-- WB_MSG kind=alert\n-- WB_MSG kind=status", "-- WB_MSG kind=alert"]) {
      assert.match(call(message).permissionDecisionReason, /in Ostrom or your own thread/, message);
    }
    assert.match(call(status, { threadId: "another-thread" }).updatedInput.message, /kind=status/);
    assert.match(call(status, { environmentId: "another-env" }).updatedInput.message, /kind=status/);
  });

  test("both inboxes keep acknowledgment and legacy sender restrictions", () => {
    const chief = { environment: "env-1", thread: "chief-thread" };
    const coordinator = { environment: "coordinator-env", thread: "coordinator-thread" };
    configureChief(chief, ["manager-thread"], { coordinator });
    const env = t3Env("manager-thread");
    const call = (target, kind, options = {}, eventOptions = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "manager-session", tool_name: "mcp__t3-code__t3_thread_send",
      tool_input: { threadId: target.thread, environmentId: target.environment, mode: "queue",
        message: kind === null ? "No footer baseline." : `Message.\n\n-- WB_MSG kind=${kind}`, ...options },
      ...eventOptions,
    }), env);

    for (const target of [chief, coordinator]) {
      assert.match(call(target, "ack").permissionDecisionReason, /ostrom checkpoint add/);
      assert.match(call(target, "result").permissionDecisionReason, /native enrolled Manager session/);
      for (const kind of ["decision-request", "blocked", "alert", "review", "decision", "handover"]) {
        const allowed = call(target, kind);
        assert.ok(allowed.updatedInput, `${target.thread}: ${kind}`);
        assert.match(allowed.updatedInput.message, new RegExp(`kind=${kind}`));
      }
    }
    assert.match(call(chief, null).permissionDecisionReason, /in Ostrom or your own thread/);
    assert.equal(call(coordinator, null), null,
      "coordinator's missing-footer behavior stays unchanged");
    assert.ok(call(chief, "result", { environmentId: "other-env" }).updatedInput,
      "environment mismatch leaves the destination outside the inbox rule");
    assert.ok(call({ environment: "other-env", thread: chief.thread }, "result").updatedInput,
      "configured thread in another environment is outside the inbox rule");
    assert.ok(call(chief, "result", {}, { agent_id: "nested-worker" }).updatedInput,
      "nested Worker result sends retain their existing behavior");
  });

  test("Inbox routing uses native T3 lineage for direct and deferred results", () => {
    const chief = { environment: "env-1", thread: "chief-thread-a0000001" };
    const manager = "manager-thread";
    const child = "claude-child";
    const env = t3Env(manager);
    let sessionOrdinal = 0;
    const noTool = path.join(directory, "no-tool");
    const toolDir = path.join(directory, "with-tool");
    fs.mkdirSync(noTool);
    fs.mkdirSync(toolDir);
    fs.writeFileSync(path.join(toolDir, windows ? "ostrom.cmd" : "ostrom"), "", { mode: 0o700 });
    fs.mkdirSync(path.join(noTool, windows ? "ostrom.cmd" : "ostrom"));
    const coordinator = { environment: "env-1", thread: "coordinator-thread" };
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, [], "claude");
    mapT3Sessions(env.T3CODE_HOME, child, { relationshipToParent: "subagent", parentThreadId: chief.thread }, [], "claude");
    for (const [tool_name, wrap] of [
      ["mcp__t3_code_direct__t3_thread_send", (input) => input],
      ["mcp__t3_code__tool_call", (input) => ({ name: "t3_thread_send", arguments: input })],
    ]) {
      const call = (actor, target, commandPath, fields = "kind=result re=none", environment = env) => invoke(JSON.stringify({
        hook_event_name: "PreToolUse", session_id: `${actor}-session-${++sessionOrdinal}`, tool_name,
        tool_input: wrap({ threadId: target.thread, environmentId: target.environment, mode: "queue",
          message: `Result.\n\n-- WB_MSG ${fields}` }),
      }), { ...environment, PATH: commandPath, PATHEXT: ".CMD", T3CODE_THREAD_ID: actor,
        NODE_OPTIONS: "--disable-warning=ExperimentalWarning" });
      for (const intake of [undefined, { coordinator }]) {
        for (const target of intake ? [chief, coordinator] : [chief]) {
          for (const [route, commandPath, hint] of [
            [undefined, toolDir, /checkpoint routing is off/],
            [false, toolDir, /checkpoint routing is off/],
            ["ostrom", noTool, /ostrom is unavailable on PATH/],
            ["ostrom", toolDir, null],
          ]) {
            configureChief(chief, [manager], intake, route);
            const result = call(manager, target, commandPath);
            if (!hint) {
              assert.equal(result.permissionDecision, "deny", tool_name);
              assert.match(result.permissionDecisionReason, /ostrom checkpoint add/);
              assert.equal(result.updatedInput, undefined);
              continue;
            }
            assert.notEqual(result.permissionDecision, "deny", tool_name);
            assert.match(result.additionalContext, hint);
            const delivered = result.updatedInput.arguments ?? result.updatedInput;
            assert.match(delivered.message, /from=env-1\/manager-thread kind=result sent=\S+ id=r-thread:[1-9]\d* re=none$/);
            assert.equal(delivered.mode, "queue");
            assert.equal(delivered.clientRequestId, / id=(\S+)/.exec(delivered.message)[1]);
          }
          for (const directory of [noTool, toolDir]) {
            const malformed = call(manager, target, directory, "kind=result re=broken");
            assert.match(malformed.permissionDecisionReason, /Invalid WB_MSG re=/);
            assert.equal(malformed.updatedInput, undefined);
          }
          const missingIdentity = call(manager, target, toolDir, undefined, { ...env, T3CODE_HOME: noTool });
          assert.match(missingIdentity.permissionDecisionReason, /native enrolled Manager session/);
          const other = call(manager, { ...target, environment: "elsewhere" }, toolDir);
          assert.ok(other.updatedInput);
          assert.equal(other.additionalContext, undefined);
          const reply = sampleMessageRef("a0000001", "1");
          const { updatedInput, additionalContext } = call(child, target, toolDir, `kind=result re=${reply}`);
          assert.match((updatedInput.arguments ?? updatedInput).message,
            new RegExp(`kind=result .*re=${reply}$`));
          assert.equal(additionalContext, undefined);
        }
      }
    }
  });

  test("Chief results and ETA replies require the registered WB_MSG ID format without message history", () => {
    const chief = { environment: "chief-env", thread: "chief-thread-a0000001" };
    const thread = "claude-child";
    const env = { ...t3Env(thread), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    const call = (footer, kind = "result", input = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "manager-session", tool_name: "mcp__t3-code__t3_thread_send",
      tool_input: { threadId: chief.thread, environmentId: chief.environment, mode: "queue",
        message: `Result.\n\n-- WB_MSG kind=${kind}${footer}`, ...input },
    }), env);
    configureChief(chief);
    mapT3Sessions(env.T3CODE_HOME, thread, { relationshipToParent: "subagent", parentThreadId: chief.thread }, [], "claude");
    for (const ordinal of [1, 27]) {
      assert.ok(call(` re=a0000001:${ordinal}`).updatedInput.message.endsWith(`re=a0000001:${ordinal}`));
    }
    assert.equal(call("", "status").permissionDecision, "deny");
    assert.equal(call(` re=${sampleMessageRef("a0000001", "7")}`, "status").permissionDecision, "deny");
    assert.equal(call(" eta=2026-12-04T14:00Z", "status").permissionDecision, "deny");
    const inferredStatus = call("", "status", {
      mode: "queue",
      message: `Revised deadline. ETA: 2026-12-04T14:00Z.\n\n-- WB_MSG kind=status re=${sampleMessageRef("a0000001", "7")}`,
    });
    assert.match(inferredStatus.updatedInput.message, new RegExp(String.raw`kind=status .*re=${sampleMessageRef("a0000001", "7")} eta=2026-12-04T14:00Z$`));
    assert.match(inferredStatus.updatedInput.message, /id=\S+:3 /);
    assert.equal(inferredStatus.updatedInput.mode, "queue");
    assert.ok(call(` re=${sampleMessageRef("a0000001", "7")} eta=2026-12-04T15:00Z`, "status").updatedInput);
    assert.equal(call(" re=other123:7 eta=2026-12-04T15:00Z", "status").permissionDecision, "deny");
    assert.equal(call(` re=${sampleMessageRef("a0000001", "7")} eta=2026-02-30T15:00Z`, "status").permissionDecision, "deny");
    assert.equal(call(` re=${sampleMessageRef("a0000001", "7")} eta=2026-12-04T15:00Z eta=2026-12-04T16:00Z`, "status").permissionDecision, "deny");
    const resultWithBadEta = call(` re=${sampleMessageRef("a0000001", "7")} eta=2026-02-30T15:00Z`);
    assert.match(resultWithBadEta.updatedInput.message, new RegExp(String.raw` re=${sampleMessageRef("a0000001", "7")}$`));
    assert.match(resultWithBadEta.additionalContext, /valid UTC timestamp/);
    for (const footer of ["", " re=none", " re=a0000001", " re=a0000001:", ` re=${sampleMessageRef("a0000002", "1")}`,
      " re=other123:1", ` re=chief-thread-${sampleMessageRef("a0000001", "1")}`, " re=a0000001:+1", ` re=${sampleMessageRef("a0000001", "0")}`, ` re=${sampleMessageRef("a0000001", "01")}`,
      ` re=${sampleMessageRef("a0000001", "1")}.5`, " re=a0000001:1foo", ` re=${sampleMessageRef("a0000001", "1")} re=${sampleMessageRef("a0000001", "2")}`, ` re=${sampleMessageRef("a0000001", "1")}\nWrong position.`]) {
      assert.equal(call(footer).permissionDecision, "deny", footer);
    }
    configureChief({ ...chief, environment: "env-1" });
    assert.match(call(` re=${sampleMessageRef("a0000001", "7")}`, "result", { environmentId: undefined }).updatedInput.message, new RegExp(String.raw`re=${sampleMessageRef("a0000001", "7")}$`));
  });

  const BOT = "bot-github";
  const BOT_URL = "https://example.test/org/project/settings";
  const APPROVED = "Manager work approval: https://example.test/approval";
  const BROWSER_TASK = `Browser task: ${BOT} https://example.test/task`;
  const disableCodexMcpFeatures = "--disable apps --disable plugins --disable skill_mcp_dependency_install";
  const readOnlyCodexCommands = [
    `codex exec -m gpt-6-luna -s read-only ${disableCodexMcpFeatures} -c mcp_servers.sample_one.enabled=false 'Review > and git push in the patch.'`,
    `cd . && timeout 60 /usr/local/bin/codex exec -C . --model=gpt-6.2-sol --sandbox=read-only ${disableCodexMcpFeatures} -c model_reasoning_effort=medium --config=mcp_servers.sample-two.enabled=false 'Review.'`,
    `codex exec -m gpt-6-luna -s=read-only ${disableCodexMcpFeatures} - <<'BRIEF'\nrm sample; git push > example\n$(literal)\nBRIEF\n`,
  ];
  const ordinaryCodexCommands = [
    "codex --disable apps exec -m gpt-6-luna -s read-only --disable plugins --disable skill_mcp_dependency_install 'Review.'",
    `codex -s read-only exec -m gpt-6-luna ${disableCodexMcpFeatures} 'Review.'`,
    "codex exec -m gpt-6-luna -s workspace-write 'Review.'",
    "codex exec -m gpt-6-luna -s workspace-write -c sandbox_workspace_write.network_access=true 'Review.'",
    "codex -c sandbox_workspace_write.network_access=true exec -m gpt-6-luna --sandbox=workspace-write 'Review.'",
  ];

  function configureBrowser(extra = "") {
    const overlay = path.join(directory, "browser-workers.yml");
    fs.writeFileSync(overlay, `policy: { browser: { profiles: { ${BOT}: { urls: [${BOT_URL}] }${extra} } } }\n`);
    bundle = workerBundle(WORKERS, [overlay]);
    fs.writeFileSync(workers, JSON.stringify(bundle));
  }

  const browserPrompt = (session_id, prompt) => invoke(JSON.stringify({
    hook_event_name: "UserPromptSubmit", session_id, prompt,
  }));
  const browserCall = (session_id, tool_name, tool_input = {}, extras = {}) => invoke(JSON.stringify({
    hook_event_name: "PreToolUse", session_id, tool_name, tool_input, ...extras,
  }));
  const preview = (session, tool, input, extras) => browserCall(session, `mcp__t3-code__preview_${tool}`, input, extras);

  const checkpointCommands = [
    " ostrom checkpoint add --kind status --summary 'Weekly status is ready' ",
    "ostrom checkpoint list --lane awb",
    `ostrom checkpoint show ${["chk", "a0000007"].join("_")} --json`,
  ];
  const checkpointOwnerLine = "Tolmap: smoother zoom on phones, speed not yet verified.";
  const checkpointWithComma = `ostrom checkpoint add --owner-line '${checkpointOwnerLine}'`;
  const posixCheckpointAdds = [
    'ostrom checkpoint add --lane example-ops --kind status --summary "Review complete: two items (checked), next review pending."',
    'ostrom checkpoint add --kind status --ref record-id --summary "Updated 2 checks for docs/readme"',
    'ostrom checkpoint add --kind status --summary "Updated 2 run-notes."',
    "ostrom checkpoint add --kind status --summary 'Updated 2 run-notes; see docs/readme'",
    'ostrom checkpoint add --lane example-ops --kind status --summary "Short status update" --owner-line "Short owner update"',
  ];
  const doubleQuotedCheckpointAdd = posixCheckpointAdds.at(-1);
  const rejectedCheckpointCommands = [
    "ostrom checkpoint list && pwd",
    "ostrom checkpoint list | cat",
    "ostrom checkpoint show 7 >out",
    "ostrom <in checkpoint list",
    "3<input ostrom checkpoint list",
    "ostrom 3<input checkpoint list",
    "ostrom checkpoint list 3<input",
    "2>/dev/null ostrom checkpoint list",
    "ostrom 2>/dev/null checkpoint list",
    "ostrom &>/dev/null checkpoint list",
    "ostrom checkpoint list 2>&1",
    'ostrom checkpoint add example-ops status "Review complete (two items), next review pending."',
    "ostrom checkpoint add example-ops status 'Weekly status'",
    `${doubleQuotedCheckpointAdd} --limit 10`,
    `${doubleQuotedCheckpointAdd} --config-file settings.json`,
    `${doubleQuotedCheckpointAdd} >out`,
    `${doubleQuotedCheckpointAdd}; pwd`,
    `${doubleQuotedCheckpointAdd} && pwd`,
    'ostrom checkpoint add --kind status --summary "$(date)"',
    'ostrom checkpoint add --kind status --summary "Weekly status" --owner-line "$OWNER"',
    "ostrom checkpoint add --kind status --summary 'Use ; and | as text'",
    "ostrom checkpoint add --kind status --summary '%USERPROFILE%'",
    "ostrom checkpoint list @args",
    "ostrom checkpoint add --kind status --summary 'unfinished",
    'echo "$(ostrom checkpoint list)"',
    'echo "$(echo "$(ostrom checkpoint list)")"',
    "echo `ostrom checkpoint list`",
    "cat <(ostrom checkpoint list)",
    "bash -c 'ostrom checkpoint list'",
    "env T3CODE_THREAD_ID=another ostrom checkpoint list",
    "T3CODE_THREAD_ID=another ostrom checkpoint list",
    "./ostrom checkpoint list",
    "ostrom.exe checkpoint list",
    "'ostrom' checkpoint list",
    "ostrom checkpoint other",
    "ostrom --json checkpoint list",
    "ostrom --db other.db checkpoint list",
    "ostrom --socket=other.sock checkpoint list",
    "ostrom checkpoint list --db=other.db",
    "ostrom checkpoint list --config other.toml",
    "ostrom checkpoint list --token-file token",
    "ostrom checkpoint add --file example.txt",
    "ostrom checkpoint add '--stdin-json'",
  ];
  const escalationJson = "awb escalate --json --to chief --kind alert --summary 'Summary includes --json literally'";
  const nonExemptEscalations = [
    "awb escalate --kind alert --summary '--json'",
    "awb escalate --kind alert --summary=--json",
    "awb escalate --kind alert --summary Status -- --json",
    "awb escalate --kind alert --summary Status --json=true",
    "awb escalate --kind alert --summary Status --json",
    "agent-workbench escalate --json --kind alert --summary Status",
    "./awb escalate --json --kind alert --summary Status",
    "awb.exe escalate --json --kind alert --summary Status",
    'awb escalate --json --kind alert --summary "Weekly status"',
    "awb escalate --json --kind alert --summary 'One and two; three'",
    "awb escalate --json --help",
    "awb escalate --json -h",
    "awb escalate --json --send",
    "awb escalate --json --send=true",
    "awb escalate --json '--send'",
  ];

  const githubReads = [
    "gh pr view 1 --json headRefOid,statusCheckRollup",
    "gh pr checks 1",
    "gh run view 123",
    "gh run view 123 --log-failed",
    "gh run list --commit abc",
    "gh api repos/o/r/actions/runs/123/logs",
    "gh api --method GET repos/o/r",
  ];
  const githubApiReads = [
    "repos/owner/repo",
    "repos/o/r/issues --paginate",
    "repos/o/r/issues --paginate --slurp",
    "repos/o/r --include",
    "repos/o/r -i",
    "repos/o/r --silent",
    "repos/o/r --cache 60s",
    "repos/o/r --cache=1h",
    "repos/o/r/collaborators/u/permission --jq .permission",
    "repos/o/r --jq .name",
    "repos/o/r --jq=.name",
    "repos/o/r --jq then",
    "repos/o/r -q .name",
    "repos/o/r --jq .environment",
    "repos/o/r --jq .env",
    "repos/o/r --jq .input",
    "repos/o/r --jq .inputs",
    "repos/o/r --jq .debug",
    "repos/o/r --jq .stderr",
    "repos/o/r --jq '{env}'",
    "repos/o/r -q .inputs_url",
    "-X GET repos/o/r --jq '.x'",
    "'repos/o/r/contents/f?ref=abc'",
    "repos/o/r -H Accept:application/vnd.github+json",
    'repos/o/r -H "accept: application/vnd.github.raw+json"',
    "-X GET /repos/o/r",
    "--method GET repos/o/r",
    "--method=GET repos/o/r",
  ].map((args) => `gh api ${args}`);
  const posixOnlyGithubApiReads = [
    'repos/o/r -q ".items[] | .name"',
    `repos/o/r --jq '."env" | .name'`,
    '"repos/o/r/issues?per_page=1&state=open" --paginate',
    "'repos/o/r/issues?per_page=1&state=open'",
  ].map((args) => `gh api ${args}`);
  const rejectedGithubApiCommands = [
    "-- repos/o/r",
    "repos/o/r --",
    "repos/o/r --jq -- -X POST",
    "repos/o/r --unknown -- -X POST",
    "repos/o/r --jq=--",
    "repos/o/r --unknown",
    "repos/o/r -Z",
    "repos/o/r -iX POST",
    "repos/o/r -iq .name",
    "repos/o/r --include=true",
    "repos/o/r -X POST",
    "repos/o/r -XPOST",
    "repos/o/r -XGET",
    "repos/o/r -X=get",
    "repos/o/r --method DELETE",
    "repos/o/r --method=PATCH",
    "repos/o/r --method get",
    "repos/o/r --method",
    "repos/o/r --method=GET -X POST",
    "repos/o/r -X POST --method GET",
    "repos/o/r -f a=b",
    "repos/o/r -F a=b",
    "repos/o/r --field a=b --method GET",
    "repos/o/r --raw-field a=b",
    "repos/o/r --input file",
    "repos/o/r --input=file",
    "graphql",
    "-X GET '/graphql?query=example'",
    "repos/o/r -H Authorization:token",
    "repos/o/r -H X-Custom:1",
    "repos/o/r --header=Accept:text/plain",
    "repos/o/r --header=X-GitHub-Api-Version:2022-1-1",
    'repos/o/r --header "Accept:  application/json"',
    "repos/o/r --jq",
    "repos/o/r -q -name",
    "repos/o/r --jq env",
    "repos/o/r --jq=env",
    "repos/o/r -q 'env'",
    `repos/o/r --jq '"a" | env'`,
    "repos/o/r --jq '.[]|env'",
    "repos/o/r --jq '.[] | env'",
    "repos/o/r --jq '(env)'",
    "repos/o/r --jq 'range(0;env)'",
    "repos/o/r --jq '{name: env}'",
    "repos/o/r --jq 'input'",
    'repos/o/r -q "inputs"',
    'repos/o/r --jq ".name | debug"',
    "repos/o/r -q '(.name | stderr)'",
    "repos/o/r --jq '(input_filename)'",
    "repos/o/r --jq input_line_number",
    "repos/o/r --jq halt_error",
    "repos/o/r --jq halt",
    `repos/o/r --jq 'import "x" as $d; $d'`,
    `repos/o/r --jq 'import "x" as d; .'`,
    `repos/o/r --jq 'include "x"'`,
    "repos/o/r --jq get_search_list",
    "repos/o/r --jq '$ENV'",
    "repos/o/r --jq '$ ENV'",
    'repos/o/r -q "$ENV"',
    "repos/o/r -q '$__loc__'",
    "repos/o/r --jq '$__prog_args'",
    `repos/o/r --jq '."env" | (debug)'`,
    "repos/o/r --template .name",
    "repos/o/r -t .name",
    "repos/o/r --cache forever",
    "repos/o/r --cache",
    "repos/o/r --hostname api.github.com",
    "repos/o/r then",
    "repos/o/r then -X POST",
    "then -X POST",
    "repos/o/r do",
    "repos/o/r done",
    "repos/o/r fi",
    "repos/o/r else",
    "repos/o/r elif",
    'repos/o/r "|" -X POST',
    'repos/o/r --jq "$(touch x)"',
    'repos/o/r --jq "`touch x`"',
    "repos/o/r --jq .name#$(touch x)",
    "repos/o/r --jq {.name,-X,POST}",
    "repos/o/r --jq *",
    "repos/o/r --jq '$(touch x)'",
    "repos/o/r --jq '`touch x`'",
    'repos/o/r --jq "$FILTER"',
    '"repos/o/r/contents/f?ref=$REF"',
    "repos/o/r/contents/f?ref=abc",
    "repos/o/r > out.txt",
    "repos/o/r < in.txt",
    "< in.txt repos/o/r",
    "repos/o/r | tee out.txt",
    "repos/o/r --jq '.name\n.name'",
    "repos/o/r --jq .name\r",
    "--paginate",
    "''",
    "repos/o/r extra",
    "https://example.test/repos/o/r",
    "repos/../rate_limit",
  ].map((args) => `gh api ${args}`);
  const exactHelpCommands = ["ostrom checkpoint add --help", "awb share get --help", "awb share put --help",
    "agent-workbench share get --help"];
  const defaultDenialMetadata = { call_id: null, awb_version: RELEASE };
  const readOnlyTask = "Role: Worker\nThis Worker is read-only: no file writes or edits (including write_file and edit_file), commits, pushes, PRs, or other state changes. " +
    "Do not use heredocs, python3 or node scripts, git fetch, or shell redirections. " +
    "Use native read tools or simple read-only commands. Return drafted text or reports in your reply without writing them to disk.\nReview this change.";

  function denialEntries(stateHome = path.join(directory, "state")) {
    const out = path.join(stateHome, "agent-workbench", "denials");
    if (!fs.existsSync(out)) return [];
    const files = fs.readdirSync(out).sort();
    assert.ok(files.every((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)));
    return files.flatMap((name) => fs.readFileSync(path.join(out, name), "utf8").trimEnd().split("\n").map((line) => {
      const { time, ...entry } = JSON.parse(line);
      assert.equal(new Date(time).toISOString(), time);
      assert.equal(time.slice(0, 10), name.slice(0, 10));
      return entry;
    }));
  }

  const readOnlyDenial = /Read-only Workers cannot edit files/;
  const shellReads = ["git status --short", "git show HEAD", "git log -1", "cat notes.md", "grep text notes.md", "gh pr view 1"];
  const shellWrites = ["touch notes.md", "git commit -m change", "echo change > notes.md",
    "rm.exe notes.md", "mv.exe old.md new.md", "cp.exe old.md new.md", "npm.exe install", "gh.exe api repos/o/r"];
  const goalCommand = "ostrom-goal set lane --statement 'Use ; && | $(literal) as text' --metric count --target 1 " +
    "--plan '{\n  \"goal\":\"read\"\n}'";
  const ostromBookkeepingCommands = [
    "ostrom checkpoint add --lane example-ops --kind status --summary 'Short status update' --owner-line 'Short owner update'",
    "ostrom checkpoint add --kind status --summary short-status-update",
    ...(windows ? [] : posixCheckpointAdds),
    "ostrom lane checkin --silent-hours 24 --limit 20",
    "ostrom goal set lane --statement 'Weekly goal' --metric count --target 1 --plan '{\"goal\":\"read\"}'",
    "ostrom goal complete lane --current 1",
    "ostrom wait list --limit 10 --json",
    "ostrom decision create --title 'Review needed' --authority owner --category policy --urgency normal " +
      "--recommendation 'Review the change' --requested-by awb --evidence '{\"pr\":1}'",
    goalCommand,
    "ostrom-goal complete lane --week 2026-12-07 --current 1",
  ];
  const windowsOstromBookkeepingCommands = [
    "ostrom checkpoint add --kind status --summary 'Weekly status'",
    "ostrom lane checkin --include-parked --limit 20",
    "ostrom goal set awb --statement 'Weekly goal' --metric count --target 1 --current 0",
    "ostrom goal complete awb --current 1",
    "ostrom wait list --limit 10 --json",
    'ostrom decision create --title "Review needed" --authority owner --category policy --urgency normal ' +
      '--recommendation "Review --socket usage in the CLI" --requested-by awb',
  ];
  const adjacentOstromCommands = [
    "ostrom checkpoint list",
    "ostrom decision answer 1 --status approved --answer yes",
    "ostrom goal get lane",
    "ostrom decision list",
    "ostrom wait list --lane awb --limit 10",
    "ostrom wait list '--db' other.sqlite",
    'ostrom wait list "--socket=other.sock"',
    "ostrom wait list -x",
    "ostrom checkpoint add --kind status -x",
  ];
  const compoundGoalCommands = ["ostrom-goal complete lane; pwd", "ostrom-goal complete lane && pwd",
    "ostrom-goal complete lane | cat", "pwd; ostrom-goal complete lane", "ostrom-goal complete lane >out",
    "ostrom-goal complete lane\npwd",
    'ostrom-goal set lane --statement "$(pwd)"', "ostrom-goal set lane --statement `pwd`"];

  test("Claude uses the active profile's native agent type for Worker edit and shell policy", () => {
    bundle = workerBundle(WORKERS, [NEUTRAL_OVERRIDE]);
    bundle.profiles.neutral.tiers.fast.access = "read-only";
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const call = (tool, input, agent_type) => browserCall("child-session", tool, input, {
      cwd: directory, agent_id: "child", agent_type,
    });
    for (const tool of ["Edit", "Write", "NotebookEdit", "MultiEdit"]) {
      assert.match(call(tool, { file_path: "notes.md" }, "fast").permissionDecisionReason, readOnlyDenial);
      for (const type of ["standard", "unknown", undefined]) assert.equal(call(tool, { file_path: "notes.md" }, type), null);
    }
    for (const command of shellWrites) {
      assert.match(call("Bash", { command }, "fast").permissionDecisionReason, readOnlyDenial);
      assert.equal(call("Bash", { command }, "standard"), null, command);
    }
    for (const command of [...shellReads, ...githubApiReads, ...exactHelpCommands,
      ...(windows ? [] : posixOnlyGithubApiReads)]) {
      assert.equal(call("Bash", { command }, "fast"), null, command);
    }
    for (const command of [
      ...rejectedGithubApiCommands,
      "gh api<in.txt repos/o/r",
      "if gh api repos/o/r; then gh api rate_limit; fi",
      "for repo in example; do gh api repos/o/r; done",
      "if false; then pwd; else gh api repos/o/r; fi",
      "echo note#tag; gh api repos/o/r",
    ]) {
      assert.match(call("Bash", { command }, "fast").permissionDecisionReason, readOnlyDenial, command);
    }
    assert.equal(call("Bash", { command: githubApiReads[0] }, "standard"), null);
  });

  test("PowerShell fails closed for unapproved Managers and read-only Workers", () => {
    bundle.profiles.codex.tiers["haiku-review"].access = "read-only";
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const worker = { agent_id: "child", agent_type: "haiku-review" };
    for (const [index, tool] of ["PowerShell", "powershell"].entries()) {
      const session = "native-shell-" + index;
      assert.equal(browserCall(session, tool, { command: "Get-Location" }), null);
      const read = 'Get-Content "C:\\example path\\notes.md"';
      assert.equal(browserCall(session, tool, { command: read }, worker), null);
      for (const command of ["Set-Content notes.md value", "Get-Location | Out-File notes.md",
        "Get-Content $(New-Item notes.md)", "unknown-command"]) {
        const extras = command === "unknown-command" ? {} : { cwd: directory };
        assert.match(browserCall(session, tool, { command }, extras).permissionDecisionReason, /Manager work approval/);
        assert.match(browserCall(session, tool, { command }, { ...worker, ...extras }).permissionDecisionReason, readOnlyDenial);
      }
    }
  });

  for (const [host, tool, input, rule, role] of [
    ["claude", "Edit", { file_path: "notes.md", new_string: "private text" }, "manager-edit", "manager"],
    ["codex", "mcp__t3_code__watch_pull_request", { repository: "org/project", number: 1 }, "worker-automation", "worker"],
    ["antigravity", "schedule", { prompt: "private text" }, "worker-automation", "unknown"],
  ]) {
    test(`${host} denial records contain only metadata with a validated model and normalized lane`, () => {
      bundle.profile = "codex";
      bundle.profiles.codex.policy.manager_models = ["catalog/example-manager"];
      fs.writeFileSync(workers, JSON.stringify(bundle));
      const cases = [
        { model: " CATALOG/Example-Manager ", cwd: path.join(directory, "--Mixed Case__"), expectedModel: "catalog/example-manager", lane: "mixed-case", call_id: "call_example-1.2:3", expectedCallId: "call_example-1.2:3" },
        { model: "  GPT-6.2-Sol ", cwd: path.parse(directory).root, expectedModel: "gpt-6.2-sol", lane: null },
        { model: "secret-token-12345", cwd: os.homedir(), expectedModel: null, lane: null, call_id: false },
        { expectedModel: null, lane: null, call_id: "example/path" },
        { expectedModel: null, lane: null, call_id: "a".repeat(129) },
      ];
      for (const [index, { model, cwd, call_id }] of cases.entries()) {
        const session_id = `denial-${host}-${index}`;
        const event = host === "antigravity"
          ? { toolCall: { name: tool, args: input, id: call_id }, conversationId: session_id }
          : { hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: call_id };
        const env = { ...process.env, ...t3Env(session_id), AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state") };
        const result = run(JSON.stringify({ ...event, session_id, model, cwd }), { env, args: ["--workers", workers, "--host", host] });
        const output = JSON.parse(result.stdout);
        assert.equal(host === "antigravity" ? output.decision : output.hookSpecificOutput.permissionDecision, "deny");
      }
      assert.deepEqual(denialEntries(), cases.map(({ expectedModel, lane, expectedCallId = null }) => ({
        ...defaultDenialMetadata, host, tool, rule, role, model: expectedModel, lane, call_id: expectedCallId,
      })));
    });
  }

  test("an unwritable denial destination does not change the denial", () => {
    const state = path.join(directory, "state", "agent-workbench");
    fs.mkdirSync(state, { recursive: true });
    const log = path.join(state, "denials");
    fs.writeFileSync(log, "not a directory");
    const result = browserCall("denial-manager", "Bash", { command: "touch notes.md" }, { cwd: directory });
    assert.equal(result.permissionDecision, "deny");
    assert.match(result.permissionDecisionReason, /changes files or state/);
    assert.equal(fs.readFileSync(log, "utf8"), "not a directory");
  });

  test("browser profile configuration is optional and validates profile IDs and URLs", () => {
    assert.equal(bundle.base.policy.browser, undefined);
    configureBrowser();
    assert.deepEqual(bundle.base.policy.browser.profiles, { [BOT]: { urls: [BOT_URL] } });
    const overlay = path.join(directory, "bad-browser.yml");
    for (const spec of ["default: { urls: [] }", "incognito: { urls: [] }", "bot: {}", "bot: { urls: nope }",
      "bot: { urls: [/relative] }", "bot: { urls: [https:example.test/] }", "bot: { urls: [http://example.test/] }",
      "bot: { urls: [https://@example.test/] }", "bot: { urls: [https://user@example.test/] }",
      "bot: { urls: [42] }", "bot: { urls: [], extra: true }"]) {
      fs.writeFileSync(overlay, `policy: { browser: { profiles: { ${spec} } } }\n`);
      assert.throws(() => workerBundle(WORKERS, [overlay]), /policy\.browser/, spec);
    }
  });

  test("browser open requires a configured profile and a current approved Manager grant", () => {
    browserPrompt("no-config", `${APPROVED}\n${BROWSER_TASK}`);
    assert.match(preview("no-config", "open", { profileId: BOT, reuseExistingTab: false }).permissionDecisionReason, /not configured/);
    configureBrowser();
    for (const [session, prompt] of [
      ["unapproved", BROWSER_TASK], ["no-grant", APPROVED], ["missing-link", `${APPROVED}\nBrowser task: ${BOT}`],
      ["bad-scheme", `${APPROVED}\nBrowser task: ${BOT} http://example.test/task`],
      ["bad-link", `${APPROVED}\nBrowser task: ${BOT} https:///`],
      ["extra-text", `${APPROVED}\n${BROWSER_TASK} extra`],
    ]) {
      browserPrompt(session, prompt);
      assert.match(preview(session, "open", { profileId: BOT, reuseExistingTab: false }).permissionDecisionReason, /current approved Manager turn/);
    }
    browserPrompt("approved", `${APPROVED}\n${BROWSER_TASK}`);
    for (const input of [{}, { reuseExistingTab: false, tabId: "tab-1" }, { reuseExistingTab: false, target: {} }]) {
      assert.match(preview("approved", "open", { profileId: BOT, ...input }).permissionDecisionReason, /reuseExistingTab/);
    }
    assert.equal(preview("approved", "open", { profileId: BOT, reuseExistingTab: false }), null);
    assert.equal(preview("approved", "snapshot", { tabId: "tab-1" }), null);
    assert.equal(browserCall("approved", "mcp__t3-code__t3_preview_list"), null);
    assert.match(preview("approved", "evaluate", { expression: "1 + 1" }).permissionDecisionReason, /evaluation/);
    browserPrompt("approved", APPROVED);
    assert.equal(preview("approved", "open", { profileId: BOT, reuseExistingTab: false }).permissionDecision, "deny");
    assert.match(preview("approved", "open", { tabId: "tab-1" }).permissionDecisionReason, /current approved Manager turn/);
    assert.equal(preview("approved", "open", { profileId: "default", tabId: "tab-1" }).permissionDecision, "deny");
    assert.equal(preview("approved", "navigate", { tabId: "tab-1", url: BOT_URL }).permissionDecision, "deny");
    assert.equal(browserCall("approved", "mcp__t3-code__t3_preview_close", { tabId: "tab-1" }).permissionDecision, "deny");
    assert.equal(preview("approved", "status"), null);
    browserPrompt("approved", `${APPROVED}\n${BROWSER_TASK}`);
    assert.match(preview("approved", "open", { tabId: "tab-1" }).permissionDecisionReason, /reuseExistingTab/);
    assert.match(preview("approved", "open", { profileId: "default", reuseExistingTab: false, url: "https://other.test/" }).permissionDecisionReason, /outside/);
    assert.equal(browserCall("approved", "mcp__t3_code__t3_preview_close", { tabId: "tab-1" }), null);
    assert.equal(preview("approved", "snapshot", { tabId: "tab-1" }), null);
  });

  test("a session stays pinned to one bot profile", () => {
    configureBrowser(", bot-other: { urls: [https://other.test/] }");
    const session = "browser-pinned";
    browserPrompt(session, `${APPROVED}\n${BROWSER_TASK}\nBrowser task: bot-other https://example.test/task`);
    assert.equal(preview(session, "open", { profileId: BOT, reuseExistingTab: false }), null);
    assert.match(preview(session, "open", { profileId: "bot-other", reuseExistingTab: false }).permissionDecisionReason, /fresh session/);
    assert.equal(preview(session, "navigate", { url: "https://other.test/" }).permissionDecision, "deny");
  });

  test("bot URLs match parsed origin and path segments, on open and on navigate", () => {
    configureBrowser();
    const denied = [`${BOT_URL}-x`, `${BOT_URL}%2Fx`, `${BOT_URL}/../other`, `${BOT_URL}/%2e%2e/other`,
      `${BOT_URL.replace("example.test", "example.test.invalid")}`, BOT_URL.replace("example.test", "example.test:444"),
      BOT_URL.replace("example.test", "user@example.test"), BOT_URL.replace("example.test", "@example.test"),
      BOT_URL.replace("https:", "http:"), BOT_URL.replace("https://", "https:"), "/org/project/settings", null];
    for (const [index, url] of denied.entries()) {
      const session = `browser-lookalike-${index}`;
      browserPrompt(session, `${APPROVED}\n${BROWSER_TASK}`);
      assert.match(browserCall(session, "mcp__t3_code__preview_open", { profileId: BOT, reuseExistingTab: false, url }).permissionDecisionReason, /outside/);
      assert.equal(preview(session, "open", { profileId: BOT, reuseExistingTab: false }), null);
      assert.match(preview(session, "navigate", { tabId: "tab-1", url }).permissionDecisionReason, /outside/);
    }
    browserPrompt("browser-valid", `${APPROVED}\n${BROWSER_TASK}`);
    assert.equal(preview("browser-valid", "open", { profileId: BOT, reuseExistingTab: false, url: BOT_URL }), null);
    assert.equal(preview("browser-valid", "navigate", { url: `${BOT_URL}/access?tab=members#users` }), null);
    assert.equal(preview("browser-valid", "navigate").permissionDecision, "deny");
  });

  test("Workers and subagents cannot use either browser tool family", () => {
    configureBrowser();
    const calls = [
      ["mcp__t3_code__preview_open", {}],
      ["mcp__t3-code__preview_open", { profileId: "default" }],
      ["mcp__t3_code__preview_open", { profileId: "incognito" }],
      ["mcp__t3_code__preview_open", { profileId: BOT, reuseExistingTab: false }],
      ["MCP__T3-CODE-DIRECT__PREVIEW_ACT", { tabId: "owner-tab" }],
      ["mcp__t3_code__t3_preview_list", {}],
      ["mcp__t3-code-direct__t3_preview_close", { tabId: "owner-tab" }],
    ];
    for (const [session, role, extras] of [["worker-browser", "Role: Worker\n", {}],
      ["subagent-browser", "", { agent_id: "worker" }]]) {
      browserPrompt(session, `${role}${APPROVED}\n${BROWSER_TASK}`);
      for (const [tool, input] of calls) {
        assert.match(browserCall(session, tool, input, extras).permissionDecisionReason, /Claude Manager/, tool);
      }
      assert.equal(browserCall(session, "MCP__T3-CODE-DIRECT__PREVIEW_STATUS", {}, extras), null);
    }
  });

  test("missing, damaged and pre-turn browser state denies access but not status", () => {
    const stateDir = path.join(directory, "state", "agent-workbench", "manager-turns");
    fs.mkdirSync(stateDir, { recursive: true });
    for (const [id, raw] of [
      ["no-state", null], ["broken-state", "bad JSON"],
      ["legacy-state", JSON.stringify({ worker: false, approved: true, count: 0 })],
      ["invalid-state", JSON.stringify({ worker: false, approved: true, count: 0, turn: "test-turn", browser: BOT })],
    ]) {
      if (raw !== null) fs.writeFileSync(path.join(stateDir, `${id}.json`), raw);
      assert.match(preview(id, "open").permissionDecisionReason, /valid turn state/);
      assert.match(preview(id, "navigate", { tabId: "owner-tab" }).permissionDecisionReason, /valid turn state/);
      assert.equal(preview(id, "status"), null);
    }
  });

  test("Claude Manager keeps personal and incognito access before a bot open", () => {
    const session = "browser-manager";
    browserPrompt(session, "Owner browser chore.");
    assert.equal(preview(session, "open"), null);
    assert.equal(preview(session, "open", { profileId: "default" }), null);
    assert.equal(preview(session, "open", { profileId: "incognito" }), null);
    assert.match(preview(session, "open", { profileId: "unlisted" }).permissionDecisionReason, /not configured/);
    assert.equal(preview(session, "act", { tabId: "owner-tab" }), null);
    assert.equal(browserCall(session, "Read").permissionDecision, "deny");
    assert.equal(preview(session, "status"), null);
  });

  test("Codex denies browser calls other than status", () => {
    const session_id = "browser-other-hosts";
    browserPrompt(session_id, `${APPROVED}\n${BROWSER_TASK}`);
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state") };
    for (const [tool_name, allow] of [["mcp__t3_code__preview_navigate", false],
      ["mcp__t3_code_direct__t3_preview_close", false], ["mcp__t3-code__preview_status", true]]) {
      const input = { tabId: "owner-tab", url: BOT_URL };
      const codex = run(JSON.stringify({ session_id, tool_name, tool_input: input }), { args: ["--host", "codex"], env });
      assert.equal(codex.stdout ? JSON.parse(codex.stdout).hookSpecificOutput.permissionDecision : null, allow ? null : "deny");
    }
  });

  test("bot browser audit logs only allowed metadata, including denied calls", () => {
    configureBrowser();
    const session = "browser-audit";
    const audit = path.join(directory, "state", "agent-workbench", "browser-audit.jsonl");
    const cwd = directory;
    assert.equal(preview("not-a-bot-session", "status"), null);
    assert.equal(preview("not-a-bot-session", "open", { profileId: BOT, reuseExistingTab: false }).permissionDecision, "deny");
    assert.equal(fs.existsSync(audit), false);
    browserPrompt(session, `${APPROVED}\n${BROWSER_TASK}`);
    const worker = { cwd, agent_id: "bot-worker" };
    assert.equal(preview(session, "open", { profileId: BOT, reuseExistingTab: false, url: BOT_URL }, { cwd }), null);
    assert.equal(preview(session, "act", {
      action: "type", locator: "aria-ref=e1", tabId: "tab-1", text: "typed-secret",
      values: ["selected-secret"], paths: ["path-secret"],
    }, { cwd }), null);
    assert.equal(preview(session, "evaluate", { tabId: "tab-1", expression: "script-secret" }, { cwd }).permissionDecision, "deny");
    assert.equal(browserCall(session, "mcp__t3-code__t3_preview_close", { tabId: "tab-1" }, worker).permissionDecision, "deny");
    assert.equal(preview(session, "status", {}, { cwd }), null);
    browserPrompt(session, "Next turn.");
    assert.equal(preview(session, "navigate", { tabId: "tab-1", url: "https://user:secret@example.test/" }, { cwd }).permissionDecision, "deny");

    const raw = fs.readFileSync(audit, "utf8");
    assert.doesNotMatch(raw, /secret|"(?:text|values|paths|expression)"/);
    if (!windows) {
      assert.equal(fs.statSync(path.dirname(audit)).mode & 0o777, 0o700);
      assert.equal(fs.statSync(audit).mode & 0o777, 0o600);
    }
    const rows = raw.trimEnd().split("\n").map(JSON.parse);
    const common = { session_id: session, cwd, profile: BOT };
    const agent = { ...common, agent_id: "bot-worker", role: "worker" };
    const manager = { ...common, agent_id: null, role: "manager" };
    assert.deepEqual(rows.map(({ ts, ...entry }) => {
      assert.equal(new Date(ts).toISOString(), ts);
      return entry;
    }), [
      { ...manager, tool: "open", decision: "allow", url: BOT_URL },
      { ...manager, tool: "act", decision: "allow", tabId: "tab-1", locator: "aria-ref=e1", action: "type" },
      { ...manager, tool: "evaluate", decision: "deny", tabId: "tab-1" },
      { ...agent, tool: "t3_preview_close", decision: "deny", tabId: "tab-1" },
      { ...manager, tool: "status", decision: "allow" },
      { ...manager, tool: "navigate", decision: "deny", tabId: "tab-1", url: "https://[redacted]@example.test/" },
    ]);
  });

  test("audit write errors neither block allowed calls nor allow denied calls", () => {
    configureBrowser();
    const session = "browser-audit-write-error";
    browserPrompt(session, `${APPROVED}\n${BROWSER_TASK}`);
    const audit = path.join(directory, "state", "agent-workbench", "browser-audit.jsonl");
    fs.mkdirSync(audit);
    assert.equal(preview(session, "open", { profileId: BOT, reuseExistingTab: false }), null);
    assert.equal(preview(session, "evaluate").permissionDecision, "deny");
    assert.equal(preview(session, "status"), null);
  });

  test("thread send footer is stamped from T3 identity", () => {
    const env = t3Env();
    const thread = env.T3CODE_THREAD_ID;
    const first = send(`Done.\n\n-- WB_MSG from=x/duhem-pm kind=result id=duhempm:1 re=${sampleMessageRef("a0000003", "2")}`, env);
    assert.equal("permissionDecision" in first, false);
    const sent = (message) => message.match(/ sent=(\d{4}-\d\d-\d\dT\d\d:\d\dZ) /)?.[1];
    const firstSent = sent(first.updatedInput.message);
    assert.ok(Math.abs(Date.parse(firstSent) - Date.now()) < 120000);
    assert.deepEqual(first.updatedInput, {
      threadId: "peer", mode: "auto",
      message: `Done.\n\n-- WB_MSG from=env-1/${thread} kind=result sent=${firstSent} id=${sampleMessageRef("a0000004", "1")} re=${sampleMessageRef("a0000003", "2")}`,
    });
    const second = send("Decided.\n\n-- WB_MSG kind=decision sent=2000-01-01T00:00Z", env);
    assert.equal(second.updatedInput.message,
      `Decided.\n\n-- WB_MSG from=env-1/${thread} kind=decision sent=${sent(second.updatedInput.message)} id=${sampleMessageRef("a0000004", "2")} re=none`);
    assert.notEqual(sent(second.updatedInput.message), "2000-01-01T00:00Z");
  });

  test("an unavailable signing key or unknown harness keeps legacy stamping", { skip: windows }, () => {
    const env = { ...t3Env(), NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
      AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state") };
    const thread = env.T3CODE_THREAD_ID;
    const session = "shadow-claude-session";
    mapT3Sessions(env.T3CODE_HOME, thread, { relationshipToParent: null }, [session], "claudeAgent");
    const state = path.join(env.AGENT_WORKBENCH_STATE_HOME, "agent-workbench");
    fs.mkdirSync(state, { recursive: true });
    const keyFile = path.join(directory, "shadow.pem");
    const { privateKey } = generateKeyPairSync("ed25519");
    fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const toolInput = { threadId: "peer", environmentId: "env-2", mode: "auto",
      message: "Done.\n\n-- WB_MSG kind=result re=previous:1 sig_v=1 kid=claimed sig=claimed\n" };
    const payload = JSON.stringify({
      hook_event_name: "PreToolUse", session_id: session, tool_name: "mcp__t3_code__t3_thread_send", tool_input: toolInput,
    });
    for (const [index, [harness, key_file]] of [["claude", path.join(directory, "missing.pem")], ["unknown", keyFile]].entries()) {
      fs.writeFileSync(path.join(state, "wb-msg-signing.json"), JSON.stringify({
        version: 1, enabled: true, bindings: [{ harness, environment: "env-1", thread, key_file }],
      }), { mode: 0o600 });
      const { stdout } = run(payload, { env, args: ["--workers", workers, "--host", harness] });
      const result = JSON.parse(stdout).hookSpecificOutput;
      const sent = result.updatedInput.message.match(/ sent=(\S+) /)?.[1];
      assert.ok(Number.isFinite(Date.parse(sent)));
      const id = sampleMessageRef(thread.slice(-8), index + 1);
      assert.deepEqual(result.updatedInput, {
        ...toolInput,
        message: `Done.\n\n-- WB_MSG from=env-1/${thread} kind=result sent=${sent} id=${id} re=previous:1\n`,
        ...(harness === "claude" && { clientRequestId: id }),
      });
      assert.equal(result.permissionDecision, undefined);
    }
  });

  test("successful Claude send reports only the final locally stamped WB_MSG ID", () => {
    const env = t3Env();
    const stamped = send("Sent.\n\n-- WB_MSG kind=task goal=weekly-42", env).updatedInput.message;
    const id = stamped.match(/ id=(\S+) /)[1];
    const post = (tool_name, message, hook_event_name = "PostToolUse") => invoke(JSON.stringify({
      hook_event_name, tool_name, tool_input: { message },
    }), env);
    for (const tool of ["mcp__t3_code__t3_thread_send", "mcp__t3_code_direct__t3_thread_send"]) {
      assert.equal(post(tool, stamped).additionalContext, id);
      assert.equal(post(tool, `${stamped} sig_v=1 kid=example sig=example`).additionalContext, id);
    }
    for (const message of ["Plain message", `Sent.\n-- WB_MSG kind=result id=${sampleMessageRef("a0000004", "1")} re=none`,
      `${stamped}\n-- WB_MSG kind=result`, stamped.replace("from=env-1/", "from=other/"),
      stamped.replace("from=", "from=extra from="), stamped.replace("sent=", "sent=extra sent="),
      stamped.replace(`id=${id}`, "id=foreign:1")]) {
      assert.equal(post("mcp__t3_code__t3_thread_send", message), null);
    }
    assert.equal(post("mcp__t3_code__t3_thread_send", stamped, "PostToolUseFailure"), null);
    assert.equal(post("mcp__t3_code__unrelated", stamped), null);
  });

  test("task goal survives stamping and correlated replies infer only one valid ETA", () => {
    const env = t3Env();
    const task = send("Please handle this.\n\n-- WB_MSG kind=task goal=weekly-42", env);
    assert.match(task.updatedInput.message, new RegExp(String.raw`kind=task sent=\S+ id=${sampleMessageRef("a0000004", "1")} re=none goal=weekly-42$`));
    const legacy = send("Older task.\n\n-- WB_MSG kind=task", env);
    assert.match(legacy.updatedInput.message, /kind=task sent=\S+ id=\S+ re=none$/);
    const reply = send(`I will finish soon. ETA: 2026-12-04T14:00Z\n\n-- WB_MSG kind=status re=${sampleMessageRef("a0000004", "1")} goal=weekly-42`, env);
    assert.match(reply.updatedInput.message, new RegExp(String.raw`kind=status sent=\S+ id=\S+ re=${sampleMessageRef("a0000004", "1")} eta=2026-12-04T14:00Z$`));
    assert.doesNotMatch(reply.updatedInput.message, /goal=/);
    const noEta = send(`Still working.\n\n-- WB_MSG kind=status re=${sampleMessageRef("a0000004", "1")}`, env);
    assert.match(noEta.updatedInput.message, new RegExp(String.raw` re=${sampleMessageRef("a0000004", "1")}$`));
    assert.equal(noEta.additionalContext, undefined);
    const ambiguous = send(`ETA: 2026-12-04T14:00Z then ETA: 2026-12-04T15:00Z\n\n-- WB_MSG kind=result re=${sampleMessageRef("a0000004", "1")}`, env);
    assert.match(ambiguous.updatedInput.message, new RegExp(String.raw` re=${sampleMessageRef("a0000004", "1")}$`));
    assert.match(ambiguous.additionalContext, /could not add an ETA/);
    const invalid = send(`ETA: 2026-02-30T14:00Z\n\n-- WB_MSG kind=result re=${sampleMessageRef("a0000004", "1")}`, env);
    assert.match(invalid.additionalContext, /could not add an ETA/);
    const authoredInvalid = send(`Done.\n\n-- WB_MSG kind=result re=${sampleMessageRef("a0000004", "1")} eta=2026-02-30T14:00Z`, env);
    assert.doesNotMatch(authoredInvalid.updatedInput.message, / eta=/);
    assert.match(authoredInvalid.additionalContext, /valid UTC timestamp/);
  });

  test("plan ETA is preserved from its footer and missing, invalid or duplicate footer ETAs warn without blocking delivery", () => {
    const env = t3Env();
    const valid = send("I will deliver it.\n\n-- WB_MSG kind=plan eta=2026-12-09T14:30Z", env);
    assert.match(valid.updatedInput.message, /kind=plan sent=\S+ id=\S+ re=none eta=2026-12-09T14:30Z$/);
    assert.equal(valid.additionalContext, undefined);

    const planWarning = /kind=plan needs one valid footer eta=/;
    for (const message of [
      "I will deliver it.\n\n-- WB_MSG kind=plan",
      "I will deliver it.\n\n-- WB_MSG kind=plan eta=2026-02-30T14:30Z",
      "I will deliver it.\n\n-- WB_MSG kind=plan eta=2026-12-09T14:30Z eta=2026-12-10T14:30Z",
      "I will deliver it by 2026-12-09T14:30Z.\n\n-- WB_MSG kind=plan",
    ]) {
      const result = send(message, env);
      assert.ok(result.updatedInput, "invalid plan ETA must not block delivery");
      assert.equal(result.additionalContext.match(/WB_MSG/g)?.length, 1);
      assert.match(result.additionalContext, planWarning);
    }

    const completed = send("Delivered on 2026-12-09T14:30Z.\n\n-- WB_MSG kind=result re=task:1", env);
    assert.equal(completed.additionalContext, undefined);
    const legacy = send("Old update.\n\n-- WB_MSG kind=status", env);
    assert.equal(legacy.additionalContext, undefined);
  });

  test("thread send without footer or identity is unchanged", () => {
    const env = t3Env();
    assert.equal(send("Plain task text.", env), null);
    delete env.T3CODE_THREAD_ID;
    assert.equal(send("Hi.\n\n-- WB_MSG from=a/b kind=request id=x:1 re=none", env), null);
  });

  test("thread send seeds a hashed counter from a regular legacy file", (t) => {
    const thread = "5f9a6b10-be25-429c-abb6-1ebda0000004";
    const env = t3Env(thread);
    const counter = counterPath(thread);
    const legacy = path.join(path.dirname(counter), thread + ".seq");
    const message = "Done.\n-- WB_MSG kind=result";
    fs.mkdirSync(path.dirname(counter), { recursive: true });
    fs.writeFileSync(legacy, "41");
    for (const sequence of [42, 43]) {
      assert.match(send(message, env).updatedInput.message, new RegExp(`id=a0000004:${sequence} `));
      assert.equal(fs.readFileSync(counter, "utf8"), String(sequence));
    }
    assert.equal(fs.readFileSync(legacy, "utf8"), "41");

    const linkedThread = "6f9a6b10-be25-429c-abb6-1ebda0000005";
    const linkedLegacy = path.join(path.dirname(counter), linkedThread + ".seq");
    try {
      fs.symlinkSync(legacy, linkedLegacy, "file");
    } catch (error) {
      if (!windows || error.code !== "EPERM") throw error;
      t.diagnostic("File symlinks require additional privileges on this Windows host.");
      return;
    }
    assert.match(send(message, t3Env(linkedThread)).updatedInput.message, new RegExp(String.raw`id=${sampleMessageRef("a0000005", "1")} `));
    assert.equal(fs.readFileSync(counterPath(linkedThread), "utf8"), "1");
    assert.equal(fs.lstatSync(linkedLegacy).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(legacy, "utf8"), "41");
  });

  test("thread send ignores legacy counters in a symlinked wbmsg directory", (t) => {
    const thread = "thread-a0000006";
    const counter = counterPath(thread);
    const target = path.join(directory, "other-counters");
    fs.mkdirSync(target);
    try {
      fs.symlinkSync(target, path.dirname(counter), windows ? "junction" : "dir");
    } catch (error) {
      if (!["EACCES", "EPERM"].includes(error.code)) throw error;
      return t.skip("Directory links require additional privileges on this host.");
    }
    const legacy = path.join(target, thread + ".seq");
    fs.writeFileSync(legacy, "41");
    const result = send("Done.\n-- WB_MSG kind=result", t3Env(thread));
    assert.match(result.updatedInput.message, new RegExp(String.raw`id=${sampleMessageRef("a0000006", "1")} `));
    assert.equal(fs.readFileSync(counter, "utf8"), "1");
    assert.equal(fs.readFileSync(legacy, "utf8"), "41");
  });

  test("thread send keeps distinct sequence files inside the counter directory", () => {
    const threads = ["Thread-a0000006", "thread-a0000006", "thread/a0000006", "thread_a0000006", "..\\outside-a0000006"];
    for (const thread of threads) {
      const env = t3Env(thread);
      assert.match(send("Done.\n-- WB_MSG kind=result", env).updatedInput.message, /id=\S+:1 /);
    }
    const entries = fs.readdirSync(path.join(directory, "wbmsg"));
    assert.equal(entries.length, threads.length);
    assert.ok(entries.every((entry) => /^[0-9a-f]{64}\.seq$/.test(entry)));
    assert.ok(!fs.existsSync(path.join(directory, "outside-a0000006.seq")));
  });

  test("thread send fails open without stamping while another process holds the counter lock", () => {
    const env = t3Env();
    const counter = counterPath(env.T3CODE_THREAD_ID);
    fs.mkdirSync(path.dirname(counter), { recursive: true });
    fs.mkdirSync(counter + ".lock");
    fs.writeFileSync(path.join(counter + ".lock", "pid"), String(process.pid));
    assert.equal(send("Hi.\n\n-- WB_MSG from=a/b kind=request id=x:1 re=none", env), null);
    // The other holder's lock is left alone and no sequence number was consumed.
    assert.equal(fs.readFileSync(path.join(counter + ".lock", "pid"), "utf8"), String(process.pid));
    assert.equal(fs.existsSync(counter), false);
  });

  test("thread send reclaims a counter lock left by a dead process", () => {
    const env = t3Env();
    const counter = counterPath(env.T3CODE_THREAD_ID);
    const dead = spawnSync(process.execPath, ["-e", ""]);
    fs.mkdirSync(path.dirname(counter), { recursive: true });
    fs.mkdirSync(counter + ".lock");
    fs.writeFileSync(path.join(counter + ".lock", "pid"), String(dead.pid));
    const result = send("Hi.\n\n-- WB_MSG kind=request", env);
    assert.match(result.updatedInput.message, new RegExp(String.raw`id=${sampleMessageRef("a0000004", "1")} `));
    assert.deepEqual(fs.readdirSync(path.dirname(counter)).sort(), [path.basename(counter)]);
  });

  test("PostToolUse reports requested-model overrides and transcript mismatches", () => {
    const transcript = path.join(directory, "manager.jsonl");
    const subagents = path.join(directory, "manager", "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    const workerTranscript = path.join(subagents, "agent-worker-1.jsonl");
    const invokePost = (agentType, resolvedModel, models = [resolvedModel], env) => {
      fs.writeFileSync(workerTranscript, models.map((model) => JSON.stringify({
        type: "assistant", message: { model },
      })).join("\n") + "\n");
      return invoke(JSON.stringify({
        hook_event_name: "PostToolUse", tool_name: "Agent", transcript_path: transcript, cwd: directory,
        tool_response: { status: "completed", agentId: "worker-1", agentType, resolvedModel },
      }), env);
    };
    assert.equal(invokePost("haiku", "claude-haiku-5-5", ["group/auto-claude-haiku-5-5"]), null);
    assert.match(invokePost("haiku", "claude-sonnet-5-5").additionalContext, /expected claude-haiku-5-5/);
    bundle.profiles.codex.tiers.luna.claude_route = "onsager/codex/gpt-6-luna";
    bundle.select = [{ path: directory, profile: "codex" }];
    fs.writeFileSync(workers, JSON.stringify(bundle));
    assert.equal(invokePost("luna", "onsager/codex/gpt-6-luna", ["codex/gpt-6-luna"]), null);
    assert.match(invokePost("luna", "codex/gpt-6-luna", ["onsager/codex/gpt-6-luna"]).additionalContext,
      /expected onsager\/codex\/gpt-6-luna/);
    assert.match(invokePost("luna", "onsager/codex/gpt-6-luna", ["group/auto-claude-sonnet-5-5"]).additionalContext,
      /claude-sonnet-5-5/);
    assert.equal(invokePost("unknown", "model"), null);
    bundle = workerBundle(WORKERS, [NEUTRAL_OVERRIDE]);
    bundle.profile = null;
    bundle.select = [{ path: directory, profile: "neutral" }];
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const route = "gateway/general";
    const env = { ANTHROPIC_DEFAULT_SONNET_MODEL: route };
    assert.equal(invokePost("standard", route, ["general"], env), null);
    assert.match(invokePost("standard", route, ["other"], env).additionalContext,
      /expected gateway\/general but ran on gateway\/general, other/);
    assert.equal(invokePost("standard", route, [route], {}).additionalContext,
      "The standard Worker reported model(s) gateway/general.");
    fs.rmSync(workerTranscript);
    assert.equal(invoke(JSON.stringify({
      hook_event_name: "PostToolUse", tool_name: "Agent", transcript_path: transcript,
      tool_response: { status: "completed", agentId: "worker-1", agentType: "haiku", resolvedModel: "claude-haiku-5-5" },
    })), null);
    assert.equal(invoke(JSON.stringify({
      hook_event_name: "PostToolUse", tool_name: "Task", transcript_path: transcript,
      tool_response: { status: "running", agentId: "worker-1", agentType: "haiku" },
    })), null);
  });

  test("PostToolUse checks the requested route at async launch without a transcript", () => {
    const route = "gateway/general";
    bundle = workerBundle(WORKERS, [NEUTRAL_OVERRIDE]);
    bundle.profile = null;
    bundle.select = [{ path: directory, profile: "neutral" }];
    bundle.profiles.neutral.tiers.fast.model = "gateway/small";
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const launch = (subagentType, resolvedModel, env = {}) => invoke(JSON.stringify({
      hook_event_name: "PostToolUse", tool_name: "Agent", cwd: directory,
      tool_input: { subagent_type: subagentType },
      tool_response: { status: "async_launched", agentId: "worker-1", resolvedModel },
    }), env);
    const env = { ANTHROPIC_DEFAULT_SONNET_MODEL: route };
    assert.equal(launch("standard", route, env), null);
    assert.equal(launch("standard", route).additionalContext, "The standard Worker launched with resolved model gateway/general.");
    assert.match(launch("standard", "other/general", env).additionalContext, /expected gateway\/general but launched with resolved model other\/general/);
    assert.equal(launch("fast", "gateway/small"), null);
    assert.match(launch("fast", "other/small").additionalContext, /expected gateway\/small but launched with resolved model other\/small/);
    assert.equal(launch("standard", undefined, env), null);
    assert.equal(launch("unknown", route), null);
  });

  test("Manager turn state gates main-loop work, counts calls, and honors approval", () => {
    const session = "manager-session";
    const stateHome = path.join(directory, "state");
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: stateHome, T3CODE_HOME: directory, T3CODE_THREAD_ID: "" };
    const prompt = (text) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id: session, prompt: text,
    }), env);
    const call = (tool_name, tool_input = {}, extras = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: session, tool_name, tool_input, ...extras,
    }), env);
    const statePath = path.join(stateHome, "agent-workbench", "manager-turns", `${session}.json`);

    prompt("Decide and delegate.");
    assert.equal(call("Read", { file_path: "/tmp/file" }), null);
    const blocked = call("Edit", { file_path: "/tmp/file" });
    assert.equal(blocked.permissionDecision, "deny");
    assert.match(blocked.permissionDecisionReason, /L1\/L2 Worker \(luna first, then sol\)/);
    assert.match(blocked.permissionDecisionReason, /Manager work approval/);
    assert.ok(blocked.permissionDecisionReason.includes(statePath));
    assert.equal(call("Edit", { file_path: path.join(os.homedir(), ".claude/projects/p/memory/MEMORY.md") }), null);
    assert.equal(call("Bash", { command: "git status" }), null);
    for (const command of ["git add file", "echo hi > output", "echo hi >> output", "tee output",
      "sed -i s/a/b/ file", "rm file", "mv a b", "cp a b", "mkdir dir", "touch file",
      "chmod 600 file", "git stash"]) {
      prompt("Fresh command check.");
      assert.equal(call("Bash", { command }, { cwd: directory }).permissionDecision, "deny", command);
    }
    for (const command of ["npm install", "pnpm publish", "yarn install", "pip install x", "ssh host 'touch file'"]) {
      prompt("Fresh command check.");
      assert.equal(call("Bash", { command }).permissionDecision, "deny", command);
    }
    for (const command of ["echo hi 2>/dev/null", "echo hi >/dev/null", "echo hi >&2", "npm view x", "git status"]) {
      prompt("Fresh read-only check.");
      assert.equal(call("Bash", { command }), null, command);
    }

    prompt("A fresh turn.");
    for (let i = 0; i < 5; i++) assert.equal(call("Read"), null);
    const sixth = call("Read");
    assert.equal(sixth.permissionDecision, "deny");
    prompt("Another turn.");
    for (const tool of ["Agent", "Task"]) {
      assert.equal(call(tool, { subagent_type: "luna", prompt: "Inspect the issue." }), null, tool);
    }
    assert.equal(call("spawn_agent", { model: "gpt-6-luna", message: "Inspect the issue." }), null);
    for (const tool of ["t3_thread_send", "t3_queue", "send_to_user", "t3_pending_request",
      "t3_background_wait", "AskUserQuestion", "ToolSearch", "pull_request_merge",
      "pull_request_review", "pull_request_respond", "link_pull_request", "link_pull_requests",
      "unwatch_pull_request", "pull_request_create"]) {
      assert.equal(call(tool), null, tool);
    }
    assert.equal(call("watch_pull_request", { repository: "org/project", number: 1, host: "cafe" }), null);
    for (let i = 0; i < 5; i++) assert.equal(call("Read"), null);
    assert.equal(call("mcp__t3-code__t3_thread_configure"), null);
    const afterConfigure = call("Read");
    assert.equal(afterConfigure.permissionDecision, "deny");
    assert.match(afterConfigure.permissionDecisionReason, /sixth counted work call \(Read\)/);
    prompt("Manager work approval: https://example.test/chief-pm-message");
    for (let i = 0; i < 7; i++) assert.equal(call("Read"), null);
  });

  test("advisory Manager turn caps warn, count approved calls, and log overages", () => {
    const session = "manager-advisory-cap";
    const stateHome = path.join(directory, "advisory-state");
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: stateHome, T3CODE_HOME: directory, T3CODE_THREAD_ID: "" };
    setManagerTurnCapMode("advisory");
    const prompt = (text) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id: session, prompt: text,
    }), env);
    const call = (tool_name) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: session, tool_name, tool_input: {},
    }), env);
    prompt("Review this turn.");
    for (let index = 0; index < 5; index++) assert.equal(call("Read"), null);
    const sixth = call("Read");
    assert.equal(sixth.permissionDecision, undefined);
    assert.equal(sixth.permissionDecisionReason, undefined);
    assert.match(sixth.additionalContext, /6 counted calls; limit 5/);
    prompt("Manager work approval: https://example.test/approval");
    for (let index = 0; index < 7; index++) assert.equal(call("Read"), null);
    const state = JSON.parse(fs.readFileSync(path.join(stateHome, "agent-workbench/manager-turns", `${session}.json`), "utf8"));
    assert.equal(state.count, 7);
    const events = fs.readFileSync(path.join(stateHome, "agent-workbench/denials", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    assert.equal((events.match(/manager_turn_cap_exceeded/g) ?? []).length, 3);
    assert.equal((events.match(/\"decision\":\"would-deny\"/g) ?? []).length, 3);
    assert.match(events, /"approved":true/);
  });

  test("advisory cap warnings survive successful direct Claude T3 rewrites", () => {
    setManagerTurnCapMode("advisory");
    const stateHome = path.join(directory, "direct-alias-cap-state");
    const env = { ...t3Env("direct-alias-manager"), AGENT_WORKBENCH_STATE_HOME: stateHome,
      NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, env.T3CODE_THREAD_ID,
      { relationshipToParent: null, parentThreadId: null }, [], "claude");
    const prompt = (session_id) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id, prompt: "Review this turn.",
    }), env);
    const call = (session_id, tool_name, tool_input = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input,
    }), env);

    for (const [session, tool, input, checkUpdatedInput] of [
      ["direct-send-cap", "mcp__t3_code_direct__t3_thread_send", {
        threadId: "manager-peer", mode: "auto", message: "Done.\n\n-- WB_MSG kind=alert re=none",
      }, (updatedInput) => assert.match(updatedInput.message, /from=env-1\/direct-alias-manager kind=alert/)],
      ["direct-delegate-cap", "mcp__t3_code_direct__delegate_task", {
        task: "Inspect this issue.", target: { model: "gpt-6-luna" },
      }, (updatedInput) => assert.equal(updatedInput.task, "Role: Worker\nInspect this issue.")],
    ]) {
      prompt(session);
      for (let index = 0; index < 5; index++) assert.equal(call(session, "Read"), null);
      const response = call(session, tool, input);
      assert.ok(response.updatedInput, tool);
      checkUpdatedInput(response.updatedInput);
      assert.match(response.additionalContext, /6 counted calls; limit 5/, tool);
      assert.equal(response.permissionDecision, undefined, tool);
    }
  });

  test("advisory cap warnings reach unchanged standalone Claude direct sends", () => {
    setManagerTurnCapMode("advisory");
    const stateHome = path.join(directory, "standalone-direct-send-state");
    const thread = "standalone-direct-send";
    const env = { ...t3Env(thread), AGENT_WORKBENCH_STATE_HOME: stateHome,
      NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, thread, { relationshipToParent: "other", parentThreadId: null }, [], "claudeAgent");
    const prompt = (session_id) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id, prompt: "Review this turn.",
    }), env);
    const send = (session_id) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name: "mcp__t3_code_direct__t3_thread_send",
      tool_input: { threadId: "unconfigured-peer", message: "Finished." },
    }), env);
    const read = (session_id) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name: "Read", tool_input: {},
    }), env);

    prompt("standalone-send-normal");
    assert.equal(send("standalone-send-normal"), null, "normal unchanged sends stay silent");

    prompt("standalone-send-overage");
    for (let index = 0; index < 5; index++) assert.equal(read("standalone-send-overage"), null);
    const overage = send("standalone-send-overage");
    assert.equal(overage.permissionDecision, undefined);
    assert.equal(overage.permissionDecisionReason, undefined);
    assert.equal(overage.updatedInput, undefined, "an unenrolled send without a footer is not rewritten");
    assert.match(overage.additionalContext, /6 counted calls; limit 5/);
  });

  test("advisory cap warnings do not hide Claude tool denials", () => {
    setManagerTurnCapMode("advisory");
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: path.join(directory, "advisory-denials") };
    const prompt = (session_id) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id, prompt: "Review this turn.",
    }), env);
    const call = (session_id, tool_name, tool_input) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input, cwd: directory,
    }), env);

    for (const [session, tool, input, reason, rule] of [
      ["claude-write-cap", "Write", { file_path: path.join(directory, "output.txt"), content: "work" }, /Manager work approval/, "manager-edit"],
      ["claude-shell-cap", "Bash", { command: "touch output.txt" }, /Manager work approval/, "manager-shell-write"],
    ]) {
      prompt(session);
      for (let index = 0; index < 5; index++) assert.equal(call(session, "Read", {}), null);
      const result = call(session, tool, input);
      assert.equal(result.permissionDecision, "deny", tool);
      assert.match(result.permissionDecisionReason, reason, tool);
      assert.doesNotMatch(result.permissionDecisionReason, /Manager turn cap exceeded/, tool);
      const state = JSON.parse(fs.readFileSync(path.join(env.AGENT_WORKBENCH_STATE_HOME,
        "agent-workbench/manager-turns", `${session}.json`), "utf8"));
      assert.equal(state.count, 6, tool);
      assert.equal(denialEntries(env.AGENT_WORKBENCH_STATE_HOME).at(-1).rule, rule, tool);
      assert.equal(denialEntries(env.AGENT_WORKBENCH_STATE_HOME).filter((entry) => entry.rule === rule).length,
        1, tool);
    }
  });

  test("block mode writes one manager work-limit denial event per overage", () => {
    const session = "manager-block-cap-audit";
    const stateHome = path.join(directory, "block-cap-state");
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: stateHome };
    const prompt = () => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id: session, prompt: "Review this turn.",
    }), env);
    const call = () => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: session, tool_name: "Read", tool_input: {},
    }), env);

    prompt();
    for (let index = 0; index < 5; index++) assert.equal(call(), null);
    assert.equal(call().permissionDecision, "deny");
    const events = fs.readFileSync(path.join(stateHome, "agent-workbench/denials", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    const workLimitEvents = events.split("\n").filter((line) => line.includes('"rule":"manager-work-limit"'));
    assert.equal(workLimitEvents.length, 1);
    assert.doesNotMatch(workLimitEvents[0], /manager_turn_cap_exceeded|would-deny/);
  });

  test("advisory counter lock failures do not skip approved Claude protected-branch checks", () => {
    setManagerTurnCapMode("advisory");
    const session = "advisory-counter-lock-claude";
    const stateHome = path.join(directory, "advisory-counter-lock-state");
    const repo = makeGitRepo(path.join(directory, "protected-main"), "main");
    const lock = path.join(stateHome, "agent-workbench", "manager-turns", `${session}.json.lock`);
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: stateHome };
    const approval = invoke(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session,
      prompt: APPROVED }), env);
    assert.equal(approval, null, "approval must be persisted before the counter lock is held");
    const stateFile = path.join(stateHome, "agent-workbench", "manager-turns", `${session}.json`);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).approved, true);
    for (let index = 0; index < 6; index++) {
      assert.equal(invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id: session,
        tool_name: "Read", tool_input: {} }), env), null);
    }
    const stateBeforeLock = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(stateBeforeLock.approved, true);
    assert.equal(stateBeforeLock.count, 6);
    assert.equal(typeof stateBeforeLock.turn, "string");
    assert.ok(stateBeforeLock.turn);
    const overagesBeforeLock = denialEntries(stateHome).filter((entry) =>
      entry.event === "manager_turn_cap_exceeded");
    assert.equal(overagesBeforeLock.length, 1);
    assert.equal(overagesBeforeLock[0].approved, true);
    assert.equal(overagesBeforeLock[0].decision, "would-deny");
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "pid"), String(process.pid));

    const blocked = invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id: session,
      tool_name: "Bash", tool_input: { command: "git commit -m x" }, cwd: repo }), env);
    assert.equal(blocked.permissionDecision, "deny");
    assert.match(blocked.permissionDecisionReason, /local main branch is protected/);
    assert.equal(denialEntries(stateHome).at(-1).rule, "protected-branch");
    const stateAfterLock = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(stateAfterLock.count, stateBeforeLock.count);
    assert.equal(denialEntries(stateHome).filter((entry) =>
      entry.event === "manager_turn_cap_exceeded").length, overagesBeforeLock.length);
  });

  test("Claude advisory counting does not create a turn before the first prompt", () => {
    setManagerTurnCapMode("advisory");
    const session = "advisory-before-prompt-claude";
    const stateHome = path.join(directory, "advisory-before-prompt-state");
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: stateHome };
    const result = invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id: session,
      tool_name: "Read", tool_input: {} }), env);
    assert.equal(result, null);
    const stateFile = path.join(stateHome, "agent-workbench", "manager-turns", `${session}.json`);
    if (fs.existsSync(stateFile)) assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).count, 0);
    assert.equal(denialEntries(stateHome).filter((entry) =>
      entry.event === "manager_turn_cap_exceeded").length, 0);
  });

  test("Claude block mode preserves pre-prompt Manager counting", () => {
    const session = "block-before-prompt-claude";
    const stateHome = path.join(directory, "block-before-prompt-state");
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: stateHome };
    const result = invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id: session,
      tool_name: "Read", tool_input: {} }), env);
    assert.equal(result, null);
    const stateFile = path.join(stateHome, "agent-workbench", "manager-turns", `${session}.json`);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).count, 1);
  });

  test("Manager delegation lifecycle calls do not use the five-call work allowance", () => {
    const env = { AGENT_WORKBENCH_STATE_HOME: path.join(directory, "lifecycle-state") };
    const prompt = () => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id: "manager-lifecycle", prompt: "Continue.",
    }), env);
    const call = (tool_name) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "manager-lifecycle", tool_name, tool_input: {},
    }), env);

    prompt();
    for (let index = 0; index < 5; index++) assert.equal(call("Read"), null);
    for (const tool of [
      "mcp__t3-code__orchestrator_capabilities", "mcp__t3-code__task_status",
      "mcp__t3-code__task_cancel", "mcp__t3-code__t3_thread_wait", "SendMessage", "TaskStop",
    ]) assert.equal(call(tool), null, tool);
    const sixth = call("Read");
    assert.equal(sixth.permissionDecision, "deny");
    assert.match(sixth.permissionDecisionReason, /sixth counted work call \(Read\)/);
  });

  test("Claude observer threads require a matching native session mapping", () => {
    const observer = "observer-thread";
    configureObservers(observer);
    const env = { ...t3Env(), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    const lineage = { relationshipToParent: null };
    mapT3Sessions(env.T3CODE_HOME, observer, lineage, ["observer-native"], "claudeAgent");
    mapT3Sessions(env.T3CODE_HOME, "regular-thread", lineage, ["regular-native"], "claudeAgent");
    for (const [session_id, thread] of [["observer-native", ""], ["regular-native", observer], ["missing-native", observer]]) {
      const call = (details) => invoke(JSON.stringify({ session_id, ...details }), { ...env, T3CODE_THREAD_ID: thread });
      call({ hook_event_name: "UserPromptSubmit", prompt: "Inspect the workspace." });
      const read = () => call({ tool_name: "Read" });
      for (let index = 0; index < 5; index++) assert.equal(read(), null);
      if (session_id !== "observer-native") {
        assert.match(read().permissionDecisionReason, /sixth counted work call/);
        continue;
      }
      assert.equal(read(), null);
      assert.match(call({ tool_name: "Bash", tool_input: { command: "git worktree add task main" } })
        .permissionDecisionReason, /local main branch is protected/);
      assert.match(call({ tool_name: "Bash", tool_input: { command: "while true; do sleep 1; done" } })
        .permissionDecisionReason, /Sleep loops are disabled/);
      assert.match(call({ tool_name: "Edit", cwd: directory,
        tool_input: { file_path: "notes.md" } }).permissionDecisionReason, /Manager work approval/);
    }
    mapT3Sessions(env.T3CODE_HOME, observer, lineage, ["ambiguous-native"], "claudeAgent");
    mapT3Sessions(env.T3CODE_HOME, "other-observer-thread", lineage, ["ambiguous-native"], "claudeAgent");
    const ambiguous = (details) => invoke(JSON.stringify({ session_id: "ambiguous-native", ...details }),
      { ...env, T3CODE_THREAD_ID: observer });
    ambiguous({ hook_event_name: "UserPromptSubmit", prompt: "Inspect." });
    for (let index = 0; index < 5; index++) assert.equal(ambiguous({ tool_name: "Read" }), null);
    assert.match(ambiguous({ tool_name: "Read" }).permissionDecisionReason, /sixth counted work call/);
  });

  test("manager observation reads do not use the five-call work allowance", () => {
    const env = { AGENT_WORKBENCH_STATE_HOME: path.join(directory, "observation-state") };
    const prompt = (session_id) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id, prompt: "Continue.",
    }), env);
    const call = (session_id, tool_name, tool_input = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input,
    }), env);

    prompt("manager-observation");
    const observationInput = (tool) => tool.includes("thread_list")
      ? { limit: 25, settled: false, statuses: ["running"] }
      : tool.includes("thread_read") ? { limit: 20, runLimit: 3 }
        : { view: "activity" };
    for (const tool of [
      "mcp__t3-code__t3_thread_list", "mcp__t3_code__t3_thread_list",
      "mcp__t3-code__t3_thread_read", "mcp__t3_code__t3_thread_search",
      "mcp__t3_code__t3_environment_links",
      "mcp__t3-code__t3_thread_read",
    ]) assert.equal(call("manager-observation", tool, observationInput(tool)), null, tool);
    for (let index = 0; index < 5; index++) assert.equal(call("manager-observation", "Read"), null);
    for (const tool of [
      "mcp__t3-code__t3_thread_list", "mcp__t3_code__t3_thread_read",
      "mcp__t3_code__t3_thread_search", "mcp__t3-code__t3_environment_links",
    ]) assert.equal(call("manager-observation", tool, observationInput(tool)), null, tool);
    const sixth = call("manager-observation", "Read");
    assert.equal(sixth.permissionDecision, "deny");
    assert.match(sixth.permissionDecisionReason, /sixth counted work call \(Read\)/);

    prompt("manager-observation-lookalike");
    for (let index = 0; index < 5; index++) assert.equal(call("manager-observation-lookalike", "Read"), null);
    for (const tool of [
      "mcp__other__t3_thread_list", "mcp__t3-code__t3_thread_list_extra", "mcp__t3_code__t3_thread_unknown",
      "t3_thread_list",
    ]) assert.equal(call("manager-observation-lookalike", tool).permissionDecision, "deny", tool);

    prompt("manager-observation-actions");
    for (const [tool, input] of [
      ["mcp__t3-code__t3_queue", { action: "list" }],
      ["mcp__t3_code__t3_queue", { action: "cancel", queuedRunId: "queued" }],
      ["mcp__t3-code__t3_pending_request", { action: "list" }],
      ["mcp__t3_code__t3_pending_request", { action: "respond", requestId: "request", answers: {} }],
    ]) assert.equal(call("manager-observation-actions", tool, input), null, tool);
    assert.equal(call("manager-observation-actions", "Edit", { file_path: "/tmp/file" }).permissionDecision, "deny");
    assert.equal(call("manager-observation-actions", "Bash", { command: "touch file" }).permissionDecision, "deny");
  });

  test("thread list and read calls require bounded, scoped arguments for Managers and Workers", () => {
    const call = (role, tool_name, tool_input) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: `thread-limits-${role}`, ...(role === "worker" ? { agent_id: "worker" } : {}),
      tool_name, tool_input,
    }));
    for (const role of ["manager", "worker"]) {
      const list = (input, alias = "mcp__t3-code__t3_thread_list") => call(role, alias, input);
      const read = (input, alias = "mcp__t3_code__t3_thread_read") => call(role, alias, input);
      assert.equal(list({ limit: 25, statuses: ["running"] }), null);
      assert.equal(list({ limit: 25, settled: false, allProjects: true, statuses: ["completed"] }), null);
      assert.equal(list({ limit: 25, settled: false, allProjects: true, titleContains: "incident" }), null);
      assert.equal(list({ limit: 25, settled: false, includeSubagents: true, projectId: "project" }), null);
      assert.equal(read({ limit: 20 }), null);
      assert.equal(read({ limit: 20, runLimit: 3 }), null);
      assert.equal(read({ limit: 20, runLimit: 3 }, "mcp__t3-code__t3_thread_read"), null);

      for (const [input, field] of [[{ limit: 0, settled: false }, "limit"], [{ limit: 26, settled: false }, "limit"],
        [{ limit: 1 }, "settled"], [{ limit: 1, statuses: [""] }, "statuses"],
        [{ limit: 1, settled: false, allProjects: true }, "titleContains"],
        [{ limit: 1, settled: false, allProjects: true, titleContains: " " }, "titleContains"],
        [{ limit: 1, settled: false, includeSubagents: true }, "projectId"],
        [{ limit: 1, settled: false, includeSubagents: true, projectId: " " }, "projectId"], [{ limit: 20.5 }, "limit"]]) {
        const result = list(input);
        assert.equal(result.permissionDecision, "deny");
        assert.match(result.permissionDecisionReason, new RegExp(field));
        assert.equal(result.permissionDecisionReason.split("\n").length, 1);
      }
      assert.equal(read({ limit: 20, runLimit: 3 }), null);
      const excessiveRunLimit = read({ limit: 20, runLimit: 4 });
      assert.equal(excessiveRunLimit.permissionDecision, "deny");
      assert.match(excessiveRunLimit.permissionDecisionReason, /runLimit.*3/);
      const excessiveLimit = read({ limit: 21 });
      assert.equal(excessiveLimit.permissionDecision, "deny");
      assert.match(excessiveLimit.permissionDecisionReason, /limit.*20/);
    }
  });

  test("thread observation overrides lower caps and malformed data cannot raise them", () => {
    const configured = JSON.parse(fs.readFileSync(workers, "utf8"));
    configured.base.policy.thread_limits = { list_limit: 8, read_limit: 10, run_limit: 2 };
    configured.profiles.codex.policy.thread_limits = { list_limit: 8, read_limit: 10, run_limit: 2 };
    fs.writeFileSync(workers, JSON.stringify(configured));
    const call = (tool_name, tool_input) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "thread-limit-override", tool_name, tool_input,
    }));
    const list = call("mcp__t3_code__t3_thread_list", { limit: 9, settled: false });
    assert.equal(list.permissionDecision, "deny");
    assert.match(list.permissionDecisionReason, /at most 8/);
    const read = call("mcp__t3_code__t3_thread_read", { limit: 10, runLimit: 3 });
    assert.equal(read.permissionDecision, "deny");
    assert.match(read.permissionDecisionReason, /at most 2/);
  });

  test("Codex Worker events run the shared thread observation gate", () => {
    const result = run(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "codex-thread-worker", agent_type: "worker",
      tool_name: "mcp__t3_code__t3_thread_list", tool_input: { limit: 26, settled: false } }),
    { args: ["--host", "codex", "--workers", workers] });
    const decision = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /at most 25/);
  });

  test("Manager cleanup and browser list calls stay available after the five counted calls", () => {
    const session = "manager-cleanup";
    browserPrompt(session, "Inspect the browser and clean up.");
    for (let index = 0; index < 5; index++) assert.equal(browserCall(session, "Read"), null);
    for (const name of ["CronDelete", "mcp__t3-code__t3_preview_list", "mcp__t3_code_direct__t3_preview_close"]) {
      assert.equal(browserCall(session, name), null, name);
    }
    for (const name of ["snapshot", "open", "navigate", "act", "evaluate"]) {
      const result = preview(session, name);
      assert.equal(result.permissionDecision, "deny", name);
      assert.match(result.permissionDecisionReason, /sixth counted work call.*Batch small reads.*L1\/L2 Worker/);
    }
  });

  test("installed skill startup reads do not use the Manager work allowance", () => {
    const home = path.join(directory, "isolated-home");
    const claude = path.join(home, ".claude");
    const codex = path.join(home, ".codex");
    const agentsSkills = path.join(home, ".agents/skills");
    const repo = path.join(directory, "repo");
    fs.mkdirSync(path.join(agentsSkills, "orchestrate-harnesses"), { recursive: true });
    fs.mkdirSync(path.join(claude, "skills"), { recursive: true });
    fs.mkdirSync(path.join(codex, "skills", "policy"), { recursive: true });
    fs.mkdirSync(path.join(repo, "skills/orchestrate-harnesses"), { recursive: true });
    fs.writeFileSync(path.join(agentsSkills, "orchestrate-harnesses/SKILL.md"), "skill");
    fs.writeFileSync(path.join(codex, "skills/policy/manager.md"), "policy");
    fs.writeFileSync(path.join(repo, "skills/orchestrate-harnesses/SKILL.md"), "workspace");
    fs.writeFileSync(path.join(home, ".agents/secret.txt"), "secret");
    const linkType = windows ? "junction" : "dir";
    const privateDir = path.join(home, ".agents/private");
    fs.mkdirSync(privateDir);
    fs.writeFileSync(path.join(privateDir, "secret.txt"), "secret");
    fs.symlinkSync(path.join(agentsSkills, "orchestrate-harnesses"), path.join(claude, "skills/orchestrate-harnesses"), linkType);
    fs.symlinkSync(privateDir, path.join(agentsSkills, "escape"), linkType);
    const stateHome = path.join(directory, "startup-state");
    const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, AGENT_WORKBENCH_STATE_HOME: stateHome };
    const prompt = (session_id) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id, prompt: "Continue.",
    }), env);
    const call = (session_id, tool_name, tool_input = {}, cwd = repo) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input, cwd,
    }), env);

    prompt("startup-exempt");
    for (let index = 0; index < 7; index++) assert.equal(call("startup-exempt", "Skill", { skill: "orchestrate-harnesses" }), null);
    for (const file_path of [
      "~/.agents/skills/orchestrate-harnesses/SKILL.md",
      ...(windows ? ["~\\.agents\\skills\\orchestrate-harnesses\\SKILL.md"] : []),
      "~/.claude/skills/orchestrate-harnesses/SKILL.md",
      path.join(codex, "skills/policy/manager.md"),
    ]) assert.equal(call("startup-exempt", "Read", { file_path }), null, file_path);
    for (let index = 0; index < 5; index++) assert.equal(call("startup-exempt", "Read"), null);
    assert.equal(call("startup-exempt", "Read").permissionDecision, "deny");
    assert.equal(denialEntries(stateHome).at(-1).rule, "manager-work-limit");

    for (const [session_id, file_path] of [
      ["workspace-read", path.join(repo, "skills/orchestrate-harnesses/SKILL.md")],
      ["traversal-read", "~/.agents/skills/../secret.txt"],
      ["escape-read", "~/.agents/skills/escape/secret.txt"],
    ]) {
      prompt(session_id);
      for (let index = 0; index < 5; index++) assert.equal(call(session_id, "Read", { file_path }), null);
      const sixth = call(session_id, "Read", { file_path });
      assert.equal(sixth.permissionDecision, "deny", session_id);
      assert.equal(denialEntries(stateHome).at(-1).rule, "manager-work-limit");
    }

    const assertCounted = (session_id, file_path, extraEnv = {}, extras = {}) => {
      prompt(session_id);
      const read = () => invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id, tool_name: "Read",
        tool_input: { file_path, ...extras }, cwd: repo }), { ...env, ...extraEnv });
      for (let index = 0; index < 5; index++) assert.equal(read(), null);
      const sixth = read();
      assert.equal(sixth.permissionDecision, "deny", session_id);
      assert.equal(denialEntries(stateHome).at(-1).rule, "manager-work-limit");
    };
    assertCounted("root-directory-read", agentsSkills);
    for (const [label, file_path] of [["nul-path", `${agentsSkills}/x\0y`], ["non-string-path", 42], ["whitespace-path", "   "]]) {
      assertCounted(label, file_path);
    }
    for (const [label, value, file_path] of [
      ["relative-dot", ".", path.join(home, "skills/policy.md")],
      ["relative-parent", "..", path.join(path.dirname(home), "skills/policy.md")],
      ["blank", "   ", path.join(home, "   ", "skills/policy.md")],
    ]) {
      assertCounted(`bad-claude-config-${label}`, file_path, { ...env, CLAUDE_CONFIG_DIR: value });
      assertCounted(`bad-codex-home-${label}`, file_path, { ...env, CODEX_HOME: value });
    }
    for (const [label, value] of [
      ["dollar", "$HOME/.agents/skills/orchestrate-harnesses/SKILL.md"],
      ["braced", "${HOME}/.agents/skills/orchestrate-harnesses/SKILL.md"],
    ]) assertCounted(`literal-home-${label}`, value);

    for (const [label, value] of [["relative-dot", "."], ["relative-parent", ".."], ["blank", "   "]]) {
      const claudeSession = `fallback-claude-${label}`;
      prompt(claudeSession);
      for (let index = 0; index < 7; index++) assert.equal(invoke(JSON.stringify({
        hook_event_name: "PreToolUse", session_id: claudeSession, tool_name: "Read",
        tool_input: { file_path: "~/.claude/skills/orchestrate-harnesses/SKILL.md" }, cwd: repo,
      }), { ...env, CLAUDE_CONFIG_DIR: value }), null);

      const codexSession = `fallback-codex-${label}`;
      prompt(codexSession);
      for (let index = 0; index < 7; index++) assert.equal(invoke(JSON.stringify({
        hook_event_name: "PreToolUse", session_id: codexSession, tool_name: "Read",
        tool_input: { file_path: "~/.codex/skills/policy/manager.md" }, cwd: repo,
      }), { ...env, CODEX_HOME: value }), null);
    }
    assertCounted("spoofed-read-cwd", "orchestrate-harnesses/SKILL.md", env, {
      workdir: agentsSkills, Cwd: agentsSkills,
    });

    prompt("loop-skill");
    for (let index = 0; index < 7; index++) assert.equal(call("loop-skill", "Skill", { skill: "loop" }), null);
    invoke(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "worker-loop-skill",
      prompt: "Manager work approval: https://example.test/approval\nRole: Worker\nCheck status." }), env);
    const workerLoop = invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "worker-loop-skill",
      tool_name: "Skill", tool_input: { skill: "loop" } }), env);
    assert.equal(workerLoop.permissionDecision, "deny");
    assert.equal(denialEntries(stateHome).at(-1).rule, "worker-automation");
    prompt("ssh-write-check");
    const ssh = call("ssh-write-check", "Bash", { command: 'ssh host "grep foo bar"' });
    assert.equal(ssh.permissionDecision, "deny");
    assert.equal(denialEntries(stateHome).at(-1).rule, "manager-shell-write");
  });

  test("Manager Bash denials keep the full gate reason", () => {
    const session_id = "manager-bash";
    const statePath = path.join(directory, "state", "agent-workbench", "manager-turns", `${session_id}.json`);
    const call = (tool_name, tool_input = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input,
    }));
    const guidance = "Send this step to an L1/L2 Worker (luna first, then sol). " +
      "A turn whose first message has `Manager work approval: <link to a Chief PM or owner message>` " +
      `passes the gate. State file: ${statePath}.`;

    for (const command of ["touch file", "gh run view 123 --log-failed > failed.log"]) {
      const blocked = call("Bash", { command });
      assert.equal(blocked.permissionDecision, "deny", command);
      assert.equal(blocked.permissionDecisionReason, `A Bash command that changes files or state is blocked. ${guidance}`);
    }
    for (let i = 0; i < 3; i++) assert.equal(call("Read"), null);
    const sixth = call("Bash", { command: "git status" });
    assert.equal(sixth.permissionDecision, "deny");
    assert.equal(sixth.permissionDecisionReason,
      `The sixth counted work call (Bash) is blocked. Batch small reads before reaching the limit. ${guidance}`);
  });

  test("Claude Managers can request secrets and Claude subagents cannot", () => {
    const tool = "mcp__t3-code__request_secret";
    assert.equal(browserCall("manager-secret", tool), null);
    const worker = browserCall("manager-secret", tool, {}, { agent_id: "worker" });
    assert.equal(worker.permissionDecision, "deny");
    assert.match(worker.permissionDecisionReason, /Report which secret is needed to your Manager/);
    assert.equal(denialEntries().at(-1).rule, "worker-secret");
  });

  test("Claude Workers can list environments, and only Managers can link or unlink them", () => {
    const manager = "manager-environment";
    const worker = "brief-environment";
    browserPrompt(worker, "Role: Worker\nRun the assigned task.");
    const workerCalls = [
      (name) => browserCall(manager, name, {}, { agent_id: "child" }),
      (name) => browserCall(worker, name),
    ];
    for (const prefix of ["", "mcp__t3-code__", "mcp__t3_code__"]) {
      browserPrompt(manager, "Manage environments.");
      for (const operation of ["link", "unlink"]) {
        const name = `${prefix}t3_environment_${operation}`;
        assert.equal(browserCall(manager, name), null, name);
        for (const call of workerCalls) {
          const result = call(name);
          assert.equal(result?.permissionDecision, "deny", name);
          assert.match(result.permissionDecisionReason, /Report the needed machine to your Manager/);
          assert.equal(denialEntries().at(-1).rule, "worker-environment-link");
        }
      }
      for (const call of workerCalls) assert.equal(call(`${prefix}t3_environment_links`), null);
    }
  });

  test("Worker sessions and subagents bypass the Manager gate; corrupt state is fresh", () => {
    const stateHome = path.join(directory, "state");
    const env = { AGENT_WORKBENCH_STATE_HOME: stateHome };
    const event = (session_id, tool_name, extras = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name,
      tool_input: { file_path: "/tmp/file", command: "rm file" }, ...extras,
    }), env);
    const submit = (session_id, prompt) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id, prompt,
    }), env);
    submit("worker-session", "Role: Worker\nDo the task.");
    assert.equal(event("worker-session", "Edit"), null);
    assert.equal(event("worker-session", "Bash"), null);
    assert.equal(event("subagent-session", "Edit", { agent_id: "agent-1" }), null);
    const corrupt = path.join(stateHome, "agent-workbench", "manager-turns", "corrupt-session.json");
    fs.mkdirSync(path.dirname(corrupt), { recursive: true });
    fs.writeFileSync(corrupt, "not json");
    const result = event("corrupt-session", "Edit");
    assert.equal(result.permissionDecision, "deny");
    assert.doesNotMatch(result.permissionDecisionReason, /approved/i);
    const invalid = event("../invalid", "Edit");
    assert.equal(invalid.permissionDecision, "deny");
    assert.match(invalid.permissionDecisionReason, /invalid session_id/);
  });

  test("Manager file restrictions apply without a session ID", () => {
    for (const [tool_name, tool_input] of [
      ["Edit", { file_path: "/tmp/file" }],
      ["Bash", { command: "touch file" }],
    ]) {
      const { stdout } = run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input }));
      assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, "deny", tool_name);
    }
  });

  test("T3 task creation is gated before exemptions and approval", () => {
    let session = "thread-policy";
    const env = { AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state") };
    const prompt = (text) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id: session, prompt: text,
    }), env);
    const call = (tool_name, tool_input, extras = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: session, tool_name, tool_input, ...extras,
    }), env);
    const workerLaunch = {
      environmentId: "env", projectId: "project", modelSelection: { model: "gpt-6-luna" },
    };

    prompt("Manager work approval: https://example.test/approval\nRole: Worker\nDo the task.");
    for (const name of ["mcp__t3-code__schedule_task", "mcp__t3_code__schedule_task"]) {
      assert.equal(call(name, { environmentId: "env", projectId: "project", bindToCurrentThread: true }).permissionDecision, "deny");
      assert.equal(call(name, { scheduledTaskId: "existing", enabled: false }), null);
      assert.equal(call(name, { scheduledTaskId: "existing", enabled: false, prompt: "replace task" }).permissionDecision, "deny");
    }
    assert.equal(call("mcp__t3_code__list_scheduled_tasks"), null);
    assert.equal(call("mcp__t3_code__delete_scheduled_task", { scheduledTaskId: "existing" }), null);
    for (const name of ["mcp__t3-code__t3_thread_launch", "mcp__t3_code__t3_thread_launch"]) {
      assert.equal(call(name, workerLaunch).permissionDecision, "deny");
    }
    assert.equal(call("mcp__t3_code__create_threads", { threads: [{
      target: { environmentId: "env", projectId: "project", model: "gpt-6-luna" },
    }] }).permissionDecision, "deny");
    assert.equal(call("mcp__t3_code__t3_thread_launch", workerLaunch, { agent_id: "subagent-1" }).permissionDecision, "deny");

    session = "thread-policy-manager";
    prompt("Decide next step.");
    const launch = (tool_input) => call("mcp__t3_code__t3_thread_launch", tool_input);
    assert.equal(launch(workerLaunch), null);
    assert.equal(call("mcp__t3_code__create_threads", { threads: [{
      target: { environmentId: "env", projectId: "project", model: "gpt-6-luna" },
    }] }), null);
    assert.equal(call("mcp__t3_code__create_threads", { threads: [{
      target: { environmentId: "env", projectId: "project", model: "claude-opus-5-5" },
    }] }).permissionDecision, "deny");
    for (const invalid of [
      { projectId: "project", modelSelection: { model: "gpt-6-luna" } },
      { environmentId: "env", projectId: " ", modelSelection: { model: "gpt-6-luna" } },
      { environmentId: "env", projectId: "project", modelSelection: {} },
      { environmentId: "env", projectId: "project", modelSelection: { model: "prefix-gpt-6-luna" } },
      { environmentId: "env", projectId: "project", modelSelection: { model: "gpt-6-luna-extra" } },
      { environmentId: "env", projectId: "project", modelSelection: { model: "claude-opus-5-5" } },
      { environmentId: "env", projectId: "project", model: "gpt-6-luna" },
    ]) assert.equal(launch(invalid).permissionDecision, "deny");
    session = "thread-policy-approved";
    prompt("Manager work approval: https://example.test/approval");
    assert.equal(call("mcp__t3_code__schedule_task", {
      environmentId: "env", projectId: "project", bindToCurrentThread: true, model: "gpt-6-luna",
    }).permissionDecision, "deny");
  });

  test("T3 schedule creation and re-enabling require a registered schedule in the Claude Manager main loop", () => {
    const thread = "registered-thread";
    const title = "Hourly health check";
    const interval = { type: "interval", everyMs: 3600000 };
    const fixed = { type: "fixed_time", timeOfDay: "09:15", weekdays: [1, 3] };
    const once = { type: "once", runAt: "2027-01-15T09:00:00Z" };
    const input = { title, prompt: "Check service health.", bindToCurrentThread: true, schedule: interval };
    const onceInput = { ...input, title: "One-time health check", schedule: once };
    const reenable = { scheduledTaskId: "task-1", enabled: true, freshSession: true };
    const promptUpdate = { scheduledTaskId: "task-1", prompt: "Review the current health report." };
    const scheduleUpdate = { scheduledTaskId: "task-4", schedule: { type: "interval", everyMs: 7200000 } };
    const env = t3Env(thread);
    const tool_name = "mcp__t3-code__schedule_task";
    const direct = { tool_name: "mcp__t3_code_direct__schedule_task" };
    const call = (session_id, tool_input, extras = {}, hookEnv = env) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input, ...extras,
    }), hookEnv);
    const prompt = (session_id, text = "Create the registered schedule.") => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id, prompt: text,
    }), env);
    const deny = (decision, label) => {
      assert.equal(decision?.permissionDecision, "deny", label);
      assert.match(decision.permissionDecisionReason, /policy\.schedules/);
    };

    prompt("schedule-unconfigured");
    deny(call("schedule-unconfigured", input), "no schedule config");
    deny(call("schedule-unconfigured", onceInput), "no one-shot schedule config");
    deny(call("schedule-unconfigured", promptUpdate), "no interval task registered");
    prompt("schedule-direct-worker", "Role: Worker\nDo the assigned work.");
    deny(call("schedule-direct-worker", input, direct), "unregistered direct Worker call");
    prompt("schedule-direct-pause");
    assert.equal(call("schedule-direct-pause", { scheduledTaskId: "existing", enabled: false }, direct), null);
    const managerTurns = path.join(directory, "state/agent-workbench/manager-turns");
    assert.equal(JSON.parse(fs.readFileSync(path.join(managerTurns, "schedule-direct-pause.json"), "utf8")).count, 0);

    const overlay = path.join(directory, "schedule-workers.yml");
    fs.writeFileSync(overlay, JSON.stringify({ policy: { schedules: [
      { name: title, thread, schedule: interval, task_id: reenable.scheduledTaskId, fresh_session: true },
      { name: title, thread, schedule: scheduleUpdate.schedule, task_id: scheduleUpdate.scheduledTaskId },
      { name: "Scheduled review", thread, schedule: fixed, task_id: "task-2" },
      { name: onceInput.title, thread, schedule: once },
    ] } }));
    fs.writeFileSync(workers, JSON.stringify(workerBundle(WORKERS, [overlay])));

    prompt("schedule-interval");
    assert.equal(call("schedule-interval", input), null);
    assert.equal(call("schedule-interval", { ...input, freshSession: true }), null);
    assert.equal(call("schedule-interval", promptUpdate), null);
    assert.equal(call("schedule-interval", scheduleUpdate), null);
    assert.equal(JSON.parse(fs.readFileSync(path.join(managerTurns, "schedule-interval.json"), "utf8")).count, 0);

    prompt("schedule-no-environment-id");
    assert.equal(call("schedule-no-environment-id", input, direct, {
      ...env, T3CODE_HOME: path.join(directory, "t3-without-environment-id"), T3CODE_THREAD_ID: ` ${thread} `,
    }), null);

    prompt("schedule-fixed");
    const fixedInput = { ...input, title: "Scheduled review", enabled: true, clientRequestId: "request-1",
      schedule: { weekdays: [1, 3], timeOfDay: "09:15", type: "fixed_time" } };
    assert.equal(call("schedule-fixed", fixedInput), null);
    assert.equal(call("schedule-fixed", { ...fixedInput, freshSession: false }), null);

    prompt("schedule-once");
    assert.equal(call("schedule-once", onceInput), null);

    prompt("schedule-reenable");
    assert.equal(call("schedule-reenable", reenable), null);
    assert.equal(call("schedule-reenable", { scheduledTaskId: reenable.scheduledTaskId, enabled: true }), null);
    const reenableWithEnv = { ...reenable, scheduledTaskId: "task-2", freshSession: false, environmentId: "env-1" };
    assert.equal(call("schedule-reenable", reenableWithEnv, direct), null);

    for (const [label, payload, event, hookEnv] of [
      ["wrong-thread", input, {}, t3Env("wrong-thread")],
      ["wrong-title", { ...input, title: "Other check" }],
      ["different-interval", { ...input, schedule: { ...interval, everyMs: 60000 } }],
      ["different-weekdays", { ...fixedInput, schedule: { ...fixed, weekdays: [3, 1] } }],
      ["webhook", { ...input, schedule: { type: "webhook" } }],
      ["once-unregistered", { ...onceInput, title: "Another one-time check" }],
      ["once-wrong-run-at", { ...onceInput, schedule: { ...once, runAt: "2027-01-15T09:01:00Z" } }],
      ["once-wrong-thread", onceInput, {}, t3Env("wrong-thread")],
      ["missing-bind", { ...input, bindToCurrentThread: undefined }],
      ["extra-key", { ...input, environmentId: "env-1" }],
      ["update", { ...input, scheduledTaskId: "existing" }],
      ["disabled", { ...input, enabled: false }],
      ["blank-prompt", { ...input, prompt: " " }],
      ["child", input, { agent_id: "worker-1" }],
      ["create-fresh-session-mismatch", { ...input, freshSession: false }],
      ["create-fresh-session-default-mismatch", { ...fixedInput, freshSession: true }],
      ["reenable-wrong-thread", reenable, {}, t3Env("wrong-thread")],
      ["reenable-unknown-task", { ...reenable, scheduledTaskId: "unknown-task" }],
      ["reenable-fresh-session-mismatch", { ...reenable, freshSession: false }],
      ["reenable-fresh-session-type", { ...reenable, freshSession: "true" }],
      ["reenable-extra-key", { ...reenable, prompt: "Replace task." }],
      ["reenable-no-enable", { ...reenable, enabled: undefined }],
      ["reenable-invalid-environment", { ...reenable, environmentId: " " }],
      ["reenable-child", reenable, { agent_id: "worker-1" }],
      ["prompt-update-wrong-thread", promptUpdate, {}, t3Env("wrong-thread")],
      ["prompt-update-child", promptUpdate, { agent_id: "worker-1" }],
      ["prompt-update-fixed-time", { ...promptUpdate, scheduledTaskId: "task-2" }],
      ["prompt-update-unknown-task", { ...promptUpdate, scheduledTaskId: "other" }],
      ["prompt-update-blank", { ...promptUpdate, prompt: " \n" }],
      ["prompt-update-schedule", { ...promptUpdate, schedule: interval }],
      ["prompt-update-fresh-session", { ...promptUpdate, freshSession: true }],
      ["prompt-update-enable", { ...promptUpdate, enabled: true }],
      ["prompt-update-pause", { ...promptUpdate, enabled: false }],
      ["prompt-update-remote", { ...promptUpdate, environmentId: "env-1" }],
      ["schedule-update-wrong-schedule", { ...scheduleUpdate, schedule: { type: "interval", everyMs: 3600000 } }],
      ["schedule-update-extra-schedule-field", { ...scheduleUpdate, schedule: { ...scheduleUpdate.schedule, extra: true } }],
      ["schedule-update-wrong-task", { ...scheduleUpdate, scheduledTaskId: "other" }],
      ["schedule-update-fresh-session", { ...scheduleUpdate, freshSession: true }],
      ["schedule-update-title", { ...scheduleUpdate, title: "other" }],
      ["schedule-update-pause", { ...scheduleUpdate, enabled: false }],
      ["schedule-update-blank-id", { ...scheduleUpdate, scheduledTaskId: " " }],
      ["schedule-update-wrong-thread", scheduleUpdate, {}, t3Env("wrong-thread")],
      ["schedule-update-prompt-key", { ...scheduleUpdate, prompt: "Replace." }],
      ["schedule-update-enabled-key", { ...scheduleUpdate, enabled: true }],
      ["schedule-update-environment-key", { ...scheduleUpdate, environmentId: "env-1" }],
      ["schedule-update-null", { ...scheduleUpdate, schedule: null }],
      ["schedule-update-non-object", { ...scheduleUpdate, schedule: "interval" }],
      ["schedule-update-unsupported-type", { ...scheduleUpdate, schedule: { type: "webhook" } }],
    ]) {
      const session = `schedule-${label}`;
      prompt(session);
      deny(call(session, payload, event, hookEnv), label);
    }
    prompt("schedule-worker", "Role: Worker\nDo the assigned work.");
    deny(call("schedule-worker", input), "Worker main loop");
    deny(call("schedule-worker", onceInput), "Worker main loop cannot create a one-shot schedule");
    deny(call("schedule-worker", reenable), "re-enable from Worker main loop");
    deny(call("schedule-worker", promptUpdate), "prompt update from Worker main loop");
    deny(call("schedule-worker", scheduleUpdate, { agent_id: "worker-1" }), "schedule update from subagent");
    deny(call("schedule-worker", scheduleUpdate), "schedule update from Worker main loop");
    deny(call("schedule-no-state", input), "missing state");
    deny(call("schedule-no-state", reenable), "re-enable with missing state");
    deny(call("schedule-no-state", scheduleUpdate), "schedule update with missing state");
    fs.writeFileSync(path.join(managerTurns, "schedule-invalid-state.json"), "not JSON");
    deny(call("schedule-invalid-state", input), "invalid state");
    deny(call("schedule-invalid-state", reenable), "re-enable with invalid state");
    deny(call("schedule-invalid-state", scheduleUpdate), "schedule update with invalid state");

    assert.equal(call("schedule-pause", { scheduledTaskId: "existing", enabled: false }), null);
    deny(call("schedule-pause", { ...reenable, enabled: false }), "pause with freshSession");
  });

  test("Claude Managers can quote approval to launch configured Manager models", () => {
    const primary = "example/manager-model";
    const alias = "example/manager-alias";
    const alternate = "example/alternate-manager";
    const manager_models = [primary, alias, alternate];
    const manager_threads = ["configured-target"];
    const overlay = path.join(directory, "manager-models.yml");
    fs.writeFileSync(overlay, JSON.stringify({ profile: "codex", policy: { manager_models, manager_threads } }));
    fs.writeFileSync(workers, JSON.stringify(workerBundle(WORKERS, [overlay])));
    const env = { AGENT_WORKBENCH_STATE_HOME: path.join(directory, "launch-approval-state") };
    const ids = { environmentId: "env", projectId: "project" };
    const approval = "Run the task.\nL3 approval: https://example.test/approval";
    const call = (tool_name, tool_input, session_id = "approved-launch", extras = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input, ...extras,
    }), env);
    const launch = (model, message, extras = {}) => ({ ...ids, modelSelection: { model }, message, ...extras });
    const launchTool = "mcp__t3-code__t3_thread_launch";
    for (const [index, model] of ["gpt-6-luna", "codex/gpt-6-luna", "gpt-6.2-sol", "codex/gpt-6.2-sol"].entries()) {
      assert.equal(call(launchTool, launch(model, "Run the task."), `eligible-launch-${index}`), null);
    }
    assert.equal(call(launchTool, launch("codex/gpt-6.1-terra", "Run the task."), "terra-launch").permissionDecision, "deny");
    for (const [index, model] of ["prefix-codex/gpt-6-luna", "codex/gpt-6-luna-extra", "other/codex/gpt-6-luna", "codex/codex/gpt-6-luna"].entries()) {
      assert.equal(call(launchTool, launch(model, approval), `lookalike-launch-${index}`).permissionDecision, "deny");
    }
    for (const [index, model] of manager_models.entries()) {
      const session = `approved-model-${index}`;
      const denied = call(launchTool, launch(model, "Run the task."), session);
      assert.equal(denied.permissionDecision, "deny");
      assert.match(denied.permissionDecisionReason, /L3 approval:/);
      assert.equal(call(launchTool, launch(model, approval), session), null);
    }
    assert.equal(call(launchTool, launch(alternate, "Run the task. L3 approval: https://example.test/approval")).permissionDecision, "deny");
    assert.equal(call(launchTool, launch("manager-model", approval)).permissionDecision, "deny");
    assert.equal(call(launchTool, launch("claude-opus-5-5", approval)).permissionDecision, "deny");
    assert.equal(call(launchTool, launch(primary, approval, { projectId: " " })).permissionDecision, "deny");
    assert.equal(call(launchTool, launch(primary, approval), "approved-launch", { agent_id: "subagent-1" }).permissionDecision, "deny");

    const create = (...threads) => call("mcp__t3-code__create_threads", { threads });
    const thread = (model, prompt) => ({ target: { ...ids, model }, prompt });
    assert.equal(create(thread(primary, approval), thread(alternate)).permissionDecision, "deny");
    assert.equal(create(thread(primary, approval), thread(alternate, approval), thread("gpt-6-luna")), null);

    assert.equal(call("mcp__t3-code__t3_thread_configure", {
      threadId: "thread-1", modelSelection: { model: alternate },
    }).permissionDecision, "deny");
    assert.equal(call("mcp__t3-code__t3_thread_configure", {
      threadId: manager_threads[0], modelSelection: { model: alternate },
    }), null);
  });

  test("an empty Manager model list grants no T3 thread creation exception", () => {
    assert.deepEqual(bundle.base.policy.manager_models, []);
    assert.deepEqual(bundle.profiles.codex.policy.manager_models, []);
    const session_id = "empty-manager-models";
    const ids = { environmentId: "env", projectId: "project" };
    const model = "example/manager-model";
    const approval = "L3 approval: https://example.test/approval";
    const call = (tool_name, tool_input) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input,
    }));
    assert.equal(call("mcp__t3-code__t3_thread_launch", {
      ...ids, modelSelection: { model }, message: approval,
    }).permissionDecision, "deny");
    assert.equal(call("mcp__t3-code__create_threads", {
      threads: [{ target: { ...ids, model }, prompt: approval }],
    }).permissionDecision, "deny");
    assert.equal(call("mcp__t3-code__t3_thread_launch", {
      ...ids, modelSelection: { model: "gpt-6-luna" },
    }), null);
  });

  test("thread configure model changes reuse launch eligibility while reads stay exempt", () => {
    const env = { AGENT_WORKBENCH_STATE_HOME: path.join(directory, "configure-state") };
    const prompt = (session_id, text) => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id, prompt: text,
    }), env);
    const call = (session_id, tool_name, tool_input, host = "claude") => {
      const result = run(JSON.stringify({ hook_event_name: "PreToolUse", session_id, tool_name, tool_input }), {
        env, args: ["--workers", workers, "--host", host],
      });
      return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
    };

    prompt("configure-manager", "Continue.");
    for (let index = 0; index < 5; index++) assert.equal(call("configure-manager", "Read"), null);
    for (const name of ["mcp__t3-code__t3_thread_configure", "mcp__t3_code__t3_thread_configure"]) {
      assert.equal(call("configure-manager", name, { threadId: "thread-1" }), null);
      assert.equal(call("configure-manager", name, {
        threadId: "thread-1", modelSelection: { model: "gpt-6-luna" },
      }), null);
      for (const modelSelection of [null, {}, { model: " " }, { provider: "openai" }, { model: "claude-opus-5-5" }]) {
        assert.equal(call("configure-manager", name, { threadId: "thread-1", modelSelection }).permissionDecision, "deny");
      }
    }
    assert.equal(call("configure-manager", "Read").permissionDecision, "deny");

    prompt("configure-approved", "Manager work approval: https://example.test/approval");
    assert.equal(call("configure-approved", "mcp__t3_code__t3_thread_configure", {
      threadId: "thread-1", modelSelection: { model: "claude-opus-5-5" },
    }).permissionDecision, "deny");

    prompt("configure-worker", "Role: Worker\nConfigure the thread.");
    assert.equal(call("configure-worker", "mcp__t3_code__t3_thread_configure", {
      threadId: "thread-1", modelSelection: { model: "gpt-6-luna" },
    }).permissionDecision, "deny");

    assert.equal(call("configure-codex", "mcp__t3_code__t3_thread_configure", { threadId: "thread-1" }, "codex"), null);
    assert.equal(call("configure-codex", "mcp__t3_code__t3_thread_configure", {
      threadId: "thread-1", modelSelection: { model: "gpt-6-luna" },
    }, "codex").permissionDecision, "deny");
  });

  test("Managers can use current-thread wakeups and existing watches; Workers cannot create them", () => {
    const env = { ...process.env, T3CODE_HOME: directory, T3CODE_THREAD_ID: "" };
    const call = (session_id, tool_name, tool_input = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input,
    }), env);
    invoke(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "local-manager", prompt: "Continue." }));
    assert.equal(call("local-manager", "CronCreate", { cron: "7 * * * *", prompt: "Check status." }), null);
    assert.equal(call("local-manager", "Skill", { skill: "loop", args: "Check status." }), null);
    assert.equal(call("local-manager", "Bash", { command: "systemd-run --unit=job true" }), null);
    assert.equal(call("local-manager", "watch_pull_request").permissionDecision, "deny");
    const target = { repository: "org/project", number: 1, host: "cafe" };
    assert.equal(call("local-manager", "watch_pull_request", target), null);
    assert.equal(call("local-manager", "mcp__t3-code__watch_pull_request", target), null);

    invoke(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "local-worker",
      prompt: "Manager work approval: https://example.test/approval\nRole: Worker\nCheck status." }));
    assert.equal(call("local-worker", "CronCreate", { cron: "7 * * * *", prompt: "Check status." }).permissionDecision, "deny");
    assert.equal(call("local-worker", "Skill", { skill: "loop", args: "Check status." }).permissionDecision, "deny");
    assert.equal(call("local-worker", "Bash", { command: "crontab -e" }).permissionDecision, "deny");
    assert.equal(call("local-worker", "mcp__t3_code__watch_pull_request", { repository: "org/project", number: 1 }).permissionDecision, "deny");

    invoke(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "wake-cap", prompt: "Continue." }));
    for (let index = 0; index < 5; index++) assert.equal(call("wake-cap", "Read"), null);
    assert.equal(call("wake-cap", "CronCreate", { cron: "7 * * * *", prompt: "Check status." }), null);
    assert.equal(call("wake-cap", "Skill", { skill: "loop", args: "Check status." }), null);
    assert.equal(call("wake-cap", "Read").permissionDecision, "deny");
  });

  test("Claude checks GitHub PR state only for supported watches and fails open on unavailable status", { skip: windows }, () => {
    const gh = mockPrStatus();
    const open = { state: "OPEN", isDraft: false, mergeable: "MERGEABLE" };
    const target = { url: "https://github.com/org/project/pull/27" };
    const call = (status, tool_input = target, tool_name = "mcp__t3-code__watch_pull_request") => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "watch-manager", tool_name, tool_input,
    }), { ...process.env, ...gh.env(status), T3CODE_HOME: directory, T3CODE_THREAD_ID: "" });
    const draft = { ...open, isDraft: true };
    assert.equal(call(draft, { ...target, until: "merged" })?.permissionDecisionReason, PR_WATCH_DENIAL);
    assert.equal(call(draft, { ...target, until: "checks" }), null);
    assert.equal(call(draft), null);
    for (const status of [{ ...open, mergeable: "CONFLICTING" }, { ...open, state: "CLOSED", mergeable: "UNKNOWN" }]) {
      for (const until of ["checks", "merged"]) {
        assert.equal(call(status, { ...target, until })?.permissionDecisionReason, PR_WATCH_DENIAL);
      }
    }
    for (const status of [open, { ...open, mergeable: "UNKNOWN" }, { ...open, state: "MERGED" },
      { state: "CLOSED" }, "not JSON", "outage"]) {
      assert.equal(call(status), null);
    }
    for (const input of [{ ...target, environmentId: "linked" }, { threadId: "thread-only" },
      { url: "https://elsewhere.example/org/project/pull/27" },
      { ...target, repository: "org/../../other" }, { ...target, repository: 27 },
      { ...target, number: "27" }, { ...target, number: 0 },
      { repository: "org/../../other", number: 27, host: "github.com" }]) {
      assert.equal(call({ ...open, state: "CLOSED" }, input), null);
    }
    assert.equal(call({ ...open, state: "CLOSED" }, target, "mcp__t3-code__unwatch_pull_request"), null);
    assert.deepEqual(gh.calls(), Array.from({ length: 13 }, () =>
      ["pr", "view", "27", "--repo", "github.com/org/project", "--json", "state,isDraft,mergeable"]));
  });

  test("delegate_task stamps Worker role after its existing checks pass", () => {
    for (const tool_name of ["mcp__t3-code__delegate_task", "mcp__t3_code__delegate_task"]) {
      const result = invoke(JSON.stringify({ tool_name, session_id: "stamp-session", tool_input: {
        task: "Fix this issue.", target: { model: "gpt-6-luna" },
      } }));
      assert.equal(result.updatedInput.task, "Role: Worker\nFix this issue.");
      const already = invoke(JSON.stringify({ tool_name, session_id: "stamp-session", tool_input: {
        task: "Role: Worker\nFix this issue.", target: { model: "gpt-6-luna" },
      } }));
      assert.equal(already, null);
      const denied = invoke(JSON.stringify({ tool_name, session_id: "stamp-session", tool_input: { task: "x", target: {} } }));
      assert.equal(denied.permissionDecision, "deny");
      assert.equal(denied.updatedInput, undefined);
    }
  });

  test("worker.dispatch observes repository would-deny without changing enforcement in the installed layout", () => {
    const repository = path.join(directory, "repository");
    fs.mkdirSync(repository);
    execFileSync("git", ["-C", repository, "init", "--quiet"]);
    const modern = path.join(repository, ".awb", "config.yml");
    const legacy = path.join(repository, ".awb.yml");
    fs.mkdirSync(path.dirname(modern));
    fs.writeFileSync(modern, "version: 3\npolicy:\n  rules: [{id: demo-worker-dispatch, decide: deny}]\n");
    const subdirectory = path.join(repository, "src");
    fs.mkdirSync(subdirectory);
    const installed = path.join(directory, "home", ".agents", "skills");
    fs.mkdirSync(installed, { recursive: true });
    for (const skill of ["workbench-setup", "orchestrate-harnesses"]) {
      fs.cpSync(path.join(ROOT, "skills", skill), path.join(installed, skill), { recursive: true });
    }
    const stateHome = path.join(directory, "state");
    const tool = "mcp__t3-code__delegate_task";
    const payload = JSON.stringify({
      hook_event_name: "PreToolUse", tool_name: tool, session_id: "observer-test",
      cwd: subdirectory,
      tool_input: { task: "Review the change.", target: { model: "gpt-6-luna" } },
    });
    const options = {
      hook: path.join(installed, "orchestrate-harnesses/scripts/policy-hook"),
      env: { HOME: path.join(directory, "home"), AGENT_WORKBENCH_STATE_HOME: stateHome },
    };
    const result = run(payload, options);
    assert.notEqual(result.stdout, "");
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(output.permissionDecision, undefined);
    assert.equal(output.updatedInput.task, "Role: Worker\nReview the change.");

    const date = new Date().toISOString().slice(0, 10);
    const audit = path.join(stateHome, "agent-workbench", "denials", `${date}.jsonl`);
    const readEntries = () => fs.readFileSync(audit, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const entries = readEntries();
    assert.deepEqual(entries, [{
      time: entries[0].time, host: "claude", rule: "demo-worker-dispatch",
      decision: "would-deny", origin: "repository", scope: "repository",
    }]);
    assert.deepEqual(Object.keys(entries[0]).sort(), ["decision", "host", "origin", "rule", "scope", "time"]);
    assert.equal(JSON.stringify(entries[0]).includes(repository), false);
    assert.equal(JSON.stringify(entries[0]).includes("Review the change"), false);

    fs.writeFileSync(legacy, "version: 1\nrules: [{id: demo-worker-dispatch, decide: deny}]\n");
    assert.equal(run(payload, options).stdout, result.stdout);
    assert.equal(readEntries()[1].warning, "equivalent");
    assert.equal(readEntries()[1].file, ".awb.yml");

    fs.unlinkSync(modern);
    assert.equal(run(payload, options).stdout, result.stdout);
    const warning = readEntries()[3];
    assert.equal(warning.decision, "repository-warning");
    assert.equal(warning.scope, "repository");
    assert.equal(warning.warning, "legacy-only");
    assert.equal(warning.file, ".awb.yml");
    assert.equal(readEntries()[4].decision, "would-deny");

    fs.writeFileSync(modern, "version: 3\npolicy:\n  rules: [{id: demo-worker-dispatch, decide: ask}]\n");
    assert.equal(run(payload, options).stdout, result.stdout);
    const allEntries = readEntries();
    assert.equal(allEntries.length, 6);
    assert.equal(allEntries[5].decision, "repository-warning");
    assert.equal(allEntries[5].warning, "conflict");
    assert.equal(allEntries[5].file, "config.yml");
    assert.equal(JSON.stringify(allEntries).includes(repository), false);

    fs.unlinkSync(legacy);
    fs.writeFileSync(modern, "version: 3\npolicy:\n  rules: [{id: demo-worker-dispatch, decide: deny}]\n");
    const unstamped = run(JSON.stringify({
      ...JSON.parse(payload), tool_name: "mcp__t3_code_direct__delegate_task",
      session_id: "observer-no-stamp", agent_id: "child-worker",
    }), options);
    assert.equal(unstamped.stdout, "");
    const last = readEntries().at(-1);
    assert.equal(last.decision, "would-deny");
    assert.equal(last.rule, "demo-worker-dispatch");
  });

  test("invalid repository observation leaves the worker dispatch decision unchanged", () => {
    const repository = path.join(directory, "repository");
    fs.mkdirSync(repository);
    execFileSync("git", ["-C", repository, "init", "--quiet"]);
    const legacy = path.join(repository, ".awb.yml");
    const modern = path.join(repository, ".awb", "config.yml");
    const stateHome = path.join(directory, "state");
    const env = { HOME: path.join(directory, "home"), AGENT_WORKBENCH_STATE_HOME: stateHome };
    const dispatch = (cwd) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", tool_name: "mcp__t3-code__delegate_task",
      session_id: "observer-error-test", cwd,
      tool_input: { task: "Review the change.", target: { model: "gpt-6-luna" } },
    }), env);
    const assertAllowed = (cwd) => {
      const output = dispatch(cwd);
      assert.equal(output.permissionDecision, undefined);
      assert.equal(output.updatedInput.task, "Role: Worker\nReview the change.");
    };
    const log = path.join(stateHome, "agent-workbench", "denials");
    assertAllowed(undefined);
    assert.equal(fs.existsSync(log), false);
    assertAllowed(directory);
    assert.equal(fs.existsSync(log), false);

    for (const source of ["version: 1\nrules: not-a-sequence\n",
      "version: 1\nrules: [{id: unknown-rule, decide: deny}]\n"]) {
      fs.writeFileSync(legacy, source);
      assertAllowed(repository);
    }
    fs.unlinkSync(legacy);
    fs.mkdirSync(path.dirname(modern));
    fs.writeFileSync(modern, " ".repeat(64 * 1024 + 1));
    assertAllowed(repository);
    const renamed = path.join(repository, "config-backup");
    fs.renameSync(path.dirname(modern), renamed);
    fs.symlinkSync(renamed, path.dirname(modern), "junction");
    assertAllowed(repository);

    const audit = fs.readdirSync(log).flatMap((name) =>
      fs.readFileSync(path.join(log, name), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
    assert.deepEqual(audit.map((entry) => [entry.decision, entry.warning, entry.file]), [
      ["repository-warning", "invalid", ".awb.yml"], ["repository-warning", "invalid", ".awb.yml"],
      ["repository-warning", "invalid", "config.yml"], ["repository-warning", "invalid", "config.yml"],
    ]);
    assert.equal(JSON.stringify(audit).includes(repository), false);
  });

  test("delegate_task matches provider tiers only by exact provider and model", () => {
    bundle.profile = null; // This fixture adds its tier to the base profile.
    bundle.base.tiers.remote = { provider: "example-provider", model: "catalog/example-model", access: "read-only" };
    bundle.base.ladder[0].tiers.push("remote");
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const target = { providerInstanceId: "example-provider", model: "catalog/example-model", options: { reasoning: "high" } };
    const delegate = (providerTarget, args = {}) => invoke(JSON.stringify({
      session_id: "provider-manager", tool_name: "mcp__t3-code__delegate_task",
      tool_input: { task: "Review this change.", target: providerTarget, ...args },
    }));
    const task = readOnlyTask;
    assert.deepEqual(delegate(target).updatedInput, { task, target });
    assert.equal(delegate(target, { task: "Role: Worker\nReview this change." }).updatedInput.task, task);
    assert.equal(delegate(target, { task }), null);
    bundle.base.tiers.remote.stamp = "Review only the assigned files.";
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const customizedTask = task.replace("\nReview this change.", "\nReview only the assigned files.\nReview this change.");
    assert.equal(delegate(target).updatedInput.task, customizedTask);
    assert.equal(delegate(target, { task: customizedTask }), null);
    for (const model of ["other-model", "example-model", "catalog/example-model[1m]", "remote", "haiku"]) {
      const denied = delegate({ ...target, model });
      assert.equal(denied.permissionDecision, "deny", model);
      assert.match(denied.permissionDecisionReason, /target\.model must exactly match/);
    }
    const denied = delegate(target, { isolation: "worktree" });
    assert.equal(denied.permissionDecision, "deny");
    assert.match(denied.permissionDecisionReason, /does not allow worktree isolation/);
    assert.match(delegate({ ...target, providerInstanceId: "other-provider" }, { isolation: "worktree" }).permissionDecisionReason,
      /not in the ladder/);
    for (const bypass of [
      { driverKind: "example-provider", model: "other-model" },
      { driverKind: "example-provider", providerInstanceId: "other-provider", model: "other-model" },
      { model: target.model },
    ]) {
      const result = delegate(bypass);
      assert.equal(result.permissionDecision, "deny", JSON.stringify(bypass));
      assert.match(result.permissionDecisionReason, /Set target\.providerInstanceId/);
    }
    assert.match(delegate({ model: "remote" }, { isolation: "worktree" }).permissionDecisionReason, /not in the ladder/);
  });

  test("delegate_task leaves isolation to T3 for a legacy tier", () => {
    const result = invoke(JSON.stringify({
      session_id: "legacy-manager", tool_name: "mcp__t3-code__delegate_task", tool_input: {
        target: { model: "haiku" }, isolation: "future-mode", task: "Review this change.",
      },
    }));
    assert.equal(result.updatedInput.task, "Role: Worker\nReview this change.");
    assert.equal(result.updatedInput.isolation, "future-mode");
  });

  test("delegate_task applies explicit isolation and custom stamps without bypassing approval", () => {
    bundle.profile = null; // This fixture adds its tier to the base profile.
    bundle.base.tiers.remote = {
      provider: "example-provider", model: "example-model", access: "write", isolation: ["worktree"],
      stamp: "Only edit the assigned files.",
    };
    bundle.base.ladder[2].tiers.push("remote");
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const delegate = (args) => invoke(JSON.stringify({
      session_id: "provider-manager", tool_name: "mcp__t3_code__delegate_task", tool_input: {
        task: "Fix the issue.", target: { providerInstanceId: "example-provider", model: "example-model" }, ...args,
      },
    }));
    assert.match(delegate({}).permissionDecisionReason, /does not allow shared isolation/);
    assert.match(delegate({ isolation: "worktree" }).permissionDecisionReason, /needs the user's approval/);
    const task = "Fix the issue.\nL3 approval: https://example.test/approval";
    assert.equal(delegate({ isolation: "worktree", task }).updatedInput.task,
      `Role: Worker\nOnly edit the assigned files.\n${task}`);
  });

  test("neutral profile keeps L3 approval and disallows named model overrides", () => {
    bundle = workerBundle(WORKERS, [NEUTRAL_OVERRIDE]);
    fs.writeFileSync(workers, JSON.stringify(bundle));
    installClaudeTier("standard", "sonnet");
    installClaudeTier("expert", "opus");
    const dispatch = (subagentType, model) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", tool_name: "Agent",
      tool_input: { subagent_type: subagentType, model },
    }));
    assert.equal(dispatch("standard"), null);
    assert.equal(dispatch("standard", "sonnet").permissionDecision, "deny");
    assert.equal(dispatch("expert").permissionDecision, "deny");
  });

  test("opus is denied until the prompt records the approval", () => {
    for (const tool of ["Agent", "Task"]) {
      const dispatch = (prompt) => invoke(JSON.stringify({
        tool_name: tool, tool_input: { subagent_type: "opus", prompt }, agent_id: "worker", agent_type: "sol",
      }));
      const decision = dispatch("Fix the bug.");
      assert.equal(decision.hookEventName, "PreToolUse");
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason,
        /^Worker opus at level L3 needs the user's approval for this task \(configured Worker ladder\)\. /);
      assert.match(decision.permissionDecisionReason, /`L3 approval: <link to the approval>`/);
      assert.equal(dispatch("Fix the bug.\nL3 approval: https://example.test/approval"), null);
      assert.equal(dispatch("Fix the bug. L3 approval: inline only.").permissionDecision, "deny");
    }
  });

  test("T3 delegate to an approval tier is denied until the task records the approval", () => {
    const delegate = (model, task = "Review the PR.") => invoke(JSON.stringify({
      tool_name: "mcp__t3-code__delegate_task", tool_input: { task, target: { model } },
    }));
    for (const model of ["claude-opus-5-5", "opus"]) {
      const decision = delegate(model);
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason, /^Worker opus at level L3 needs the user's approval/);
      assert.match(decision.permissionDecisionReason, /`L3 approval: <link to the approval>`/);
      assert.equal(delegate(model, "Review the PR.\nL3 approval: https://example.test/approval"), null);
    }
    assert.equal(delegate("claude-opus-5-5", "Mention L3 approval: inline only.").permissionDecision, "deny");
    assert.equal(delegate("claude-sonnet-5-5"), null);
    for (const model of ["onsager/auto/claude-opus-5-5[1m]", "onsager/kiro/claude-sonnet-5-5[1m]", "unlisted/model"]) {
      assert.match(delegate(model).permissionDecisionReason, /not in the ladder/);
      assert.equal(delegate(model, "Review the PR.\nL3 approval: https://example.test/a"), null);
    }
  });

  test("approval uses profile and event cwd", () => {
    const work = path.join(directory, "work");
    fs.mkdirSync(work);
    const alias = path.join(directory, "alias");
    fs.symlinkSync(work, alias, windows ? "junction" : "dir");
    const corporate = JSON.parse(JSON.stringify(bundle.profiles.codex));
    corporate.ladder = [{ level: "expert", tiers: ["sol"], approval: "required" }];
    bundle.profile = "codex";
    bundle.profiles.corporate = corporate;
    bundle.select = [{ path: windows ? work.toUpperCase().replaceAll(path.sep, "/") : work, profile: "corporate" }];
    fs.writeFileSync(workers, JSON.stringify(bundle));
    for (const tool of ["Agent", "Task"]) {
      const payload = { tool_name: tool, cwd: path.join(alias, "nested"), tool_input: { subagent_type: "sol" } };
      let result = invoke(JSON.stringify(payload));
      assert.equal(result.permissionDecision, "deny");
      assert.match(result.permissionDecisionReason, /expert/);
      payload.cwd = path.dirname(work);
      assert.equal(invoke(JSON.stringify(payload)), null);
      payload.cwd = work;
      payload.tool_input.subagent_type = "opus";
      result = invoke(JSON.stringify(payload));
      assert.equal(result.permissionDecision, "deny");
      assert.match(result.permissionDecisionReason, /not in the ladder/);
      payload.tool_input.subagent_type = "terra";
      assert.equal(invoke(JSON.stringify(payload)), null);
    }
    bundle.profile = "corporate";
    fs.writeFileSync(workers, JSON.stringify(bundle));
    assert.equal(invoke(JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "sol" } })).permissionDecision, "deny");
  });

  test("missing or unreadable workers denies every dispatch", () => {
    for (const content of [null, "invalid json", "{}"]) {
      if (content === null) fs.rmSync(workers);
      else fs.writeFileSync(workers, content);
      for (const tier of ["luna", "Plan", "custom"]) {
        const result = invoke(JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: tier } }));
        assert.equal(result.permissionDecision, "deny");
        assert.match(result.permissionDecisionReason, /agent-workbench install|cannot inherit/);
      }
    }
    fs.rmSync(workers);
    fs.mkdirSync(workers);
    assert.equal(invoke(JSON.stringify({ tool_name: "Task", tool_input: {} })).permissionDecision, "deny");
  });

  test("T3 delegate requires worker model", () => {
    for (const target of [{}, { model: "" }, { options: { effort: "low" } }]) {
      const decision = invoke(JSON.stringify({ tool_name: "mcp__t3-code__delegate_task", tool_input: { target } }));
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason, /target\.model/);
      assert.match(decision.permissionDecisionReason, /effort in target\.options/);
    }
    assert.equal(invoke(JSON.stringify({
      tool_name: "mcp__t3-code__delegate_task",
      tool_input: { target: { model: "gpt-6-luna", options: { effort: "low" } } },
    })), null);
  });

  test("builtin agents cannot inherit the Manager model", () => {
    for (const tool of ["Agent", "Task"]) {
      for (const subagentType of [null, "general-purpose", "Plan", "Explore", "claude"]) {
        const toolInput = subagentType === null ? {} : { subagent_type: subagentType };
        const decision = invoke(JSON.stringify({ tool_name: tool, tool_input: toolInput }));
        assert.equal(decision.permissionDecision, "deny");
        assert.match(decision.permissionDecisionReason, /inherit the Manager's model/);
        assert.match(decision.permissionDecisionReason, /subagent_type: <role>/);
      }
    }
    for (const tool of ["Agent", "Task"]) {
      assert.equal(invoke(JSON.stringify({
        tool_name: tool, tool_input: { subagent_type: "Plan", model: "claude-sonnet-5-5" },
      })), null);
    }
  });

  test("named agents need a fixed installed tier model", () => {
    const dispatch = (subagent_type) => invoke(JSON.stringify({ tool_name: "Agent", tool_input: {
      subagent_type, prompt: "Inspect.\nL3 approval: https://example.test/a",
    } }));
    assert.equal(dispatch("sonnet"), null);
    installClaudeTier("sonnet", "inherit");
    for (const name of ["fork", "sonnet", "custom-agent"]) assert.equal(dispatch(name).permissionDecision, "deny");
  });

  test("Claude read-only agents can only use shared isolation", () => {
    for (const tool_name of ["Agent", "Task"]) {
      for (const subagent_type of ["haiku-review", "sonnet-review"]) {
        const dispatch = (isolation) => invoke(JSON.stringify({ tool_name, tool_input: { subagent_type, isolation } }));
        assert.equal(dispatch(undefined), null, subagent_type);
        assert.equal(dispatch("shared"), null, subagent_type);
        assert.match(dispatch("worktree").permissionDecisionReason, /does not allow worktree isolation/, subagent_type);
      }
    }
    assert.equal(invoke(JSON.stringify({ tool_name: "Agent", tool_input: {
      subagent_type: "sonnet", isolation: "worktree",
    } })), null);
  });

  test("Worker dispatch requires approval for an explicit model outside the active ladder", () => {
    const approved = "Inspect.\nL3 approval: https://example.test/a";
    const model = "gpt-6.2-astra";
    for (const [tool, input] of [
      ["Agent", (prompt) => ({ subagent_type: "Plan", model, prompt })],
      ["Task", (prompt) => ({ subagent_type: "Plan", model, prompt })],
      ["spawn_agent", (message) => ({ model, message })],
      ["mcp__t3-code__delegate_task", (task) => ({ task, target: { model } })],
      ["mcp__t3_code_direct__delegate_task", (task) => ({ task, target: { model } })],
      ["Bash", (prompt) => ({ command: `timeout 60 /usr/bin/codex exec --model=${model} -s read-only '${prompt}'` })],
    ]) {
      const dispatch = (brief) => invoke(JSON.stringify({ tool_name: tool, tool_input: input(brief) }));
      assert.match(dispatch("Inspect.").permissionDecisionReason, /not in the ladder/, tool);
      assert.equal(dispatch(approved), null, tool);
    }
  });

  test("configured Claude routes with the long-context suffix resolve their Worker tier", () => {
    const tier = bundle.profiles.codex.tiers.luna;
    tier.claude_route += "[1m]";
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const result = invoke(JSON.stringify({ tool_name: "spawn_agent", tool_input: {
      model: tier.claude_route, message: "Inspect.",
    } }));
    assert.equal(result, null);
  });

  test("the codex exec gate matches the invocation and requires a model flag", () => {
    const shell = (command) => invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
    for (const command of ["codex exec 'Inspect.'", "cd /tmp && codex exec 'Inspect.'", "codex exec -c model=gpt-6-luna 'Inspect.'",
      "codex exec -m '$MODEL' 'L3 approval: https://example.test/a'"]) {
      assert.match(shell(command).permissionDecisionReason, /Set an explicit Worker model/, command);
    }
    for (const command of ["codex exec --help", "echo 'codex exec'", "codex exec -m gpt-6-luna 'Inspect.'"]) {
      assert.equal(shell(command), null, command);
    }
  });

  test("the codex exec gate covers heredocs, global flags, and timeout options", () => {
    const shell = (command) => invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
    const body = "\nInspect Walker's changes.\nL3 approval: https://example.test/a\nBRIEF\n";
    for (const command of [
      `codex exec<<'BRIEF'${body}`,
      `codex --enable shell_snapshot -c 'features.multi_agent=true' exec <<'BRIEF'${body}`,
      `timeout --foreground --kill-after=5s -s TERM 60s codex exec - <<'BRIEF'${body}`,
      "codex exec --unknown -m gpt-6-luna 'Inspect.'",
      "codex exec <<'BRIEF'\nInspect.\n",
      "codex exec -m gpt-6-luna <<'BRIEF'\nInspect.\n",
      "codex exec -m gpt-6-luna 'Inspect.'; codex exec 'Other task.'",
      "codex exec -m gpt-6-luna <<'BRIEF'\nInspect.\nBRIEF\ncodex exec 'Other task.'",
      "cd /tmp || codex exec -m gpt-6-luna 'Inspect.'",
      "codex exec -m gpt-6-luna 'Unfinished",
    ]) {
      assert.match(shell(command).permissionDecisionReason, /Set an explicit Worker model/, command);
    }
    for (const command of [
      `codex exec -m gpt-6-luna<<'BRIEF'${body}`,
      `codex --strict-config --model gpt-6-luna exec <<'BRIEF'${body}`,
      `timeout --preserve-status -k 5s -- .5m codex -c name=value e -m gpt-6-luna - <<'BRIEF'${body}`,
      "cat <<'BRIEF'\ncodex exec\nBRIEF\n",
    ]) assert.equal(shell(command), null, command);
    const offLadder = shell(`codex -m gpt-6-luna exec -m gpt-6.2-astra <<'BRIEF'${body}`);
    assert.match(offLadder.permissionDecisionReason, /gpt-6.2-astra is not in the ladder/);
    assert.equal(shell(`codex exec -m gpt-6.2-astra - <<'BRIEF'${body}`), null);
    const expanding = shell("codex exec -m gpt-6-luna -s read-only - <<BRIEF\n$(printf prompt)\nBRIEF");
    assert.equal(expanding.permissionDecision, "deny");
  });

  test("codex exec denies unsafe sandbox and approval flags", () => {
    const shell = (command) => invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
    for (const flags of [
      "--dangerously-bypass-approvals-and-sandbox", "--full-auto",
      "-s danger-full-access", "-s=danger-full-access", "--sandbox danger-full-access",
      "--sandbox=danger-full-access", "-s danger-full-access -s read-only", "-s custom", "--sandbox=", "-s ''",
      "-s workspace-write -s read-only",
    ]) {
      const command = `codex exec -m gpt-6-luna ${flags} 'Review.'`;
      assert.match(shell(command).permissionDecisionReason, /Codex exec sandbox policy/, command);
    }
    for (const command of [
      "codex --full-auto exec -m gpt-6-luna 'Review.'",
      "codex -s custom exec -s read-only -m gpt-6-luna 'Review.'",
    ]) {
      assert.match(shell(command).permissionDecisionReason, /Codex exec sandbox policy/, command);
    }
  });

  test("codex exec enforces the configured Sol effort", () => {
    const shell = (command) => invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
    for (const flags of ["", "-c model_reasoning_effort=low",
      "--config model_reasoning_effort=medium --config=model_reasoning_effort=low"]) {
      const command = `codex exec -m gpt-6.2-sol -s read-only ${flags} 'Review.'`;
      assert.match(shell(command).permissionDecisionReason, /Sol requires medium effort/, command);
    }
    assert.equal(shell("codex --config 'model_reasoning_effort=\"high\"' exec -m gpt-6.2-sol -s read-only 'Review.'"), null);
  });

  test("Claude Manager read-only Codex dispatches count toward the work limit", () => {
    const call = (command) => browserCall("manager-codex-review", "Bash", { command }, { cwd: directory });
    for (const command of readOnlyCodexCommands) assert.equal(call(command), null, command);
    for (let i = 0; i < 2; i++) assert.equal(call("git status"), null);
    assert.match(call(readOnlyCodexCommands[0]).permissionDecisionReason, /sixth counted work call/);
  });

  test("Claude Managers can use ordinary Codex dispatches within the work limit", () => {
    const call = (command) => browserCall("manager-ordinary-codex", "Bash", { command }, { cwd: directory });
    for (const command of ordinaryCodexCommands) assert.equal(call(command), null, command);
    assert.match(call(ordinaryCodexCommands[0]).permissionDecisionReason, /sixth counted work call/);
  });

  test("codex exec resolves the Worker ladder from the declared working directory", () => {
    const restricted = path.join(directory, "restricted");
    fs.mkdirSync(restricted);
    const profile = structuredClone(bundle.profiles.codex);
    profile.ladder[0].approval = "required";
    bundle.profiles.restricted = profile;
    bundle.select = [{ path: restricted, profile: "restricted" }];
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const shell = (command) => invoke(JSON.stringify({ cwd: directory, tool_name: "Bash", tool_input: { command } }));
    assert.equal(shell("codex exec -m gpt-6-luna 'Inspect.'"), null);
    assert.match(shell("cd restricted && codex exec -m gpt-6-luna 'Inspect.'").permissionDecisionReason, /needs the user's approval/);
    assert.match(shell("codex exec --cd=restricted -m gpt-6-luna 'Inspect.'").permissionDecisionReason, /needs the user's approval/);
    assert.match(shell("codex exec -C=restricted -m gpt-6-luna 'Inspect.'").permissionDecisionReason, /needs the user's approval/);
    assert.match(shell("codex -C=restricted exec -m gpt-6-luna 'Inspect.'").permissionDecisionReason, /needs the user's approval/);
    assert.match(shell("cd - && codex exec -m gpt-6-luna 'Inspect.'").permissionDecisionReason, /Set an explicit Worker model/);
  });

  test("named Claude dispatch checks a local definition before the configured user directory", () => {
    const cwd = path.join(directory, "project");
    const agents = path.join(cwd, ".claude", "agents");
    fs.mkdirSync(agents, { recursive: true });
    const dispatch = (cwd) => invoke(JSON.stringify({ cwd, tool_name: "Agent", tool_input: { subagent_type: "sonnet" } }));
    assert.equal(dispatch(os.homedir()), null);
    assert.equal(dispatch(cwd), null);
    fs.writeFileSync(path.join(agents, "sonnet.md"), "---\nname: sonnet\nmodel: inherit\n---\n");
    assert.match(dispatch(cwd).permissionDecisionReason, /cannot inherit/);
  });

  test("named agents cannot override their model", () => {
    for (const tool of ["Agent", "Task"]) {
      for (const [subagentType, model] of [["luna", "sonnet"], ["sol", "sonnet"], ["haiku", "opus"], ["custom-agent", "haiku"]]) {
        const decision = invoke(JSON.stringify({ tool_name: tool, tool_input: { subagent_type: subagentType, model } }));
        assert.equal(decision.permissionDecision, "deny", subagentType);
        assert.match(decision.permissionDecisionReason, /Drop model and let subagent_type select the tier/);
      }
    }
    assert.equal(invoke(JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "fork", model: "sonnet" } })), null);
  });

  test("opus model requires approval", () => {
    for (const tool of ["Agent", "Task"]) {
      const decision = invoke(JSON.stringify({ tool_name: tool, tool_input: { subagent_type: "Plan", model: "opus" } }));
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason,
        /^L3 Opus Worker needs the user's approval for this task \(orchestrate-harnesses Worker ladder\)\. /);
      assert.equal(invoke(JSON.stringify({
        tool_name: tool, tool_input: { subagent_type: "Plan", model: "opus", prompt: "L3 approval: https://example.test/a" },
      })), null);
    }
  });

  test("passthrough and malformed input", () => {
    for (const payload of [
      '{"tool_name":"Agent","tool_input":{"subagent_type":"sonnet"}}',
      '{"tool_name":"Read","tool_input":{"file_path":"anything"}}',
      "{invalid", "[]", "null", '{"tool_name":"Bash","tool_input":null}',
      '{"tool_name":"Bash","tool_input":{"command":42}}',
      JSON.stringify({ tool_name: "Bash", tool_input: { command: 'gh "' } }),
    ]) {
      assert.equal(invoke(payload), null, payload);
    }
  });

  const reportedDecisions = "Sent the PR review to the coordinator. It asks you to decide four things:\n" +
    "1. Whether to merge.\n2. Which tests to rerun.\n3. When to release.\n4. Who should review.\n" +
    "No action is needed from you.";
  const quotedQuestion = 'The reviewer asked: "Should we merge?"';

  test("stop classifier overrides question mark heuristic and falls back when uncertain or unreachable", async () => {
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const payload = JSON.parse(body);
        assert.equal(request.headers.authorization, undefined);
        assert.equal(payload.model, "typesafe/jev-latest");
        const message = payload.state.message;
        const report = ["Just a report?", reportedDecisions, quotedQuestion].includes(message);
        if (message === reportedDecisions || message === quotedQuestion) {
          assert.match(payload.questions.asks.criteria.no, /Third-party requests .* quotes, code, and lists describing decisions/);
        }
        const probabilities = message === "Actual ask." ? { yes: 0.8, no: 0.2 } :
          report ? { yes: 0.1, no: 0.9 } : { yes: 0.5, no: 0.5 };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ answers: { asks: { choice: probabilities.yes >= 0.7 ? "yes" : "no", confidence: 0.9, probabilities } } }));
      });
    });
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/v1/systemone`;
      bundle.profile = null;
      bundle.base.policy.stop_classifier = { url, model: "typesafe/jev-latest" };
      fs.writeFileSync(workers, JSON.stringify(bundle));
      const invoke = async (message) => invokeHookAsync({ hook_event_name: "Stop", last_assistant_message: message });
      assert.equal((await invoke("Actual ask.")).decision, "block");
      assert.equal(await invoke("Just a report?"), null);
      assert.equal(await invoke(reportedDecisions), null);
      assert.equal(await invoke(quotedQuestion), null);
      assert.equal((await invoke("Unclear? ")).decision, "block");

      bundle.base.policy.stop_classifier.url = "http://127.0.0.1:1/unreachable";
      fs.writeFileSync(workers, JSON.stringify(bundle));
      assert.equal((await invoke("Fallback? ")).decision, "block");
      assert.equal(await invoke("Fallback report."), null);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("stop blocks a question from the last assistant message", () => {
    const result = invokeStop({ hook_event_name: "Stop", last_assistant_message: "Proceed with option A? **" });
    assert.equal(result.decision, "block");
    assert.match(result.reason, /AskUserQuestion/);
    assert.match(result.reason, /recommended option first/);
    assert.match(result.reason, /stop now without writing anything more/);
    assert.match(result.reason, /Do not explain or acknowledge this check/);
  });

  test("stop warns on a final standalone WB_MSG footer in a Claude Manager reply", () => {
    const result = invokeStop({ hook_event_name: "Stop", last_assistant_message: "Finished.\n\n-- WB_MSG kind=decision re=none" });
    assert.equal(result.systemMessage, "WB_MSG footers belong only in t3_thread_send message bodies. Remove the footer from this reply.");
  });

  test("stop ignores WB_MSG examples and Worker replies", () => {
    for (const message of [
      "The example is `-- WB_MSG kind=decision re=none`",
      "> -- WB_MSG kind=decision re=none",
      "```text\n-- WB_MSG kind=decision re=none\n```",
    ]) {
      assert.equal(invokeStop({ hook_event_name: "Stop", last_assistant_message: message }), null, message);
    }
    assert.equal(invokeStop({ hook_event_name: "Stop", agent_id: "worker-1",
      last_assistant_message: "Finished.\n-- WB_MSG kind=decision re=none" }), null);
  });

  test("stop passes reported decisions and quoted or code questions", () => {
    for (const message of [
      reportedDecisions,
      quotedQuestion,
      "The PR asks you to decide whether to merge?",
      "They ask you to decide whether to merge?",
      "Alex Morgan asks you to decide whether to merge?",
      "The example is `Should I merge?`",
      "```text\nDo you want to merge?\n```",
      "> Should I merge?",
    ]) {
      assert.equal(invokeStop({ hook_event_name: "Stop", last_assistant_message: message }), null, message);
    }
  });

  test("stop still blocks direct requests after reports and without a question mark", () => {
    for (const message of [
      `${reportedDecisions} Should I merge?`,
      'Should I merge "option A"?',
      "Do you want me to merge.",
      "Let me know whether to merge.",
    ]) {
      assert.equal(invokeStop({ hook_event_name: "Stop", last_assistant_message: message }).decision, "block", message);
    }
  });

  test("stop blocks explicit unpunctuated decision requests but ignores lists and reported speech", () => {
    for (const message of [
      "Waiting on your OK to proceed.",
      "Decision needed: approve the change or defer.",
      "- Waiting on your approval to continue",
      "Next:\n- Let me know whether to deploy",
      "Status:\n- Waiting on your OK to proceed",
    ]) {
      assert.equal(invokeStop({ hook_event_name: "Stop", last_assistant_message: message }).decision, "block", message);
    }
    for (const message of [
      "Decisions: approve the change or defer.",
      "Status: Why did CI retry?\nThe latest run is still in progress.",
      "The reviewer is waiting on your approval to proceed.",
      "They ask you to approve the change.",
      'The example is `Decision needed: approve or defer.`',
      'The quoted request is "Waiting on your OK to proceed."',
      "```text\nDecision needed: approve or defer.\n```",
    ]) {
      assert.equal(invokeStop({ hook_event_name: "Stop", last_assistant_message: message }), null, message);
    }
  });

  test("stop blocks direct Chinese asks with a short conditional tail", () => {
    const colleagueMessage = `其他要求不变：…推完后检查 CI。进度在这里：<link>

要不要把"以后新功能只管 V2"记下来，作为之后派任务的默认规则？如果只是这个 Spec 这样处理，就不用记。`;
    for (const message of [
      colleagueMessage,
      "要不要继续？",
      "是否需要把规则写进指南？",
      "需要你确认是否继续。",
      "需要你决定下一步。",
      "请确认默认规则是否适用。",
      "进度：\n请确认默认规则是否适用。",
      "Would you like to record this? If this is only for this spec, there is no need.",
    ]) {
      assert.equal(invokeStop({ hook_event_name: "Stop", last_assistant_message: message }).decision, "block", message);
    }
    for (const message of [
      "状态：CI 还在运行。刚才讨论的问题是“要不要把规则记下来？”，这里只同步进度。",
      "记录：说明文档讨论了是否适用这条规则。",
      "有人问是否需要记录；当前只是在描述讨论内容。",
    ]) {
      assert.equal(invokeStop({ hook_event_name: "Stop", last_assistant_message: message }), null, message);
    }
  });

  test("stop blocks a question from the transcript tail", () => {
    const transcript = path.join(tmp(), "transcript.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({
      type: "assistant", message: { content: [{ type: "text", text: "Question?" }] },
    }) + "\n");
    const result = invokeStop({ hook_event_name: "Stop", transcript_path: transcript });
    assert.equal(result.decision, "block");
  });

  test("stop passes active, no-question and malformed input", () => {
    for (const event of [
      { hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: "Question?" },
      { hook_event_name: "Stop", last_assistant_message: "Finished." },
      { hook_event_name: "Stop", transcript_path: "/missing/transcript" },
      { hook_event_name: "Stop" },
    ]) {
      assert.equal(invokeStop(event), null, JSON.stringify(event));
    }
    const result = spawnSync(process.execPath, [HOOK], { input: "{bad", encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
  });

  function makeGitRepo(repository, branch) {
    fs.mkdirSync(repository);
    const gitIn = (...args) => execFileSync("git", ["-C", repository, "-c", "user.name=Test",
      "-c", "user.email=test@example.com", ...args], { stdio: "pipe" });
    execFileSync("git", ["init", "-b", branch, repository], { stdio: "pipe" });
    fs.writeFileSync(path.join(repository, "tracked"), "initial\\n");
    gitIn("add", "tracked");
    gitIn("commit", "-m", "initial");
    return repository;
  }

  function bashDecision(command, cwd) {
    const event = { tool_name: "Bash", tool_input: { command } };
    if (cwd !== undefined) event.cwd = cwd;
    return invoke(JSON.stringify(event));
  }

  function assertProtected(command, cwd) {
    const decision = bashDecision(command, cwd);
    assert.equal(decision?.permissionDecision, "deny", command);
    const reason = decision.permissionDecisionReason;
    assert.match(reason, /local main branch is protected/);
    assert.match(reason, /task branch/);
    assert.match(reason, /origin\/main/);
  }

  const assertAllowed = (command, cwd) => assert.equal(bashDecision(command, cwd), null, command);

  test("path-qualified Git protects main when Git is off PATH", async (t) => {
    // The nested test runs beforeEach again, so keep this test's fixture directory.
    const cwd = directory;
    const repository = makeGitRepo(path.join(cwd, "main repo"), "main");
    const gitPath = execFileSync(windows ? "where.exe" : "which", ["git"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    const emptyPath = path.join(cwd, "empty-path");
    fs.mkdirSync(emptyPath);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path"));
    env.PATH = emptyPath;
    assert.equal(spawnSync("git", ["--version"], { env }).error?.code, "ENOENT");

    const commit = (executable, target) => invoke(JSON.stringify({
      tool_name: windows ? "PowerShell" : "Bash", cwd,
      tool_input: { command: `${windows ? "& " : ""}"${executable}" -C "${target}" commit -m x` },
    }), env);
    const subdirectory = path.join(repository, "nested");
    fs.mkdirSync(subdirectory);
    const relativeSubdirectory = path.relative(cwd, subdirectory);
    assert.match(commit(gitPath, relativeSubdirectory)?.permissionDecisionReason, /local main branch is protected/);
    assert.equal(commit(gitPath, "missing-directory"), null);
    if (!windows) {
      assert.equal(commit(gitPath, `${path.relative(cwd, repository)}/missing-dir/..`), null);
    }

    await t.test("-C follows a directory link into the repository", (t) => {
      const alias = path.join(cwd, "nested-link");
      try {
        fs.symlinkSync(subdirectory, alias, windows ? "junction" : "dir");
      } catch (error) {
        if (!["EACCES", "EPERM"].includes(error.code)) throw error;
        return t.skip("Directory links require additional privileges on this host.");
      }
      assert.match(commit(gitPath, alias)?.permissionDecisionReason, /local main branch is protected/);
      // POSIX resolves the symlink before `..`; Windows normalizes the path first.
      if (!windows) {
        for (const target of [`${path.relative(cwd, alias)}/..`, `${alias}/..`]) {
          assert.match(commit(gitPath, target)?.permissionDecisionReason, /local main branch is protected/, target);
        }
      }
    });

    if (!windows) {
      const untrustedGit = path.join(cwd, "git");
      const marker = path.join(cwd, "untrusted-git-ran");
      fs.writeFileSync(untrustedGit, `#!/bin/sh\nprintf main > ${shellQuote(marker)}\nprintf 'main\\n'\n`, { mode: 0o755 });
      assert.match(commit(untrustedGit, relativeSubdirectory)?.permissionDecisionReason, /local main branch is protected/);
      assert.equal(fs.existsSync(marker), false);
    }

    const worktree = path.join(cwd, "linked repo");
    execFileSync("git", ["-C", repository, "switch", "-c", "feature"], { stdio: "pipe" });
    execFileSync("git", ["-C", repository, "worktree", "add", worktree, "main"], { stdio: "pipe" });
    assert.match(commit(gitPath, path.relative(cwd, worktree))?.permissionDecisionReason, /local main branch is protected/);
    assert.equal(commit(gitPath, path.relative(cwd, repository)), null);
  });

  test("checkout and switch protection", () => {
    assertProtected('git push "" main');
    for (const command of ["git checkout main", "git checkout master", "git switch main",
      "git checkout -B main origin/main", "git switch -C main origin/main", "git checkout -f main"]) {
      assertProtected(command);
    }
    for (const command of ["git checkout -b x origin/main", "git switch -c x main",
      "git checkout main -- path", "git checkout main path",
      "git checkout origin/main", "git checkout feature", "git switch --detach main"]) {
      assertAllowed(command);
    }
  });

  test("worktree and remote push protection", () => {
    const feature = makeGitRepo(path.join(tmp(), "feature"), "feature");
    for (const command of ["git worktree add /tmp/test-tree main", "git worktree add /tmp/test-tree master",
      "git push origin main", "git push origin HEAD:main",
      "git push origin x:refs/heads/main", "git push -f origin main"]) {
      assertProtected(command);
    }
    for (const command of ["git worktree add -b x /tmp/test-tree main", "git push origin feature",
      "git push -u origin HEAD"]) {
      assertAllowed(command, feature);
    }
  });

  test("protected current branch blocks mutations", () => {
    const root = tmp();
    const main = makeGitRepo(path.join(root, "main"), "main");
    const feature = makeGitRepo(path.join(root, "feature"), "feature");
    for (const command of ["git commit -m x", "git merge feature", "git rebase feature",
      "git cherry-pick HEAD", "git revert HEAD", "git reset --hard HEAD",
      "git am patch.mbox", "git push origin", "git push",
      "git push origin HEAD", "git push -u origin HEAD", "git push origin @"]) {
      assertProtected(command, main);
      assertProtected(`git -C ${shellQuote(main)} ${command.slice(4)}`, root);
    }
    assertProtected(`cd ${shellQuote(main)} && git commit -m x`, root);
    for (const command of ["git commit -m x", "git merge main", "git rebase main", "git push origin"]) {
      assertAllowed(command, feature);
    }
    for (const command of ["git pull", "git fetch", "git status", "git log -1", "git diff", "git switch -c topic"]) {
      assertAllowed(command, main);
    }
  });

  test("push to a protected ref is denied even on a feature branch", () => {
    const feature = makeGitRepo(path.join(tmp(), "feature"), "feature");
    for (const command of ["git push origin main", "git push origin HEAD:main",
      "git push origin x:refs/heads/master", "git push -f origin main"]) {
      assertProtected(command, feature);
    }
    assertAllowed("git push origin feature", feature);
    assertAllowed("git push -u origin HEAD", feature);
  });

  const antigravity = (toolCall, env, event = {}) => {
    const hookEnv = { ...process.env, AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state"), ...env };
    const result = run(JSON.stringify({ toolCall, ...event }), { env: hookEnv, args: ["--workers", workers, "--host", "antigravity", "--extra", "forwarded"] });
    return result.stdout ? JSON.parse(result.stdout) : null;
  };

  describe("Antigravity T3 roles", () => {
    const manager = "thread-top-level";
    const child = "thread:delegated-task:child";
    const writer = "thread:delegated-task:writer";
    const provider = "example-provider";
    const readerModel = "catalog/reader";
    const writerModel = "catalog/writer";
    const approval = "Manager work approval: https://example.com/approval";
    const edit = (name = "write_to_file", TargetFile = "/workspace/src/file.mjs") => ({ name, args: { TargetFile } });
    const call = (name, args = {}) => ({ name: `mcp_t3-code_${name}`, args });
    const launch = call("t3_thread_launch", { environmentId: "env", projectId: "project", modelSelection: { model: "gpt-6-luna" } });
    let enrolment;
    let database;
    let env;

    beforeEach(() => {
      env = { T3CODE_THREAD_ID: ` ${manager} `, T3CODE_HOME: path.join(directory, "t3"), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
      database = path.join(env.T3CODE_HOME, "userdata/statev2.sqlite");
      enrolment = path.join(directory, "state/agent-workbench/antigravity-managers.json");
      fs.mkdirSync(path.dirname(database), { recursive: true });
      fs.mkdirSync(path.dirname(enrolment), { recursive: true });
      fs.writeFileSync(enrolment, JSON.stringify({
        threads: [manager, child, "thread-other-relation", "thread-no-row", "thread-no-lineage", "thread-no-relationship", "thread-null-lineage"],
      }));
      const db = new DatabaseSync(database);
      db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)");
      const insert = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)");
      const overlay = path.join(directory, "worker-access.yml");
      fs.writeFileSync(overlay, JSON.stringify({ tiers: {
        reader: { provider, model: readerModel, access: "read-only" },
        writer: { provider, model: writerModel },
      } }));
      bundle = workerBundle(WORKERS, [overlay]);
      fs.writeFileSync(workers, JSON.stringify(bundle));
      const topLevel = JSON.stringify({ lineage: { relationshipToParent: null, parentThreadId: null },
        providerInstanceId: provider, modelSelection: { model: writerModel } });
      insert.run(manager, topLevel);
      insert.run("thread-unenrolled", topLevel);
      insert.run("thread-no-lineage", "{}");
      insert.run("thread-no-relationship", '{"lineage":{}}');
      insert.run("thread-null-lineage", '{"lineage":null}');
      for (const [id, relationshipToParent, model, providerInstanceId] of [
        [child, "subagent", readerModel, provider], [writer, "subagent", writerModel, provider],
        ["thread-wrong-provider", "subagent", writerModel, "another-provider"],
        ["thread-other-relation", "other", writerModel, provider],
      ]) {
        insert.run(id, JSON.stringify({ lineage: { relationshipToParent, parentThreadId: manager },
          providerInstanceId, modelSelection: { model } }));
      }
      db.close();
    });

    test("thread observation bounds apply to enrolled Managers and Workers", () => {
      const managerDenied = antigravity(call("t3_thread_list", { limit: 26, settled: false }), env);
      assert.equal(managerDenied.decision, "deny");
      assert.match(managerDenied.reason, /at most 25/);
      const workerDenied = antigravity(call("t3_thread_read", { limit: 21 }), { ...env, T3CODE_THREAD_ID: child });
      assert.equal(workerDenied.decision, "deny");
      assert.match(workerDenied.reason, /at most 20/);
    });

    test("Antigravity assumes GitHub when a numbered watch omits the host", { skip: windows }, () => {
      const gh = mockPrStatus();
      const status = { state: "OPEN", isDraft: true, mergeable: "UNKNOWN" };
      const hookEnv = { ...env, ...gh.env(status) };
      const target = { repository: "org/project", number: 27, until: "merged" };
      assert.deepEqual(antigravity(call("watch_pull_request", target), hookEnv), { decision: "deny", reason: PR_WATCH_DENIAL });
      assert.deepEqual(antigravity(call("watch_pull_request", { ...target, host: "cafe" }), hookEnv), { decision: "allow" });
      assert.deepEqual(gh.calls(), [["pr", "view", "27", "--repo", "github.com/org/project", "--json", "state,isDraft,mergeable"]]);
    });

    test("Antigravity share exceptions require an enrolled top-level Manager", { skip: windows }, () => {
      const staging = shareStaging();
      fs.writeFileSync(path.join(directory, "original.txt"), "fixture");
      fs.writeFileSync(path.join(staging, "staged.txt"), "fixture");
      const shell = (CommandLine, Cwd, thread = manager) => antigravity({
        name: "run_command", args: { CommandLine, Cwd },
      }, { ...env, HOME: directory, T3CODE_THREAD_ID: thread });
      const get = `awb share get ${SHARE_ID}`;
      for (const command of [get, "awb share put original.txt"]) {
        assert.equal(shell(command, directory).decision, "allow");
        assert.match(shell(command, directory, writer).reason, /require .*staging/);
        assert.match(shell(command, directory, child).reason, /Read-only Workers/);
        assert.equal(shell(command, directory, "thread-unenrolled").decision, "deny");
      }
      assert.equal(shell(get, staging, writer).decision, "allow");
      assert.equal(shell("awb share put staged.txt", staging, writer).decision, "allow");
    });

    test("only enrolled top-level T3 threads have the Manager role", () => {
      // A conversation ID is the native ID, not a substitute for the T3 thread ID.
      assert.deepEqual(antigravity(launch, env, { conversationId: child }), { decision: "allow" });
      for (const id of [child, "thread-other-relation", "thread-unenrolled", "thread-no-row",
        "thread-no-lineage", "thread-no-relationship", "thread-null-lineage", ""]) {
        const result = antigravity(launch, { ...env, T3CODE_THREAD_ID: id }, { conversationId: manager, lastUserInput: approval });
        assert.equal(result.decision, "deny", id);
        assert.match(result.reason, /Workers must not launch/);
      }
      for (const invalid of ["{bad JSON", JSON.stringify({ threads: [manager, null] })]) {
        fs.writeFileSync(enrolment, invalid);
        assert.equal(antigravity(launch, env).decision, "deny");
      }
      fs.unlinkSync(enrolment);
      assert.equal(antigravity(launch, env).decision, "deny");
    });

    function openBackgroundWorkDatabase() {
      const db = new DatabaseSync(database);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_subagents (
          subagent_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT,
          origin TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_runs (
          run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, run_id TEXT);
      `);
      return db;
    }

    test("an Antigravity Manager cannot ask a question while async delegates are active", () => {
      const db = openBackgroundWorkDatabase();
      try {
        const insert = db.prepare(`INSERT INTO orchestration_v2_projection_subagents
          (thread_id, origin, status, payload_json) VALUES (?, ?, ?, ?)`);
        const finish = db.prepare("UPDATE orchestration_v2_projection_subagents SET status = ? WHERE status = ?");
        const ask = { name: "ask_question" };
        const asyncDelegate = '{"completionWake":"always"}';
        for (const status of ["completed", "failed", "cancelled", "interrupted"]) {
          insert.run(manager, "app_owned", status, asyncDelegate);
        }
        insert.run("another-thread", "app_owned", "running", asyncDelegate);
        insert.run(manager, "provider_native", "running", "{}");
        insert.run(manager, "app_owned", "running", '{"completionWake":"settled_only"}');
        assert.deepEqual(antigravity(ask, env), { decision: "allow" });
        for (const status of ["pending", "starting", "running", "waiting"]) {
          insert.run(manager, "app_owned", status, asyncDelegate);
          const result = antigravity(ask, env);
          assert.equal(result.decision, "deny", status);
          assert.match(result.reason, /End your turn and ask after it finishes\./);
          assert.equal(denialEntries().at(-1).rule, "antigravity-ask-question");
          finish.run("completed", status);
        }
        assert.deepEqual(antigravity(ask, env), { decision: "allow" });
      } finally {
        db.close();
      }
    });

    test("an Antigravity Manager cannot ask a question while a delegate completion notice can still steer", () => {
      const db = openBackgroundWorkDatabase();
      try {
        const ask = { name: "ask_question" };
        const task = db.prepare("INSERT OR REPLACE INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?)");
        const setTask = (status, state) => task.run("task", manager, "owner", "app_owned", status, JSON.stringify({
          completionWake: "always", completionDelivery: { state, observedByRunId: null },
        }));
        const run = db.prepare("INSERT OR REPLACE INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)");
        const expectDenied = () => {
          assert.equal(antigravity(ask, env).decision, "deny");
          assert.equal(denialEntries().at(-1).rule, "antigravity-ask-question");
        };
        for (const status of ["completed", "failed"]) {
          setTask(status, "pending");
          expectDenied();
          for (const state of ["delivered", "acknowledged", "disposed"]) {
            setTask(status, state);
            assert.deepEqual(antigravity(ask, env), { decision: "allow" }, `${status}: ${state}`);
          }
        }

        run.run("owner", manager, "completed", JSON.stringify({
          delegatedCompletion: { disposition: "open", delivery: { messageId: "notice", taskIds: ["task"] } },
        }));
        setTask("completed", "claimed");
        expectDenied();
        db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?)").run("notice", "wake");
        run.run("wake", manager, "queued", '{"userMessageId":"notice"}');
        expectDenied();
        run.run("wake", manager, "running", '{"userMessageId":"other-message"}');
        expectDenied();
        run.run("wake", manager, "running", '{"userMessageId":"notice"}');
        assert.deepEqual(antigravity(ask, env), { decision: "allow" });
      } finally {
        db.close();
      }
    });

    test("an Antigravity Manager cannot ask a question while an open PR is watched", () => {
      const db = openBackgroundWorkDatabase();
      const ask = { name: "ask_question" };
      try {
        const update = db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = ?");
        const setLinks = (pullRequests) => update.run(JSON.stringify({
          lineage: { relationshipToParent: null, parentThreadId: null }, pullRequests,
        }), manager);
        const watch = { startedAt: "2026-01-01T00:00:00Z" };
        setLinks([{ watch, snapshot: { state: "open" } }]);
        assert.equal(antigravity(ask, env).decision, "deny");
        assert.equal(denialEntries().at(-1).rule, "antigravity-ask-question");
        setLinks([{ watch }]);
        assert.equal(antigravity(ask, env).decision, "deny");
        assert.deepEqual(antigravity(ask, { ...env, T3CODE_THREAD_ID: child }), { decision: "allow" });
        setLinks([
          { snapshot: { state: "open" } },
          { watch, snapshot: { state: "merged" } },
          { watch, snapshot: { state: "closed" } },
          { watch, source: "stack-dismissed", snapshot: { state: "open" } },
        ]);
        assert.deepEqual(antigravity(ask, env), { decision: "allow" });
      } finally {
        db.close();
      }
      fs.writeFileSync(database, "not a database");
      assert.deepEqual(antigravity(ask, env), { decision: "allow" });
      fs.unlinkSync(database);
      assert.deepEqual(antigravity(ask, env), { decision: "allow" });
    });

    test("an Antigravity question can proceed when the SQLite read times out", () => {
      const db = openBackgroundWorkDatabase();
      try {
        db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?)")
          .run("task", manager, null, "app_owned", "running", '{"completionWake":"always"}');
        const ask = { name: "ask_question" };
        assert.equal(antigravity(ask, env).decision, "deny");
        db.exec("BEGIN EXCLUSIVE");
        assert.deepEqual(antigravity(ask, env), { decision: "allow" });
      } finally {
        db.close();
      }
    });

    test("a short SQLite lock does not hide an enrolled Manager", async () => {
      const lock = new Worker(`
        const { DatabaseSync } = require("node:sqlite");
        const { parentPort, workerData } = require("node:worker_threads");
        const db = new DatabaseSync(workerData);
        db.exec("BEGIN EXCLUSIVE");
        parentPort.postMessage("locked");
        setTimeout(() => db.close(), 600);
      `, { eval: true, workerData: database });
      try {
        assert.deepEqual(await once(lock, "message"), ["locked"]);
        assert.deepEqual(antigravity(launch, env), { decision: "allow" });
      } finally {
        await lock.terminate();
      }
    });

    test("Antigravity Manager installed skill reads are exempt from the work allowance", () => {
      const home = path.join(directory, "agy-home");
      const skill = path.join(home, ".agents/skills/policy/SKILL.md");
      const outside = path.join(directory, "outside-policy.md");
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(skill, "skill");
      fs.writeFileSync(outside, "outside");
      const scopedEnv = { ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex") };
      const read = (Path) => antigravity({ name: "read_file", args: { Path } }, scopedEnv, { lastUserInput: "Inspect installed policy." });
      for (let index = 0; index < 9; index++) assert.equal(read(skill)?.decision, "allow");
      const escaped = path.join(home, ".agents/secret.md");
      fs.writeFileSync(escaped, "secret");
      fs.symlinkSync(path.dirname(escaped), path.join(home, ".agents/skills/escape"), windows ? "junction" : "dir");
      for (const [label, Path] of [
        ["outside", outside], ["traversal", `${home}/.agents/skills/../secret.md`],
        ["symlink", path.join(home, ".agents/skills/escape/secret.md")], ["root", path.join(home, ".agents/skills")],
        ["relative-tilde", "~/.agents/skills/policy/SKILL.md"],
      ]) {
        const scenarioRead = (target) => antigravity({ name: "read_file", args: { Path: target } }, scopedEnv,
          { lastUserInput: `Inspect ${label}.` });
      for (let index = 0; index < 8; index++) assert.equal(scenarioRead(Path)?.decision, "allow", `${label} #${index + 1}`);
      const ninth = scenarioRead(Path);
      assert.equal(ninth.decision, "deny", label);
      assert.match(ninth.reason, /The ninth counted work call/);
        assert.equal(denialEntries().at(-1).rule, "manager-work-limit", label);
      }
    });

    test("unenrolled top-level threads report the enrolment hint and an unknown role", () => {
      const id = "thread-unenrolled";
      const unenrolled = { ...env, T3CODE_THREAD_ID: id };
      const hint = "This top-level Antigravity thread is not enrolled as a Manager, so Worker rules apply. " +
        `To use Manager rules, ask the harness owner to enrol thread ${id}.`;
      assert.ok(antigravity(edit(), unenrolled).reason.endsWith(hint));
      assert.ok(antigravity(launch, unenrolled).reason.endsWith(hint));
      assert.ok(antigravity({ name: "swarm" }, unenrolled).reason.endsWith(hint));
      assert.doesNotMatch(antigravity(edit(), { ...env, T3CODE_THREAD_ID: child }).reason, /enrol thread/);
      assert.deepEqual(denialEntries(), [
        { host: "antigravity", tool: "write_to_file", rule: "read-only-worker", role: "unknown", model: writerModel, lane: null },
        { host: "antigravity", tool: "mcp_t3-code_t3_thread_launch", rule: "thread-launch", role: "unknown", model: writerModel, lane: null },
        { host: "antigravity", tool: "swarm", rule: "native-subagent", role: "unknown", model: writerModel, lane: null },
        { host: "antigravity", tool: "write_to_file", rule: "read-only-worker", role: "worker", model: readerModel, lane: null },
      ].map((entry) => ({ ...defaultDenialMetadata, ...entry })));
    });

    test("lineage database errors and missing database fall back to Worker", () => {
      fs.writeFileSync(database, "not a database");
      assert.match(antigravity(launch, env).reason, /Workers must not launch/);
      assert.match(antigravity(edit(), env).reason, readOnlyDenial);
      fs.unlinkSync(database);
      assert.match(antigravity(launch, env).reason, /Workers must not launch/);
      assert.match(antigravity(edit(), env).reason, readOnlyDenial);
      assert.equal(fs.existsSync(database), false);
    });

    test("Manager edits and mutating shell calls need current approval except for memory edits", () => {
      const run = { name: "run_command", args: { CommandLine: "touch file.mjs" } };
      for (const name of ["write_to_file", "replace_file_content", "multi_replace_file_content"]) {
        assert.match(antigravity(edit(name), env).reason, /Manager work approval/);
      }
      const memory = path.join(os.homedir(), ".claude/projects/example/memory/notes.md");
      assert.deepEqual(antigravity(edit("write_to_file", memory), env), { decision: "allow" });
      assert.match(antigravity(run, env).reason, /changes files or state/);
      assert.deepEqual(antigravity(edit(), env, { lastUserInput: approval }), { decision: "allow" });
      assert.deepEqual(antigravity(run, env, { lastUserInput: approval }), { decision: "allow" });
      assert.match(antigravity(edit(), env, { lastUserInput: "Review only." }).reason, /Manager work approval/);
    });

    test("Antigravity native schedule is denied for Managers and Workers", () => {
      const schedule = { name: "schedule", args: {} };
      const denied = antigravity(schedule, env);
      assert.equal(denied.decision, "deny");
      assert.match(denied.reason, /schedule_task/);
      assert.doesNotMatch(denied.reason, /Manager work approval/);

      const approved = antigravity(schedule, env, { lastUserInput: approval });
      assert.equal(approved.decision, "deny");
      assert.match(approved.reason, /schedule_task/);
      assert.doesNotMatch(approved.reason, /Manager work approval/);

      const worker = antigravity(schedule, { ...env, T3CODE_THREAD_ID: child });
      assert.equal(worker.decision, "deny");
      assert.match(worker.reason, /schedule_task/);
    });

    test("a registered one-shot accepts only the eligible T3 Worker and the exact foreground command", { skip: process.platform !== "linux" }, () => {
      bundle.base.policy.one_shot_jobs = [{
        id: "example-once", host: os.hostname().split(".")[0], parent_thread: manager, cwd: directory,
        argv: ["/usr/bin/true"], cpu_quota_percent: 25, timeout_s: 60, expires_at: "2999-12-01T00:00:00Z",
      }];
      fs.writeFileSync(workers, JSON.stringify(bundle));
      const command = "agent-workbench ops run-once example-once";
      const shell = (CommandLine, thread, options) => antigravity({ name: "run_command", args: { CommandLine, ...options } },
        { ...env, T3CODE_THREAD_ID: thread });
      assert.deepEqual(shell(command, writer), { decision: "allow" });
      for (const thread of [manager, child, "thread-wrong-provider", "thread-no-row", "thread-other-relation"]) {
        assert.match(shell(command, thread).reason, /eligible T3 Worker/, thread);
      }
      for (const rejected of [
        `${command} arg`, `${command} && pwd`, `${command} >out`, `${command} | cat`, `${command} &`,
        `${command}\npwd`, `${command} $(pwd)`, `T3CODE_THREAD_ID=other ${command}`, `env -i ${command}`,
        `bash -c '${command}'`, command.replace("agent-workbench", "awb"),
      ]) assert.match(shell(rejected, writer).reason, /standalone/, rejected);
      assert.match(shell(command, writer, { Blocking: false }).reason, /foreground/);
      assert.deepEqual(shell(`grep '${command}' notes.md`, writer), { decision: "allow" });

      const codexShell = (cmd, toolInput = {}, meta = {}) => {
        const result = run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "exec_command",
          session_id: "one-shot-codex", tool_input: { cmd, ...toolInput }, ...meta }), {
          env: { ...process.env, ...env, T3CODE_THREAD_ID: writer },
          args: ["--host", "codex", "--workers", workers],
        });
        return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
      };
      assert.equal(codexShell(command), null);
      assert.match(codexShell(command, { run_in_background: true }).permissionDecisionReason, /foreground/);
      assert.match(codexShell(command, {}, { agent_id: "native-child" }).permissionDecisionReason, /eligible T3 Worker/);
      for (const direct of ["systemd-run --user --wait true", "env FLAG=1 /usr/bin/systemd-run --user --wait true",
        "bash -lc 'systemd-run --user --wait true'", `sh -c 'bash -c "systemd-run --user true"'`]) {
        assert.match(shell(direct, writer).reason, /Workers cannot create automation/);
        assert.match(codexShell(direct).permissionDecisionReason, /Workers cannot create automation/);
      }
      const jobCwd = path.join(directory, "registered-job");
      bundle.base.policy.one_shot_jobs[0].cwd = jobCwd;
      bundle.select = [{ path: jobCwd, profile: "restricted" }];
      bundle.profiles.restricted = structuredClone(bundle.base);
      bundle.profiles.restricted.tiers.writer.access = "read-only";
      fs.writeFileSync(workers, JSON.stringify(bundle));
      assert.match(shell(command, writer, { Cwd: directory }).reason, /eligible T3 Worker/);
      assert.match(codexShell(command, { workdir: directory }).permissionDecisionReason, /eligible T3 Worker/);
    });

    test("Workers can read but cannot edit installed job sources, the bundle, or claims", () => {
      const home = path.join(directory, "home");
      const workerEnv = { ...env, HOME: home, USERPROFILE: home, T3CODE_THREAD_ID: writer };
      const personal = path.join(home, ".agents/skills/example-workbench");
      const operator = path.join(home, ".config/agent-workbench/operator.json");
      bundle.personalPolicyPaths = ["workers.yml", "workers.d", "automations.yml", "automations.d"]
        .map((file) => path.join(personal, file));
      fs.writeFileSync(workers, JSON.stringify(bundle));
      const state = path.join(home, ".local/state/agent-workbench");
      const claims = path.join(state, "one-shot-claims");
      const shell = (CommandLine) => antigravity({ name: "run_command", args: { CommandLine, Cwd: home } }, workerEnv);
      const expected = /cannot change the installed one-shot job policy/;
      for (const command of [
        `printf x > ${shellQuote(operator)}`,
        `printf '{}\\n' > ${shellQuote(workers)}`, `tee ${shellQuote(workers)}`, `cp tmp ${shellQuote(workers)}`,
        "rm -rf ~/.local/state/agent-workbench/one-shot-claims/example-once",
        `cd ${shellQuote(personal)} && sed -i 's/x/y/' workers.yml`,
        `cd ${shellQuote(personal)} && printf x > workers.yml`, `cp -t ${shellQuote(personal)} workers.yml`,
        `cd ${shellQuote(personal)} && printf x > workers.d/example.yml`,
        `cd ${shellQuote(personal)} && rm automations.d/*.yml`,
        `mv ${shellQuote(path.join(personal, "workers.d"))} old-fragments`,
        `bash -c ${shellQuote(`rm -rf ${shellQuote(claims)}`)}`,
      ]) assert.match(shell(command).reason, expected, command);
      for (const command of ["rm -rf ~/.local/state/agent-workbench/*", `mv ${shellQuote(state)} old-state`]) {
        assert.match(shell(command).reason, /cannot change the AWB exception configuration or claims/, command);
      }
      for (const command of [`cat ${shellQuote(workers)}`, `cp ${shellQuote(workers)} /tmp/worker-snapshot`,
        `cat ${shellQuote(path.join(personal, "automations.d/example.yml"))}`,
        `touch ${shellQuote(path.join(personal, "workers.docs/example.yml"))}`, "touch notes.md"]) {
        assert.deepEqual(shell(command), { decision: "allow" }, command);
      }
      assert.match(antigravity(edit("write_to_file", path.join(personal, "workers.yml")), workerEnv).reason, expected);
      assert.match(antigravity({ name: "delete_file", args: { Path: claims } }, workerEnv).reason, expected);

      for (const target of [operator, ...["automations.yml", "workers.d/example.yml", "automations.d/example.yml"]
        .map((file) => path.join(personal, file))]) {
        assert.match(antigravity(edit("write_to_file", target), workerEnv).reason, expected);
        const command = `*** Begin Patch\n*** Add File: ${target}\n+content\n*** End Patch`;
        const result = run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "apply_patch",
          session_id: "worker-patch", tool_input: { command } }), {
          env: { ...process.env, ...workerEnv }, args: ["--host", "codex", "--workers", workers],
        });
        assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, expected);
      }
      fs.mkdirSync(personal, { recursive: true });
      const legacyBundle = { ...bundle };
      delete legacyBundle.personalPolicyPaths;
      fs.writeFileSync(workers, JSON.stringify(legacyBundle));
      assert.match(shell(`cd ${shellQuote(personal)} && printf x > workers.yml`).reason, expected);
      assert.match(shell(`cd ${shellQuote(personal)} && rm automations.d/*.yml`).reason, expected);
    });

    test("Workers can read exception files but cannot write any known exception or claims path", () => {
      const home = path.join(directory, "home");
      const customConfig = path.join(directory, "xdg-config");
      const customState = path.join(directory, "xdg-state");
      const overrideState = path.join(directory, "awb-state");
      const notes = path.join(home, "notes.txt");
      const redirectedState = path.join(customState, "agent-workbench");
      const redirectedClaims = path.join(redirectedState, "exception-claims");
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(redirectedClaims, { recursive: true });
      fs.writeFileSync(notes, "notes");
      const workerEnv = { ...env, HOME: home, USERPROFILE: home, T3CODE_THREAD_ID: writer };
      const expected = /cannot change the AWB exception configuration or claims/;
      for (const [config, state, override, configRoot, stateRoot] of [
        ["", "", "", path.join(home, ".config"), path.join(home, ".local", "state")],
        [customConfig, customState, "", customConfig, customState],
        [customConfig, customState, overrideState, customConfig, overrideState],
        ["relative-config", "relative-state", "relative-awb-state", path.join(home, ".config"), path.join(home, ".local", "state")],
      ]) {
        const hookEnv = { ...workerEnv, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, AGENT_WORKBENCH_STATE_HOME: override };
        const exceptions = path.join(configRoot, "agent-workbench", "exceptions.yml");
        const claims = path.join(stateRoot, "agent-workbench", "exception-claims");
        const claim = path.join(claims, "v1", "sample", "1");
        const shell = (CommandLine) => antigravity({ name: "run_command", args: { CommandLine, Cwd: home } }, hookEnv);
        for (const command of [
          `printf x > ${shellQuote(exceptions)}`, `mkdir -p ${shellQuote(claim)}`, `rm -rf ${shellQuote(claims)}`,
        ]) assert.match(shell(command).reason, expected, command);
        for (const target of [exceptions, claim]) {
          assert.match(antigravity(edit("write_to_file", target), hookEnv).reason, expected, target);
        }
        assert.deepEqual(shell(`cat ${shellQuote(exceptions)}`), { decision: "allow" });
        assert.deepEqual(shell(`ls ${shellQuote(claims)}`), { decision: "allow" });
        assert.deepEqual(shell("touch exceptions.yml"), { decision: "allow" });
        assert.deepEqual(shell(`touch ${shellQuote(claims + "-notes")}`), { decision: "allow" });
        if (state === customState) {
          assert.deepEqual(shell(`cp ${shellQuote(notes)} ${shellQuote(redirectedState)}`), { decision: "allow" });
          assert.match(shell(`cp ${shellQuote(notes)} ${shellQuote(redirectedClaims)}`).reason, expected);
        }
        const candidates = [
          path.join(home, ".config", "agent-workbench", "exceptions.yml"),
          path.join(home, ".local", "state", "agent-workbench", "exception-claims"),
          path.isAbsolute(config) && path.join(config, "agent-workbench", "exceptions.yml"),
          ...[state, override].filter((root) => path.isAbsolute(root))
            .map((root) => path.join(root, "agent-workbench", "exception-claims")),
        ].filter(Boolean);
        for (const target of candidates) {
          assert.match(shell(`touch ${shellQuote(target)}`).reason, expected, target);
        }
        if (state === "relative-state") {
          for (const target of ["relative-config/agent-workbench/exceptions.yml",
            "relative-state/agent-workbench/exception-claims", "relative-awb-state/agent-workbench/exception-claims"]) {
            assert.deepEqual(shell(`touch ${shellQuote(path.join(home, target))}`), { decision: "allow" });
          }
        }
      }
    });

    test("protected destinations compare case and Unicode spelling by platform", () => {
      const home = path.join(directory, "home");
      const config = path.join(directory, "Caf\u00e9");
      const state = path.join(directory, "xdg-state");
      const stateDestination = path.join(state, "agent-workbench");
      fs.mkdirSync(stateDestination, { recursive: true });
      fs.writeFileSync(path.join(directory, "EXCEPTION-CLAIMS"), "claims");
      fs.writeFileSync(path.join(directory, "notes.txt"), "notes");
      const hookEnv = { ...env, HOME: home, USERPROFILE: home, T3CODE_THREAD_ID: writer,
        XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, AGENT_WORKBENCH_STATE_HOME: "" };
      const shell = (CommandLine) => antigravity({ name: "run_command", args: { CommandLine, Cwd: directory } }, hookEnv);
      const exceptionDenial = /cannot change the AWB exception configuration or claims/;
      const jobDenial = /cannot change the installed one-shot job policy/;
      const configAlias = path.join(directory, "CAFE\u0301", "AGENT-WORKBENCH", "EXCEPTIONS.YML");
      const editException = antigravity(edit("write_to_file", configAlias), hookEnv);
      const jobGlob = shell(`rm -rf ${shellQuote(path.join(home, ".local/state/agent-workbench/ONE-SHOT-CLAIM*"))}`);
      const copy = shell("cp EXCEPTION-CLAIMS xdg-state/agent-workbench");
      if (windows || process.platform === "darwin") {
        assert.match(editException.reason, exceptionDenial);
        assert.match(jobGlob.reason, jobDenial);
        assert.match(copy.reason, exceptionDenial);
      } else {
        for (const result of [editException, jobGlob, copy]) assert.deepEqual(result, { decision: "allow" });
      }
      assert.deepEqual(shell("cp notes.txt xdg-state/agent-workbench"), { decision: "allow" });
    });

    test("Manager work approval does not authorize edits to exception files", () => {
      const config = path.join(directory, "xdg-config");
      const managerEnv = { ...env, XDG_CONFIG_HOME: config };
      const exceptions = path.join(config, "agent-workbench", "exceptions.yml");
      const expected = /cannot change the AWB exception configuration or claims/;
      const approved = { lastUserInput: approval };
      assert.match(antigravity(edit("write_to_file", exceptions), managerEnv, approved).reason, expected);
      const run = { name: "run_command", args: { CommandLine: `tee ${shellQuote(exceptions)}` } };
      assert.match(antigravity(run, managerEnv, approved).reason, expected);
      assert.deepEqual(antigravity(edit("write_to_file", path.join(path.dirname(exceptions), "workers.yml")),
        managerEnv, approved), { decision: "allow" });
    });

    test("a hook configured for another home protects that home's bootstrap, policies, and claims", () => {
      const selected = path.join(directory, "selected");
      const state = path.join(selected, ".local/state/agent-workbench");
      const selectedWorkers = path.join(state, "workers.json");
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(selectedWorkers, JSON.stringify(bundle));
      const hookEnv = { ...process.env, ...env, T3CODE_THREAD_ID: writer,
        HOME: path.join(directory, "login-home"), USERPROFILE: path.join(directory, "login-home"),
        XDG_CONFIG_HOME: path.join(directory, "xdg-config"), XDG_STATE_HOME: "", AGENT_WORKBENCH_STATE_HOME: "",
      };
      for (const target of [selectedWorkers, path.join(state, "one-shot-claims/example"),
        path.join(selected, ".config/agent-workbench/operator.json"),
        path.join(selected, ".config/agent-workbench/workers.yml"),
        path.join(selected, ".agents/skills/orchestrate-harnesses/workers.yml")]) {
        const result = run(JSON.stringify({ toolCall: edit("write_to_file", target) }), {
          env: hookEnv, args: ["--workers", selectedWorkers, "--host", "antigravity"],
        });
        assert.match(JSON.parse(result.stdout).reason, /cannot change the installed one-shot job policy/, target);
      }
      for (const target of [path.join(selected, ".config/agent-workbench/exceptions.yml"),
        path.join(state, "exception-claims/v1/sample/1")]) {
        const command = `*** Begin Patch\n*** Add File: ${target}\n+content\n*** End Patch`;
        const result = run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "apply_patch",
          session_id: "worker-patch", tool_input: { command } }), {
          env: hookEnv, args: ["--host", "codex", "--workers", selectedWorkers],
        });
        assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason,
          /cannot change the AWB exception configuration or claims/, target);
      }
    });

    test("Worker policy writes resolve a directory link before POSIX parent traversal", (t) => {
      const home = path.join(directory, "home");
      const nested = path.join(home, ".agents/skills/example-workbench/workers.d/nested");
      const alias = path.join(directory, "linked-directory");
      fs.mkdirSync(nested, { recursive: true });
      try {
        fs.symlinkSync(nested, alias, windows ? "junction" : "dir");
      } catch (error) {
        if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
        return t.skip(`symlinks unavailable: ${error.code}`);
      }
      const workerEnv = { ...env, HOME: home, USERPROFILE: home, T3CODE_THREAD_ID: writer };
      const target = windows ? path.join(alias, "example.yml") : `${alias}/../example.yml`;
      assert.match(antigravity(edit("write_to_file", target), workerEnv).reason, /cannot change the installed one-shot job policy/);
    });

    test("Worker policy writes resolve a dangling file link", (t) => {
      const home = path.join(directory, "home");
      const target = path.join(home, ".agents/skills/example-workbench/automations.d/new.yml");
      const alias = path.join(directory, "linked-file");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.symlinkSync(windows ? target : path.relative(directory, target), alias, "file");
      } catch (error) {
        if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
        return t.skip(`symlinks unavailable: ${error.code}`);
      }
      const workerEnv = { ...env, HOME: home, USERPROFILE: home, T3CODE_THREAD_ID: writer };
      assert.match(antigravity(edit("write_to_file", alias), workerEnv).reason, /cannot change the installed one-shot job policy/);
    });

    test("Antigravity Managers can use eight counted work calls and are blocked on the ninth", () => {
      const run = (command) => ({ name: "run_command", args: { CommandLine: command } });
      for (const [index, command] of compoundGoalCommands.entries()) {
        assert.equal(antigravity(run(command), env, { lastUserInput: `Goal check ${index}` }).decision, "deny", command);
      }
      const turn = { lastUserInput: "Record weekly goals." };
      for (let index = 0; index < 8; index++) assert.deepEqual(antigravity(run("pwd"), env, turn), { decision: "allow" });
      const ninth = antigravity(run("pwd"), env, turn);
      assert.equal(ninth.decision, "deny");
      assert.match(ninth.reason, /The ninth counted work call \(run_command\)/);
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
      assert.match(antigravity(run(goalCommand), { ...env, T3CODE_THREAD_ID: child }).reason, readOnlyDenial);
    });

    test("Antigravity advisory turn caps allow overages with a native reason warning", () => {
      setManagerTurnCapMode("advisory");
      const run = (promptText) => antigravity(
        { name: "run_command", args: { CommandLine: "pwd" } }, env, { lastUserInput: promptText });
      const promptText = "Advisory Manager cap.";
      for (let index = 0; index < 8; index++) assert.deepEqual(run(promptText), { decision: "allow" });
      assert.deepEqual(run(promptText), {
        decision: "allow",
        reason: "Manager turn cap exceeded: 9 counted calls; limit 8 for Antigravity.",
      });
    });

    test("Antigravity checkpoint add is uncounted while other checkpoint commands count", () => {
      const run = (command, thread = manager, promptText = "Record status.") => antigravity(
        { name: "run_command", args: { CommandLine: command } }, { ...env, T3CODE_THREAD_ID: thread },
        { lastUserInput: promptText });
      const [checkpoint] = checkpointCommands;
      for (const command of checkpointCommands) {
        assert.deepEqual(run(command), { decision: "allow" }, command);
      }
      assert.equal(run(checkpointWithComma).decision, windows ? "deny" : "allow");
      for (const command of rejectedCheckpointCommands) {
        const result = run(command);
        assert.equal(result.decision, "deny", command);
        assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint", command);
      }
      for (let index = 0; index < 8; index++) {
        assert.deepEqual(run("ostrom checkpoint list", manager, "Checkpoint budget."), { decision: "allow" });
      }
      const overBudget = run("ostrom checkpoint list", manager, "Checkpoint budget.");
      assert.equal(overBudget.decision, "deny");
      assert.match(overBudget.reason, /ninth counted work call/);

      const budget = "Escalation budget.";
      assert.deepEqual(run(escalationJson, manager, budget), { decision: "allow" });
      for (let index = 0; index < 7; index++) assert.deepEqual(run("pwd", manager, budget), { decision: "allow" });
      assert.equal(run("pwd", manager, budget).decision, "deny");
      assert.deepEqual(run(escalationJson, manager, budget), { decision: "allow" });
      const legacyEscalation = "agent-workbench escalate --json --kind alert --summary Status";
      assert.equal(run(legacyEscalation, manager, budget).decision, "deny");

      for (const thread of [child, writer, "thread-unenrolled"]) {
        assert.equal(run(checkpoint, thread).decision, "deny", thread);
        assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint", thread);
      }
    });

    test("Antigravity Managers can record named Ostrom bookkeeping at the call limit", () => {
      const run = (command, promptText) => antigravity(
        { name: "run_command", args: { CommandLine: command } }, env, { lastUserInput: promptText });
      const threadHash = createHash("sha256").update(manager).digest("hex");
      const state = path.join(path.dirname(enrolment), "manager-turns", `antigravity-${threadHash}.json`);
      const commands = windows ? windowsOstromBookkeepingCommands : ostromBookkeepingCommands;
      for (const [index, command] of commands.entries()) {
        const turn = `Ostrom bookkeeping ${index}.`;
        for (let count = 0; count < 8; count++) assert.deepEqual(run("pwd", turn), { decision: "allow" });
        assert.deepEqual(run(command, turn), { decision: "allow" }, command);
        assert.equal(JSON.parse(fs.readFileSync(state, "utf8")).count, 8, command);
        assert.match(run("pwd", turn).reason, /ninth counted work call/);
      }
      const turn = "Adjacent Ostrom command boundary.";
      for (let count = 0; count < 8; count++) assert.deepEqual(run("pwd", turn), { decision: "allow" });
      for (const command of adjacentOstromCommands) {
        assert.equal(run(command, turn).decision, "deny", command);
      }
      if (windows) {
        const ambiguous = "ostrom decision create --recommendation 'Use --socket=other.sock here'";
        assert.equal(run(ambiguous, turn).decision, "deny", ambiguous);
      }
    });

    test("ACP file tools and native state changes require Manager approval and are denied to read-only Workers", () => {
      const readOnly = { ...env, T3CODE_THREAD_ID: child };
      const memory = path.join(os.homedir(), ".claude/projects/example/memory/notes.md");
      const fileEdits = ["write_file", "edit_file", "create_file", "delete_file", "file_delete", "client_edit_file"].map((name) => ({
        name, args: { Path: "/workspace/src/file.mjs", TargetFile: memory },
      }));
      const stateChanges = [
        { name: "manage_task", args: { Action: "send_input", TaskId: "task", Input: "continue" } },
        { name: "manage_task", args: { Action: "kill", TaskId: "task" } },
        { name: "manage_subagents", args: { Action: "kill", ConversationIds: ["agent"] } },
        { name: "manage_subagents", args: { Action: "kill_all" } },
      ];
      for (const tool of [...fileEdits, ...stateChanges]) {
        const unapproved = antigravity(tool, env, { lastUserInput: "Inspect the workspace." });
        assert.equal(unapproved.decision, "deny", tool.name);
        assert.match(unapproved.reason, /Manager work approval/, tool.name);
        assert.deepEqual(antigravity(tool, env, { lastUserInput: approval }), { decision: "allow" }, tool.name);
        const worker = antigravity(tool, readOnly, { lastUserInput: approval });
        assert.equal(worker.decision, "deny", tool.name);
        assert.match(worker.reason, readOnlyDenial, tool.name);
      }
    });

    test("Antigravity native schedule is denied to Managers and Workers", () => {
      const schedule = { name: "schedule", args: { DurationSeconds: 60, Prompt: "Continue the task" } };
      assert.equal(antigravity(schedule, env).decision, "deny");
      assert.equal(antigravity(schedule, { ...env, T3CODE_THREAD_ID: writer }).decision, "deny");
      assert.deepEqual(denialEntries().slice(-2).map(({ host, tool, rule, role }) => ({ host, tool, rule, role })), [
        { host: "antigravity", tool: "schedule", rule: "schedule", role: "manager" },
        { host: "antigravity", tool: "schedule", rule: "worker-automation", role: "worker" },
      ]);
    });

    test("Antigravity management tools gate missing, unknown, differently cased, and ambiguous actions", () => {
      const readOnly = { ...env, T3CODE_THREAD_ID: child };
      const inspect = { lastUserInput: "Inspect the workspace." };
      for (const name of ["manage_task", "manage_subagents"]) {
        for (const args of [{}, { Action: "future_action" }, { Action: "LIST" }, { action: "KILL" },
          { Action: "list", action: "kill" }]) {
          const tool = { name, args };
          const label = `${name} ${JSON.stringify(args)}`;
          assert.match(antigravity(tool, env, inspect).reason, /Manager work approval/, label);
          assert.match(antigravity(tool, readOnly, { lastUserInput: approval }).reason, readOnlyDenial, label);
          assert.deepEqual(antigravity(tool, env, { lastUserInput: approval }), { decision: "allow" }, label);
        }
      }
    });

    test("ACP and CLI read tools remain available", () => {
      const readOnly = { ...env, T3CODE_THREAD_ID: child };
      for (const name of ["read_file", "list_directory", "search_directory", "find_file", "view_file", "list_dir",
        "find_by_name", "grep_search", "read_url_content"]) {
        const tool = { name, args: {} };
        assert.deepEqual(antigravity(tool, env, { lastUserInput: `Inspect with ${name}.` }), { decision: "allow" }, name);
        assert.deepEqual(antigravity(tool, readOnly), { decision: "allow" }, name);
      }
      const prompt = { lastUserInput: "Check task progress." };
      const read = { name: "view_file", args: {} };
      for (let i = 0; i < 8; i++) assert.deepEqual(antigravity(read, env, prompt), { decision: "allow" });
      for (const tool of [{ name: "manage_task", args: { Action: "list" } },
        { name: "manage_task", args: { Action: "status", TaskId: "task" } }, { name: "manage_subagents", args: { Action: "list" } }]) {
        assert.deepEqual(antigravity(tool, env, prompt), { decision: "allow" }, tool.name);
        assert.deepEqual(antigravity(tool, readOnly), { decision: "allow" }, tool.name);
      }
      const ninth = antigravity(read, env, prompt);
      assert.equal(ninth.decision, "deny");
      assert.match(ninth.reason, /The ninth counted work call \(view_file\)/);
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
    });

    test("image output requires approval and has no memory-path exception", () => {
      const image = { name: "generate_image", args: { ImageName: "example" } };
      assert.match(antigravity(image, env).reason, /Manager work approval/);
      assert.deepEqual(antigravity(image, env, { lastUserInput: approval }), { decision: "allow" });
      assert.match(antigravity(image, { ...env, T3CODE_THREAD_ID: child }).reason, readOnlyDenial);
    });

    test("Antigravity resolves Worker access and blocks edits when identity cannot be resolved", () => {
      const workerCall = (thread, tool) => antigravity(tool, { ...env, T3CODE_THREAD_ID: thread }, { lastUserInput: approval });
      for (const name of ["write_to_file", "replace_file_content", "multi_replace_file_content", "generate_image"]) {
        assert.match(workerCall(child, edit(name)).reason, readOnlyDenial);
        assert.deepEqual(workerCall(writer, edit(name)), { decision: "allow" });
        for (const unknown of ["", "thread-no-row", "thread-other-relation", "thread-wrong-provider", "thread-unenrolled"]) {
          assert.match(workerCall(unknown, edit(name)).reason, readOnlyDenial, unknown);
        }
      }
      const shell = (command) => ({ name: "run_command", args: { CommandLine: command } });
      for (const command of shellWrites) assert.match(workerCall(child, shell(command)).reason, readOnlyDenial);
      for (const command of shellReads) assert.deepEqual(workerCall(child, shell(command)), { decision: "allow" }, command);
      assert.deepEqual(workerCall(writer, shell(shellWrites[0])), { decision: "allow" });
    });

    test("read-only Antigravity Workers cannot run unparseable shell commands", () => {
      const readOnly = { ...env, T3CODE_THREAD_ID: child };
      const run = (CommandLine) => antigravity({ name: "run_command", args: { CommandLine } }, readOnly);
      const result = run("cat > f <<EOF\nit's\nEOF");
      assert.equal(result.decision, "deny");
      assert.match(result.reason, readOnlyDenial);
      assert.deepEqual(run("git status"), { decision: "allow" });
    });

    test("read-only Antigravity Workers retain the v0.2.55 shell and Codex dispatch checks", () => {
      const readOnly = { ...env, T3CODE_THREAD_ID: child };
      const run = (CommandLine) => antigravity({ name: "run_command", args: { CommandLine } }, readOnly);
      assert.deepEqual(run("git status"), { decision: "allow" });
      assert.deepEqual(run("codex exec -m gpt-6.2-sol -s read-only 'Review.'"), { decision: "allow" });
      assert.deepEqual(run("codex exec -m gpt-6.2-sol -s read-only -c model_reasoning_effort=low 'Review.'"), { decision: "allow" });
      assert.deepEqual(run("codex exec -m gpt-6-luna -c sandbox_mode=danger-full-access 'Review.'"), { decision: "allow" });
      assert.match(run("git status > report").reason, readOnlyDenial);
      assert.match(run(readOnlyCodexCommands[2]).reason, readOnlyDenial);
      assert.match(run("codex exec 'Review.'").reason, /Set an explicit Worker model/);
    });

    test("Antigravity Manager read-only Codex dispatches count toward the eight-call limit", () => {
      const prompt = { lastUserInput: "Review the change." };
      const run = (CommandLine) => antigravity({ name: "run_command", args: { CommandLine } }, env, { ...prompt, cwd: directory });
      for (const command of readOnlyCodexCommands) assert.deepEqual(run(command), { decision: "allow" }, command);
      for (let i = 0; i < 5; i++) assert.deepEqual(run("git status"), { decision: "allow" });
      const ninth = run(readOnlyCodexCommands[0]);
      assert.equal(ninth.decision, "deny");
      assert.match(ninth.reason, /The ninth counted work call/);
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
    });

    test("T3-delegated Claude and Codex sessions can resolve tier without native subagent fields", () => {
      const hookEnv = { ...process.env, ...env, AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state") };
      const session_id = "t3-child";
      for (const [host, tool_name] of [["claude", "Edit"], ["codex", "apply_patch"]]) {
        const args = ["--host", host, "--workers", workers];
        const event = JSON.stringify({ hook_event_name: "PreToolUse", tool_name, session_id });
        const call = (thread, payload = event) => run(payload, { env: { ...hookEnv, T3CODE_THREAD_ID: thread }, args });
        call(writer, JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id, prompt: "Role: Worker\nEdit the file." }));
        assert.equal(call(writer).stdout, "");
        const output = call(child).stdout;
        assert.ok(output, `expected a denial from the ${host} hook`);
        assert.match(JSON.parse(output).hookSpecificOutput.permissionDecisionReason, readOnlyDenial);
      }
    });

    test("a routine resolved Worker call allows without creating Manager state", () => {
      const state = path.join(directory, "state/agent-workbench/manager-turns");
      const worker = { ...env, T3CODE_THREAD_ID: child };
      assert.equal(fs.existsSync(state), false);
      assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine: "git status --short" } }, worker), {
        decision: "allow",
      });
      assert.equal(fs.existsSync(state), false);
    });

    test("a policy error after resolving the role returns an Antigravity denial", () => {
      assert.deepEqual(antigravity(edit("write_to_file", { toString: null }), env), {
        decision: "deny", reason: "Could not evaluate the Antigravity tool policy.",
      });
    });

    test("the ninth work call is blocked until lastUserInput changes", () => {
      const read = { name: "view_file", args: { AbsolutePath: "/workspace/file.mjs" } };
      const prompt = { lastUserInput: "Review this." };
      for (let i = 0; i < 8; i++) assert.deepEqual(antigravity(read, env, prompt), { decision: "allow" });
      fs.writeFileSync(path.join(env.T3CODE_HOME, "userdata/environment-id"), "env-1\n");
      const sent = antigravity(call("t3_thread_send", sendInput("any-target", "queue")), env, prompt);
      assert.equal(sent.decision, "allow");
      assert.equal(sent.overwrite.clientRequestId, / id=(\S+)/.exec(sent.overwrite.message)[1]);
      const ninth = antigravity(read, env, prompt);
      assert.equal(ninth.decision, "deny");
      assert.match(ninth.reason, /The ninth counted work call \(view_file\)/);
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
      assert.deepEqual(antigravity(read, env, { lastUserInput: "Review the next file." }), { decision: "allow" });
    });

    test("native Antigravity run identity starts a fresh count for repeated prompts", () => {
      const db = new DatabaseSync(database);
      db.exec(`CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, ordinal INTEGER NOT NULL
      )`);
      const insert = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)");
      insert.run("run-one", manager, "running", 1);
      insert.run("queued-run", manager, "queued", 2);
      db.close();

      const read = { name: "view_file", args: { AbsolutePath: "/workspace/file.mjs" } };
      const prompt = { lastUserInput: "Review this." };
      for (let i = 0; i < 8; i++) assert.deepEqual(antigravity(read, env, prompt), { decision: "allow" });
      const ninth = antigravity(read, env, prompt);
      assert.equal(ninth.decision, "deny");
      assert.match(ninth.reason, /The ninth counted work call/);

      const update = new DatabaseSync(database);
      update.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ?").run("run-one");
      update.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)").run("run-two", manager, "running", 3);
      update.close();
      assert.deepEqual(antigravity(read, env, prompt), { decision: "allow" });
      assert.deepEqual(antigravity(read, env, { lastUserInput: "Review the next file." }), { decision: "allow" });
    });

    test("an enrolled Antigravity observer skips only the work count", () => {
      configureObservers(manager);
      const prompt = { lastUserInput: "Inspect the workspace." };
      const read = { name: "view_file", args: { AbsolutePath: "/workspace/file.mjs" } };
      for (let index = 0; index < 9; index++) assert.deepEqual(antigravity(read, env, prompt), { decision: "allow" });
      assert.match(antigravity(edit(), env, prompt).reason, /Manager work approval/);
      const run = (CommandLine) => antigravity({ name: "run_command", args: { CommandLine } }, env, prompt);
      assert.match(run("git worktree add task main").reason, /local main branch is protected/);
      assert.match(run("while true; do sleep 1; done").reason, /Sleep loops are disabled/);
      assert.equal(antigravity(call("schedule_task", { enabled: true }), env, prompt).decision, "deny");
    });

    test("Antigravity Manager sends to Chief retain queue mode and enforce the inbox", () => {
      configureChief({ environment: "chief-env", thread: "chief-thread" });
      fs.writeFileSync(path.join(env.T3CODE_HOME, "userdata/environment-id"), "local-env\n");
      const sendToChief = (kind) => antigravity(call("t3_thread_send", {
        environmentId: "chief-env", threadId: "chief-thread", mode: "queue",
        message: `Lane update.\n\n-- WB_MSG kind=${kind} re=none`,
      }), env);
      assert.equal(sendToChief("status").decision, "deny");
      const alert = sendToChief("alert");
      assert.equal(alert.decision, "allow");
      assert.deepEqual(Object.keys(alert.overwrite), ["message", "clientRequestId"]);
      assert.match(alert.overwrite.message, /kind=alert/);
    });

    test("Workers cannot configure threads, start automation, or use a browser except status", () => {
      const worker = { ...env, T3CODE_THREAD_ID: child };
      for (const tool of [call("t3_thread_configure", { modelSelection: { model: "gpt-6-luna" } }),
        call("t3_thread_configure"), call("create_threads"), call("watch_pull_request", { threadId: child }),
        { name: "run_command", args: { CommandLine: "crontab -e" } }, call("preview_open"), call("t3_preview_close")]) {
        assert.equal(antigravity(tool, worker).decision, "deny", tool.name);
      }
      assert.deepEqual(antigravity(call("preview_status"), worker), { decision: "allow" });
      assert.deepEqual(antigravity(call("preview_open"), env), { decision: "allow" });
    });

    test("only the Antigravity Manager can request a secret", () => {
      const secret = call("request_secret");
      assert.deepEqual(antigravity(secret, env), { decision: "allow" });
      for (const thread of [child, writer, "thread-unenrolled"]) {
        const result = antigravity(secret, { ...env, T3CODE_THREAD_ID: thread });
        assert.equal(result.decision, "deny", thread);
        assert.match(result.reason, /Report which secret is needed to your Manager/);
        assert.equal(denialEntries().at(-1).rule, "worker-secret");
      }
    });

    test("Antigravity Workers can list environments, and only enrolled Managers can link or unlink them", () => {
      const mutations = ["t3_environment_link", "t3_environment_unlink"]
        .flatMap((name) => [call(name), { name, args: {} }]);
      for (const mutation of mutations) {
        assert.deepEqual(antigravity(mutation, env), { decision: "allow" }, mutation.name);
      }
      for (const thread of [child, writer, "thread-unenrolled"]) {
        const worker = { ...env, T3CODE_THREAD_ID: thread };
        for (const mutation of mutations) {
          const result = antigravity(mutation, worker);
          assert.equal(result.decision, "deny", `${thread} ${mutation.name}`);
          assert.match(result.reason, /Report the needed machine to your Manager/);
          assert.equal(denialEntries().at(-1).rule, "worker-environment-link");
        }
        assert.deepEqual(antigravity(call("t3_environment_links"), worker), { decision: "allow" });
      }
    });

    test("Antigravity Worker sends to configured Managers and a T3 parent require queue mode", () => {
      fs.writeFileSync(path.join(env.T3CODE_HOME, "userdata/environment-id"), "env-1\n");
      const sendTool = (thread, name = "mcp_t3-code_t3_thread_send") => (args) =>
        antigravity({ name, args }, { ...env, T3CODE_THREAD_ID: thread });
      const worker = sendTool(child);
      configureChief(sendChief, [sendPeer]);
      for (const target of [sendPeer, sendChief.thread]) assertWorkerSendModes(worker, target);
      for (const mode of [undefined, "auto", "steer"]) assertSendAllowed(sendTool(manager)(sendInput(sendPeer, mode)), mode);
      configureChief(sendChief, []);
      assertWorkerSendModes(worker, manager);
      assertWorkerSendModes(sendTool(child, "t3_thread_send"), manager);
    });

    test("Antigravity bot browser grants reset without releasing the profile binding", () => {
      configureBrowser();
      const open = call("preview_open", { profileId: BOT, url: BOT_URL, reuseExistingTab: false });
      const granted = { lastUserInput: `${APPROVED}\n${BROWSER_TASK}` };
      assert.match(antigravity(open, env).reason, /needs a Browser task grant/);
      assert.deepEqual(antigravity(open, env, granted), { decision: "allow" });
      assert.match(antigravity(call("preview_evaluate"), env, granted).reason, /Script evaluation is blocked/);
      assert.match(antigravity(call("preview_open"), env, { lastUserInput: "Next task." }).reason, /needs a Browser task grant/);
    });

    test("registered schedule creation is restricted to the enrolled Manager on that thread", () => {
      const schedule = { type: "interval", everyMs: 60000 };
      const input = { title: "Daily review", prompt: "Review updates.", schedule, bindToCurrentThread: true };
      const overlay = path.join(directory, "schedule-workers.yml");
      const promptUpdate = { scheduledTaskId: "interval-task", prompt: "Review the current health report." };
      const scheduleUpdate = { scheduledTaskId: "cadence-task", schedule: { type: "interval", everyMs: 7200000 } };
      fs.writeFileSync(overlay, JSON.stringify({ policy: { schedules: [{
        name: input.title, thread: manager, schedule, task_id: promptUpdate.scheduledTaskId,
      }, { name: input.title, thread: manager, schedule: scheduleUpdate.schedule, task_id: scheduleUpdate.scheduledTaskId }] } }));
      fs.writeFileSync(workers, JSON.stringify(workerBundle(WORKERS, [overlay])));
      assert.deepEqual(antigravity(call("schedule_task", input), env), { decision: "allow" });
      assert.deepEqual(antigravity(call("schedule_task", promptUpdate), env), { decision: "allow" });
      assert.deepEqual(antigravity(call("schedule_task", scheduleUpdate), env), { decision: "allow" });
      assert.equal(antigravity(call("schedule_task", { ...input, title: "Other review" }), env).decision, "deny");
      const worker = { ...env, T3CODE_THREAD_ID: child };
      assert.equal(antigravity(call("schedule_task", input), worker).decision, "deny");
      assert.equal(antigravity(call("schedule_task", promptUpdate), worker).decision, "deny");
      assert.equal(antigravity(call("schedule_task", scheduleUpdate), worker).decision, "deny");
      assert.deepEqual(antigravity(call("schedule_task", { scheduledTaskId: "existing", enabled: false }), worker), { decision: "allow" });
    });
  });

  test("Antigravity resolves shipped non-provider tiers like other hosts but denies unknown models", () => {
    const task = "Review this change.";
    const sonnet = bundle.profiles.codex.tiers.sonnet.model;
    const delegate = (target) => antigravity({ name: "mcp_t3-code_delegate_task", args: { task, target } });
    for (const target of [
      { providerInstanceId: "codex", model: "gpt-6-luna" },
      { providerInstanceId: "codex", model: "luna" },
      { providerInstanceId: "codex", model: "codex/gpt-6-luna[1m]" },
      { providerInstanceId: "claudeAgent", model: sonnet },
    ]) {
      assert.deepEqual(delegate(target), { decision: "allow", overwrite: { task: `Role: Worker\n${task}` } });
    }
    const denied = delegate({ providerInstanceId: "codex", model: "unlisted" });
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /match a configured Worker tier/);
    assert.equal(denied.overwrite, undefined);
    const approvedUnsupported = antigravity({ name: "mcp_t3-code_delegate_task", args: {
      task: `${task}\nL3 approval: https://example.test/a`,
      target: { providerInstanceId: "codex", model: "gpt-6.2-astra" },
    } });
    assert.equal(approvedUnsupported.decision, "deny");
    assert.match(approvedUnsupported.reason, /match a configured Worker tier/);
  });

  test("Antigravity requires explicit native Codex Sol effort and still stamps the brief", () => {
    const task = "Review this change.";
    const target = { providerInstanceId: "codex", model: bundle.profiles.codex.tiers.sol.model };
    const delegate = (options) => antigravity({ name: "mcp_t3-code_delegate_task", args: { task, target: { ...target, options } } });
    const denied = delegate();
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /set target.options.reasoningEffort to "medium"/);
    assert.deepEqual(delegate({ reasoningEffort: "high" }), { decision: "allow", overwrite: { task: `Role: Worker\n${task}` } });
  });

  test("Antigravity stamps exact T3 delegation and ignores toolSummary", () => {
    bundle.profile = null;
    bundle.base.tiers.remote = { provider: "example-provider", model: "catalog/example-model", access: "read-only" };
    bundle.base.ladder[0].tiers.push("remote");
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const target = { providerInstanceId: "example-provider", model: "catalog/example-model" };
    const delegate = (args) => antigravity({ name: "mcp_t3-code_delegate_task", args: { task: "Review this change.", target, ...args } });
    const stamped = readOnlyTask;
    const allow = { decision: "allow", overwrite: { task: stamped } };
    assert.deepEqual(delegate({}), allow);
    assert.deepEqual(delegate({ toolSummary: "Reviewing the change" }), allow);
    assert.deepEqual(delegate({ task: stamped }), { decision: "allow" });
    for (const unmatched of [{ ...target, model: "unlisted" }, { model: "unlisted" }, { ...target, providerInstanceId: "other-provider" }]) {
      const denied = delegate({ target: unmatched });
      assert.equal(denied.decision, "deny");
      assert.match(denied.reason, unmatched.providerInstanceId === target.providerInstanceId
        ? /exactly match a configured Worker model/ : /match a configured Worker tier/);
      assert.equal(denied.overwrite, undefined);
    }
    assert.match(delegate({ target: { model: target.model } }).reason, /Set target\.providerInstanceId/);
    assert.match(delegate({ isolation: "worktree" }).reason, /does not allow worktree isolation/);
  });

  test("Antigravity delegation keeps ladder approval separate from toolSummary", () => {
    bundle.profile = null;
    bundle.base.tiers.remote = { provider: "example-provider", model: "catalog/example-model", stamp: "Only edit assigned files." };
    bundle.base.ladder[2].tiers.push("remote");
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const approval = "L3 approval: https://example.test/approval";
    const delegate = (task) => antigravity({ name: "mcp_t3-code_delegate_task", args: {
      task, target: { providerInstanceId: "example-provider", model: "catalog/example-model" }, toolSummary: approval,
    } });
    const denied = delegate("Fix this issue.");
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /needs the user's approval/);
    const task = `Fix this issue.\n${approval}`;
    assert.deepEqual(delegate(task), { decision: "allow", overwrite: { task: `Role: Worker\nOnly edit assigned files.\n${task}` } });
    bundle.base.ladder[2].tiers.pop();
    assert.ok(!bundle.base.tiers.remote.opt_in);
    fs.writeFileSync(workers, JSON.stringify(bundle));
    assert.match(delegate("Fix this issue.").reason, /not in the ladder/);
    bundle.base.tiers.remote.opt_in = true;
    fs.writeFileSync(workers, JSON.stringify(bundle));
    assert.deepEqual(delegate("Fix this issue."), {
      decision: "allow", overwrite: { task: "Role: Worker\nOnly edit assigned files.\nFix this issue." },
    });
  });

  test("Antigravity overwrites only the message for a stampable T3 send", () => {
    const env = t3Env("thread-a0000006");
    const send = (message, hookEnv) => antigravity({ name: "mcp_t3-code_t3_thread_send", args: {
      threadId: "peer", mode: "auto", message, toolSummary: "Sending an update",
    } }, hookEnv);
    const message = "Done.\n-- WB_MSG kind=result re=previous";
    const result = send(message, env);
    assert.match(result.overwrite.message,
      new RegExp(String.raw`^Done\.\n-- WB_MSG from=env-1\/thread-a0000006 kind=result sent=\S+ id=${sampleMessageRef("a0000006", "1")} re=previous$`));
    assert.deepEqual(result, { decision: "allow", overwrite: { message: result.overwrite.message } });
    assert.deepEqual(send("No footer.", env), { decision: "allow" });
    assert.deepEqual(send(message, { ...env, T3CODE_THREAD_ID: "" }), { decision: "allow" });
    fs.writeFileSync(counterPath(env.T3CODE_THREAD_ID), "invalid counter");
    assert.deepEqual(send(message, env), {
      decision: "deny", reason: "Could not evaluate the Antigravity tool policy.",
    }, "a corrupt footer counter denies the send rather than letting it proceed unstamped");
  });

  test("Antigravity denies only the targeted native delegation tools", () => {
    for (const name of ["invoke_subagent", "define_subagent", "swarm", "run_workflow"]) {
      const result = antigravity({ name, args: {} });
      assert.equal(result.decision, "deny", name);
      assert.match(result.reason, /skip the Worker ladder; dispatch Workers with T3 delegate_task/);
    }
    for (const tool of [
      { name: "manage_subagents", args: { Action: "list", toolSummary: "Listing subagents" } },
      { name: "mcp_t3-code_pull_request_read", args: { toolSummary: "Checking status" } },
    ]) {
      assert.deepEqual(antigravity(tool), { decision: "allow" });
    }
  });

  test("Antigravity retains empty successful output on invalid hook JSON", () => {
    assert.equal(run("{invalid", { args: ["--host", "antigravity"] }).stdout, "");
  });

  test("Antigravity logs the workspace lane when a denied command supplies a different cwd", () => {
    const result = antigravity({
      name: "run_command", args: { CommandLine: "gh run watch 123", Cwd: path.join(directory, "Other Checkout") },
    }, t3Env("denial-antigravity-command"), { cwd: path.join(directory, "Workspace Checkout") });
    assert.equal(result.decision, "deny");
    assert.deepEqual(denialEntries(), [{
      ...defaultDenialMetadata,
      host: "antigravity", tool: "run_command", rule: "github-polling", role: "unknown", model: null, lane: "workspace-checkout",
    }]);
  });

  test("Antigravity PreToolUse adapter shares Bash classification without role metadata", () => {
    if (!windows) assert.ok(fs.statSync(HOOK).mode & 0o111, "the configured hook entry point must be executable");
    assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine: "gh run watch 123" } }), {
      decision: "deny", reason: "Blocking GitHub waits are disabled. Use watch_pull_request for waiting and single-call reads for status or logs (see orchestrate-harnesses' GitHub API budget section).",
    });
    assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine: "git status --short" } }), { decision: "allow" });
    for (const CommandLine of exactHelpCommands) {
      assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine } }), { decision: "allow" });
    }
    assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine: "gh run watch --help" } }), {
      decision: "deny", reason: "Blocking GitHub waits are disabled. Use watch_pull_request for waiting and single-call reads for status or logs (see orchestrate-harnesses' GitHub API budget section).",
    });
    for (const toolCall of [undefined, {}, { name: "other_tool", args: { CommandLine: "gh run watch 123" } },
      { name: "run_command", args: {} }, { name: "run_command", args: { CommandLine: 42 } }]) {
      assert.deepEqual(antigravity(toolCall), { decision: "allow" });
    }
  });

  test("Antigravity denies direct Ostrom connections for Managers and Workers", () => {
    const command = "ostrom --db state.db connect --daemon";
    for (const lastUserInput of [undefined, "Manager work approval: https://example.test/approval", "Role: Worker"]) {
      const result = antigravity({ name: "run_command", args: { CommandLine: command } }, {},
        lastUserInput ? { lastUserInput } : {});
      assert.equal(result.decision, "deny", lastUserInput);
      assert.match(result.reason, /Direct `ostrom connect` \(pairing or daemon\)/, lastUserInput);
    }
  });

  test("polling is denied", () => {
    for (const command of [
      "gh run watch 123", "gh run watch --help", "gh pr checks 1 --watch", "gh pr checks --watch=true", "gh pr checks 1 -w",
      "cd /tmp && gh run watch 123", "gh pr checks 1 --watch --interval 30",
      "while true; do gh run list; sleep 30; done",
      "until gh pr view 1; do sleep 10; done",
      "for attempt in 1 2 3; do sleep 10; gh api repos/o/r; done",
      "for i in 1 2; do X=$(sleep 1); gh run list; done",
      "while true\ndo\ngh run list\nsleep 10\ndone",
    ]) {
      const decision = invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
      assert.equal(decision?.permissionDecision, "deny", command);
      assert.match(decision.permissionDecisionReason, /watch_pull_request/);
      assert.match(decision.permissionDecisionReason, /GitHub API budget/);
    }
  });

  test("Claude Managers can read GitHub status and logs in one-shot calls that count", () => {
    for (const [index, command] of [...githubReads, "gh run view 123 --log | tail -50"].entries()) {
      assert.equal(browserCall(`manager-gh-${index}`, "Bash", { command }), null, command);
    }
    const session = "manager-gh-counted";
    for (const command of githubReads.slice(0, 5)) assert.equal(browserCall(session, "Bash", { command }), null, command);
    assert.match(browserCall(session, "Bash", { command: githubReads[5] }).permissionDecisionReason, /sixth counted work call/);
    assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
  });

  test("Claude Managers can record Ostrom bookkeeping at the call limit", () => {
    for (const [index, command] of compoundGoalCommands.entries()) {
      assert.equal(browserCall(`goal-compound-${index}`, "Bash", { command }).permissionDecision, "deny", command);
    }
    for (const shell of windows ? ["Bash", "PowerShell"] : ["Bash"]) {
      const commands = shell === "PowerShell" ? windowsOstromBookkeepingCommands : ostromBookkeepingCommands;
      for (const [index, command] of commands.entries()) {
        const session = `ostrom-bookkeeping-${shell}-${index}`;
        browserPrompt(session, "Record lane bookkeeping.");
        const call = (text) => browserCall(session, shell, { command: text });
        const state = path.join(directory, "state", "agent-workbench", "manager-turns", `${session}.json`);
        for (let count = 0; count < 5; count++) assert.equal(call("pwd"), null);
        assert.equal(call(command), null, command);
        assert.equal(JSON.parse(fs.readFileSync(state, "utf8")).count, 5, command);
        assert.match(call("pwd").permissionDecisionReason, /sixth counted work call/);
      }
      const session = `ostrom-boundary-${shell}`;
      browserPrompt(session, "Check an adjacent Ostrom command.");
      const call = (text) => browserCall(session, shell, { command: text });
      for (let count = 0; count < 5; count++) assert.equal(call("pwd"), null);
      for (const command of adjacentOstromCommands) {
        assert.equal(call(command).permissionDecision, "deny", command);
      }
    }
  });

  test("Claude Manager shell checkpoints stay standalone and escalation JSON survives the call limit", () => {
    const [checkpoint] = checkpointCommands;
    const call = (session, command) => browserCall(session, "Bash", { command });
    browserPrompt("checkpoint-literal", "Record status.");
    for (const command of [...checkpointCommands, "echo 'ostrom checkpoint list'"]) {
      assert.equal(call("checkpoint-literal", command), null, command);
    }
    assert.equal(call("checkpoint-literal", checkpointWithComma)?.permissionDecision, windows ? "deny" : undefined);
    browserPrompt("checkpoint-compounds", "Manager work approval: https://example.test/approval");
    for (const command of rejectedCheckpointCommands) {
      const denied = call("checkpoint-compounds", command);
      assert.equal(denied.permissionDecision, "deny", command);
      assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint", command);
    }
    const mixed = "ostrom checkpoint list | ostrom --db other.db connect --daemon";
    assert.equal(call("checkpoint-connect", mixed).permissionDecision, "deny");
    assert.equal(denialEntries().at(-1).rule, "ostrom-connect");
    browserPrompt("checkpoint-budget", "Record status.");
    for (let index = 0; index < 5; index++) assert.equal(call("checkpoint-budget", "ostrom checkpoint list"), null);
    assert.match(call("checkpoint-budget", "ostrom checkpoint list").permissionDecisionReason, /sixth counted work call/);

    browserPrompt("escalation-budget", "Escalate if needed.");
    assert.equal(call("escalation-budget", escalationJson), null);
    for (let index = 0; index < 4; index++) assert.equal(call("escalation-budget", "pwd"), null);
    assert.equal(call("escalation-budget", escalationJson), null);
    assert.match(call("escalation-budget", "pwd").permissionDecisionReason, /sixth counted work call/);
    assert.equal(call("escalation-budget", escalationJson), null);

    browserPrompt("escalation-options", "Escalate if needed.");
    for (let index = 0; index < 5; index++) assert.equal(call("escalation-options", "pwd"), null);
    for (const command of [
      "awb escalate --json && pwd",
      "awb escalate --json | cat",
      "awb escalate --json > out.json",
      'awb escalate --kind alert --summary "unterminated --json',
      "awb status --json",
      "awb update",
    ]) {
      const denied = call("escalation-options", command);
      assert.equal(denied.permissionDecision, "deny", command);
      assert.match(denied.permissionDecisionReason, /sixth counted work call/, command);
    }
    for (const command of nonExemptEscalations) {
      assert.equal(call("escalation-options", command).permissionDecision, "deny", command);
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit", command);
    }
    assert.equal(call("escalation-options", "awb escalate --json --kind alert --summary=--send"), null);
    const nonShell = browserCall("escalation-options", "Read", { command: escalationJson });
    assert.equal(nonShell.permissionDecision, "deny");
    assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
  });

  test("the POSIX checkpoint literal reaches the local executable as one owner-line argument", { skip: windows }, () => {
    fs.writeFileSync(path.join(directory, "ostrom"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const shells = ["/bin/sh", "/bin/bash"];
    if (process.platform === "darwin") shells.push("/bin/zsh");
    for (const shell of shells) {
      const args = execFileSync(shell, ["-c", checkpointWithComma], {
        cwd: directory, env: { PATH: directory }, encoding: "utf8",
      });
      assert.equal(args, `checkpoint\nadd\n--owner-line\n${checkpointOwnerLine}\n`, shell);
    }
  });

  test("Claude shell exceptions require a current Manager turn and exclude a T3 delegate without native Worker markers", () => {
    const [checkpoint] = checkpointCommands;
    const session = "claude-role";
    const home = path.join(directory, "t3");
    const manager = "top-level-claude";
    const child = "delegated-claude";
    mapT3Sessions(home, manager, { relationshipToParent: null }, [], "claudeAgent");
    mapT3Sessions(home, child, { relationshipToParent: "subagent", parentThreadId: manager }, [], "claudeAgent");
    const call = (thread, command, extras = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: session, tool_name: "Bash", tool_input: { command }, ...extras,
    }), { ...process.env, T3CODE_HOME: home, T3CODE_THREAD_ID: thread, NODE_OPTIONS: "--disable-warning=ExperimentalWarning" });

    assert.equal(call(manager, checkpoint).permissionDecision, "deny");
    browserPrompt(session, "Record status.");
    assert.equal(call(manager, checkpoint), null);
    for (const markers of [{ agent_id: "child" }, { agent_type: "haiku" }]) {
      assert.equal(call(manager, checkpoint, markers).permissionDecision, "deny");
    }
    assert.equal(call(child, checkpoint).permissionDecision, "deny");
    assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint");
    for (let index = 0; index < 5; index++) assert.equal(call(child, "pwd"), null);
    assert.equal(call(child, escalationJson).permissionDecision, "deny");
    assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
    assert.equal(call(manager, escalationJson), null);
  });

  test("Claude Managers can redirect to /dev/null and use quoted angle brackets", () => {
    const commands = [
      "curl -s --max-time 5 http://127.0.0.1:3773/ | grep -o '<title>[^<]*' | head -1; tailscale serve status 2>/dev/null | head -5",
      "systemctl status example >/dev/null",
      "tailscale serve status &>/dev/null",
      'grep "a>b" input.txt',
      `printf '%s\\n' "$(grep 'a>b' input.txt)"`,
    ];
    for (const [index, command] of commands.entries()) {
      assert.equal(browserCall(`manager-shell-${index}`, "Bash", { command }), null, command);
    }
    for (const command of ["echo x >/dev/null-extra", "echo x &>out.txt", 'echo "$(date >out.txt)"',
      "gh run view 123 --log-failed > failed.log", "gh run download 123", "gh api -X POST repos/o/r"]) {
      browserPrompt("manager-shell-writes", "Review only.");
      assert.match(browserCall("manager-shell-writes", "Bash", { command }, { cwd: directory })
        .permissionDecisionReason, /changes files or state/, command);
    }
  });

  test("Claude Managers delegate shell commands when redirect parsing fails", () => {
    const session = "manager-shell-parse";
    for (const command of ["cat > f <<EOF\nit's\nEOF", `echo "unfinished > f`]) {
      const result = browserCall(session, "Bash", { command }, { cwd: directory });
      assert.equal(result.permissionDecision, "deny", command);
      assert.match(result.permissionDecisionReason, /changes files or state/, command);
    }
    assert.equal(browserCall(session, "Bash", { command: `grep "it's" f` }), null);
    assert.equal(browserCall(session, "Bash", { command: "gh run view 123 --log-failed" }), null);
  });

  test("Claude Manager shell writes may redirect only to project memory or /dev/null", () => {
    const memory = path.join(os.homedir(), ".claude/projects/p with spaces/memory/MEMORY.md");
    const homeRelative = "~/" + shellQuote(path.relative(os.homedir(), memory));
    const call = (command) => {
      browserPrompt("manager-memory", "Update memory.");
      const cwd = /outside\.md/.test(command) ? { cwd: directory } : {};
      return browserCall("manager-memory", "Bash", { command }, cwd);
    };
    assert.equal(call(`printf note >> ${shellQuote(memory)} 2>/dev/null`), null);
    assert.equal(call(`printf note >> ${homeRelative}`), null);
    assert.match(call(`printf note >> ${shellQuote(memory)} > outside.md`).permissionDecisionReason, /changes files or state/);
    assert.match(call(`touch outside.md >> ${shellQuote(memory)}`).permissionDecisionReason, /changes files or state/);
    assert.match(call('printf note >> "$INDEX"').permissionDecisionReason, /changes files or state/);
    const sibling = path.join(os.homedir(), ".claude/projects/p/memory-bak/MEMORY.md");
    assert.match(call(`printf note >> ${shellQuote(sibling)}`).permissionDecisionReason, /changes files or state/);
  });

  test("sleep loops are denied even without gh", () => {
    for (const command of [
      "until test -f ready; do sleep 30; done",
      "while true; do date; sleep 10; done",
      "gh run list; while true; do date; sleep 10; done",
      "while true; do date # tick\nsleep 10; done",
      "while true; do X=$(sleep 10); done",
      "while read -r line; do echo do sleep; done < input.txt",
      "echo while do sleep gh",
    ]) {
      const event = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } };
      for (const agent of [{}, { agent_id: "worker-1" }]) {
        const decision = invoke(JSON.stringify({ ...event, ...agent }));
        assert.equal(decision?.permissionDecision, "deny", command);
        assert.match(decision.permissionDecisionReason, /t3_background_wait or Monitor/);
      }
    }
  });

  test("single reads and unrelated commands are allowed", () => {
    for (const command of [
      "gh pr view 1 --json headRefOid,statusCheckRollup",
      "gh run list --commit abc --json workflowName,event,status",
      "gh run view 123", "gh run view 123 --json status,conclusion", "gh run view 123 --json jobs",
      "gh api repos/o/r/actions/runs/123/jobs",
      "gh api rate_limit", "gh pr checks 1", "sleep 10",
      "FOO=$(date) git status",
      "while read f; do echo $f; done < x",
      'while read f; do echo "$f"; done < sleep-results.txt',
      "sleep_ms=5 gh run list",
      "for attempt in 1 2; do gh run list; done",
      "for attempt in 1 2; do sleep 10; done",
      "echo 'gh run watch 123'", "echo gh run watch 123",
      "sleep 10; for attempt in 1 2; do gh run list; done",
      "echo 'for x; do sleep 1; gh run list; done'",
    ]) {
      assert.equal(invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } })), null, command);
    }
  });

  test("direct Ostrom pair and daemon connections are denied through every shell adapter", () => {
    const commands = [
      "ostrom connect", "ostrom connect --daemon",
      "ostrom connect --server https://x --server-key-fingerprint " + "a".repeat(64),
      "ostrom --json connect --daemon", "/usr/local/bin/ostrom connect", "ostrom.exe connect --daemon",
      "ostrom --db state.db --socket ostrom.sock connect --daemon", "ostrom --unknown value connect --daemon",
    ];
    for (const command of commands) {
      const result = invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
      assert.equal(result.permissionDecision, "deny", command);
      assert.match(result.permissionDecisionReason, /Direct `ostrom connect` \(pairing or daemon\)/);
    }
    for (const command of ["echo ostrom connect", "ostrom status", "ostrom --json status", "git status"]) {
      assert.equal(invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } })), null, command);
    }
    for (const command of ["ostrom --mystery connect --daemon", "ostrom connect '"]) {
      const result = invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
      assert.equal(result.permissionDecision, "deny", command);
    }
  });

  describe("codex host", () => {
    const turns = new Map();
    let nextTurn;
    beforeEach(() => {
      turns.clear();
      nextTurn = 0;
    });

    const codexArgs = () => ["--host", "codex", "--workers", workers];
    const codex = (event, env) => {
      const result = run(JSON.stringify(event), { env, args: codexArgs() });
      return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
    };

    const policyDir = () => path.join(directory, "state", "agent-workbench");
    const enrolmentFile = () => path.join(policyDir(), "codex-managers.json");
    const stateFile = (session) => path.join(policyDir(), "manager-turns", `${session}.json`);
    function writeEnrolment(enrolment) {
      fs.mkdirSync(policyDir(), { recursive: true });
      fs.writeFileSync(enrolmentFile(), JSON.stringify(enrolment));
    }
    const enrol = (...sessions) => writeEnrolment({ sessions });
    const t3Home = () => path.join(directory, "t3");
    const databaseFile = () => path.join(t3Home(), "userdata/statev2.sqlite");
    function mapCodexSessions(thread, lineage, sessions, ownerNodeId = null, threadDetails = {}) {
      mapT3Sessions(t3Home(), thread, lineage, sessions, "codex", ownerNodeId, threadDetails);
    }

    const event = (hook_event_name, session_id, details, env) => codex({
      hook_event_name, session_id, turn_id: turns.get(session_id) ?? "turn-1", ...details,
    }, {
      ...process.env,
      AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state"),
      T3CODE_HOME: t3Home(),
      T3CODE_THREAD_ID: "",
      NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
      ...env,
    });
    const stop = (session, message) => {
      const result = run(JSON.stringify({ hook_event_name: "Stop", session_id: session, turn_id: "turn-1",
        last_assistant_message: message }), { args: codexArgs(), env: {
        ...process.env,
        AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state"),
        T3CODE_HOME: t3Home(),
        T3CODE_THREAD_ID: "",
        NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
      } });
      return result.stdout ? JSON.parse(result.stdout) : null;
    };
    const prompt = (session, text = "Plan and delegate.", { turn_id = `fresh-${++nextTurn}`, ...details } = {}) => {
      turns.set(session, turn_id);
      return event("UserPromptSubmit", session, { prompt: text, ...details });
    };
    const tool = (session, tool_name, tool_input = {}, details) => event("PreToolUse", session, { tool_name, tool_input, ...details });
    const bash = (session, command, details) => tool(session, "Bash", { command }, details);
    const patch = (session, details) => tool(session, "apply_patch", {
      command: "*** Begin Patch\n*** Add File: task.txt\n+work\n*** End Patch",
    }, details);
    const patchWithEnv = (session, details, env) => event("PreToolUse", session, { tool_name: "apply_patch", tool_input: {
      command: "*** Begin Patch\n*** Add File: task.txt\n+work\n*** End Patch",
    }, ...details }, env);

    test("Codex advisory turn caps use hook context without an allow decision", () => {
      setManagerTurnCapMode("advisory");
      enrol("advisory-manager");
      prompt("advisory-manager", "Continue the advisory cap turn.");
      for (let index = 0; index < 5; index++) assert.equal(tool("advisory-manager", "Read"), null);
      const sixth = tool("advisory-manager", "exec_command", { cmd: "pwd" });
      assert.deepEqual(sixth, {
        hookEventName: "PreToolUse",
        additionalContext: "Manager turn cap exceeded: 6 counted calls; limit 5 for Claude or enrolled Codex.",
      });
    });

    test("advisory counter lock failures do not skip approved Codex protected-branch checks", () => {
      setManagerTurnCapMode("advisory");
      const session = "advisory-counter-lock-codex";
      enrol(session);
      const repo = makeGitRepo(path.join(directory, "codex-protected-main"), "main");
      const lock = `${stateFile(session)}.lock`;
      assert.equal(prompt(session, APPROVED), null);
      assert.equal(JSON.parse(fs.readFileSync(stateFile(session), "utf8")).approved, true);
      for (let index = 0; index < 6; index++) assert.equal(tool(session, "Read"), null);
      const stateBeforeLock = JSON.parse(fs.readFileSync(stateFile(session), "utf8"));
      assert.equal(stateBeforeLock.approved, true);
      assert.equal(stateBeforeLock.count, 6);
      assert.equal(stateBeforeLock.turn, turns.get(session));
      const overagesBeforeLock = denialEntries(path.join(directory, "state")).filter((entry) =>
        entry.event === "manager_turn_cap_exceeded");
      assert.equal(overagesBeforeLock.length, 1);
      assert.equal(overagesBeforeLock[0].approved, true);
      assert.equal(overagesBeforeLock[0].decision, "would-deny");
      fs.mkdirSync(lock, { recursive: true });
      fs.writeFileSync(path.join(lock, "pid"), String(process.pid));

      const blocked = bash(session, "git commit -m x", { cwd: repo });
      assert.equal(blocked.permissionDecision, "deny");
      assert.match(blocked.permissionDecisionReason, /local main branch is protected/);
      assert.equal(denialEntries(path.join(directory, "state")).at(-1).rule, "protected-branch");
      assert.equal(JSON.parse(fs.readFileSync(stateFile(session), "utf8")).count, stateBeforeLock.count);
      assert.equal(denialEntries(path.join(directory, "state")).filter((entry) =>
        entry.event === "manager_turn_cap_exceeded").length, overagesBeforeLock.length);
    });

    test("Codex advisory counting ignores delayed calls from a prior native turn", () => {
      setManagerTurnCapMode("advisory");
      enrol("delayed-advisory-manager");
      prompt("delayed-advisory-manager", "Start turn A.");
      const turnA = turns.get("delayed-advisory-manager");
      prompt("delayed-advisory-manager", "Start turn B.");
      for (let index = 0; index < 5; index++) {
        assert.equal(tool("delayed-advisory-manager", "exec_command", { cmd: "pwd" }), null);
      }

      assert.equal(tool("delayed-advisory-manager", "exec_command", { cmd: "pwd" }, { turn_id: turnA }), null);
      assert.equal(JSON.parse(fs.readFileSync(stateFile("delayed-advisory-manager"), "utf8")).count, 5);
      assert.equal(denialEntries(path.join(directory, "state")).filter((entry) =>
        entry.event === "manager_turn_cap_exceeded").length, 0);

      const overage = tool("delayed-advisory-manager", "exec_command", { cmd: "pwd" });
      assert.match(overage.additionalContext, /6 counted calls; limit 5/);
      assert.equal(JSON.parse(fs.readFileSync(stateFile("delayed-advisory-manager"), "utf8")).count, 6);
      assert.equal(denialEntries(path.join(directory, "state")).filter((entry) =>
        entry.event === "manager_turn_cap_exceeded").length, 1);
    });

    test("Codex advisory cap warnings do not hide an emitted apply_patch denial", () => {
      setManagerTurnCapMode("advisory");
      enrol("advisory-denial");
      prompt("advisory-denial", "Continue the advisory cap turn.");
      for (let index = 0; index < 5; index++) assert.equal(tool("advisory-denial", "Read"), null);
      const denied = patch("advisory-denial");
      assert.equal(denied.permissionDecision, "deny");
      assert.match(denied.permissionDecisionReason, /Manager work approval/);
      assert.doesNotMatch(denied.permissionDecisionReason, /Manager turn cap exceeded/);
      assert.equal(JSON.parse(fs.readFileSync(stateFile("advisory-denial"), "utf8")).count, 6);
      assert.equal(denialEntries(path.join(directory, "state")).at(-1).rule, "manager-edit");
      assert.equal(denialEntries(path.join(directory, "state")).filter((entry) => entry.rule === "manager-edit").length, 1);
    });

    test("Codex uses the configured native subagent profile for edit and shell policy", () => {
      const overlay = path.join(directory, "worker-access.yml");
      fs.writeFileSync(overlay, JSON.stringify({ tiers: {
        reader: { harness: "codex", model: "example-reader", access: "read-only" },
        writer: { harness: "codex", model: "example-writer", access: "write" },
      } }));
      bundle = workerBundle(WORKERS, [overlay]);
      fs.writeFileSync(workers, JSON.stringify(bundle));
      const reader = { agent_id: "child", agent_type: "reader" };
      assert.match(patch("native-child", reader).permissionDecisionReason, readOnlyDenial);
      for (const agent_type of ["writer", "unknown", undefined]) {
        assert.equal(patch("native-child", { agent_id: "child", agent_type }), null);
      }
      for (const [name, key] of [["Bash", "command"], ["exec_command", "command"], ["exec_command", "cmd"]]) {
        const shell = (command, agent = reader) => tool("native-child", name, { [key]: command, workdir: directory }, agent);
        const args = "escalate --kind alert --summary 'Service is down'";
        const escalation = `awb ${args}`;
        assert.equal(shell(`${escalation} --json`), null);
        for (const command of ["awb escalate --kind alert --summary '--send' --json", `${escalation} -- --send`]) {
          assert.equal(shell(command), null, command);
        }
        for (const flag of ["--send", "--send --json", "--send=true"]) {
          const decision = shell(`${escalation} ${flag}`);
          assert.equal(decision?.permissionDecision, "deny", flag);
          assert.match(decision.permissionDecisionReason, readOnlyDenial, flag);
        }
        if (!windows || name === "Bash") {
          for (const prefix of ["--home .", "--home=.", "--skills-cmd tool", "--skills-cmd=tool",
            "--cwd 'some dir'", "--cwd='some dir'", "--json", "--antigravity", "--home=. --cwd . --json"]) {
            const command = `awb ${prefix} ${args} --send`;
            assert.match(shell(command)?.permissionDecisionReason, readOnlyDenial, command);
          }
          assert.equal(shell("awb --home=. escalate --kind alert --summary '--send' --json"), null);
          assert.equal(shell(`awb --cwd=. -- ${args} --send`), null);
        }
        for (const command of shellWrites) {
          assert.match(shell(command).permissionDecisionReason, readOnlyDenial);
          assert.equal(shell(command, { ...reader, agent_type: "writer" }), null, command);
        }
        for (const command of shellReads) {
          if (windows && name === "exec_command" && command.startsWith("git ")) {
            assert.match(shell(command).permissionDecisionReason, readOnlyDenial, command);
          } else assert.equal(shell(command), null, command);
        }
      }
    });

    test("Codex denies direct Ostrom connections for Managers, approved Managers, and Workers", () => {
      enrol("ostrom-manager");
      const command = "ostrom --json connect --daemon";
      prompt("ostrom-manager");
      assert.match(bash("ostrom-manager", command).permissionDecisionReason, /Direct `ostrom connect` \(pairing or daemon\)/);
      prompt("ostrom-manager", "Manager work approval: https://example.test/approval");
      assert.match(bash("ostrom-manager", command).permissionDecisionReason, /Direct `ostrom connect` \(pairing or daemon\)/);
      assert.match(tool("ostrom-worker", "Bash", { command }, { agent_id: "child", agent_type: "haiku" }).permissionDecisionReason,
        /Direct `ostrom connect` \(pairing or daemon\)/);
    });

    test("Stop warns only for an enrolled Codex Manager", () => {
      const reply = "Finished.\n-- WB_MSG kind=decision re=none";
      enrol("manager");
      assert.equal(stop("manager", reply).systemMessage,
        "WB_MSG footers belong only in t3_thread_send message bodies. Remove the footer from this reply.");
      enrol("another-session");
      assert.equal(stop("manager", reply), null);
    });

    test("Git executable paths protect main for approved Managers and writable Workers", () => {
      const main = makeGitRepo(path.join(directory, "main"), "main");
      const feature = makeGitRepo(path.join(directory, "feature"), "feature");
      enrol("manager");
      prompt("manager", APPROVED);
      const writer = { agent_id: "child", agent_type: "sol" };
      for (const name of ["exec_command", "PowerShell"]) {
        const key = name === "exec_command" ? "cmd" : "command";
        for (const [session, details] of [["manager", {}], ["native-child", writer]]) {
          const call = (command, workdir) => tool(session, name, { [key]: command, workdir }, details);
          for (const [command, workdir] of [
            ["git.exe switch main", feature],
            ["git.exe push origin main", feature],
            [String.raw`& "C:\Program Files\Git\bin\GIT.EXE" commit -m x`, main],
            ["/usr/bin/git commit -m x", main],
          ]) {
            assert.match(call(command, workdir).permissionDecisionReason, /local main branch is protected/, command);
          }
          assert.equal(call("git.exe commit -m x", feature), null);
          if (name === "PowerShell" || windows) {
            assert.match(call(String.raw`C:\Git\bin\git.exe commit -m x`, main).permissionDecisionReason,
              /local main branch is protected/);
          }
        }
      }
    });

    test("only listed top-level Codex sessions write Manager turn state", () => {
      for (const invalid of [undefined, "{broken", "null", '{"sessions":"manager"}', '{"sessions":["manager",42]}']) {
        if (invalid !== undefined) {
          fs.mkdirSync(policyDir(), { recursive: true });
          fs.writeFileSync(enrolmentFile(), invalid);
        }
        prompt("manager", APPROVED);
        assert.ok(!fs.existsSync(stateFile("manager")), invalid);
        assert.equal(patch("manager"), null, invalid);
      }
      enrol("manager");
      for (const marker of [{ agent_id: "child" }, { agent_type: "worker" }]) {
        prompt("manager", APPROVED, marker);
        assert.ok(!fs.existsSync(stateFile("manager")));
        assert.equal(patch("manager", marker), null);
      }
      prompt("other-session", APPROVED);
      assert.ok(!fs.existsSync(stateFile("other-session")));
      prompt("manager", APPROVED, { turn_id: "turn-1" });
      assert.deepEqual(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")), {
        worker: false, approved: true, count: 0, turn: "turn-1",
      });
    });

    test("Codex thread enrolment follows native session restarts", () => {
      const thread = "mcp:launch:example-manager";
      const sessions = ["native-first", "native-restart"];
      mapCodexSessions(thread, { relationshipToParent: null }, [...sessions, sessions[0]]);
      writeEnrolment({ threads: [thread] });
      prompt(sessions[0], APPROVED, { agent_type: "worker" });
      assert.ok(!fs.existsSync(stateFile(sessions[0])));
      for (const session of sessions) {
        prompt(session, undefined, { turn_id: "turn-1" });
        assert.equal(JSON.parse(fs.readFileSync(stateFile(session), "utf8")).turn, "turn-1");
        assert.match(patch(session).permissionDecisionReason, /Manager work approval/);
      }
    });

    test("Codex thread enrolment excludes a T3 subagent even without native worker markers", () => {
      const thread = "thread:delegated-task:child";
      mapCodexSessions(thread, { relationshipToParent: "subagent" }, ["native-child"]);
      writeEnrolment({ threads: [thread] });
      prompt("native-child", APPROVED);
      assert.ok(!fs.existsSync(stateFile("native-child")));
      assert.equal(patch("native-child"), null);
    });

    test("Codex uses app-owned T3 child lineage and tier without a Worker prompt marker", () => {
      const parent = "mcp:launch:example-parent";
      const writer = "thread:delegated-task:writer";
      const reader = "thread:delegated-task:reader";
      const tiers = bundle.profiles.codex.tiers;
      Object.assign(tiers.luna, { provider: "codex", access: "write" });
      Object.assign(tiers.sol, { provider: "codex", access: "read-only" });
      fs.writeFileSync(workers, JSON.stringify(bundle));

      mapCodexSessions(parent, { relationshipToParent: null }, ["ambiguous"]);
      const lineage = { relationshipToParent: "subagent", parentThreadId: parent };
      mapT3Sessions(t3Home(), writer, lineage, ["writer", "ambiguous"], "codex", null, {
        providerInstanceId: "codex", modelSelection: { model: tiers.luna.model },
      });
      mapT3Sessions(t3Home(), reader, lineage, ["reader"], "codex", null, {
        providerInstanceId: "codex", modelSelection: { model: tiers.sol.model },
      });
      mapCodexSessions(writer, lineage, ["node-owned"], "native-subagent-node");

      // Even an accidental session enrolment cannot make the verified child a Manager.
      writeEnrolment({ sessions: ["writer"], threads: [parent, writer, reader] });
      prompt("writer", "Edit the assigned file.");
      prompt("reader", "Review the assigned file.");
      assert.equal(fs.existsSync(stateFile("writer")), false);
      assert.equal(fs.existsSync(stateFile("reader")), false);
      assert.equal(patch("writer"), null);
      assert.match(patch("reader")?.permissionDecisionReason, readOnlyDenial);

      const automation = { cmd: "crontab -e" };
      assert.match(tool("writer", "exec_command", automation)?.permissionDecisionReason, /Workers cannot create automation/);
      assert.equal(denialEntries().at(-1).role, "worker");

      const watch = { repository: "org/project", number: 1 };
      const tool_name = "mcp__t3_code__watch_pull_request";
      assert.match(tool("writer", tool_name, watch)?.permissionDecisionReason, /Workers cannot create automation/);
      for (const session of ["standalone", "ambiguous", "node-owned"]) {
        prompt(session, "Role: Worker\nEdit the assigned file.");
        const output = event("PreToolUse", session, { tool_name, tool_input: watch }, { T3CODE_THREAD_ID: writer });
        assert.match(output?.permissionDecisionReason, /Workers cannot create automation/);
        assert.equal(denialEntries().at(-1).rule, "worker-automation");
        assert.equal(denialEntries().at(-1).role, "worker");
      }
    });

    test("Codex thread enrolment rejects a native ID shared by a parent and child", () => {
      const parent = "mcp:launch:example-parent";
      const child = "thread:delegated-task:child";
      const session = "native-shared";
      mapCodexSessions(parent, { relationshipToParent: null }, [session]);
      mapCodexSessions(child, { relationshipToParent: "subagent", parentThreadId: parent }, [session]);
      writeEnrolment({ threads: [parent] });
      prompt(session, APPROVED);
      assert.ok(!fs.existsSync(stateFile(session)));
      assert.equal(patch(session), null);
    });

    test("Codex ignores provider rows owned by a node", () => {
      const thread = "mcp:launch:example-manager";
      mapCodexSessions(thread, { relationshipToParent: null }, ["native-owned"], "child-node");
      writeEnrolment({ threads: [thread] });
      prompt("native-owned", APPROVED);
      assert.ok(!fs.existsSync(stateFile("native-owned")));
      assert.equal(patch("native-owned"), null);
    });

    test("an invalid threads entry disables thread enrolment without disabling valid sessions", () => {
      const thread = "mcp:launch:example-manager";
      mapCodexSessions(thread, { relationshipToParent: null }, ["native-mapped"]);
      for (const [index, invalid] of [42, "", "  "].entries()) {
        const legacy = `legacy-manager-${index}`;
        writeEnrolment({ sessions: [legacy], threads: [thread, invalid] });
        prompt("native-mapped", APPROVED);
        assert.ok(!fs.existsSync(stateFile("native-mapped")), JSON.stringify(invalid));
        prompt(legacy, undefined, { turn_id: "turn-1" });
        assert.equal(JSON.parse(fs.readFileSync(stateFile(legacy), "utf8")).turn, "turn-1");
      }
    });

    for (const dbState of ["missing", "corrupt"]) {
      test(`${dbState} T3 database leaves legacy Codex session enrolment working`, () => {
        if (dbState === "corrupt") {
          fs.mkdirSync(path.dirname(databaseFile()), { recursive: true });
          fs.writeFileSync(databaseFile(), "not a SQLite database");
        }
        writeEnrolment({ sessions: ["legacy-manager"], threads: ["mcp:launch:example-manager"] });
        prompt("native-unmapped", APPROVED);
        assert.ok(!fs.existsSync(stateFile("native-unmapped")));
        assert.equal(patch("native-unmapped"), null);
        prompt("legacy-manager", undefined, { turn_id: "turn-1" });
        assert.equal(JSON.parse(fs.readFileSync(stateFile("legacy-manager"), "utf8")).turn, "turn-1");
      });
    }

    test("a mapped legacy Codex session with a missing thread projection cannot become a Manager", () => {
      const thread = "mcp:launch:example-manager";
      mapCodexSessions(thread, { relationshipToParent: null }, ["native-mapped"]);
      const db = new DatabaseSync(databaseFile());
      try {
        db.exec("DROP TABLE orchestration_v2_projection_threads");
      } finally {
        db.close();
      }
      writeEnrolment({ sessions: ["native-mapped"], threads: [thread] });

      prompt("native-mapped", APPROVED);
      assert.ok(!fs.existsSync(stateFile("native-mapped")));
      const watch = tool("native-mapped", "mcp__t3_code__watch_pull_request", { repository: "org/project", number: 1 });
      assert.equal(watch.permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "worker-automation");
    });

    test("invalid Codex enrolment JSON does not enrol a mapped thread", () => {
      const thread = "mcp:launch:example-manager";
      mapCodexSessions(thread, { relationshipToParent: null }, ["native-mapped"]);
      writeEnrolment({ threads: [thread] });
      fs.appendFileSync(enrolmentFile(), "{");
      prompt("native-mapped", APPROVED);
      assert.ok(!fs.existsSync(stateFile("native-mapped")));
      assert.equal(patch("native-mapped"), null);
    });

    test("unenrolled native Codex denial names the mapped T3 thread", () => {
      const thread = "mcp:launch:example-unenrolled";
      mapCodexSessions(thread, { relationshipToParent: null }, ["native-unenrolled"]);
      const denial = tool("native-unenrolled", "mcp__t3_code__watch_pull_request", { repository: "org/project", number: 1 });
      assert.equal(denial.permissionDecision, "deny");
      assert.ok(denial.permissionDecisionReason.endsWith(`enrol T3 thread ${thread} under threads in codex-managers.json.`));
    });

    test("enrolled Codex Managers exempt delegation lifecycle calls from the work count", () => {
      enrol("lifecycle");
      prompt("lifecycle");
      const lifecycleTools = [
        "mcp__t3_code__orchestrator_capabilities",
        "mcp__t3_code__task_status",
        "mcp__t3_code__task_cancel",
        "mcp__t3_code__t3_thread_wait",
        "SendMessage",
        "TaskStop",
      ];
      for (let i = 1; i <= 5; i++) assert.equal(tool("lifecycle", "Read"), null);
      assert.equal(JSON.parse(fs.readFileSync(stateFile("lifecycle"), "utf8")).count, 5);
      for (const tool_name of lifecycleTools) {
        assert.equal(tool("lifecycle", tool_name), null, tool_name);
        assert.equal(JSON.parse(fs.readFileSync(stateFile("lifecycle"), "utf8")).count, 5, tool_name);
      }
      const sixth = tool("lifecycle", "Read");
      assert.equal(sixth.permissionDecision, "deny");
      assert.match(sixth.permissionDecisionReason, /sixth counted work call/);
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
    });

    test("Codex observer sessions require a matching native session mapping", () => {
      const observer = "observer-thread";
      const regular = "regular-thread";
      const lineage = { relationshipToParent: null };
      configureObservers(observer);
      mapCodexSessions(observer, lineage, ["observer-native", "legacy-observer-native"]);
      mapCodexSessions(regular, lineage, ["regular-native"]);
      const mismatchThread = "wrong-observer-thread";
      writeEnrolment({ sessions: ["legacy-observer-native", "missing-native"], threads: [observer, regular] });
      for (const session of ["observer-native", "legacy-observer-native", "regular-native", "missing-native"]) {
        prompt(session);
        const read = () => tool(session, "exec_command", { cmd: "pwd" });
        for (let index = 0; index < 5; index++) assert.equal(read(), null);
        if (!new Set(["observer-native", "legacy-observer-native"]).has(session)) {
          assert.match(read().permissionDecisionReason, /sixth counted work call/);
          continue;
        }
        assert.equal(read(), null);
        assert.match(patch(session).permissionDecisionReason, /Manager work approval/);
        assert.match(bash(session, "git worktree add task main").permissionDecisionReason, /local main branch is protected/);
        assert.match(bash(session, "while true; do sleep 1; done").permissionDecisionReason, /Sleep loops are disabled/);
      }
      for (const session of ["missing-native", "regular-native"]) {
        prompt(session);
        const stale = () => event("PreToolUse", session, { tool_name: "Read" }, { T3CODE_THREAD_ID: observer });
        for (let index = 0; index < 5; index++) assert.equal(stale(), null);
        assert.match(stale().permissionDecisionReason, /sixth counted work call/);
      }
      prompt("observer-native");
      const mismatch = () => event("PreToolUse", "observer-native", {
        tool_name: "exec_command", tool_input: { cmd: "pwd" },
      }, { T3CODE_THREAD_ID: mismatchThread });
      for (let index = 0; index < 5; index++) assert.equal(mismatch(), null);
      assert.match(mismatch().permissionDecisionReason, /sixth counted work call/);
    });

    test("enrolled Codex Managers count apply_patch even when the patch is denied", () => {
      enrol("counted");
      for (const session of ["counted", "not-counted"]) {
        prompt(session);
        const enrolled = session === "counted";
        for (let i = 1; i <= 5; i++) {
          const decision = patch(session);
          if (enrolled) {
            assert.match(decision.permissionDecisionReason, /apply_patch to a file/);
            assert.equal(JSON.parse(fs.readFileSync(stateFile(session), "utf8")).count, i);
          } else assert.equal(decision, null);
        }
        const sixth = patch(session);
        if (enrolled) assert.match(sixth.permissionDecisionReason, /sixth counted work call/);
        else assert.equal(sixth, null);
      }
      prompt("counted", "New turn.", { turn_id: "turn-2" });
      assert.match(patch("counted", { turn_id: "turn-2" }).permissionDecisionReason, /apply_patch to a file/);
      assert.equal(JSON.parse(fs.readFileSync(stateFile("counted"), "utf8")).count, 1);
    });

    test("enrolled Codex Managers can read from the shell and need current approval for other work", () => {
      enrol("manager");
      const nestedPatch = `bash -c ${shellQuote("apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: task.txt\n+work\n*** End Patch\nPATCH")}`;
      const reason = /Enrolled Codex Managers need `Manager work approval: <link>` at the start/;
      for (const [toolName, key] of [["Bash", "command"], ["exec_command", "command"], ["exec_command", "cmd"]]) {
        const call = (session, command, details) => tool(session, toolName, { [key]: command, workdir: directory }, details);
        prompt("manager");
        const grep = windows && toolName === "exec_command" ? 'Get-Content "notes file.md"' : "grep 'unclosed (|)' notes.md";
        for (const command of ["cat ~/.agents/AGENTS.md", "ls", grep]) {
          assert.equal(call("manager", command), null, command);
        }
        assert.equal(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count, 3);
        for (const command of [nestedPatch, "git status", "rg text notes.md", "rg --pre=touch text notes.md", "git diff --out=out.txt",
          "sed -n 1p notes.md", "printenv", "cat notes.md; touch task.txt", 'cat "$(touch task.txt)"']) {
          const decision = call("manager", command);
          assert.equal(decision.permissionDecision, "deny");
          assert.match(decision.permissionDecisionReason, reason);
          assert.equal(call("outside", command), null);
          assert.equal(call("manager", command, { agent_id: "child" }), null);
          assert.equal(call("manager", command, { agent_type: "worker" }), null);
        }
        prompt("manager", APPROVED);
        assert.equal(call("manager", "git status"), null);
        assert.match(call("manager", "gh run watch 123").permissionDecisionReason, /watch_pull_request for waiting/);
        assert.match(call("manager", nestedPatch, { turn_id: "turn-2" }).permissionDecisionReason, reason);
      }
    });

    test("unapproved Codex Managers can run only exact standalone Workbench reads", () => {
      enrol("manager");
      for (const program of ["awb", "agent-workbench"]) {
        for (const subcommand of ["workers", "status", "status --json", "version", "lanes", "lanes --json", "ops thermal now"]) {
          prompt("manager");
          const command = `${program} ${subcommand}`;
          assert.equal(bash("manager", command), null, command);
          assert.equal(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count, 1);
        }
      }
      for (const command of ["awb update", "awb ops thermal gate -- pwd", "awb ops run-once unregistered-job",
        "awb workers | head", "awb workers && pwd", "awb workers; pwd", "awb version\npwd", "awb version\n",
        "awb workers --help", "awb status -h", "awb workers --json", "awb --home elsewhere lanes",
        "awb --skills-cmd other status", "awb ops thermal now > out.txt", "FOO=bar awb workers", "./awb workers"]) {
        assert.equal(bash("manager", command).permissionDecision, "deny", command);
      }
      const reason = bash("manager", "awb update").permissionDecisionReason;
      assert.match(reason, /cat, grep, head, ls, pwd, tail, wc, ostrom-goal/);
      assert.match(reason, /awb or agent-workbench with workers, status \[--json\], version, lanes \[--json\], ops thermal now, or escalate/);
      assert.match(reason, /gh pr view\/checks\/list, gh issue view\/list, gh run view\/list, or read-only gh api/);
      assert.match(reason, /without pipes or &&.*rg or git.*L1\/L2 Worker/);
    });

    test("Codex allows only exact checkpoint and share help without applying write rules", () => {
      enrol("manager");
      for (const command of exactHelpCommands) {
        prompt("manager");
        assert.equal(bash("manager", command), null, command);
        assert.equal(bash("outside", command), null, command);
        for (const runtime of [{ shell: "sh" }, { login: true }]) {
          const result = tool("manager", "exec_command", { command, ...runtime });
          assert.equal(result.permissionDecision, "deny", command);
        }
      }
      for (const command of [
        "ostrom checkpoint add --kind status --summary example --help",
        "ostrom checkpoint add --help && pwd",
        "awb share get --help | tee out.txt",
        "awb share put report.txt --help",
      ]) {
        assert.equal(bash("manager", command).permissionDecision, "deny", command);
      }
    });

    test("Codex checkpoint commands are Manager-only, standalone, and normally counted", () => {
      enrol("manager");
      const [checkpoint] = checkpointCommands;
      for (const command of checkpointCommands) {
        prompt("manager");
        assert.equal(bash("manager", command), null, command);
        assert.equal(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count,
          command.includes(" checkpoint add ") ? 0 : 1);
      }
      prompt("manager");
      const ownerLine = "ostrom checkpoint add --owner-line 'Workbench preserves review approvals.' --summary 'Weekly status'";
      assert.equal(bash("manager", ownerLine), null, ownerLine);
      assert.equal(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count, 0);
      prompt("manager");
      const count = () => JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count;
      assert.equal(bash("manager", checkpoint), null);
      assert.equal(count(), 0);
      for (let i = 0; i < 5; i++) assert.equal(bash("manager", "pwd"), null);
      assert.equal(count(), 5);
      assert.equal(bash("manager", checkpoint), null);
      assert.equal(count(), 5);
      assert.match(bash("manager", "pwd").permissionDecisionReason, /sixth counted work call/);
      assert.equal(count(), 6);
      assert.equal(bash("manager", checkpoint), null);
      assert.equal(count(), 6);
      if (!windows) {
        for (const command of posixCheckpointAdds) {
          assert.equal(bash("manager", command), null, command);
          assert.equal(count(), 6, command);
        }
      }
      for (const runtime of [{ shell: "/bin/bash" }, { login: true }]) {
        prompt("manager");
        assert.equal(tool("manager", "exec_command", { command: checkpoint, ...runtime }), null);
        assert.equal(count(), 1);
      }
      for (const command of checkpointCommands.slice(1)) {
        prompt("manager");
        for (let i = 0; i < 5; i++) assert.equal(bash("manager", "pwd"), null);
        assert.match(bash("manager", command).permissionDecisionReason, /sixth counted work call/);
        assert.equal(count(), 6);
      }
      prompt("manager", APPROVED);
      for (const command of [
        "ostrom 2>/dev/null checkpoint list",
        'echo "$(echo "$(ostrom checkpoint list)")"',
        "ostrom checkpoint add --owner-line 'Workbench preserves review approvals.' --summary 'Weekly status' && pwd",
        'ostrom checkpoint add --owner-line "$OWNER" --summary "Weekly status"',
        'ostrom checkpoint add --owner-line "$(printf owner)" --summary "Weekly status"',
      ]) {
        const denied = bash("manager", command);
        assert.equal(denied.permissionDecision, "deny", command);
        assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint", command);
      }
      prompt("manager");
      assert.match(bash("manager", checkpoint, { agent_id: "worker", agent_type: "haiku" })
        .permissionDecisionReason, /Only an enrolled Manager/);
      const unenrolled = tool("outside", "exec_command", { command: "ostrom checkpoint list" });
      assert.match(unenrolled.permissionDecisionReason, /Only an enrolled Manager/);
      const conflict = tool("manager", "exec_command", { cmd: checkpoint, command: "pwd" });
      assert.equal(conflict.permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint");
      assert.equal(bash("manager", checkpoint, { turn_id: "another-turn" }).permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint");
      prompt("manager", "Role: Worker");
      assert.equal(bash("manager", checkpoint).permissionDecision, "deny");

      const child = "mapped-delegate";
      mapCodexSessions(child, { relationshipToParent: "subagent", parentThreadId: "manager-t3" }, ["child-session"]);
      writeEnrolment({ threads: [child] });
      prompt("child-session");
      assert.equal(tool("child-session", "exec_command", { cmd: "ostrom checkpoint list" }).permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint");
    });

    test("Codex widens only the separate owner-line value on a default POSIX checkpoint add", () => {
      enrol("manager");
      const run = (cmd, runtime = {}, details) => tool("manager", "exec_command", { cmd, ...runtime }, details);
      function deny(command, runtime, details) {
        assert.equal(run(command, runtime, details).permissionDecision, "deny", command);
        assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint", command);
      }

      prompt("manager");
      if (windows) deny(checkpointWithComma);
      else {
        assert.equal(run(checkpointWithComma), null);
        assert.equal(run(`ostrom checkpoint add --kind=status --owner-line '${checkpointOwnerLine}' --summary 'Weekly status'`), null);
        assert.equal(run(`${checkpointWithComma} --summary 'Review complete (two items), next review pending.'`), null);
        assert.equal(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count, 0);
        deny(checkpointWithComma, {}, { turn_id: "another-turn" });
        deny(checkpointWithComma, {}, { agent_id: "worker" });
      }

      prompt("manager", APPROVED);
      for (const command of [
        `${checkpointWithComma} && pwd`,
        `${checkpointWithComma} | cat`,
        `${checkpointWithComma} > out.txt`,
        `${checkpointWithComma}\n`,
        `${checkpointWithComma}tail`,
        "ostrom checkpoint add --owner-line'Tolmap, weekly'",
        "ostrom checkpoint add --owner-line='Tolmap, weekly'",
        "ostrom checkpoint add --owner-line Tolmap,weekly",
        'ostrom checkpoint add --owner-line "Tolmap, weekly"',
        "ostrom checkpoint add --owner-line 'Tolmap{,weekly}'",
        "ostrom checkpoint add --owner-line {Tolmap,weekly}",
        "ostrom checkpoint add --owner-line 'Tolmap, ''weekly'",
        String.raw`ostrom checkpoint add --owner-line 'Tolmap, it\'s weekly'`,
        "ostrom checkpoint add --owner-line $'Tolmap, weekly'",
        "ostrom checkpoint add --owner-line 'Tolmap,\nweekly'",
        `${checkpointWithComma} --owner-line second`,
        `ostrom checkpoint add --owner-line=first --owner-line '${checkpointOwnerLine}'`,
        `${checkpointWithComma} --ref 'example, weekly'`,
        "ostrom checkpoint add --summary 'Weekly | status' --owner-line Status",
        "ostrom checkpoint add --owner-line-file 'Tolmap, weekly'",
        "ostrom checkpoint list --owner-line 'Tolmap, weekly'",
      ]) deny(command);
      deny(checkpointWithComma, { shell: "/bin/bash" });
      deny(checkpointWithComma, { login: false });
      deny(checkpointWithComma, { command: "pwd" });
      deny(doubleQuotedCheckpointAdd, { shell: "/bin/bash" });
      deny(doubleQuotedCheckpointAdd, { login: true });
    });

    test("Codex PowerShell and Windows exec_command allow only literal Manager checkpoints", () => {
      enrol("manager");
      for (const [name, key] of [["PowerShell", "command"], ["exec_command", "cmd"]]) {
        const shell = (command) => tool("manager", name, { [key]: command });
        const nativeWindows = name === "PowerShell" || windows;
        for (const command of checkpointCommands) {
          prompt("manager");
          assert.equal(shell(command), null, command);
        }
        prompt("manager", APPROVED);
        const quotedSummary = 'ostrom checkpoint add --kind status --summary "Weekly status"';
        if (!nativeWindows) assert.equal(shell(quotedSummary), null, quotedSummary);
        for (const command of [
          String.raw`& 'C:\Program Files\Ostrom\ostrom.exe' checkpoint list`,
          'cmd.exe /c "ostrom checkpoint list"',
          'powershell.exe -Command "ostrom checkpoint list"',
          'ostrom checkpoint list | Out-Host',
          ...(nativeWindows ? [quotedSummary] : []),
          "ostrom.exe checkpoint list",
          "ostrom checkpoint add --kind status --summary '%USERPROFILE%'",
        ]) {
          assert.equal(shell(command)?.permissionDecision, "deny", command);
          assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint", command);
        }
        if (nativeWindows) {
          prompt("manager");
          const ownerLineWithoutComma = checkpointWithComma.replace(",", "");
          assert.equal(shell(ownerLineWithoutComma), null);
          assert.equal(shell(checkpointWithComma).permissionDecision, "deny");
          assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint");
          assert.equal(tool("manager", name, { [key]: checkpointWithComma, shell: "/bin/bash" }).permissionDecision, "deny");
          assert.equal(denialEntries().at(-1).rule, "ostrom-checkpoint");
          assert.equal(shell("ostrom status").permissionDecision, "deny");
          assert.equal(denialEntries().at(-1).rule, "codex-shell-approval");
        }
      }
    });

    test("Codex JSON escalation is exempt at the cap only for shell calls in the current turn", () => {
      enrol("manager");
      prompt("manager");
      assert.equal(bash("manager", "awb escalate --help"), null);
      assert.equal(bash("manager", 'agent-workbench escalate --kind alert --summary "Weekly status" --json'), null);
      assert.equal(bash("manager", escalationJson), null);
      for (let index = 0; index < 2; index++) assert.equal(bash("manager", "pwd"), null);
      assert.equal(bash("manager", escalationJson), null);
      assert.equal(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count, 5);
      assert.match(bash("manager", "pwd").permissionDecisionReason, /sixth counted work call/);

      prompt("manager");
      for (let index = 0; index < 5; index++) assert.equal(bash("manager", "pwd"), null);
      assert.equal(bash("manager", escalationJson, { turn_id: "stale-turn" }).permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
      assert.equal(tool("manager", "Read", { command: escalationJson }).permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
      assert.equal(tool("manager", "exec_command", { cmd: "pwd", command: "awb escalate --json" })
        .permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
      for (const command of nonExemptEscalations) {
        assert.equal(bash("manager", command).permissionDecision, "deny", command);
      }
      assert.equal(tool("manager", "exec_command", { cmd: escalationJson }), null);
      assert.equal(tool("manager", "PowerShell", { command: escalationJson }), null);
    });

    test("share transfers accept literal sources and keep downloads inside the share directory", { skip: windows }, () => {
      enrol("manager");
      const home = path.join(directory, "home");
      const staging = shareStaging(home);
      const homeAlias = path.join(directory, "home-alias");
      fs.symlinkSync(home, homeAlias);
      const sibling = staging + "-other";
      fs.mkdirSync(sibling);
      const config = path.join(home, ".config", "agent-workbench", "share.json");
      const init = path.join(home, ".zshrc");
      fs.mkdirSync(path.dirname(config), { recursive: true });
      const repository = path.join(home, "repo");
      fs.mkdirSync(repository);
      const repositoryFile = path.join(repository, "source.pdf");
      fs.writeFileSync(repositoryFile, "fixture");
      fs.mkdirSync(path.join(home, "Attachments"), { recursive: true });
      for (const file of [config, init, path.join(sibling, "file"), path.join(staging, "report (draft).txt")]) {
        fs.writeFileSync(file, "fixture");
      }
      fs.symlinkSync(sibling, path.join(staging, "outside"));
      fs.symlinkSync(config, path.join(staging, "source-link"));
      fs.symlinkSync(path.join(home, "absent"), path.join(staging, "destination-link"));
      const alias = path.join(homeAlias, path.relative(home, staging));
      const runShare = (session, cmd, workdir, details, HOME = homeAlias) => event("PreToolUse", session, {
        tool_name: "exec_command", tool_input: { cmd, workdir }, ...details,
      }, { HOME });
      const url = `https://example.invalid/bucket/${SHARE_ID}?X-Amz-Expires=900&X-Amz-Signature=fake`;
      const installedScript = shellQuote(path.join(ROOT, "skills/workbench-setup/scripts/workbench.mjs"));
      const absoluteLauncher = shellQuote(path.join(homeAlias, ".local/bin/awb"));
      for (const command of [
        "awb share put 'report (draft).txt'",
        `agent-workbench share get '${url}' --out 'report & notes.txt'`,
        `awb share get "${url}"`,
        "awb help share",
        "awb status",
      ]) {
        prompt("manager");
        assert.equal(runShare("manager", command, alias), null, command);
      }
      prompt("manager");
      assert.equal(runShare("manager", `awb share put ${shellQuote(path.join(alias, "report (draft).txt"))}`, directory), null);
      for (const file of [path.join(home, "Attachments", "report (draft).txt"), repositoryFile, path.join(sibling, "file")]) {
        if (!fs.existsSync(file)) fs.writeFileSync(file, "fixture");
        prompt("manager");
        assert.equal(runShare("manager", `awb share put ${shellQuote(file)}`, directory), null, file);
      }
      prompt("manager");
      assert.equal(runShare("manager", `awb share get ${SHARE_ID}`, directory), null);

      for (const [command, cwd = staging] of [
        [`awb share get id --out ${shellQuote(init)}`],
        ["awb share put source-link"],
        ["awb share put missing"],
        ["awb share get id --out destination-link"],
        ["awb share get id --out 'report (draft).txt'"],
        ["awb share get id --out outside/new"],
        ["awb share get id --out missing/new"],
        ["awb share get id --out ~/.local/share/agent-workbench/share/new"],
      ]) {
        prompt("manager");
        const denied = runShare("manager", command, cwd);
        assert.equal(denied.permissionDecision, "deny", command);
        assert.match(denied.permissionDecisionReason, /~\/\.local\/share\/agent-workbench\/share\//, command);
      }
      const canonicalHint = "Use one canonical standalone `awb share put|get` command with literal arguments.";
      for (const command of [
        `${installedScript} share get ${SHARE_ID}`,
        `node ${installedScript} share get ${SHARE_ID}`,
        `npx @onsager/awb@0.2.66 share get ${SHARE_ID}`,
        `pnpm dlx agent-workbench@0.2.66 share get ${SHARE_ID}`,
        `cd ${shellQuote(sibling)} && awb share put file`,
        `${absoluteLauncher} share get ${SHARE_ID}`,
        "awb --home share put 'report (draft).txt'",
        "awb --json share get id",
        "awb share put test && pwd",
        "awb share put test > log.txt",
        `awb share get ${url}`,
        'awb share put "$(pwd)"',
        "awb share get ID; pwd",
        "awb share get ID | cat",
        "awb share put test\npwd",
        "awb share put test extra",
        "awb share put 'report (draft).txt' --help",
        `awb share get ${SHARE_ID} --out report.txt --help`,
      ]) {
        prompt("manager", "Manager work approval: https://example.invalid/approved");
        for (const session of ["manager", "unenrolled"]) {
          const denied = runShare(session, command, staging);
          assert.equal(denied.permissionDecision, "deny", command);
          assert.equal(denied.permissionDecisionReason.slice(0, canonicalHint.length), canonicalHint, command);
          const enrolmentSuffix = session === "unenrolled"
            ? " This top-level Codex session is not enrolled as a Manager. To use Manager rules, ask the harness owner to enrol session unenrolled."
            : "";
          assert.equal(denied.permissionDecisionReason.slice(canonicalHint.length), enrolmentSuffix, command);
        }
      }
      const outside = `awb share put ${shellQuote(repositoryFile)}`;
      const writer = { agent_id: "writer", agent_type: "haiku" };
      for (const result of [runShare("unenrolled", outside, directory), runShare("manager", outside, directory, writer)]) {
        assert.match(result.permissionDecisionReason, /require .*staging/);
      }
      const aliasedConfig = path.join(homeAlias, path.relative(home, config));
      fs.linkSync(config, path.join(staging, "config-hardlink"));
      for (const [session, file, details] of [
        ["manager", config], ["manager", aliasedConfig],
        ["manager", path.join(staging, "config-hardlink"), writer], ["unenrolled", config],
      ]) {
        assert.match(runShare(session, `awb share put ${shellQuote(file)}`, directory, details).permissionDecisionReason,
          /cannot include the local share credential file/);
      }
      assert.equal(runShare("manager", "awb share put 'report (draft).txt'", staging, writer), null);
      for (const command of [
        "awb share put 'report (draft).txt'",
        `agent-workbench share get ${SHARE_ID}`,
      ]) {
        const result = runShare("manager", command, staging, { agent_id: "read-only-worker", agent_type: "haiku-review" });
        assert.match(result.permissionDecisionReason, /Read-only Workers cannot edit files or run shell commands/, command);
      }

      prompt("manager");
      const get = `awb share get ${SHARE_ID}`;
      const attachment = path.join(home, "Attachments", "report (draft).txt");
      const saved = path.join(staging, SHARE_ID);
      fs.writeFileSync(saved, "already here");
      assert.equal(runShare("manager", get, repository).permissionDecision, "deny");
      fs.unlinkSync(saved);
      fs.symlinkSync(path.join(home, "absent"), saved);
      assert.equal(runShare("manager", get, repository).permissionDecision, "deny");
      for (const invalidHome of [path.join(home, "absent"), repositoryFile, "relative-home"]) {
        assert.equal(runShare("manager", get, repository, {}, invalidHome).permissionDecision, "deny");
      }
      fs.renameSync(staging, staging + "-original");
      assert.equal(runShare("manager", get, repository), null);
      assert.equal(runShare("manager", "awb share put source.pdf", repository), null);
      assert.equal(runShare("manager", `awb share put ${shellQuote(attachment)}`, repository), null);
      assert.equal(runShare("manager", get, repository, writer).permissionDecision, "deny");
      fs.symlinkSync(sibling, staging);
      assert.equal(runShare("manager", get, repository).permissionDecision, "deny");
      assert.equal(runShare("manager", "awb share put source.pdf", repository), null);
      assert.equal(runShare("manager", `awb share put ${shellQuote(attachment)}`, repository), null);
      assert.equal(runShare("manager", "awb share put file", staging, writer).permissionDecision, "deny");
    });

    test("share downloads obey normal Worker protections for explicit and default destinations", { skip: windows }, () => {
      const staging = shareStaging();
      const protectedCwd = path.join(directory, ".agents/skills/example-workbench/automations.d");
      fs.mkdirSync(protectedCwd, { recursive: true });
      const protectedFile = path.join(protectedCwd, "new.yml");
      const runShare = (cmd, workdir = staging) => event("PreToolUse", "writer", {
        tool_name: "exec_command", tool_input: { cmd, workdir }, agent_id: "writer", agent_type: "haiku",
      }, { HOME: directory });
      const url = shellQuote(`https://example.invalid/bucket/${SHARE_ID}?X-Amz-Signature=fixture`);
      assert.match(runShare(`awb share get ${SHARE_ID} --out ${shellQuote(protectedFile)}`).permissionDecisionReason,
        /cannot change the installed one-shot job policy/);
      const exceptions = path.join(directory, ".config/agent-workbench/exceptions.yml");
      assert.match(runShare(`awb share get ${SHARE_ID} --out ${shellQuote(exceptions)}`).permissionDecisionReason,
        /cannot change the AWB exception configuration or claims/);
      assert.match(runShare(`agent-workbench share get ${url}`, protectedCwd).permissionDecisionReason, /require .*staging/);
      assert.equal(runShare(`awb share get ${SHARE_ID}`), null);
      assert.equal(runShare(`awb share get ${SHARE_ID} --out ${shellQuote(path.join(staging, "received.pdf"))}`, protectedCwd), null);
      assert.equal(fs.existsSync(protectedFile), false);
      assert.equal(fs.existsSync(path.join(protectedCwd, SHARE_ID)), false);
    });

    test("share transfers explain the Windows restriction", { skip: !windows }, () => {
      enrol("manager");
      for (const cmd of [
        "awb.cmd --home alternate share put report.pdf",
        `node "C:\\cli\\bin\\awb.mjs" share get ${SHARE_ID}`,
        `npx agent-workbench share get ${SHARE_ID}`,
      ]) {
        prompt("manager");
        const result = tool("manager", "exec_command", { cmd, workdir: directory });
        assert.equal(result.permissionDecision, "deny", cmd);
        assert.match(result.permissionDecisionReason, /requires POSIX file permissions.*unsupported on Windows/, cmd);
        assert.equal(denialEntries().at(-1).rule, "manager-share-path", cmd);
      }
    });

    test("enrolled Codex Managers can prepare escalations with standalone read-only commands", () => {
      enrol("manager");
      prompt("manager");
      const args = "escalate --kind alert --summary 'Service is down' --json";
      const command = `awb ${args}`;
      const sendAsValue = "awb escalate --kind alert --summary '--send' --json";
      const sendCommands = [
        "awb escalate --kind alert --summary 'Service is down' --send",
        "awb escalate --kind alert --summary 'Service is down' --send --json",
        "agent-workbench escalate --send=true --kind alert --summary 'Service is down'",
        `${sendAsValue} --send`,
      ];
      for (const read of [command, `${command} --to chief`, `${command} --to=chief`, "awb escalate --help",
        `agent-workbench ${args}`, sendAsValue, `${command} -- --send`,
        `${command} --to chief --failover --reason 'Coordinator unavailable'`]) {
        prompt("manager");
        assert.equal(bash("manager", read), null, read);
      }
      for (const write of [...sendCommands, `${command} > out.json`, `${command} | cat`, `${command} && pwd`,
        'awb escalate --summary "$(touch out.json)" --json']) {
        const decision = bash("manager", write);
        assert.equal(decision?.permissionDecision, "deny", write);
        assert.match(decision.permissionDecisionReason, /Manager work approval/, write);
      }
      prompt("manager");
      for (let count = 0; count < 5; count++) assert.equal(bash("manager", "pwd"), null);
      assert.equal(bash("manager",
        "awb escalate --json --kind alert --summary Status --to chief --failover --reason 'Coordinator unavailable'"), null);
      assert.match(bash("manager", command).permissionDecisionReason, /sixth counted work call/);
      if (windows) {
        prompt("manager");
        const call = (cmd) => tool("manager", "exec_command", { cmd, workdir: directory });
        assert.equal(call(`AWB.CMD ${args}`), null);
        assert.equal(call(sendAsValue), null);
        for (const send of sendCommands) {
          const decision = call(send);
          assert.equal(decision?.permissionDecision, "deny", send);
          assert.match(decision.permissionDecisionReason, /Manager work approval/, send);
        }
        assert.match(call('awb escalate --summary "$env:BRIEF" --json').permissionDecisionReason, /Manager work approval/);
      }
    });

    test("unapproved Codex Managers can only dispatch a literal read-only codex exec", () => {
      enrol("manager");
      prompt("manager");
      const run = (command) => tool("manager", "Bash", { command, workdir: directory });
      for (const command of readOnlyCodexCommands) assert.equal(run(command.replaceAll("\n", "\r\n")), null, command);
      for (let i = 0; i < 2; i++) assert.equal(run("pwd"), null);
      assert.match(run(readOnlyCodexCommands[0]).permissionDecisionReason, /sixth counted work call/);

      const base = `codex exec -m gpt-6-luna -s read-only ${disableCodexMcpFeatures}`;
      for (const flags of ["--sandbox=danger-full-access", "--dangerously-bypass-approvals-and-sandbox", "--full-auto"]) {
        assert.match(run(`codex exec -m gpt-6-luna ${flags} 'Review.'`).permissionDecisionReason, /Codex exec sandbox policy/);
      }
      for (const command of [
        ...ordinaryCodexCommands,
        "codex exec -m gpt-6-luna 'Review.'",
        "codex exec -m gpt-6-luna -s read-only 'Review.'",
        `${base} --ignore-user-config 'Review.'`,
        "codex exec -m gpt-6-luna -s read-only --disable apps --disable plugins 'Review.'",
        `codex exec -s read-only ${disableCodexMcpFeatures} 'Review.'`,
        `codex exec -m gpt-6-luna -s workspace-write ${disableCodexMcpFeatures} 'Review.'`,
        `codex exec -m gpt-6.2-sol -s read-only ${disableCodexMcpFeatures} -c model_reasoning_effort=low 'Review.'`,
        `${base} - <<BRIEF\n$(printf prompt)\nBRIEF`,
        `${base} - <<BRIEF\nReview.\nBRIEF`,
        `${base} 'Review.' && pwd`,
        `${base} 'Review.' > output`,
        `${base} -o output 'Review.'`,
        `${base} -c approval_policy=never 'Review.'`,
        `${base} -c model_reasoning_effort=unknown 'Review.'`,
        `${base} -c mcp_servers.sample.enabled=true 'Review.'`,
        `${base} -c 'mcp_servers.sample.enabled="false"' 'Review.'`,
        `${base} -c mcp_servers.sample.child.enabled=false 'Review.'`,
        `${base} -c mcp_servers.sample.command=other 'Review.'`,
        `${base} -c sandbox_mode=workspace-write 'Review.'`,
        `${base} --unknown 'Review.'`,
        `${base} "$(pwd)"`,
        `${base} "$PROMPT"`,
        `${base} *`,
        `${base} --help`,
        `./${base} 'Review.'`,
        `/tmp/${base} 'Review.'`,
        `./timeout 60 ${base} 'Review.'`,
      ]) assert.match(run(command).permissionDecisionReason, /Manager work approval/, command);
    });

    test("native Windows Codex exec requires a single literal read-only command", { skip: !windows }, () => {
      enrol("manager");
      const call = (cmd) => {
        prompt("manager");
        return tool("manager", "exec_command", { cmd, workdir: directory });
      };
      const args = 'exec -m gpt-6-luna -s read-only ' + disableCodexMcpFeatures;
      for (const program of ["codex", "codex.exe", "CODEX.EXE"]) {
        assert.equal(call(program + " " + args + ' "Review this file."'), null);
      }
      for (const command of [
        "codex.exe exec -m gpt-6-luna -s read-only Review",
        'codex.exe --disable apps ' + args + ' "Review this file."',
        'codex.exe ' + args + ' "Review" | Set-Content notes.md',
        'codex.exe ' + args + ' "$env:BRIEF"',
        "Set-Content notes.md value",
      ]) assert.match(call(command).permissionDecisionReason, /Manager work approval/, command);
      assert.match(call('codex.exe exec -m gpt-6-luna --full-auto "Review"').permissionDecisionReason, /sandbox policy/);
      assert.match(call(String.raw`& "C:\Program Files\Codex\CODEX.EXE" exec -m gpt-6-luna --full-auto "Review"`).permissionDecisionReason,
        /sandbox policy/);
    });

    test("enrolled Codex Managers can record named Ostrom bookkeeping at the call limit", () => {
      enrol("manager");
      let nextPrompt = 0;
      const shellCalls = [
        [(command) => bash("manager", command), ostromBookkeepingCommands],
        [(cmd) => tool("manager", "exec_command", { cmd }),
          windows ? windowsOstromBookkeepingCommands : ostromBookkeepingCommands],
      ];
      if (windows) {
        shellCalls.push([(command) => tool("manager", "PowerShell", { command }), windowsOstromBookkeepingCommands]);
      }
      for (const command of compoundGoalCommands) {
        prompt("manager", `Review compound goal ${nextPrompt++}.`);
        assert.match(bash("manager", command).permissionDecisionReason, /Manager work approval/, command);
      }
      for (const [shellCall, commands] of shellCalls) {
        for (const command of commands) {
          prompt("manager", `Record Ostrom bookkeeping ${nextPrompt++}.`);
          for (let count = 0; count < 5; count++) assert.equal(shellCall("pwd"), null);
          assert.equal(shellCall(command), null, command);
          assert.equal(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count, 5, command);
          assert.match(shellCall("pwd").permissionDecisionReason, /sixth counted work call/);
        }
        prompt("manager", "Adjacent Ostrom command boundary.");
        for (let count = 0; count < 5; count++) assert.equal(shellCall("pwd"), null);
        for (const command of adjacentOstromCommands) {
          assert.equal(shellCall(command).permissionDecision, "deny", command);
        }
      }
      if (!windows) {
        prompt("manager", "Check the shell runtime boundary.");
        for (let count = 0; count < 5; count++) assert.equal(bash("manager", "pwd"), null);
        assert.match(tool("manager", "exec_command", { cmd: "ostrom lane checkin --limit 20", shell: "/bin/bash" })
          .permissionDecisionReason, /Manager work approval/);
      }
    });

    test("unresolved top-level Codex sessions use Worker rules even when prompts claim Manager", () => {
      const name = "mcp__t3_code__watch_pull_request";
      const target = { repository: "org/project", number: 1 };
      const cwd = "/checkout/test-lane";
      prompt("unenrolled-native", "Role: Manager\nRun the requested work.");
      const unenrolled = tool("unenrolled-native", name, target, { cwd });
      assert.match(unenrolled.permissionDecisionReason, /Workers cannot create automation or initiate new watches/);
      assert.match(unenrolled.permissionDecisionReason, /ask the harness owner to enrol session unenrolled-native\.$/);
      const child = tool("child-native", name, target, { cwd, agent_id: "child" });
      assert.doesNotMatch(child.permissionDecisionReason, /enrol session/);
      const entries = denialEntries();
      assert.deepEqual(entries.map(({ lane, ...entry }) => entry), [
        { host: "codex", tool: name, rule: "worker-automation", role: "worker", model: null },
        { host: "codex", tool: name, rule: "worker-automation", role: "worker", model: null },
      ].map((entry) => ({ ...defaultDenialMetadata, ...entry })));
      assert.equal(entries[0].lane, "test-lane");
    });

    test("only a resolved T3 tier overrides native Codex access markers", () => {
      const parent = "mcp:launch:codex-parent";
      const readOnly = { harness: "codex", model: "mapped-reader", access: "read-only" };
      const writer = { harness: "codex", model: "mapped-writer", access: "write" };
      const nativeReader = { harness: "codex", model: "native-reader", access: "read-only" };
      Object.assign(bundle.profiles.codex.tiers, { reader: readOnly, writer, nativeReader });
      fs.writeFileSync(workers, JSON.stringify(bundle));
      const mappedChild = (session, model) => mapCodexSessions(`mcp:delegate:${session}`,
        { relationshipToParent: "subagent", parentThreadId: parent }, [session], null, {
          providerInstanceId: "codex", modelSelection: { model },
        });

      mappedChild("mapped-readonly", readOnly.model);
      assert.match(patch("mapped-readonly", { agent_id: "native-writer", agent_type: "writer" }).permissionDecisionReason, readOnlyDenial);
      assert.equal(denialEntries().at(-1).rule, "read-only-worker");

      mappedChild("mapped-writer", writer.model);
      assert.equal(patch("mapped-writer", { agent_id: "native-reader", agent_type: "nativeReader" }), null);

      mappedChild("unmatched-model", "not-configured");
      assert.match(patch("unmatched-model", { agent_id: "native-reader", agent_type: "nativeReader" }).permissionDecisionReason, readOnlyDenial);

      mappedChild("missing-model", undefined);
      assert.match(patch("missing-model", { agent_id: "native-reader", agent_type: "nativeReader" }).permissionDecisionReason, readOnlyDenial);

      mappedChild("agent-id-only", readOnly.model);
      assert.match(patch("agent-id-only", { agent_id: "native-writer" }).permissionDecisionReason, readOnlyDenial);
    });

    test("marker-free mapped Codex child does not borrow the ambient T3 thread tier", () => {
      const parent = "mcp:launch:codex-parent";
      const readOnly = { harness: "codex", model: "ambient-reader", access: "read-only" };
      Object.assign(bundle.profiles.codex.tiers, { reader: readOnly });
      fs.writeFileSync(workers, JSON.stringify(bundle));
      mapCodexSessions("mcp:delegate:ambient-readonly", {
        relationshipToParent: "subagent", parentThreadId: parent,
      }, ["ambient-readonly"], null, { providerInstanceId: "codex", modelSelection: { model: readOnly.model } });
      mapCodexSessions("mcp:delegate:unresolved-child", {
        relationshipToParent: "subagent", parentThreadId: parent,
      }, ["unresolved-child"], null, { providerInstanceId: "codex", modelSelection: { model: "unmatched-model" } });
      mapCodexSessions("mcp:delegate:missing-child-model", {
        relationshipToParent: "subagent", parentThreadId: parent,
      }, ["missing-child-model"], null, { providerInstanceId: "codex" });

      assert.match(patchWithEnv("ambient-readonly", {}, { T3CODE_THREAD_ID: "mcp:delegate:ambient-readonly" })
        .permissionDecisionReason, readOnlyDenial);
      assert.equal(patchWithEnv("unresolved-child", {}, { T3CODE_THREAD_ID: "mcp:delegate:ambient-readonly" }), null);
      assert.equal(patchWithEnv("missing-child-model", {}, { T3CODE_THREAD_ID: "mcp:delegate:ambient-readonly" }), null);
    });

    test("ambiguous T3 Codex identity cannot inherit legacy Manager enrollment", () => {
      const native = "ambiguous-manager";
      mapCodexSessions("mcp:launch:first", { relationshipToParent: null }, [native]);
      mapCodexSessions("mcp:launch:second", { relationshipToParent: null }, [native]);
      enrol(native);
      prompt(native, "Role: Manager\nProceed.");
      const denial = tool(native, "mcp__t3_code__watch_pull_request", { repository: "org/project", number: 1 });
      assert.match(denial.permissionDecisionReason, /Workers cannot create automation or initiate new watches/);
      assert.equal(denialEntries().at(-1).role, "worker");
      assert.equal(denialEntries().at(-1).rule, "worker-automation");
    });

    test("Codex provider mapping without a projected thread cannot inherit legacy Manager enrollment", () => {
      const native = "unprojected-manager";
      const thread = "mcp:launch:unprojected-manager";
      mapCodexSessions(thread, { relationshipToParent: null }, [native]);
      const db = new DatabaseSync(databaseFile());
      try {
        db.prepare("DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ?").run(thread);
      } finally {
        db.close();
      }
      enrol(native);
      prompt(native, "Role: Manager\nProceed.");
      const denial = tool(native, "mcp__t3_code__watch_pull_request", { repository: "org/project", number: 1 });
      assert.match(denial.permissionDecisionReason, /Workers cannot create automation or initiate new watches/);
      assert.equal(denialEntries().at(-1).role, "worker");
      assert.equal(denialEntries().at(-1).rule, "worker-automation");
    });

    test("mapped Codex forks cannot inherit legacy Manager enrollment", () => {
      const parentNative = "fork-parent-manager";
      const forkNative = "fork-child-manager";
      const parent = "mcp:launch:parent";
      mapCodexSessions(parent, { relationshipToParent: null }, [parentNative]);
      mapCodexSessions("thread:fork:child", { relationshipToParent: "fork", parentThreadId: parent }, [forkNative]);
      enrol(forkNative);
      prompt(forkNative, "Review the assigned work.");
      const denial = tool(forkNative, "mcp__t3_code__watch_pull_request", { repository: "org/project", number: 1 });
      assert.match(denial.permissionDecisionReason, /Workers cannot create automation or initiate new watches/);
      assert.equal(denialEntries().at(-1).role, "worker");
      assert.equal(denialEntries().at(-1).rule, "worker-automation");
    });

    test("unresolved Codex sessions cannot combine awb share with other shell commands", { skip: windows }, () => {
      const decision = bash("unresolved-share", "awb share put artifact && pwd", { workdir: directory });
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason, /one canonical standalone `awb share put\|get` command/);
      assert.equal(denialEntries().at(-1).rule, "manager-share-path");
      assert.equal(denialEntries().at(-1).role, "worker");
    });

    test("unresolved Codex sessions hit the Windows share restriction first", { skip: !windows }, () => {
      const decision = bash("unresolved-share", "awb share put artifact && pwd", { workdir: directory });
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason, /requires POSIX file permissions.*unsupported on Windows/);
      assert.equal(denialEntries().at(-1).rule, "manager-share-path");
      assert.equal(denialEntries().at(-1).role, "worker");
    });

    test("enrolled Codex Managers can use counted one-shot GitHub reads without approval", () => {
      enrol("manager");
      for (const command of [...githubReads, "gh pr list --state open", "gh issue view 1", "gh issue list --limit 10",
        "gh\tpr list --label 'help wanted'", 'gh issue list --label "good first issue"', "gh issue view 1 --json title --jq .title",
        "gh issue view -- -cw", "gh issue view -- --web"]) {
        prompt("manager");
        assert.equal(tool("manager", "exec_command", { cmd: command }), null, command);
        assert.equal(JSON.parse(fs.readFileSync(stateFile("manager"), "utf8")).count, 1);
      }
      for (const command of ["gh pr checks 1 --watch", "gh run watch 123"]) {
        assert.match(bash("manager", command).permissionDecisionReason, /watch_pull_request/);
      }
      for (const command of ["gh api -X DELETE repos/o/r", "gh api repos/o/r -f key=value",
        "gh pr merge 1", "gh issue close 1", "gh pr list --web", "gh issue view 1 -w", "gh issue list --web=true",
        "gh issue view 1 -cw", "gh pr list -aw", "gh issue list --label -- --web",
        "gh pr view 1 > out.txt", "gh pr view 1; touch out.txt", "gh run view $(touch out.txt)", "gh pr list | head"]) {
        assert.match(bash("manager", command).permissionDecisionReason, /Manager work approval/, command);
      }
    });

    test("approval-free GitHub reads reject shell syntax outside the literal argument allowlist", () => {
      enrol("manager");
      prompt("manager");
      for (const command of ["gh pr list --label foo#bar --web", "gh issue view 1 # comment",
        "gh pr list --label bug --web", "gh pr list\n", "gh issue view 1\ngh pr list", "gh pr list\r",
        "gh pr list --label $LABEL", 'gh pr list --label "$LABEL"', "gh pr list --label `pwd`"]) {
        assert.match(bash("manager", command).permissionDecisionReason, /Manager work approval/, command);
      }
    });

    test("approval-free GitHub API reads require an allowlisted endpoint and options", () => {
      enrol("manager");
      for (const command of githubApiReads) {
        prompt("manager");
        assert.equal(bash("manager", command), null, command);
      }
      for (const command of rejectedGithubApiCommands) {
        assert.match(bash("manager", command).permissionDecisionReason, /Manager work approval/, command);
      }
    });

    test("GitHub API quoting allows shell metacharacters only on POSIX", () => {
      enrol("manager");
      for (const command of posixOnlyGithubApiReads) {
        prompt("manager");
        const result = tool("manager", "exec_command", { command });
        if (windows) assert.match(result.permissionDecisionReason, /Manager work approval/, command);
        else assert.equal(result, null, command);
      }
    });

    test("unapproved Codex Managers can patch project memory only", () => {
      enrol("manager");
      const memory = path.join(os.homedir(), ".claude/projects/p/memory");
      const note = path.join(memory, "note.md");
      const add = `*** Add File: ${note}\n+note`;
      const apply = (body) => {
        prompt("manager");
        return tool("manager", "apply_patch", { command: `*** Begin Patch\n${body}\n*** End Patch` }, { cwd: memory });
      };
      const move = (from, to) => `*** Update File: ${from}\n*** Move to: ${to}\n@@\n-old\n+new`;
      assert.equal(apply(add), null);
      assert.equal(apply(move("note.md", "renamed.md")), null);
      const outside = path.join(directory, "task.txt");
      for (const body of [`${add}\n*** Add File: ${outside}\n+work`, move(note, outside), move(outside, note),
        `${add}\n*** Unknown File: ${outside}`]) {
        assert.equal(apply(body).permissionDecision, "deny", body);
      }
    });

    test("Codex Manager approval gates edits and other shell work", () => {
      enrol("approved", "unapproved", "worker");
      prompt("unapproved");
      assert.match(bash("unapproved", "touch task.txt").permissionDecisionReason, /need `Manager work approval:/);
      assert.equal(bash("outside", "touch task.txt"), null);
      prompt("approved", APPROVED);
      assert.equal(bash("approved", "touch task.txt"), null);
      assert.equal(patch("approved"), null);
      assert.equal(bash("approved", "gh run view 123 --log"), null);
      assert.equal(bash("outside", "gh run view 123 --log"), null);
      assert.equal(bash("approved", "gh run view 123 --log", { agent_id: "child" }), null);
      assert.equal(patch("approved", { turn_id: "turn-2" }).permissionDecision, "deny");
      prompt("approved", "Plan the next turn.", { turn_id: "turn-2" });
      assert.equal(JSON.parse(fs.readFileSync(stateFile("approved"), "utf8")).approved, false);
      assert.equal(patch("approved", { turn_id: "turn-2" }).permissionDecision, "deny");
      prompt("worker", "Role: Worker\nMake the change.");
      assert.equal(patch("worker"), null);
      assert.equal(bash("worker", "touch task.txt"), null);
      enrol();
      assert.equal(patch("approved", { turn_id: "turn-2" }), null);
      assert.equal(bash("approved", "gh run view 123 --log"), null);
    });

    test("a same-turn Codex completion preserves approval and the bound browser profile", () => {
      configureBrowser();
      const session = "approved-completion";
      const turn = { turn_id: "turn-1" };
      const open = "mcp__t3_code_direct__preview_open";
      const bot = { profileId: BOT, reuseExistingTab: false, url: BOT_URL };
      const state = () => JSON.parse(fs.readFileSync(stateFile(session), "utf8"));
      enrol(session);
      prompt(session, `${APPROVED}\n${BROWSER_TASK}`, turn);
      assert.equal(tool(session, open, bot), null);
      const original = state();
      assert.deepEqual(original.browser, [BOT]);
      assert.equal(original.botProfile, BOT);
      prompt(session, "Delegated task completed.", turn);
      assert.equal(patch(session), null);
      assert.equal(tool(session, "exec_command", { cmd: "git status" }), null);
      assert.equal(tool(session, open, bot), null);

      prompt(session, `${APPROVED}\nBrowser task: bot-other https://example.test/task`, turn);
      assert.deepEqual(state(), original);

      prompt(session, "Delegated task completed.", { turn_id: "turn-2" });
      assert.deepEqual(state(), { worker: false, count: 0, approved: false, turn: "turn-2", botProfile: BOT });
      assert.match(patch(session).permissionDecisionReason, /Manager work approval/);
      assert.match(tool(session, open, bot).permissionDecisionReason, /current approved Manager turn/);
    });

    test("a same-turn Codex submit cannot add approval or reset the work count", () => {
      const session = "unapproved-completion";
      const turn = { turn_id: "turn-1" };
      const state = () => JSON.parse(fs.readFileSync(stateFile(session), "utf8"));
      enrol(session);
      prompt(session, "Review the task.", turn);
      for (let index = 0; index < 4; index++) assert.equal(tool(session, "Read"), null);
      prompt(session, `${APPROVED}\n${BROWSER_TASK}`, turn);
      assert.deepEqual(state(), { worker: false, count: 4, approved: false, turn: "turn-1" });
      assert.match(patch(session).permissionDecisionReason, /Manager work approval/);
      assert.match(tool(session, "Read").permissionDecisionReason, /sixth counted work call/);
      prompt(session, "Start the next task.", { turn_id: "turn-2" });
      assert.equal(tool(session, "Read"), null);
      assert.equal(state().count, 1);
    });

    test("Codex approval requires a turn ID on the prompt and the tool call", () => {
      const session = "missing-turn-id";
      enrol(session);
      for (const turn_id of [undefined, ""]) {
        prompt(session, APPROVED);
        assert.equal(patch(session), null);
        assert.match(patch(session, { turn_id }).permissionDecisionReason, /Manager work approval/);
        event("UserPromptSubmit", session, { prompt: "Delegated task completed.", turn_id });
        assert.match(patch(session).permissionDecisionReason, /Manager work approval/);
        assert.match(patch(session, { turn_id }).permissionDecisionReason, /Manager work approval/);
      }
    });

    test("enrolled Codex Managers use the launch and configure rules under both T3 namespaces", () => {
      const ids = { environmentId: "env", projectId: "project" };
      const approved = "Run the task.\nL3 approval: https://example.test/approval";
      const model = "codex/example/manager-model";
      const bareModel = "example/manager-model";
      const target = "configured-target";
      const overlay = path.join(directory, "manager-models.yml");
      fs.writeFileSync(overlay, JSON.stringify({ profile: "codex", policy: {
        manager_models: [model, "example/other-manager"], manager_threads: [target],
      } }));
      fs.writeFileSync(workers, JSON.stringify(workerBundle(WORKERS, [overlay])));
      const launch = { ...ids, modelSelection: { model } };
      const configure = { threadId: "thread-1", modelSelection: { model: "gpt-6-luna" } };
      const configureManager = { threadId: target, modelSelection: { provider: "codex", model: bareModel } };
      const create = { threads: [{ target: { ...ids, model: "gpt-6-luna" }, prompt: "Inspect the project." }] };
      for (const namespace of ["mcp__t3_code__", "mcp__t3_code_direct__"]) {
        const session = namespace.includes("direct") ? "manager-direct" : "manager-legacy";
        const worker = `${session}-worker`;
        const launchTool = namespace + "t3_thread_launch";
        const createTool = namespace + "create_threads";
        const configureTool = namespace + "t3_thread_configure";
        writeEnrolment({ sessions: [session, worker], threads: ["enrolled-but-not-listed"] });
        prompt(session);
        assert.match(tool(session, launchTool, launch).permissionDecisionReason, /L3 approval:/);
        assert.equal(tool(session, launchTool, { ...launch, message: approved }), null);
        assert.equal(tool(session, launchTool, { ...launch, modelSelection: configureManager.modelSelection, message: approved }).permissionDecision, "deny");
        assert.equal(tool(session, launchTool, { ...launch, projectId: "", message: approved }).permissionDecision, "deny");
        assert.equal(tool(session, createTool, create), null);
        assert.equal(tool(session, createTool, { threads: [{ target: { ...ids, model } }] }).permissionDecision, "deny");
        assert.equal(tool(session, createTool, { threads: [{ target: { ...ids, model: bareModel }, prompt: approved }] }).permissionDecision, "deny");
        for (const tierModel of ["gpt-6-luna", "codex/gpt-6.2-sol"]) {
          assert.equal(tool(session, configureTool, { ...configure, modelSelection: { model: tierModel } }), null);
        }
        for (const managerModel of [model, bareModel, "codex/example/other-manager"]) {
          assert.equal(tool(session, configureTool, { ...configureManager, modelSelection: { provider: "codex", model: managerModel } }), null);
        }
        assert.equal(tool(session, configureTool, { ...configureManager, threadId: "enrolled-but-not-listed" }).permissionDecision, "deny");
        assert.equal(tool(session, configureTool, { modelSelection: configureManager.modelSelection }).permissionDecision, "deny");
        assert.equal(tool(session, configureTool, { modelSelection: configure.modelSelection }).permissionDecision, "deny");
        for (const modelSelection of [
          { provider: "codex", model: "example/unlisted" },
          { provider: "codex", model: `codex/${model}` },
          { provider: "other", model: bareModel },
        ]) {
          assert.equal(tool(session, configureTool, { ...configureManager, modelSelection }).permissionDecision, "deny");
        }
        prompt(worker, `Role: Worker\n${APPROVED}`);
        for (const notManager of ["outside", worker]) {
          assert.equal(tool(notManager, launchTool, { ...launch, message: approved }).permissionDecision, "deny");
          assert.equal(tool(notManager, createTool, create).permissionDecision, "deny");
          assert.equal(tool(notManager, configureTool, configure).permissionDecision, "deny");
          assert.equal(tool(notManager, configureTool, configureManager).permissionDecision, "deny");
        }
        assert.equal(tool(session, launchTool, { ...launch, message: approved }, { agent_type: "worker" }).permissionDecision, "deny");
      }
    });

    test("a Manager model pair grants only the exact configure target and model", () => {
      const model = "gemini-4-carbon";
      const trial = "trial-thread";
      const legacyModel = "example/legacy-manager";
      const legacyTarget = "legacy-target";
      const overlay = path.join(directory, "trial-model.yml");
      fs.writeFileSync(overlay, JSON.stringify({ profile: "codex", policy: {
        manager_model_pairs: [{ thread: trial, model }],
        manager_models: [legacyModel], manager_threads: [legacyTarget],
      } }));
      fs.writeFileSync(workers, JSON.stringify(workerBundle(WORKERS, [overlay])));
      enrol("manager");
      prompt("manager");
      const configure = (threadId, model, session = "manager") => tool(session, "mcp__t3_code__t3_thread_configure", {
        threadId, modelSelection: { instanceId: "example-provider", model },
      });
      assert.equal(configure(trial, model), null);
      assert.equal(configure(trial, model, "outside").permissionDecision, "deny");
      assert.equal(configure(legacyTarget, model).permissionDecision, "deny");
      assert.equal(configure(trial, legacyModel).permissionDecision, "deny");
      assert.equal(configure(trial, `codex/${model}`).permissionDecision, "deny");
      assert.equal(configure(legacyTarget, legacyModel), null);

      const ids = { environmentId: "env", projectId: "project" };
      const approval = "L3 approval: https://example.test/approval";
      const launch = { ...ids, modelSelection: { model }, message: approval, threadId: trial };
      assert.equal(tool("manager", "mcp__t3_code__t3_thread_launch", launch).permissionDecision, "deny");
      const create = { threads: [{ target: { ...ids, model, threadId: trial }, prompt: approval }] };
      assert.equal(tool("manager", "mcp__t3_code__create_threads", create).permissionDecision, "deny");
    });

    test("Codex direct delegation and schedules keep the shared tool rules", () => {
      enrol("direct-manager");
      prompt("direct-manager");
      const delegate = "mcp__t3_code_direct__delegate_task";
      const schedule = "mcp__t3_code_direct__schedule_task";
      const input = { target: { model: "gpt-6-luna" }, task: "Inspect this." };
      assert.equal(tool("direct-manager", delegate, input).updatedInput.task, "Role: Worker\nInspect this.");
      assert.equal(tool("outside", delegate, input), null);
      assert.match(tool("direct-manager", delegate, { target: {} }).permissionDecisionReason, /Set target.model/);
      assert.match(tool("outside", delegate, { target: {} }).permissionDecisionReason, /Set target.model/);
      for (const session of ["direct-manager", "outside"]) {
        assert.match(tool(session, schedule, {}).permissionDecisionReason, /policy\.schedules/);
        assert.equal(tool(session, schedule, { scheduledTaskId: "s-1", enabled: false }), null);
      }
      assert.equal(JSON.parse(fs.readFileSync(stateFile("direct-manager"), "utf8")).count, 0);
    });

    test("Codex Managers may create and re-enable registered schedules on their mapped T3 thread", () => {
      const thread = "registered-thread";
      const workerThread = "worker-thread";
      const schedule = { type: "once", runAt: "2027-01-15T09:00:00Z" };
      const input = { title: "One-time check", prompt: "Check service health.", bindToCurrentThread: true, schedule };
      const fixedInput = { ...input, title: "Daily check", schedule: { type: "fixed_time", timeOfDay: "09:00" } };
      const intervalInput = { ...input, title: "Interval check", schedule: { type: "interval", everyMs: 60000 } };
      const reenable = { scheduledTaskId: "task-1", enabled: true };
      const fixedReenable = { ...reenable, scheduledTaskId: "task-2" };
      const intervalReenable = { ...reenable, scheduledTaskId: "task-3" };
      const optedInReenable = { ...reenable, scheduledTaskId: "task-4" };
      const intervalPromptUpdate = { scheduledTaskId: "task-3", prompt: "Review the current health report." };
      const onceScheduleUpdate = { scheduledTaskId: reenable.scheduledTaskId, schedule };
      const fixedScheduleUpdate = { scheduledTaskId: fixedReenable.scheduledTaskId, schedule: fixedInput.schedule };
      const intervalScheduleUpdate = { scheduledTaskId: intervalReenable.scheduledTaskId, schedule: intervalInput.schedule };
      const overlay = path.join(directory, "schedule-workers.yml");
      fs.writeFileSync(overlay, JSON.stringify({ policy: { schedules: [
        { name: input.title, thread, schedule, task_id: reenable.scheduledTaskId },
        { name: input.title, thread: workerThread, schedule, task_id: reenable.scheduledTaskId },
        { name: fixedInput.title, thread, schedule: fixedInput.schedule, task_id: fixedReenable.scheduledTaskId },
        { name: intervalInput.title, thread, schedule: intervalInput.schedule, task_id: intervalReenable.scheduledTaskId,
          fresh_session: true },
        { name: "Approved existing interval", thread, schedule: intervalInput.schedule, task_id: optedInReenable.scheduledTaskId,
          fresh_session: true, allow_interval_enable: true },
      ] } }));
      fs.writeFileSync(workers, JSON.stringify(workerBundle(WORKERS, [overlay])));

      const topLevel = { relationshipToParent: null };
      mapCodexSessions(thread, topLevel, ["thread-manager", "session-manager"]);
      mapCodexSessions("other-thread", topLevel, ["wrong-thread"]);
      mapCodexSessions(workerThread, { relationshipToParent: "subagent" }, ["delegated-worker"]);
      writeEnrolment({
        threads: [thread, "other-thread"],
        sessions: ["session-manager", "unmapped-manager", "delegated-worker"],
      });
      const tools = ["mcp__t3_code__schedule_task", "mcp__t3_code_direct__schedule_task"];
      const allowed = (session) => {
        for (const name of tools) {
          assert.equal(tool(session, name, input), null);
          assert.equal(tool(session, name, reenable), null);
          assert.equal(tool(session, name, fixedInput), null);
          assert.equal(tool(session, name, fixedReenable), null);
          assert.equal(tool(session, name, intervalInput)?.permissionDecision, "deny");
          assert.equal(tool(session, name, intervalReenable)?.permissionDecision, "deny");
          assert.equal(tool(session, name, optedInReenable), null);
          for (const extra of [{ freshSession: true }, { prompt: "Edit and enable" }, { environmentId: "remote" },
            { schedule: intervalInput.schedule }]) {
            assert.equal(tool(session, name, { ...optedInReenable, ...extra })?.permissionDecision, "deny");
          }
          assert.equal(tool(session, name, intervalPromptUpdate), null);
          assert.equal(tool(session, name, onceScheduleUpdate), null);
          assert.equal(tool(session, name, fixedScheduleUpdate), null);
          assert.equal(tool(session, name, intervalScheduleUpdate)?.permissionDecision, "deny");
          assert.equal(tool(session, name, { ...intervalPromptUpdate, freshSession: true })?.permissionDecision, "deny");
        }
        assert.equal(JSON.parse(fs.readFileSync(stateFile(session), "utf8")).count, 0);
      };
      const denied = (session, details) => {
        for (const payload of [input, reenable, intervalPromptUpdate, optedInReenable, onceScheduleUpdate, fixedScheduleUpdate]) {
          const decision = tool(session, tools[0], payload, details);
          assert.equal(decision?.permissionDecision, "deny", session);
          assert.match(decision.permissionDecisionReason, /policy\.schedules/);
        }
      };

      denied("thread-manager"); // No turn yet.
      prompt("thread-manager");
      allowed("thread-manager");
      denied("thread-manager", { turn_id: "stale-turn" });
      denied("thread-manager", { agent_type: "worker" });

      for (const session of ["session-manager", "wrong-thread", "unmapped-manager", "delegated-worker"]) prompt(session);
      allowed("session-manager");
      prompt("session-manager", "Role: Worker\nDo the assigned work.");
      denied("session-manager");
      denied("wrong-thread");
      denied("unmapped-manager");
      denied("delegated-worker");

      writeEnrolment({ sessions: ["session-manager"] });
      denied("thread-manager"); // Still mapped, but no longer enrolled.
    });

    test("Codex PR watches require an enrolled Manager under both T3 namespaces", () => {
      enrol("manager");
      prompt("manager");
      const target = { repository: "org/project", number: 1, host: "cafe" };
      for (const watch of ["mcp__t3_code__watch_pull_request", "mcp__t3_code_direct__watch_pull_request"]) {
        assert.equal(tool("manager", watch, target), null);
        assert.equal(tool("outside", watch, target).permissionDecision, "deny");
        assert.equal(tool("manager", watch, target, { agent_id: "child" }).permissionDecision, "deny");
        assert.equal(tool("manager", watch, target, { agent_type: "worker" }).permissionDecision, "deny");
      }
    });

    test("Codex applies PR status under both installed watch matchers after enrolment checks", { skip: windows }, () => {
      enrol("manager");
      prompt("manager");
      const gh = mockPrStatus();
      const target = { repository: "org/project", number: 27, host: "github.com" };
      const env = gh.env({ state: "OPEN", isDraft: false, mergeable: "CONFLICTING" });
      for (const tool_name of ["mcp__t3_code__watch_pull_request", "mcp__t3_code_direct__watch_pull_request"]) {
        assert.equal(event("PreToolUse", "manager", { tool_name, tool_input: target }, env)?.permissionDecisionReason, PR_WATCH_DENIAL);
        assert.match(event("PreToolUse", "worker", { tool_name, tool_input: target, agent_id: "child" }, env)
          .permissionDecisionReason, /Workers cannot create automation/);
      }
      assert.equal(gh.calls().length, 2);
    });

    test("only enrolled non-Worker Codex Managers can request secrets through either namespace or the bare tool", () => {
      enrol("manager", "brief-worker");
      mapCodexSessions("worker-thread", { relationshipToParent: "subagent" }, ["t3-worker"]);
      prompt("manager");
      prompt("brief-worker", "Role: Worker\nRun the assigned task.");
      for (const name of ["mcp__t3_code__request_secret", "mcp__t3_code_direct__request_secret", "request_secret"]) {
        assert.equal(tool("manager", name), null);
        for (const [session, details] of [["brief-worker"], ["t3-worker"], ["unenrolled"], ["manager", { agent_id: "child" }],
          ["manager", { agent_type: "worker" }]]) {
          const result = tool(session, name, {}, details);
          assert.equal(result.permissionDecision, "deny", name);
          assert.match(result.permissionDecisionReason, /Report which secret is needed to your Manager/);
          assert.equal(denialEntries().at(-1).rule, "worker-secret");
        }
      }
    });

    test("Codex Workers can list environments, and only enrolled Managers can link or unlink them", () => {
      enrol("manager", "brief-worker");
      mapCodexSessions("worker-thread", { relationshipToParent: "subagent" }, ["t3-worker"]);
      prompt("brief-worker", "Role: Worker\nRun the assigned task.");
      const workerCalls = [
        ["brief-worker"], ["t3-worker"], ["unenrolled"],
        ["manager", { agent_id: "child" }], ["manager", { agent_type: "worker" }],
      ];
      for (const prefix of ["", "mcp__t3_code__", "mcp__t3_code_direct__"]) {
        prompt("manager");
        for (const operation of ["link", "unlink"]) {
          const name = `${prefix}t3_environment_${operation}`;
          assert.equal(tool("manager", name), null, name);
          for (const [session, details] of workerCalls) {
            const result = tool(session, name, {}, details);
            assert.equal(result?.permissionDecision, "deny", `${session}: ${name}`);
            assert.match(result.permissionDecisionReason, /Report the needed machine to your Manager/);
            assert.equal(denialEntries().at(-1).rule, "worker-environment-link");
          }
        }
        for (const [session, details] of workerCalls) {
          assert.equal(tool(session, `${prefix}t3_environment_links`, {}, details), null);
        }
      }
    });

    test("Codex Worker sends to configured Managers and a T3 parent require queue mode", () => {
      const { T3CODE_HOME } = t3Env();
      const lineage = { relationshipToParent: "subagent", parentThreadId: sendParent };
      mapCodexSessions("codex-child", lineage, ["t3-worker"]);
      const fork = { ...lineage, relationshipToParent: "fork" };
      mapCodexSessions("codex-brief", fork, ["brief-worker"]);
      mapCodexSessions("codex-exec", fork, []);
      mapCodexSessions("codex-manager", { relationshipToParent: null }, ["manager"]);
      enrol("manager", "brief-worker");
      prompt("manager");
      prompt("brief-worker", "Role: Worker\nRun the assigned task.");
      const sendTool = (session, name, T3CODE_THREAD_ID) => (tool_input) =>
        event("PreToolUse", session, { tool_name: name, tool_input }, { T3CODE_HOME, T3CODE_THREAD_ID });
      const workers = [
        sendTool("t3-worker", "mcp__t3_code__t3_thread_send", "codex-launch"),
        sendTool("brief-worker", "mcp__t3_code_direct__t3_thread_send", "codex-brief-launch"),
        sendTool("unenrolled", "t3_thread_send", "codex-exec"),
      ];
      configureChief(sendChief, [sendPeer]);
      for (const sendWorker of workers) {
        for (const target of [sendPeer, sendChief.thread]) assertWorkerSendModes(sendWorker, target);
      }
      const manager = sendTool("manager", "mcp__t3_code_direct__t3_thread_send", "codex-manager");
      for (const mode of [undefined, "auto", "steer"]) assertSendAllowed(manager(sendInput(sendPeer, mode)), mode);
      for (const target of [sendPeer, "unregistered-target"]) {
        assert.match(manager({ threadId: target, message: "Please review this decision." }).permissionDecisionReason,
          /exactly one final WB_MSG footer/);
      }
      enrol("manager", "brief-worker", "standalone");
      const unmapped = sendTool("standalone", "mcp__t3_code_direct__t3_thread_send", "stale-launch-thread");
      assert.match(unmapped(sendInput("any-target", "queue")).permissionDecisionReason, /native T3 sender identity/);
      const workerWithoutFooter = workers[0]({ threadId: sendPeer, mode: "queue", message: "Please review this." });
      assert.equal(workerWithoutFooter?.updatedInput, undefined);
      configureChief(sendChief, []);
      for (const sendWorker of workers) assertWorkerSendModes(sendWorker, sendParent);
    });

    test("ambiguous Codex mapping still resolves ambient delegated parent for Worker send mode", () => {
      const { T3CODE_HOME } = t3Env();
      mapCodexSessions("ambiguous-thread-a", { relationshipToParent: null }, ["ambiguous-native"]);
      mapCodexSessions("ambiguous-thread-b", { relationshipToParent: null }, ["ambiguous-native"]);
      mapT3Sessions(T3CODE_HOME, "ambient-child", {
        relationshipToParent: "subagent", parentThreadId: sendParent,
      }, [], "codex");
      const send = (mode) => event("PreToolUse", "ambiguous-native", {
        tool_name: "mcp__t3_code_direct__t3_thread_send",
        tool_input: sendInput(sendParent, mode),
      }, { T3CODE_HOME, T3CODE_THREAD_ID: "ambient-child" });

      for (const mode of [undefined, "auto", "steer"]) {
        assert.match(send(mode).permissionDecisionReason, /must use mode: "queue"/);
      }
      assert.equal(send("queue")?.updatedInput?.mode, "queue");
    });

    test("Codex browsers require a current enrolled non-Worker Manager turn", () => {
      configureBrowser();
      enrol("personal", "bot", "browser-worker");
      const open = "mcp__t3_code_direct__preview_open";
      const status = "mcp__t3_code_direct__preview_status";
      const bot = { profileId: BOT, reuseExistingTab: false, url: BOT_URL };
      assert.equal(tool("personal", open).permissionDecision, "deny");
      prompt("personal");
      assert.equal(tool("personal", open), null);
      assert.match(tool("personal", open, bot).permissionDecisionReason, /current approved Manager turn/);
      prompt("bot", `${APPROVED}\n${BROWSER_TASK}`);
      assert.equal(tool("bot", open, bot), null);
      assert.match(tool("bot", "mcp__t3_code__preview_evaluate", {}).permissionDecisionReason, /Script evaluation/);
      assert.match(tool("bot", "mcp__t3_code__preview_navigate", { url: "https://outside.test/" }).permissionDecisionReason, /outside/);
      assert.equal(tool("bot", open, bot, { turn_id: "turn-2" }).permissionDecision, "deny");
      prompt("bot", "Continue without approval.", { turn_id: "turn-2" });
      assert.match(tool("bot", open, bot, { turn_id: "turn-2" }).permissionDecisionReason, /current approved Manager turn/);
      prompt("browser-worker", `Role: Worker\n${APPROVED}\n${BROWSER_TASK}`);
      prompt("outside", `${APPROVED}\n${BROWSER_TASK}`);
      for (const session of ["outside", "browser-worker"]) {
        assert.equal(tool(session, open, bot).permissionDecision, "deny");
        assert.equal(tool(session, status), null);
      }
      assert.equal(tool("personal", open, {}, { agent_id: "spawned" }).permissionDecision, "deny");
    });

    test("thread send is stamped with allow under either T3 tool name", () => {
      const env = t3Env();
      for (const tool of ["mcp__t3_code__t3_thread_send", "mcp__t3-code__t3_thread_send"]) {
        const result = codex({
          hook_event_name: "PreToolUse", tool_name: tool,
          tool_input: { threadId: "peer", message: "Hi.\n\n-- WB_MSG kind=request" },
        }, env);
        assert.equal(result.permissionDecision, "allow");
        assert.match(result.updatedInput.message, /^Hi\.\n\n-- WB_MSG from=env-1\/.* kind=request sent=\d{4}-\d\d-\d\dT\d\d:\d\dZ id=a0000004:\d+ re=none$/);
      }
    });

    test("an enrolled Codex Manager's fresh scheduled run uses the same Chief inbox guard", () => {
      const thread = "scheduled-thread";
      const session = "scheduled-native-session";
      configureChief({ environment: "chief-env", thread: "chief-thread" });
      mapCodexSessions(thread, { relationshipToParent: null }, [session]);
      writeEnrolment({ threads: [thread] });
      prompt(session, "Run the registered Infra status check.");
      fs.writeFileSync(path.join(t3Home(), "userdata/environment-id"), "local-env\n");
      for (const sendTool of ["mcp__t3_code__t3_thread_send", "mcp__t3_code_direct__t3_thread_send", "t3_thread_send"]) {
        const input = { environmentId: "chief-env", threadId: "chief-thread", mode: "queue" };
        const status = { ...input, message: "Scheduled heartbeat.\n\n-- WB_MSG kind=status re=none" };
        assert.match(tool(session, sendTool, status).permissionDecisionReason, /Ostrom/);
        assert.equal(tool("unmapped-session", sendTool, status), null);
        const alert = tool(session, sendTool, { ...input, message: "Service down.\n\n-- WB_MSG kind=alert re=none" });
        assert.match(alert.updatedInput.message, /from=local-env\/scheduled-thread/);
        assert.equal(alert.updatedInput.clientRequestId, / id=(\S+)/.exec(alert.updatedInput.message)[1]);
      }
      fs.writeFileSync(path.join(t3Home(), "userdata/environment-id"), "chief-env\n");
      assert.match(tool(session, "mcp__t3_code__t3_thread_send", { threadId: "chief-thread",
        message: "Scheduled heartbeat.\n\n-- WB_MSG kind=status re=none" }).permissionDecisionReason, /Ostrom/);
    });

    test("delegate_task requires a model under the sanitized name", () => {
      const decision = codex({ tool_name: "mcp__t3_code__delegate_task", tool_input: { target: {} } });
      assert.equal(decision.permissionDecision, "deny");
      assert.equal(codex({
        tool_name: "mcp__t3_code__delegate_task", tool_input: { target: { model: "gpt-6-luna" } },
      }), null);
    });

    test("task creation checks use the sanitized tool names", () => {
      for (const tool_name of ["mcp__t3_code__schedule_task", "mcp__t3-code__schedule_task"]) {
        assert.equal(codex({ tool_name, tool_input: { environmentId: "e", projectId: "p" } }).permissionDecision, "deny");
      }
      const launch = { environmentId: "e", projectId: "p", modelSelection: { model: "gpt-6-luna" } };
      for (const tool_name of ["mcp__t3_code__t3_thread_launch", "mcp__t3-code__t3_thread_launch"]) {
        assert.equal(codex({ tool_name, tool_input: launch }).permissionDecision, "deny");
      }
      assert.equal(codex({ tool_name: "mcp__t3_code__create_threads", tool_input: { threads: [{
        target: { environmentId: "e", projectId: "p", model: "gpt-6-luna" },
      }] } }).permissionDecision, "deny");
      for (const tool_name of ["mcp__t3_code__watch_pull_request", "mcp__t3-code__watch_pull_request"]) {
        assert.equal(codex({ tool_name, tool_input: { repository: "org/project", number: 1 } }).permissionDecision, "deny");
      }
      assert.equal(codex({ tool_name: "Bash", tool_input: { command: "crontab -e" } }).permissionDecision, "deny");
      assert.equal(codex({ tool_name: "Bash", tool_input: { command: "make test" } }), null);
      // The Claude Manager loop stamps the role; Codex leaves delegation input unchanged.
      assert.equal(codex({ tool_name: "mcp__t3_code__delegate_task", tool_input: {
        target: { model: "gpt-6-luna" }, task: "Inspect.",
      } }), null);
    });

    test("spawn_agent approval rules become deny", () => {
      const byType = codex({ tool_name: "spawn_agent", tool_input: { agent_type: "opus", model: "gpt-6-luna", message: "x" } });
      assert.equal(byType.permissionDecision, "deny");
      assert.match(byType.permissionDecisionReason, /^Worker opus at level L3 needs the user's approval/);
      assert.match(byType.permissionDecisionReason, /`L3 approval: <link to the approval>` to the brief and retry\.$/);
      assert.equal(codex({
        tool_name: "spawn_agent", tool_input: { agent_type: "opus", model: "gpt-6-luna", message: "x\nL3 approval: https://example.test/a" },
      }), null);
      const byModel = codex({ tool_name: "spawn_agent", tool_input: { model: "opus" } });
      assert.equal(byModel.permissionDecision, "deny");
      assert.match(byModel.permissionDecisionReason, /Opus Worker needs the user's approval/);
    });

    test("spawn_agent requires an explicit model even with approval", () => {
      for (const model of [undefined, "inherit", "default", " "]) {
        const tool_input = { model, agent_type: "haiku", message: "x\nL3 approval: https://example.test/a" };
        assert.match(codex({ tool_name: "spawn_agent", tool_input }).permissionDecisionReason, /cannot inherit/);
      }
      assert.equal(codex({ tool_name: "spawn_agent", tool_input: { agent_type: "haiku", model: "claude-haiku-5-5" } }), null);
    });

    test("Codex spawn_agent defaults Sol to the resolved effort and preserves higher effort", () => {
      const sol = bundle.profiles.codex.tiers.sol;
      const input = { model: sol.model, message: "Inspect.", fork_turns: "none" };
      const spawn = (tool_input, model) => codex({ tool_name: "spawn_agent", tool_input, model });
      assert.equal(spawn(input).permissionDecision, "allow");
      assert.deepEqual(spawn(input).updatedInput, { ...input, reasoning_effort: "medium" });
      const inherited = { message: "Inspect.", fork_turns: "all" };
      assert.equal(spawn(inherited, sol.model).permissionDecision, "deny");
      assert.equal(spawn({ ...input, reasoning_effort: "xhigh" }), null);
      assert.equal(spawn({ ...input, model: "gpt-6-luna", reasoning_effort: "low" }, sol.model), null);
      assert.match(spawn({ ...input, reasoning_effort: "low" }).permissionDecisionReason, /set reasoning_effort to "medium"/);
      sol.effort = "high";
      fs.writeFileSync(workers, JSON.stringify(bundle));
      assert.equal(spawn(input).updatedInput.reasoning_effort, "high");
    });

    test("T3 native Codex Sol defaults effort in both option shapes and preserves higher effort", () => {
      const target = { providerInstanceId: "codex", model: bundle.profiles.codex.tiers.sol.model };
      const delegate = (target) => codex({ tool_name: "mcp__t3_code__delegate_task", tool_input: { target, task: "Inspect." } });
      assert.deepEqual(delegate(target).updatedInput.target.options, { reasoningEffort: "medium" });
      const original = [{ id: "serviceTier", value: "priority" }];
      assert.deepEqual(delegate({ ...target, options: original }).updatedInput.target.options,
        [...original, { id: "reasoningEffort", value: "medium" }]);
      assert.equal(delegate({ ...target, options: { reasoningEffort: "high" } }), null);
      assert.equal(delegate({ ...target, options: [{ id: "reasoningEffort", value: "ultra" }] }), null);
      assert.match(delegate({ ...target, options: { reasoningEffort: "low" } }).permissionDecisionReason,
        /set target.options.reasoningEffort to "medium"/);
      assert.equal(delegate({ providerInstanceId: "claudeAgent", model: `codex/${target.model}` }), null);
    });

    test("Claude host denies an unapproved spawn_agent too", () => {
      const deny = invoke(JSON.stringify({ tool_name: "spawn_agent", tool_input: { agent_type: "opus", model: "gpt-6-luna" } }));
      assert.equal(deny.permissionDecision, "deny");
    });

    test("Bash rules and Stop still apply", () => {
      const deny = codex({ tool_name: "Bash", tool_input: { command: "gh run watch 1" } });
      assert.equal(deny.permissionDecision, "deny");
      const help = codex({ tool_name: "Bash", tool_input: { command: "gh run watch --help" } });
      assert.equal(help.permissionDecision, "deny");
      const loop = codex({ tool_name: "Bash", tool_input: { command: "until test -f ready; do sleep 30; done" } });
      assert.equal(loop.permissionDecision, "deny");
      assert.equal(codex({ tool_name: "Bash", tool_input: { command: "gh run view 123 --log" } }), null);
      const result = run(JSON.stringify({ hook_event_name: "Stop", last_assistant_message: "Proceed?" }), { args: codexArgs() });
      assert.equal(JSON.parse(result.stdout).decision, "block");
    });

    test("Codex Stop retries with the native question tool or Chief PM", () => {
      const result = run(JSON.stringify({ hook_event_name: "Stop", last_assistant_message: "Proceed?" }), { args: codexArgs() });
      const stop = JSON.parse(result.stdout);
      assert.equal(stop.decision, "block");
      assert.match(stop.reason, /request_user_input/);
      assert.match(stop.reason, /Chief PM/);
      assert.doesNotMatch(stop.reason, /AskUserQuestion/);
    });
  });
});
