import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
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
const syntheticApprovalThreadSuffix = createHash("sha256").update("synthetic policy-hook receipt").digest("hex").slice(0, 8);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = path.join(ROOT, "skills/orchestrate-harnesses/scripts/policy-hook");
const WORKERS = path.join(ROOT, "skills/orchestrate-harnesses/workers.yml");
const NEUTRAL_OVERRIDE = path.join(ROOT, "tests/fixtures/neutral-workers.yml");
const SHARE_ID = "12345678-1234-4234-8234-123456789abc";
const PR_WATCH_ADVISORY = "Watch only PRs waiting on checks or reviews; mark ready / rebase first.";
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

  function run(payload, { env, args = ["--workers", workers], hook = HOOK, cwd } = {}) {
    const result = spawnSync(process.execPath, [hook, ...args], { input: payload, encoding: "utf8", cwd,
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

  test("Claude share staging is a default for both caller roles", { skip: windows }, () => {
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
    assert.match(shell(put, directory).additionalContext, /Prefer the private share staging/);
    assert.match(shell(put, directory, "").additionalContext, /Prefer the private share staging/);
    assert.equal(shell(get, directory, "share-worker"), null);
    assert.match(shell(put, directory, "share-worker").additionalContext, /Prefer the private share staging/);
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

  function seedSchedules(home, tasks = [], runs = []) {
    const db = new DatabaseSync(path.join(home, "userdata/statev2.sqlite"));
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
          task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT, prompt TEXT NOT NULL,
          enabled INTEGER NOT NULL, schedule_json TEXT NOT NULL, thread_mode TEXT NOT NULL,
          last_run_status TEXT NOT NULL, pending_outcome_message_id TEXT
        );
        CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (
          run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_thread_status_idx
          ON orchestration_v2_projection_runs(thread_id, status);
        CREATE TABLE IF NOT EXISTS orchestration_v2_projection_messages (
          message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_run_idx
          ON orchestration_v2_projection_messages(run_id);
      `);
      const save = db.prepare("INSERT OR REPLACE INTO scheduled_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const { id, projectId, threadId, prompt = "fixture prompt", enabled = true, mode = "continue",
        schedule = { type: "interval", everyMs: 120_000 }, lastRunStatus = "never", pendingMessage = null } of tasks) {
        save.run(id, projectId, threadId, prompt, Number(enabled), JSON.stringify(schedule), mode, lastRunStatus, pendingMessage);
      }
      const saveRun = db.prepare("INSERT OR REPLACE INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)");
      const saveMessage = db.prepare("INSERT OR REPLACE INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?)");
      for (const { id, threadId, status, scheduledTaskId, messageRunId = id } of runs) {
        const messageId = `${id}-user-message`;
        saveRun.run(id, threadId, status, JSON.stringify({ userMessageId: messageId }));
        saveMessage.run(messageId, threadId, messageRunId, JSON.stringify({ scheduledTaskId }));
      }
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
    test(`${host} keeps live send outcomes and rule order through shadow and rollback`, () => {
      const manager = "example-manager";
      const worker = "example-worker";
      const chief = "example-chief";
      const env = { ...t3Env(manager), AGENT_WORKBENCH_STATE_HOME: path.join(directory, ".local", "state"),
        NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
      const root = path.join(env.AGENT_WORKBENCH_STATE_HOME, "agent-workbench");
      fs.mkdirSync(root, { recursive: true });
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
        // Compare the same stamped send across modes using a fresh sequence and a masked timestamp.
        fs.rmSync(counterPath(actor), { force: true });
        const offset = denialEntries(env.AGENT_WORKBENCH_STATE_HOME).length;
        const args = { threadId: chief, environmentId: "env-1", mode: "auto", message: `Example.\n\n-- WB_MSG kind=${kind} re=none` };
        const operation = deferred ? "tool_call" : "t3_thread_send";
        const input = deferred ? { name: "t3_thread_send", arguments: args } : args;
        const event = host === "antigravity" ? { toolCall: { name: `mcp_t3-code_${operation}`, args: input } } : {
          hook_event_name: "PreToolUse", tool_name: `mcp__t3_code__${operation}`, tool_input: input,
          session_id: actor === manager ? "manager-session" : "worker-session", ...(nativeWorker && { agent_id: "worker" }),
        };
        const result = run(JSON.stringify(event), { env: { ...env, T3CODE_THREAD_ID: actor, ...extraEnv },
          args: ["--workers", workers, "--host", host] });
        const { decision, reason, overwrite, hookSpecificOutput } = JSON.parse(result.stdout);
        const updated = deferred
          ? (overwrite ?? hookSpecificOutput?.updatedInput)?.arguments
          : overwrite ?? hookSpecificOutput?.updatedInput;
        const send = updated && { ...args, ...updated, message: updated.message.replace(/\bsent=\S+/, "sent=<time>") };
        return {
          decision: decision ?? hookSpecificOutput?.permissionDecision ?? "allow",
          reason: reason ?? hookSpecificOutput?.permissionDecisionReason ?? hookSpecificOutput?.additionalContext,
          send,
          rules: denialEntries(env.AGENT_WORKBENCH_STATE_HOME).slice(offset).map(({ rule, outcome }) => [rule, outcome]),
        };
      };

      const legacy = call(manager, false, "plan");
      assert.equal(legacy.decision, "allow");
      assert.equal(legacy.send.mode, "queue");
      assert.match(legacy.send.message, /-- WB_MSG from=env-1\/example-manager kind=plan/);
      assert.match(legacy.reason, /WB_MSG kind=plan needs one valid footer eta/);
      assert.match(legacy.reason, /Record routine results and acknowledgments/);
      assert.deepEqual(legacy.rules, [["wb-msg-footer", "override"], ["chief-inbox", "override"]]);
      const legacyWorker = call(worker, true, "status");
      assert.equal(legacyWorker.decision, "deny");
      assert.match(legacyWorker.reason, /Retry with mode: "queue"/);
      assert.equal(legacyWorker.send, undefined);
      assert.deepEqual(legacyWorker.rules, [["worker-send-mode", "block"]]);
      assert.equal(fs.existsSync(log), false);

      writeRosterMode(root, "roster");
      assert.deepEqual(call(manager, true, "plan"), legacy, "a mode file from the earlier draft cannot promote authority");
      assert.equal(fs.existsSync(log), false);

      writeRosterMode(root, "shadow");
      fs.mkdirSync(log);
      assert.deepEqual(call(manager, true, "plan"), legacy, "a log open failure preserves the live send and rule order");
      assert.deepEqual(call(worker, true, "status"), legacyWorker);
      const blocked = rosterStatus(directory).roster_shadow;
      assert.equal(blocked.log_byte_coverage.state, "error");
      assert.equal(blocked.observation.state, "unverified");
      fs.rmdirSync(log);

      if (host === "claude" && !windows) {
        const target = path.join(directory, "shadow-link-target.jsonl");
        fs.writeFileSync(target, "preserve this file\n");
        fs.symlinkSync(target, log);
        assert.deepEqual(call(manager, true, "plan"), legacy);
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
        assert.deepEqual(failOnLookup(1), legacy, "an exception in caller shadow evaluation preserves the live send");
        assert.equal(fs.existsSync(log), false);
        assert.deepEqual(failOnLookup(2), legacy, "an exception in Chief shadow evaluation preserves the live send");
        assert.deepEqual(shadowRows(root).map(({ field }) => field), ["caller_role"]);
        const partial = rosterStatus(directory).roster_shadow;
        assert.equal(partial.log_byte_coverage.state, "complete");
        assert.equal(partial.observation.state, "unverified");
        fs.unlinkSync(log);
      }

      assert.deepEqual(call(manager, true, "plan"), legacy);
      const [caller, admission] = shadowRows(root);
      assert.deepEqual([caller.field, caller.lane, caller.agreement, caller.legacy, caller.roster, caller.live],
        ["caller_role", "unmatched", false, true, false, true]);
      assert.deepEqual([admission.field, admission.lane, admission.agreement, admission.legacy, admission.roster, admission.live],
        ["chief_footer", "chief", false, false, true, true]);
      for (const marked of host === "antigravity" ? [false] : [false, true]) {
        assert.deepEqual(call(worker, true, "status", marked), legacyWorker);
        assert.equal(shadowRows(root).at(-1).roster, false, "a roster match cannot promote a T3 child");
      }
      assert.doesNotMatch(fs.readFileSync(log, "utf8"), /Example\.|WB_MSG/);

      const validRoster = fs.readFileSync(roster);
      fs.writeFileSync(roster, '{"schema":"ostrom-roster/v1","lanes":null}');
      const observations = shadowRows(root).length;
      assert.deepEqual(call(manager, true, "plan"), legacy, "an unusable roster preserves the live send");
      assert.deepEqual(call(worker, true, "status"), legacyWorker);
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
          assert.deepEqual(call(manager, true, "plan"), legacy);
          assert.deepEqual(fs.readFileSync(log), bytes);
        } finally { fs.rmdirSync(lock); }
        const after = rosterStatus(directory).roster_shadow;
        assert.equal(after.log_byte_coverage.state, "complete");
        assert.equal(after.log_byte_coverage.writer_locked, false);
        assert.equal(after.observation.state, "unverified");
      }
      writeRosterMode(root, "legacy");
      assert.deepEqual(call(manager, false, "plan"), legacy);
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
    const previousResult = call(previous);
    assert.notEqual(previousResult.permissionDecision, "deny");
    assert.match(previousResult.additionalContext, /Record routine results and acknowledgments/);
    const comparison = () => {
      const { generation, agreement, unavailable, legacy, roster, live } = shadowRows(root).at(-1);
      return { generation, agreement, unavailable, legacy, roster, live };
    };
    assert.deepEqual(comparison(), { generation: 1, agreement: false, unavailable: false, legacy: false, roster: true, live: true });
    const currentResult = call(chief);
    assert.notEqual(currentResult.permissionDecision, "deny");
    assert.equal(currentResult.additionalContext, undefined);
    assert.deepEqual(comparison(), { generation: 1, agreement: true, unavailable: false, legacy: true, roster: true, live: true });
    publish(31, 2);
    assert.match(call(previous).additionalContext, /Record routine results and acknowledgments/);
    assert.deepEqual(comparison(), { generation: 2, agreement: true, unavailable: false, legacy: false, roster: false, live: true });
    fs.writeFileSync(roster, "invalid snapshot");
    assert.match(call(previous).additionalContext, /Record routine results and acknowledgments/);
    assert.deepEqual(comparison(), { generation: null, agreement: false, unavailable: true, legacy: false, roster: null, live: true });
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

  test("Chief failover is recorded only for a stamped send that passes the queue check", () => {
    const manager = "failover-manager";
    const worker = "failover-worker";
    const env = { ...t3Env(manager), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, [], "claudeAgent");
    mapT3Sessions(env.T3CODE_HOME, worker, { relationshipToParent: "subagent", parentThreadId: manager }, [], "claudeAgent");
    configureChief(sendChief, [manager], { coordinator: { environment: "env-2", thread: "coordinator-thread" } });
    bundle.base.routing = { chief: { allowed_senders: [] }, failover: { audit: true } };
    fs.writeFileSync(workers, JSON.stringify(bundle));

    const cwd = path.join(directory, "checkout");
    fs.mkdirSync(cwd);
    const message = "AWB Chief failover: private-reason-fixture\nPrivate message body.\n\n-- WB_MSG kind=alert re=none";
    const sendFailover = (thread, mode, stateHome) => invoke(JSON.stringify({
      session_id: thread, tool_name: "mcp__t3_code__t3_thread_send", cwd,
      ...(thread === worker && { agent_id: "native-worker" }),
      tool_input: { threadId: sendChief.thread, mode, message },
    }), { ...env, T3CODE_THREAD_ID: thread, AGENT_WORKBENCH_STATE_HOME: stateHome });
    const blocked = sendFailover(worker, "steer");
    assert.equal(blocked.permissionDecision, "deny");
    assert.equal(blocked.updatedInput, undefined);
    assert.deepEqual(denialEntries().map(({ rule, decision, outcome }) => [rule, decision, outcome]), [
      ["worker-send-mode", undefined, "block"],
    ]);
    assert.equal(fs.existsSync(counterPath(worker)), false);

    for (const [thread, mode] of [[worker, "queue"], [manager, "steer"]]) {
      const offset = denialEntries().length;
      const result = sendFailover(thread, mode);
      assertSendAllowed(result, "queue");
      assert.ok(result.updatedInput.message.includes(`from=env-1/${thread} `));
      assertLegacyFields(denialEntries().slice(offset), [{
        host: "claude", machine: os.hostname(), lane: "checkout", rule: "chief-routing-failover",
        group: "default", outcome: "override", decision: "exception-used", origin: "user", scope: "host",
      }]);
    }

    const counter = counterPath(manager);
    fs.writeFileSync(counter, "invalid counter");
    const offset = denialEntries().length;
    const queueOnly = sendFailover(manager, "steer");
    assert.equal(queueOnly.permissionDecision, undefined);
    assert.equal(queueOnly.updatedInput.mode, "queue");
    assert.equal(queueOnly.updatedInput.message, message);
    assert.deepEqual(denialEntries().slice(offset).map(({ rule, decision, outcome }) => [rule, decision, outcome]), [
      ["policy-error", "would-deny", "warn"],
      ["wb-msg-footer", "would-deny", "override"],
    ]);
    fs.writeFileSync(counter, "1");

    const unwritableState = path.join(directory, "unwritable-state");
    fs.mkdirSync(path.join(unwritableState, "agent-workbench"), { recursive: true });
    fs.writeFileSync(path.join(unwritableState, "agent-workbench", "denials"), "fixture");
    const auditFailed = sendFailover(manager, "steer", unwritableState);
    assert.equal(auditFailed.permissionDecision, "deny");
    assert.match(auditFailed.permissionDecisionReason, /Could not record the Chief PM failover audit event/);
    assert.equal(auditFailed.updatedInput, undefined);
  });

  for (const [host, prefix] of [
    ["claude", "mcp__t3-code__"], ["codex", "mcp__t3_code__"], ["antigravity", "mcp_t3-code_"],
  ]) {
    test(`${host} uses the same protected checks and rewrites for direct and deferred T3 sends`, () => {
      const manager = "example-manager";
      const worker = "example-worker";
      const coordinator = { environment: "env-2", thread: "coordinator-thread" };
      const env = { ...t3Env(manager), NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
        AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state") };
      configureChief(sendChief, [manager, sendPeer], { coordinator });
      const driver = host === "claude" ? "claudeAgent" : host;
      mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, ["manager-session"], driver);
      mapT3Sessions(env.T3CODE_HOME, worker, { relationshipToParent: "subagent", parentThreadId: manager }, ["worker-session"], driver);
      const enrollment = path.join(env.AGENT_WORKBENCH_STATE_HOME, "agent-workbench");
      fs.mkdirSync(enrollment, { recursive: true });
      fs.writeFileSync(path.join(enrollment, "antigravity-managers.json"), JSON.stringify({ threads: [manager] }));
      fs.writeFileSync(path.join(enrollment, "codex-managers.json"), JSON.stringify({ sessions: ["manager-session"] }));

      const call = ([name, args], thread = manager) => {
        const session_id = thread === manager ? "manager-session" : "worker-session";
        const payload = host === "antigravity" ? { toolCall: { name, args }, lastUserInput: "Review the result." } : {
          hook_event_name: "PreToolUse", session_id, turn_id: "example-turn",
          tool_name: name, tool_input: args, ...(thread === worker && { agent_id: "native-worker" }),
        };
        const result = run(JSON.stringify(payload), { env: { ...env, T3CODE_THREAD_ID: thread },
          args: ["--workers", workers, "--host", host] });
        const output = result.stdout ? JSON.parse(result.stdout) : {};
        return host === "antigravity" ? output : output.hookSpecificOutput ?? {};
      };
      const nested = (args) => ({ name: " t3_thread_send ", arguments: args });
      const lazy = (ToolName, Arguments) => ["call_mcp_tool", { ServerName: "t3-code", ToolName, Arguments }];
      const transports = [
        [(input) => [prefix + "t3_thread_send", input], (change) => change],
        [(input) => [prefix + "tool_call", nested(input)], (change) => change.arguments],
      ];
      if (host === "antigravity") transports.push(
        [(input) => lazy("tool_call", nested(input)), (change) => change.Arguments.arguments],
        [(input) => lazy("t3_thread_send", input), (change) => change.Arguments],
      );
      if (host === "codex") transports.push(
        [(input) => ["mcp__t3_code_direct__tool_call", nested(input)], (change) => change.arguments],
      );
      const resultArgs = { threadId: coordinator.thread, environmentId: coordinator.environment, mode: "steer",
        clientRequestId: "example-request", outputSchema: { type: "object" }, freshContext: true,
        message: "Status update.\n\n-- WB_MSG kind=status re=none" };
      const disposition = (result) => result.decision ?? result.permissionDecision;
      const updates = (result) => result.overwrite ?? result.updatedInput;
      for (const [wrap, unwrap] of transports) {
        const result = call(wrap(resultArgs));
        assert.notEqual(disposition(result), "deny");
        const change = unwrap(updates(result));
        assert.equal(change.mode, "queue");
        assert.match(change.message, /kind=status .*re=none$/);
        assert.equal(change.clientRequestId, / id=(\S+)/.exec(change.message)[1]);
        assert.match(result.reason ?? result.additionalContext, /Ostrom/);
        if (host !== "antigravity" || change.threadId) {
          assert.deepEqual(change.outputSchema, resultArgs.outputSchema);
          assert.equal(change.freshContext, true);
        }

        const workerArgs = { ...resultArgs, threadId: manager, environmentId: "env-1", message: "No footer." };
        const blocked = call(wrap(workerArgs), worker);
        assert.equal(disposition(blocked), "deny");
        assert.match(blocked.reason ?? blocked.permissionDecisionReason, /preserve pending questions/);
        assert.notEqual(disposition(call(wrap({ ...workerArgs, mode: "queue" }), worker)), "deny");

        const malformed = call(wrap({ ...resultArgs, message: "Handoff.\n\n-- WB_MSG kind=result re=invalid" }));
        assert.notEqual(disposition(malformed), "deny");
        assert.equal(unwrap(updates(malformed)).mode, "queue");
        assert.match(malformed.reason ?? malformed.additionalContext, /Invalid WB_MSG/);
      }
      assert.notEqual(disposition(call([prefix + "tool_call", nested(null)], worker)), "deny");
      assert.ok(denialEntries().some(({ rule, group, outcome }) =>
        rule === "chief-inbox" && group === "default" && outcome === "override"));
      assert.ok(denialEntries().some(({ rule, group, outcome }) =>
        rule === "worker-send-mode" && group === "hard" && outcome === "block"));
    });
  }

  test("Claude direct alias preserves legacy stamps and advises on Manager footer syntax", () => {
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
    assert.match(call(legacyMessage).additionalContext, /requires re=none/);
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

  const BOT = "bot-github";
  const BOT_URL = "https://example.test/org/project/settings";
  const APPROVED = "Manager work approval: https://example.test/approval";
  const BROWSER_TASK = `Browser task: ${BOT} https://example.test/task`;
  const disableCodexMcpFeatures = "--disable apps --disable plugins --disable skill_mcp_dependency_install";

  function configureBrowser(extra = "") {
    const overlay = path.join(directory, "browser-workers.yml");
    fs.writeFileSync(overlay, `policy: { browser: { profiles: { ${BOT}: { urls: [${BOT_URL}] }${extra} } } }\n`);
    bundle = workerBundle(WORKERS, [overlay]);
    fs.writeFileSync(workers, JSON.stringify(bundle));
  }

  const browserTranscript = (session) => path.join(directory, `${session}.jsonl`);
  const browserPrompt = (session_id, prompt) => {
    const transcript_path = browserTranscript(session_id);
    const result = invoke(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id, prompt, transcript_path }));
    fs.appendFileSync(transcript_path, JSON.stringify({ type: "user", message: { content: prompt } }) + "\n");
    return result;
  };
  const browserCall = (session_id, tool_name, tool_input = {}, extras = {}) => invoke(JSON.stringify({
    hook_event_name: "PreToolUse", session_id, tool_name, tool_input, transcript_path: browserTranscript(session_id), ...extras,
  }));
  const preview = (session, tool, input, extras) => browserCall(session, `mcp__t3-code__preview_${tool}`, input, extras);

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
  const defaultDenialMetadata = { call_id: null, awb_version: RELEASE, machine: os.hostname(), group: "hard", outcome: "block" };
  const readOnlyTask = "Role: Worker\nThis Worker is read-only: no file writes or edits (including write_file and edit_file), commits, pushes, PRs, or other state changes. " +
    "Do not use heredocs, python3 or node scripts, git fetch, or shell redirections. " +
    "Use native read tools or simple read-only commands. Return drafted text or reports in your reply without writing them to disk.\nReview this change.";

  function policyEntries(stateHome = path.join(directory, "state"), stream = "denials") {
    const out = path.join(stateHome, "agent-workbench", stream);
    if (!fs.existsSync(out)) return [];
    if (!windows) assert.equal(fs.statSync(out).mode & 0o777, 0o700);
    const files = fs.readdirSync(out).sort();
    assert.ok(files.every((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)));
    return files.flatMap((name) => {
      const file = path.join(out, name);
      if (!windows) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      return fs.readFileSync(file, "utf8").trimEnd().split("\n").map((line) => {
        const entry = JSON.parse(line);
        assert.equal(entry.event_kind, stream === "invocations" ? "invocation" : "rule");
        assert.equal(new Date(entry.time).toISOString(), entry.time);
        assert.equal(entry.time.slice(0, 10), name.slice(0, 10));
        return entry;
      });
    });
  }

  function denialEntries(stateHome) {
    return policyEntries(stateHome).map(({ time, ...entry }) => entry);
  }

  function approvalEntries(stateHome) {
    return policyEntries(stateHome).filter(({ decision }) => decision === "approval-used");
  }

  function replaceTurnAtCounterLock(stateFile, next) {
    const replacement = path.join(directory, "next-turn.json");
    const loader = path.join(directory, "replace-turn.mjs");
    fs.writeFileSync(replacement, JSON.stringify(next));
    fs.writeFileSync(loader, `import fs from "node:fs";
const mkdirSync = fs.mkdirSync;
fs.mkdirSync = (file, ...args) => {
  const result = mkdirSync(file, ...args);
  if (file === ${JSON.stringify(`${stateFile}.lock`)}) {
    fs.renameSync(${JSON.stringify(replacement)}, ${JSON.stringify(stateFile)});
  }
  return result;
};
`);
    return `--disable-warning=ExperimentalWarning --import=${pathToFileURL(loader).href}`;
  }

  function assertLegacyFields(entries, expected) {
    assert.equal(entries.length, expected.length);
    assert.deepEqual(entries.map((entry, index) => Object.fromEntries(
      Object.keys(expected[index]).map((key) => [key, entry[key]]),
    )), expected);
  }

  test("hook lineage matches the synthetic stream fixture", () => {
    const compiled = '{ "select": [], "base": { "tiers": { "sample": { "model": "example-model" } }, ' +
      '"ladder": [{ "level": "L1", "tiers": ["sample"] }], "policy": {} } }\n';
    fs.writeFileSync(workers, compiled);
    const stateHome = path.join(directory, "state");
    const env = { ...t3Env("ambient-thread"), AGENT_WORKBENCH_STATE_HOME: stateHome,
      NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    const state = path.join(stateHome, "agent-workbench");
    writeRosterMode(state, "shadow");
    const thread = "verified-thread";
    mapT3Sessions(env.T3CODE_HOME, thread, { relationshipToParent: null }, ["native-session"], "codex");
    fs.writeFileSync(path.join(state, "roster.json"), rosterBytes([rosterLane("sample-lane", thread, "codex")]));
    const db = new DatabaseSync(path.join(env.T3CODE_HOME, "userdata/statev2.sqlite"));
    try {
      db.exec("CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, status TEXT)");
      db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)").run(thread, "active-run-without-call-binding", "running");
    } finally {
      db.close();
    }

    const cwd = path.join(directory, "sample-checkout");
    const call = {
      hook_event_name: "PreToolUse", session_id: "native-session", turn_id: "native-turn",
      tool_use_id: "native-call", parent_tool_use_id: "native-parent-call", cwd,
      tool_name: "mcp__t3_code__t3_thread_launch",
      tool_input: { message: "content-sentinel", threadId: "recipient-not-caller", environmentId: "recipient-environment" },
    };
    const runHook = (host, event) => run(JSON.stringify(event), { args: ["--workers", workers, "--host", host], env });
    const blocked = JSON.parse(runHook("codex", call).stdout).hookSpecificOutput;
    assert.equal(blocked.permissionDecision, "deny");
    assert.deepEqual(JSON.parse(runHook("antigravity", {
      cwd, toolCall: { name: "view_file", id: "sk-synthetic-credential", args: { Path: path.join(cwd, "content-sentinel") } },
    }).stdout), { decision: "allow" });

    const lineageEntries = () => {
      const rules = policyEntries(stateHome);
      const invocations = policyEntries(stateHome, "invocations");
      const rows = invocations.flatMap((invocation) => [
        ...rules.filter(({ invocation_id }) => invocation_id === invocation.invocation_id), invocation,
      ]);
      assert.equal(rows.length, rules.length + invocations.length);
      return rows;
    };
    const actual = lineageEntries();
    const ids = [...new Set(actual.map(({ invocation_id }) => invocation_id))];
    assert.equal(ids.length, 2);
    for (const id of ids) assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    const fixtures = actual.map((row) => {
      assert.equal(row.awb_version, RELEASE);
      assert.equal(row.machine, os.hostname());
      const index = ids.indexOf(row.invocation_id) + 1;
      return { ...row, time: "2000-01-01T00:00:00.000Z", machine: "example-host", awb_version: "0.0.0",
        invocation_id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}` };
    });
    const fixture = fs.readFileSync(path.join(ROOT, "tests/fixtures/hook-lineage-v1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(fixtures, fixture);
    const digest = createHash("sha256").update(compiled).digest("hex");
    assert.ok(actual.slice(0, 4).every(({ policy_revision }) => policy_revision === digest));
    assert.doesNotMatch(JSON.stringify(actual), /content-sentinel|sk-synthetic-credential|recipient-not-caller|recipient-environment|active-run-without-call-binding/);
    assert.ok(!JSON.stringify(actual).includes(directory));

    runHook("codex", call);
    const afterRetry = lineageEntries().slice(actual.length);
    assert.equal(afterRetry.length, 4);
    assert.ok(afterRetry.every(({ invocation_id, call_id }) => invocation_id === afterRetry[0].invocation_id && call_id === call.tool_use_id));
    assert.ok(!ids.includes(afterRetry[0].invocation_id));

    mapT3Sessions(env.T3CODE_HOME, "other-thread", { relationshipToParent: null }, ["native-session"], "codex");
    runHook("codex", call);
    const ambiguous = lineageEntries().at(-1);
    assert.equal(ambiguous.t3_thread_id, null);
    assert.equal(ambiguous.lane_id, null);
    assert.equal(ambiguous.provenance.t3_thread_id.linkage_status, "ambiguous");
  });

  const readOnlyDenial = /Read-only Workers cannot edit files/;
  const shellReads = ["git status --short", "git show HEAD", "git log -1", "cat notes.md", "grep text notes.md", "gh pr view 1"];
  const shellWrites = ["touch notes.md", "git commit -m change", "git fetch", "echo change > notes.md",
    "rm.exe notes.md", "mv.exe old.md new.md", "cp.exe old.md new.md", "npm.exe install", "gh.exe api repos/o/r",
    "truncate -s 0 notes.md", "printf note; truncate -s 0 notes.md", "sh -c 'truncate -s 0 notes.md'"];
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

  test("PowerShell writes defer to Manager native permissions and retain read-only checks", () => {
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
        assert.notEqual(browserCall(session, tool, { command }, extras)?.permissionDecision, "deny");
        assert.match(browserCall(session, tool, { command }, { ...worker, ...extras }).permissionDecisionReason, readOnlyDenial);
      }
    }
  });

  for (const [host, tool, input, rule, role] of [
    ["claude", "Bash", { command: "git push origin HEAD:main" }, "protected-branch-push", "manager"],
    ["codex", "request_secret", { hint: "private text" }, "worker-secret", "worker"],
    ["antigravity", "request_secret", { hint: "private text" }, "worker-secret", "unknown"],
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
      assertLegacyFields(denialEntries(), cases.map(({ expectedModel, lane, expectedCallId = null }) => ({
        ...defaultDenialMetadata, host, tool, rule, role, model: expectedModel, lane, call_id: expectedCallId,
      })));
      const [first] = policyEntries();
      assert.equal(first.harness_session_id, `denial-${host}-0`);
      assert.equal(first.provenance.harness_session_id.linkage_status, "native");
      assert.equal(first.provenance.call_id.linkage_status, "native");
    });
  }

  test("an unwritable denial destination does not change the denial", () => {
    const state = path.join(directory, "state", "agent-workbench");
    fs.mkdirSync(state, { recursive: true });
    const log = path.join(state, "denials");
    fs.writeFileSync(log, "not a directory");
    const result = browserCall("denial-manager", "Bash", { command: "git push origin HEAD:main" }, { cwd: directory });
    assert.equal(result.permissionDecision, "deny");
    assert.match(result.permissionDecisionReason, /use the repository/);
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
      ["peer-source", `[T3 Code: the agent in T3 thread "sample-peer" sent this message, not the user.]\n${APPROVED}\n${BROWSER_TASK}`],
      ["tool-source", `[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n${APPROVED}\n${BROWSER_TASK}`],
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

  test("private browser actions verify the current prompt even if turn bookkeeping is stale", () => {
    configureBrowser();
    const session = "stale-browser-turn";
    const receipt = sampleMessageRef(syntheticApprovalThreadSuffix, 45);
    browserPrompt(session, `Manager work approval: ${receipt.toUpperCase()}\n${BROWSER_TASK}`);
    assert.equal(preview(session, "open", { profileId: "incognito", reuseExistingTab: false }), null);
    assert.match(preview(session, "open", { profileId: BOT }).permissionDecisionReason, /reuseExistingTab/);
    assert.equal(preview(session, "open", { profileId: BOT, reuseExistingTab: false }), null);
    assert.equal(preview(session, "status"), null);
    fs.appendFileSync(browserTranscript(session), JSON.stringify({ type: "user", message: { content: "Next task." } }) + "\n");
    const guarded = preview(session, "navigate", { url: BOT_URL });
    assert.equal(guarded.permissionDecision, "deny");
    assert.match(guarded.permissionDecisionReason, /current approved Manager turn/);
    assert.equal(denialEntries().at(-1).rule, "browser-grant");
    assertLegacyFields(approvalEntries(), [{ rule: "browser-grant", group: "hard", outcome: "override", decision_ref: receipt }]);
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

  test("Workers and subagents cannot reuse credentialed browser tabs", () => {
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
        assert.match(browserCall(session, tool, input, extras).permissionDecisionReason, /incognito|approved Manager turn/, tool);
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
      assert.match(preview(id, "open").permissionDecisionReason, /incognito|browser session assignment/);
      assert.match(preview(id, "navigate", { tabId: "owner-tab" }).permissionDecisionReason, /incognito|browser session assignment/);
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
    assert.match(browserCall(session, "Read").additionalContext, /Manager turn cap exceeded/);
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
    const unknownPreview = browserCall(session, "mcp__t3_code__tool_call", {
      name: "preview_unknown_route", arguments: { locator: "unrecognized-secret" },
    }, worker);
    assert.equal(unknownPreview.permissionDecision, "deny");
    assert.match(unknownPreview.permissionDecisionReason, /current approved Manager turn/);
    assert.equal(browserCall(session, "mcp__t3_code__tool_call", {
      name: "t3_preview_status", arguments: { locator: "unrecognized-status-secret" },
    }, { cwd }), null);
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
    for (let index = 0; index < 5; index++) assert.equal(call("Read"), null);
    for (let index = 0; index < 2; index++) assert.match(call("Read").additionalContext, /Manager turn cap exceeded/);
    const state = JSON.parse(fs.readFileSync(path.join(stateHome, "agent-workbench/manager-turns", `${session}.json`), "utf8"));
    assert.equal(state.count, 7);
    const events = fs.readFileSync(path.join(stateHome, "agent-workbench/denials", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    assert.equal((events.match(/manager_turn_cap_exceeded/g) ?? []).length, 3);
    assert.equal((events.match(/\"decision\":\"would-deny\"/g) ?? []).length, 3);
    assert.match(events, /"approved":true/);
    assert.deepEqual(approvalEntries(stateHome), []);
  });

  test("Manager approval use carries the invocation identity for edits and shell writes", () => {
    const session_id = "manager-approval-use";
    const cwd = path.join(directory, "approval-checkout");
    const prompt = (text) => browserPrompt(session_id, text);
    const edit = (tool_use_id, extras) => browserCall(session_id, "Edit", {
      file_path: path.join(cwd, "private-file-sentinel.txt"), new_string: "private-edit-sentinel",
    }, { cwd, tool_use_id, ...extras });
    prompt("Manager work approval: decision #45\nPrivate-prompt-sentinel");
    assert.equal(edit("approved-edit"), null);
    assert.equal(browserCall(session_id, "Bash", { command: "touch private-command-sentinel" }, { cwd, tool_use_id: "approved-shell" }), null);
    assert.equal(browserCall(session_id, "Read", {}, { cwd }), null);
    assert.equal(edit("worker-edit", { agent_id: "native-child" }), null);
    prompt("Continue with a new turn.");
    edit("different-turn");

    const invocations = policyEntries(undefined, "invocations");
    const approvals = approvalEntries();
    assertLegacyFields(approvals, [
      { rule: "manager-edit", group: "default", outcome: "override", decision_ref: "decision:45", call_id: "approved-edit" },
      { rule: "manager-shell-write", group: "default", outcome: "override", decision_ref: "decision:45", call_id: "approved-shell" },
    ]);
    for (const { invocation_id, time, call_id, lane, schema, harness_session_id } of approvals) {
      const invocation = invocations.find((entry) => entry.invocation_id === invocation_id);
      assertLegacyFields([invocation], [{ time, call_id, lane, schema, harness_session_id, outcome: "allow" }]);
      assert.equal(lane, "approval-checkout");
    }
    assert.ok(denialEntries().some(({ call_id, decision, rule }) =>
      call_id === "different-turn" && rule === "manager-edit" && decision === "would-deny"));
    assert.doesNotMatch(JSON.stringify([...invocations, ...policyEntries()]), /private-(?:file|edit|command|prompt)-sentinel/i);
  });

  test("a Claude edit cannot borrow approval from the turn that replaced its counter state", () => {
    const session_id = "concurrent-claude-turn";
    const stateFile = path.join(directory, "state/agent-workbench/manager-turns", `${session_id}.json`);
    browserPrompt(session_id, "Inspect the workspace.");
    const next = { worker: false, count: 3, approved: true, turn: "next-turn",
      approved_at: "2000-01-01T00:00:00.000Z", approval_ref: "decision:101" };
    const result = invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name: "Edit", tool_input: { file_path: "notes.md" },
    }), { ...process.env, NODE_OPTIONS: replaceTurnAtCounterLock(stateFile, next) });

    assert.equal(result?.permissionDecision, undefined);
    assertLegacyFields(policyEntries(), [{ rule: "manager-edit", decision: "would-deny" }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")), next);
  });

  test("advisory cap audits use the wrapper for unrecognized deferred tool names", () => {
    const session_id = "manager-deferred-cap";
    const wrapper = "mcp__t3_code__tool_call";
    const stateHome = path.join(directory, "deferred-cap-state");
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: stateHome, T3CODE_HOME: directory, T3CODE_THREAD_ID: "" };
    const call = (tool_name, tool_input = {}) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id, tool_name, tool_input,
    }), env);
    invoke(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id, prompt: "Review this turn." }), env);
    for (let i = 0; i < 5; i++) assert.equal(call("Read"), null);

    for (const [index, name] of ["unknown_route_sentinel", "preview_unknown_route_sentinel", "preview_snapshot"].entries()) {
      const response = call(wrapper, { name, arguments: { locator: "nested-argument-sentinel" } });
      assert.equal(response.permissionDecision, undefined);
      assert.match(response.additionalContext, new RegExp(`${index + 6} counted calls; limit 5`));
    }

    const rows = policyEntries(stateHome);
    const overages = rows.filter(({ rule }) => rule === "manager-work-limit");
    assert.deepEqual(overages.map(({ tool }) => tool), [wrapper, wrapper, "mcp__t3_code__preview_snapshot"]);
    assert.doesNotMatch(JSON.stringify([...rows, ...policyEntries(stateHome, "invocations")]),
      /unknown_route_sentinel|nested-argument-sentinel/);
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

  test("legacy block configuration still records a warning for each overage", () => {
    const session = "manager-block-cap-audit";
    const stateHome = path.join(directory, "block-cap-state");
    const env = { ...process.env, AGENT_WORKBENCH_STATE_HOME: stateHome };
    const prompt = () => invoke(JSON.stringify({
      hook_event_name: "UserPromptSubmit", session_id: session, prompt: "Review this turn.",
    }), env);
    const call = () => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: session, tool_name: "Read", tool_input: {},
    }), env);

    setManagerTurnCapMode("block");
    prompt();
    for (let index = 0; index < 5; index++) assert.equal(call(), null);
    assert.match(call().additionalContext, /Manager turn cap exceeded/);
    const events = fs.readFileSync(path.join(stateHome, "agent-workbench/denials", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    const workLimitEvents = events.split("\n").filter((line) => line.includes('"rule":"manager-work-limit"'));
    assert.equal(workLimitEvents.length, 1);
    assert.equal(JSON.parse(workLimitEvents[0]).outcome, "warn");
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
      const result = invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id: session,
        tool_name: "Read", tool_input: {} }), env);
      assert.notEqual(result?.permissionDecision, "deny");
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
      tool_name: "Bash", tool_input: { command: "git push origin HEAD:main" }, cwd: repo }), env);
    assert.equal(blocked.permissionDecision, "deny");
    assert.match(blocked.permissionDecisionReason, /task branch/);
    assert.equal(denialEntries(stateHome).at(-1).rule, "protected-branch-push");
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
    assert.match(sixth.additionalContext, /Manager turn cap exceeded/);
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
        assert.match(read().additionalContext, /Manager turn cap exceeded/);
        continue;
      }
      assert.equal(read(), null);
      assert.match(call({ tool_name: "Bash", tool_input: { command: "git push origin HEAD:main" } })
        .permissionDecisionReason, /task branch/);
      assert.equal(call({ tool_name: "Edit", cwd: directory, tool_input: { file_path: "notes.md" } }), null);
    }
    mapT3Sessions(env.T3CODE_HOME, observer, lineage, ["ambiguous-native"], "claudeAgent");
    mapT3Sessions(env.T3CODE_HOME, "other-observer-thread", lineage, ["ambiguous-native"], "claudeAgent");
    const ambiguous = (details) => invoke(JSON.stringify({ session_id: "ambiguous-native", ...details }),
      { ...env, T3CODE_THREAD_ID: observer });
    ambiguous({ hook_event_name: "UserPromptSubmit", prompt: "Inspect." });
    for (let index = 0; index < 5; index++) assert.equal(ambiguous({ tool_name: "Read" }), null);
    assert.match(ambiguous({ tool_name: "Read" }).additionalContext, /Manager turn cap exceeded/);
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
    assert.match(sixth.additionalContext, /Manager turn cap exceeded/);

    prompt("manager-observation-lookalike");
    for (let index = 0; index < 5; index++) assert.equal(call("manager-observation-lookalike", "Read"), null);
    for (const tool of [
      "mcp__other__t3_thread_list", "mcp__t3-code__t3_thread_list_extra", "mcp__t3_code__t3_thread_unknown",
      "t3_thread_list",
    ]) assert.match(call("manager-observation-lookalike", tool).additionalContext, /Manager turn cap exceeded/, tool);

    prompt("manager-observation-actions");
    for (const [tool, input] of [
      ["mcp__t3-code__t3_queue", { action: "list" }],
      ["mcp__t3_code__t3_queue", { action: "cancel", queuedRunId: "queued" }],
      ["mcp__t3-code__t3_pending_request", { action: "list" }],
      ["mcp__t3_code__t3_pending_request", { action: "respond", requestId: "request", answers: {} }],
    ]) assert.equal(call("manager-observation-actions", tool, input), null, tool);
    assert.equal(call("manager-observation-actions", "Edit", { file_path: "/tmp/file" }), null);
    assert.equal(call("manager-observation-actions", "Bash", { command: "touch file" }), null);
  });

  test("thread list and read calls advise on bounded, scoped arguments for Managers and Workers", () => {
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
        assert.equal(result.permissionDecision, undefined);
        assert.match(result.additionalContext, new RegExp(field));
        assert.equal(result.additionalContext.split("\n").length, 1);
      }
      assert.equal(read({ limit: 20, runLimit: 3 }), null);
      const excessiveRunLimit = read({ limit: 20, runLimit: 4 });
      assert.equal(excessiveRunLimit.permissionDecision, undefined);
      assert.match(excessiveRunLimit.additionalContext, /runLimit.*3/);
      const excessiveLimit = read({ limit: 21 });
      assert.equal(excessiveLimit.permissionDecision, undefined);
      assert.match(excessiveLimit.additionalContext, /limit.*20/);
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
    assert.equal(list.permissionDecision, undefined);
    assert.match(list.additionalContext, /at most 8/);
    const read = call("mcp__t3_code__t3_thread_read", { limit: 10, runLimit: 3 });
    assert.equal(read.permissionDecision, undefined);
    assert.match(read.additionalContext, /at most 2/);
  });

  test("Codex Worker events run the shared thread observation defaults", () => {
    const result = run(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "codex-thread-worker", agent_type: "worker",
      tool_name: "mcp__t3_code__t3_thread_list", tool_input: { limit: 26, settled: false } }),
    { args: ["--host", "codex", "--workers", workers] });
    const decision = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(decision.permissionDecision, undefined);
    assert.match(decision.additionalContext, /at most 25/);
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
      assert.match(result.additionalContext, /Manager turn cap exceeded/, name);
      assert.match(result.additionalContext, /Manager turn cap exceeded/);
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
    const env = { ...t3Env(""), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex,
      AGENT_WORKBENCH_STATE_HOME: stateHome, NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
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
    assert.match(call("startup-exempt", "Read").additionalContext, /Manager turn cap exceeded/);
    assert.equal(denialEntries(stateHome).at(-1).rule, "manager-work-limit");

    for (const [session_id, file_path] of [
      ["workspace-read", path.join(repo, "skills/orchestrate-harnesses/SKILL.md")],
      ["traversal-read", "~/.agents/skills/../secret.txt"],
      ["escape-read", "~/.agents/skills/escape/secret.txt"],
    ]) {
      prompt(session_id);
      for (let index = 0; index < 5; index++) assert.equal(call(session_id, "Read", { file_path }), null);
      const sixth = call(session_id, "Read", { file_path });
      assert.match(sixth.additionalContext, /Manager turn cap exceeded/, session_id);
      assert.equal(denialEntries(stateHome).at(-1).rule, "manager-work-limit");
    }

    const assertCounted = (session_id, file_path, extraEnv = {}, extras = {}) => {
      prompt(session_id);
      const read = () => invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id, tool_name: "Read",
        tool_input: { file_path, ...extras }, cwd: repo }), { ...env, ...extraEnv });
      for (let index = 0; index < 5; index++) assert.equal(read(), null);
      const sixth = read();
      assert.match(sixth.additionalContext, /Manager turn cap exceeded/, session_id);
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

    const loop = (session_id) => call(session_id, "Skill", { skill: "loop" });
    const manager = "loop-skill-manager";
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, ["loop-skill"], "claudeAgent");
    for (const session of ["standalone-loop-skill", "loop-skill"]) {
      prompt(session);
      assert.equal(loop(session)?.permissionDecision, "deny", session);
      assert.equal(denialEntries(stateHome).at(-1).rule, "worker-automation");
    }

    configureChief(undefined, [manager]);
    seedSchedules(env.T3CODE_HOME);
    prompt("loop-skill");
    for (let index = 0; index < 7; index++) assert.equal(loop("loop-skill"), null);
    for (let index = 0; index < 5; index++) assert.equal(call("loop-skill", "Read"), null);
    assert.match(call("loop-skill", "Read").additionalContext, /Manager turn cap exceeded/);
    assert.equal(denialEntries(stateHome).at(-1).rule, "manager-work-limit");
    invoke(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "worker-loop-skill",
      prompt: "Manager work approval: https://example.test/approval\nRole: Worker\nCheck status." }), env);
    const workerLoop = invoke(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "worker-loop-skill",
      tool_name: "Skill", tool_input: { skill: "loop" } }), env);
    assert.equal(workerLoop.permissionDecision, "deny");
    assert.equal(denialEntries(stateHome).at(-1).rule, "worker-automation");
    prompt("ssh-write-check");
    const ssh = call("ssh-write-check", "Bash", { command: 'ssh host "grep foo bar"' });
    assert.equal(ssh, null);
    assert.equal(denialEntries(stateHome).at(-1).rule, "manager-shell-write");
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

  test("Claude checks GitHub PR state only for supported watches and fails open on unavailable status", { skip: windows }, () => {
    const gh = mockPrStatus();
    const open = { state: "OPEN", isDraft: false, mergeable: "MERGEABLE" };
    const target = { url: "https://github.com/org/project/pull/27" };
    const call = (status, tool_input = target, tool_name = "mcp__t3-code__watch_pull_request") => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "watch-manager", tool_name, tool_input,
    }), { ...process.env, ...gh.env(status), T3CODE_HOME: directory, T3CODE_THREAD_ID: "" });
    const draft = { ...open, isDraft: true };
    assert.equal(call(draft, { ...target, until: "merged" })?.additionalContext, PR_WATCH_ADVISORY);
    assert.equal(call(draft, { ...target, until: "checks" }), null);
    assert.equal(call(draft), null);
    for (const status of [{ ...open, mergeable: "CONFLICTING" }, { ...open, state: "CLOSED", mergeable: "UNKNOWN" }]) {
      for (const until of ["checks", "merged"]) {
        assert.equal(call(status, { ...target, until })?.additionalContext, PR_WATCH_ADVISORY);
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
      const defaulted = invoke(JSON.stringify({ tool_name, session_id: "stamp-session", tool_input: { task: "x", target: {} } }));
      assert.equal(defaulted.permissionDecision, undefined);
      assert.equal(defaulted.updatedInput.target.model, "claude-haiku-5-5");
      assert.equal(defaulted.updatedInput.task, "Role: Worker\nx");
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
    const readEntries = () => fs.readFileSync(audit, "utf8").trim().split("\n").map(JSON.parse);
    const entries = readEntries();
    assertLegacyFields(entries, [{
      time: entries[0].time, host: "claude", rule: "demo-worker-dispatch",
      decision: "would-deny", origin: "repository", scope: "repository",
      machine: os.hostname(), lane: "src", group: "monitored", outcome: "warn",
    }]);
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
    assertAllowed(undefined);
    assert.equal(policyEntries(stateHome, "invocations").length, 1);
    assert.deepEqual(policyEntries(stateHome), []);
    assertAllowed(directory);
    assert.equal(policyEntries(stateHome, "invocations").length, 2);
    assert.deepEqual(policyEntries(stateHome), []);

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

    const audit = policyEntries(stateHome);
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
    for (const model of ["other-model", "example-model", "catalog/example-model[1m]"]) {
      assert.equal(delegate({ ...target, model }).permissionDecision, undefined);
    }
    assert.equal(delegate({ ...target, providerInstanceId: "unknown-provider" }).permissionDecision, undefined);
    const denied = delegate(target, { isolation: "worktree" });
    assert.equal(denied.permissionDecision, "deny");
    assert.equal(delegate({ ...target, model: "claude-opus-5-5" }).permissionDecision, "deny");
    assert.deepEqual(denialEntries().map(({ rule, group, outcome, decision }) => [rule, group, outcome, decision]), [
      ...Array.from({ length: 4 }, () => ["delegation-tier", "default", "override", "would-deny"]),
      ["reviewer-isolation", "hard", "block", undefined],
      ["delegation-tier", "default", "override", "would-deny"],
      ["l3-approval", "hard", "block", undefined],
    ]);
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
    assert.match(delegate({}).permissionDecisionReason, /needs the user's approval/);
    assert.match(delegate({ isolation: "worktree" }).permissionDecisionReason, /needs the user's approval/);
    const task = "Fix the issue.\nL3 approval: https://example.test/approval";
    assert.equal(delegate({ task }).permissionDecision, undefined);
    assert.ok(denialEntries().some(({ rule, outcome }) => rule === "delegation-isolation" && outcome === "override"));
    assert.equal(delegate({ isolation: "worktree", task }).updatedInput.task,
      `Role: Worker\nOnly edit the assigned files.\n${task}`);
  });

  test("neutral profile keeps L3 approval and advises on named model overrides", () => {
    bundle = workerBundle(WORKERS, [NEUTRAL_OVERRIDE]);
    fs.writeFileSync(workers, JSON.stringify(bundle));
    installClaudeTier("standard", "sonnet");
    installClaudeTier("expert", "opus");
    const dispatch = (subagentType, model) => invoke(JSON.stringify({
      hook_event_name: "PreToolUse", tool_name: "Agent",
      tool_input: { subagent_type: subagentType, model },
    }));
    assert.equal(dispatch("standard"), null);
    assert.match(dispatch("standard", "sonnet").additionalContext, /overrides the named Worker/);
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
    assertLegacyFields(approvalEntries(), ["Agent", "Task"].map((tool) => ({
      rule: "l3-approval", group: "hard", tool, decision_ref: null,
    })));
  });

  test("T3 delegate to an approval tier is denied until the task records the approval", () => {
    const delegate = (model, task = "Review the PR.") => invoke(JSON.stringify({
      tool_name: "mcp__t3-code__delegate_task", tool_input: { task, target: { model } },
    }));
    for (const model of ["claude-opus-5-5", "opus", "example/auto/claude-opus-5-5[1m]"]) {
      const decision = delegate(model);
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason, /^Worker opus at level L3 needs the user's approval/);
      assert.match(decision.permissionDecisionReason, /`L3 approval: <link to the approval>`/);
      assert.equal(delegate(model, "Review the PR.\nL3 approval: https://example.test/approval"), null);
    }
    assert.equal(delegate("claude-opus-5-5", "Mention L3 approval: inline only.").permissionDecision, "deny");
    assert.equal(delegate("claude-sonnet-5-5"), null);
    for (const model of ["example/gateway/claude-sonnet-5-5[1m]", "unlisted/model"]) {
      assert.equal(delegate(model), null);
      assert.equal(delegate(model, "Review the PR.\nL3 approval: https://example.test/a"), null);
    }
    assert.deepEqual(approvalEntries().map(({ decision_ref }) => decision_ref), [null, null, null]);
  });

  test("deferred approval use records only bounded references and allowlisted metadata", () => {
    const env = { ...process.env, T3CODE_THREAD_ID: "" };
    const dispatch = (citation, model = "claude-opus-5-5") => invoke(JSON.stringify({
      session_id: "approval-delegate", tool_name: "mcp__t3_code_direct__tool_call", tool_input: {
        name: "delegate_task", arguments: {
          task: `Private-task-sentinel\nL3 approval: ${citation}`,
          target: { model, options: { private: "private-argument-sentinel" } },
        },
      },
    }), env);
    const ids = "00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002";
    const link = `t3-thread://v2/${ids}`;
    const citations = [
      [`[Private-label-sentinel](${link})`, `t3-thread:${ids.replace("/", ":")}`],
      [`${link}?token=private-query-sentinel`, null],
      ["/tmp/private-path-sentinel", null],
      ["sk-private-credential-sentinel", null],
      ["decision:12345678901234567", null],
      [`decision:47\nL3 approval: ${sampleMessageRef(syntheticApprovalThreadSuffix.toUpperCase(), 48)}`, null],
    ];
    for (const [citation] of citations) assert.match(dispatch(citation).updatedInput.arguments.task, /^Role: Worker\n/);
    assert.ok(dispatch("decision:49", "claude-sonnet-5-5").updatedInput);
    assertLegacyFields(approvalEntries(), citations.map(([, decision_ref]) => ({
      rule: "l3-approval", group: "hard", outcome: "override", decision_ref, tool: "mcp__t3_code__delegate_task",
    })));
    assert.doesNotMatch(JSON.stringify([...policyEntries(), ...policyEntries(undefined, "invocations")]), /private-.*?-sentinel|t3-thread:\/\//i);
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
      assert.match(result.permissionDecisionReason, /needs the user's approval/);
      payload.tool_input.subagent_type = "terra";
      assert.equal(invoke(JSON.stringify(payload)), null);
    }
    bundle.profile = "corporate";
    fs.writeFileSync(workers, JSON.stringify(bundle));
    assert.equal(invoke(JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "sol" } })).permissionDecision, "deny");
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

  test("configured Claude routes with the long-context suffix resolve their Worker tier", () => {
    const tier = bundle.profiles.codex.tiers.luna;
    tier.claude_route += "[1m]";
    fs.writeFileSync(workers, JSON.stringify(bundle));
    const result = invoke(JSON.stringify({ tool_name: "spawn_agent", tool_input: {
      model: tier.claude_route, message: "Inspect.",
    } }));
    assert.equal(result, null);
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

  test("compound shell calls enforce approval and sandbox on each Codex invocation", () => {
    const shell = (command) => bashDecision(command, directory);
    const approval = "L3 approval: decision:50";
    const dispatch = `codex exec -m claude-opus-5-5 '${approval}'`;
    for (const command of [
      "printf ok; codex exec --model=claude-opus-5-5 'Review.'",
      "codex e -m gpt-6-luna 'Inspect.' && codex exec -mclaude-opus-5-5 'Review.'",
      "codex exec -mclaude-opus-5-5 'Review.' && codex e -m gpt-6-luna 'Inspect.'",
      "sh -c \"codex exec -cmodel=claude-opus-5-5 Review.\"",
      `codex exec -m gpt-6-luna '${approval}'\ncodex exec -m claude-opus-5-5 'Review.'`,
    ]) {
      assert.match(shell(command)?.permissionDecisionReason, /needs the user's approval/, command);
      assert.equal(denialEntries().at(-1).rule, "l3-approval");
    }
    for (const command of [
      "printf ok | codex exec -s=danger-full-access -m gpt-6-luna 'Review.'",
      "codex exec -m gpt-6-luna 'Inspect.'; codex exec -sdanger-full-access -m gpt-6-luna 'Review.'",
      "sh -c 'codex --yolo exec -m gpt-6-luna Review.'",
    ]) {
      assert.match(shell(command)?.permissionDecisionReason, /Codex exec sandbox policy/, command);
      assert.equal(denialEntries().at(-1).rule, "worker-sandbox");
    }
    assert.equal(shell(`${dispatch}; codex exec -m claude-opus-5-5 'Review.'`)?.permissionDecision, "deny");
    assert.equal(shell(`printf ok; ${dispatch}; ${dispatch}`), null);
    assert.equal(shell("printf ok; codex exec -m gpt-6-luna 'Review.'"), null);
    assert.equal(shell("printf '%s' 'codex exec --yolo -m claude-opus-5-5'"), null);
    assert.equal(shell("cat <<'EXAMPLE'\ncodex exec --yolo -m claude-opus-5-5\nEXAMPLE"), null);
    assertLegacyFields(approvalEntries(), [{ rule: "l3-approval", group: "hard", decision_ref: "decision:50" }]);
  });

  test("quoted Codex review data leaves trailing Git commands subject to branch protection", () => {
    const repo = makeGitRepo(path.join(directory, "review-repo"), "feature");
    const push = "git push origin HEAD:main";
    const review = `codex exec -m gpt-6-luna -s read-only ${disableCodexMcpFeatures} - <<'BRIEF'\n` +
      `Review this project's example:\n${push}\nBRIEF\n`;

    assert.equal(bashDecision(review, repo), null);
    assert.equal(bashDecision(`${review}git status`, repo), null);
    assert.match(bashDecision(`${review}${push}`, repo)?.permissionDecisionReason, /task branch/);
    assert.equal(denialEntries().at(-1).rule, "protected-branch-push");
  });

  test("literal heredoc data is independent of the command and reviewer eligibility", () => {
    const repo = makeGitRepo(path.join(directory, "heredoc-repo"), "feature");
    const push = "git push origin HEAD:main";
    const headers = ["cat <<'BRIEF'", "codex exec -m gpt-6-luna -s read-only - <<'BRIEF'",
      "printf note; cat <<\"BRIEF\"", "cat <<-'BRIEF'", "gh pr create --body-file - <<'BRIEF'",
      "gh pr create --body-file=- <<-'BRIEF'"];
    for (const header of headers) {
      const indent = header.includes("<<-") ? "\t" : "";
      const command = `${header}\nIt's example data.\n${push}\ngh pr checks -w\n${indent}BRIEF\n`;
      assertAllowed(command, repo);
      assertAllowed(`${command}git status`, repo);
      assertProtected(command + push, repo);
    }
    assert.deepEqual(denialEntries().map(({ rule }) => rule), Array(headers.length).fill("protected-branch-push"));
  });

  test("shell input and unquoted heredoc substitutions get Git checks", () => {
    const repo = makeGitRepo(path.join(directory, "heredoc-repo"), "feature");
    const push = "git push origin HEAD:main";
    for (const command of [
      `sh <<'SCRIPT'\n${push}\nSCRIPT`,
      `env bash -s <<-'SCRIPT'\n\t${push}\n\tSCRIPT`,
      `cat <<'SCRIPT' | sh\n${push}\nSCRIPT`,
      `cat <<TEXT\nIt's data around $(${push}).\nTEXT`,
      `gh pr create --body-file - <<TEXT\nIt's data around $(${push}).\nTEXT`,
      `cat <<'TEXT'; bash <<'SCRIPT'\nIt's data.\nTEXT\n${push}\nSCRIPT`,
      `sh <<'SCRIPT'\ngit status\nSCRIPT\n${push}`,
    ]) assertProtected(command, repo);

    for (const command of [
      "sh <<'SCRIPT'\ngit status\nSCRIPT",
      `cat <<TEXT\nIt's data.\n${push}\nTEXT`,
      `cat <<'TEXT'\n$(${push})\nTEXT`,
    ]) assertAllowed(command, repo);
  });

  test("trailing Git checks use the shell's directory after a quoted Codex review", () => {
    const main = makeGitRepo(path.join(directory, "main"), "main");
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    const review = `codex exec -m gpt-6-luna -s read-only ${disableCodexMcpFeatures} - <<'BRIEF'\n` +
      "Inspect the example.\ngit reset --mixed main\n$(literal)\nBRIEF\n";
    const fromFeature = `cd ../main && ${review.replace("codex exec", "codex exec -C ../feature")}`;
    const fromMain = `cd ../feature && ${review.replace("codex exec", "codex exec -C ../main")}`;
    assertAllowed(fromFeature, feature);
    assertAllowed(fromMain, main);
    assertProtected(`${fromFeature}git reset --mixed main`, feature);
    assert.equal(denialEntries().at(-1).rule, "protected-branch-reset");
    assertAllowed(`${fromMain}git reset --mixed main`, main);
  });

  test("CDPATH-dependent directories stay unresolved for protected Git checks", { skip: windows }, () => {
    const feature = makeGitRepo(path.join(directory, "topic"), "feature");
    const search = path.join(directory, "search");
    fs.mkdirSync(search);
    makeGitRepo(path.join(search, "topic"), "main");
    const run = (command, CDPATH = search) => invoke(JSON.stringify({
      cwd: directory, tool_name: "Bash", tool_input: { command },
    }), { ...process.env, CDPATH });
    const review = `codex exec -m gpt-6-luna -s read-only ${disableCodexMcpFeatures} - <<'BRIEF'\n` +
      "Review the example.\ngit reset --mixed HEAD\nBRIEF\n";
    const reset = "git reset --mixed HEAD";
    for (const command of [`cd topic && ${reset}`, `cd topic; ${reset}`, `cd topic && cd . && ${reset}`,
      `cd topic && git status\n${reset}`, `cd topic && sh -c '${reset}'`, `cd topic && ${review}${reset}`]) {
      assert.match(run(command)?.permissionDecisionReason, /could discard work/, command);
      assert.equal(denialEntries().at(-1).rule, "protected-branch-reset");
    }
    assert.match(run(`export CDPATH=${shellQuote(search)}; cd topic && ${reset}`, "")?.permissionDecisionReason,
      /could discard work/);
    assert.match(run(`cd topic && ${review}git push origin HEAD:feature`)?.permissionDecisionReason, /task branch/);
    for (const command of ["cd topic && git status", `cd topic && ${review}git status`,
      `cd ./topic && ${review}${reset}`, `cd topic && git -C ${shellQuote(feature)} reset --mixed HEAD`]) {
      assert.equal(run(command), null, command);
    }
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
    assert.match(shell("cd restricted; codex exec -m gpt-6-luna 'Inspect.'").permissionDecisionReason, /needs the user's approval/);
  });

  test("opus model requires approval", () => {
    for (const tool of ["Agent", "Task"]) {
      const decision = invoke(JSON.stringify({ tool_name: tool, tool_input: { subagent_type: "Plan", model: "opus" } }));
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason,
        /Worker opus at level L3 needs the user's approval/);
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
    ]) {
      assert.equal(invoke(payload), null, payload);
    }
    const malformed = invoke(JSON.stringify({ tool_name: "Bash", tool_input: { command: 'gh "' } }));
    assert.equal(malformed.permissionDecision, undefined);
    assert.match(malformed.additionalContext, /Could not evaluate/);
    assert.equal(denialEntries().at(-1).rule, "policy-error");
  });

  const reportedDecisions = "Sent the PR review to the coordinator. It asks you to decide four things:\n" +
    "1. Whether to merge.\n2. Which tests to rerun.\n3. When to release.\n4. Who should review.\n" +
    "No action is needed from you.";
  const quotedQuestion = 'The reviewer asked: "Should we merge?"';

  test("Stop leaves a direct prose question unchanged", () => {
    const result = invokeStop({ hook_event_name: "Stop", last_assistant_message: "Proceed with option A? **" });
    assert.equal(result, null);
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

  test("Stop leaves a transcript question unchanged", () => {
    const transcript = path.join(tmp(), "transcript.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({
      type: "assistant", message: { content: [{ type: "text", text: "Question?" }] },
    }) + "\n");
    const result = invokeStop({ hook_event_name: "Stop", transcript_path: transcript });
    assert.equal(result, null);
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
    assert.match(reason, /task branch|Remote history rewrites|could discard work/);
  }

  const assertAllowed = (command, cwd) => assert.equal(bashDecision(command, cwd), null, command);

  test("local Git defaults and polling advice do not bypass protected history checks", () => {
    const main = makeGitRepo(path.join(directory, "main"), "main");
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    for (const command of ["git checkout main", "git switch master", "git worktree add task main", "git commit -m x"]) {
      const result = bashDecision(command, main);
      assert.equal(result.permissionDecision, undefined);
      assert.match(result.additionalContext, /Prefer a task branch/);
    }
    for (const command of ["git push", "git push origin HEAD", "git push origin @"]) assertProtected(command, main);
    for (const command of ["git push origin HEAD:main", "git push origin x:refs/heads/master",
      "git push --repo=origin main", "git push origin :main", "git push --all origin",
      "git -c push.default=current push --force origin feature", "git push --force-with-lease origin feature",
      "git push origin +feature:feature", "git push --mirror origin", "git reset --hard HEAD",
      "git checkout -B main origin/main", "git worktree add -B main task"]) assertProtected(command, feature);
    for (const command of ["git checkout main -- path", "git switch -c topic origin/main", "git push -u origin HEAD"]) {
      assertAllowed(command, feature);
    }
  });

  test("a conventional fetch preserves branch checks for a mixed reset to HEAD", () => {
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    const main = makeGitRepo(path.join(directory, "main"), "main");
    const git = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
    git(feature, "remote", "add", "origin", main);
    git(main, "remote", "add", "origin", feature);
    const command = "git fetch origin && git reset --mixed HEAD";
    assertAllowed(command, feature);
    assertProtected(command, main);
    assertProtected("git fetch origin && git reset --hard HEAD", feature);
    assertProtected("git fetch origin && git push origin HEAD:main", feature);
    assertProtected("git fetch origin && git push origin main", feature);
    assertProtected("git fetch missing && git reset --mixed HEAD", feature);
    assertProtected("git fetch origin main:refs/heads/main && git reset --mixed HEAD", feature);
    assertProtected("git switch another && " + command, feature);
    git(feature, "config", "--add", "remote.origin.fetch", "+refs/heads/main:refs/heads/main");
    assertProtected(command, feature);
  });

  test("compound shell calls record independent advice in either order and keep one hard denial", () => {
    const polling = "gh pr checks -w";
    const push = "git push origin HEAD:main";
    const localBranch = "git switch main";
    const config = "echo private-argument-fixture > .agents/hooks.json";
    const codex = "codex exec -m gpt-6-luna 'Inspect.'";
    for (const [segments, hardRule, advice] of [
      [[localBranch, polling, push], "protected-branch-push", "protected-branch"],
      [[push, polling, localBranch], "protected-branch-push", "protected-branch"],
      [[polling, push, config], "protected-config-write"],
      [[config, push, polling], "protected-config-write"],
      [[push, polling, codex], "protected-branch-push"],
      [[polling, codex, push], "protected-branch-push"],
    ]) {
      const offset = denialEntries().length;
      const result = bashDecision(segments.join(" && "), directory);
      assert.equal(result.permissionDecision, "deny");
      assert.equal(result.updatedInput, undefined);
      const events = denialEntries().slice(offset);
      assert.deepEqual(events.map(({ rule, group, outcome, decision }) => [rule, group, outcome, decision]), [
        ["github-polling", "monitored", "warn", "would-deny"],
        ...(advice ? [[advice, "default", "override", "would-deny"]] : []),
        [hardRule, "hard", "block", undefined],
      ]);
      assert.doesNotMatch(JSON.stringify(events), /private-argument-fixture|hooks\.json|HEAD:main|gh pr checks/);
    }
  });

  test("a shell parsing error preserves protected push detection in either order", () => {
    const malformed = `bash -c "echo '"`;
    const push = "git push origin HEAD:main";
    for (const segments of [[push, malformed], [malformed, push]]) {
      const offset = denialEntries().length;
      const result = bashDecision(segments.join(" && "), directory);
      assert.equal(result.permissionDecision, "deny");
      assert.deepEqual(denialEntries().slice(offset).map(({ rule, outcome }) => [rule, outcome]), [
        ["policy-error", "warn"], ["protected-branch-push", "block"],
      ]);
    }
  });

  test("a malformed nested shell leaves sibling jq credential checks active", () => {
    const malformed = `bash -c "echo '"`;
    const credentials = "gh api repos/org/repo --jq 'env'";
    const polling = "gh pr checks -w";
    for (const segments of [[malformed, credentials], [credentials, malformed]]) {
      const offset = denialEntries().length;
      const result = bashDecision([polling, ...segments].join("; "), directory);
      assert.equal(result.permissionDecision, "deny");
      assert.match(result.permissionDecisionReason, /shell environment/);
      assert.deepEqual(denialEntries().slice(offset).map(({ rule, outcome }) => [rule, outcome]), [
        ["github-polling", "warn"], ["policy-error", "warn"], ["github-jq-secret", "block"],
      ]);
    }
  });

  test("routine Manager edits advise, shell writes observe, and protected writes still fail", () => {
    const session = "manager-work-defaults";
    browserPrompt(session, "Update the documentation.");
    const input = { file_path: path.join(directory, "notes.md"), content: "private-argument-fixture" };
    assert.equal(browserCall(session, "Write", input, { cwd: directory }), null);
    assert.equal(browserCall(session, "Bash", { command: "touch notes.md" }, { cwd: directory }), null);
    const protectedTarget = path.join(directory, ".agents", "hooks.json");
    const attempt = browserCall(session, "Write", { ...input, file_path: protectedTarget }, { cwd: directory });
    assert.equal(attempt.permissionDecision, "deny");
    const events = denialEntries();
    assert.deepEqual(events.map(({ rule, group, outcome }) => [rule, group, outcome]), [
      ["manager-edit", "default", "override"], ["manager-shell-write", "monitored", "warn"],
      ["protected-config-write", "hard", "block"],
    ]);
    assert.doesNotMatch(JSON.stringify(events), /private-argument-fixture|notes\.md|hooks\.json/);
  });

  test("local reporting modes work offline while hard policy and operator state stay protected", () => {
    const selected = path.join(directory, "selected");
    const installed = path.join(selected, ".local", "state", "agent-workbench", "workers.json");
    const operator = path.join(selected, ".config", "agent-workbench", "operator.json");
    fs.mkdirSync(path.dirname(operator), { recursive: true });
    const env = { ...process.env, HOME: directory, USERPROFILE: directory, T3CODE_THREAD_ID: "",
      AWB_HOME: path.join(directory, "untrusted"),
      AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state") };
    const call = (event) => {
      const result = run(JSON.stringify({ session_id: "offline-rule-controls", cwd: directory, ...event }),
        { env, args: ["--workers", installed] });
      return result.stdout ? JSON.parse(result.stdout) : null;
    };
    const exec = (command, event = {}) => call({ tool_name: "Bash", tool_input: { command }, ...event })?.hookSpecificOutput;
    const edit = (file_path) => call({ tool_name: "Write", tool_input: { file_path, content: "fixture" } })?.hookSpecificOutput;
    const stop = () => call({ hook_event_name: "Stop", last_assistant_message: "Fixture\n\n-- WB_MSG kind=result re=none" });
    const write = (ruleModes) => fs.writeFileSync(operator, JSON.stringify({ ruleModes }), { mode: 0o600 });
    const latest = () => denialEntries().at(-1);
    call({ hook_event_name: "UserPromptSubmit", prompt: "Routine work" });
    write({ "manager-edit": "off", "manager-shell-write": "off", "manager-work-limit": "off",
      "wb-msg-footer": "observe", "schedule-authority": "off" });
    assert.equal(fs.existsSync(installed), false);
    assert.equal(edit(path.join(directory, "notes.md")), undefined);
    assert.equal(exec("touch notes.md"), undefined);
    for (let index = 0; index < 6; index++) assert.equal(call({ tool_name: "Read" }), null);
    assert.deepEqual(denialEntries(), []);
    assert.equal(stop(), null);
    assert.equal(latest().rule, "wb-msg-footer");
    assert.equal(latest().outcome, "warn");
    const blocks = [
      [() => exec("awb rules disable manager-edit"), "operator-rule-controls"],
      [() => exec("git push --force origin HEAD:feature"), "force-push"],
      [() => edit(operator), "one-shot-state"],
      [() => edit(path.join(directory, ".agents", "hooks.json")), "protected-config-write"],
      [() => exec("true", { tool_name: "CronCreate", agent_id: "worker" }), "worker-automation"],
    ];
    // The installed path chooses the operator home even when the Worker bundle is missing.
    for (const [attempt, id] of blocks) {
      assert.equal(attempt()?.permissionDecision, "deny", id);
      assert.equal(latest().rule, id);
    }
    assert.equal(exec("awb rules show manager-edit")?.permissionDecision, undefined);
    assert.equal(exec("printf '%s' awb rules disable manager-edit")?.permissionDecision, undefined);
    const delegate = () => call({ tool_name: "mcp__t3_code__delegate_task",
      tool_input: { task: "Fixture", target: {} } }).hookSpecificOutput;
    const withAdvice = delegate();
    assert.match(withAdvice.additionalContext, /Set target.model/);
    write({ "delegation-model": "observe" });
    const offset = denialEntries().length;
    const observed = delegate();
    assert.doesNotMatch(observed.additionalContext, /Set target\.model/);
    assert.match(observed.additionalContext, /Worker policy configuration is missing or unreadable/);
    assert.deepEqual(observed.updatedInput, withAdvice.updatedInput);
    assert.equal(denialEntries().slice(offset).find(({ rule }) => rule === "delegation-model").outcome, "warn");
    write({ "manager-edit": "off", "wb-msg-footer": "advisory" });
    assert.match(stop().systemMessage, /WB_MSG footers belong only/);
    fs.writeFileSync(operator, "{invalid");
    assert.equal(edit(path.join(directory, "notes.md")), undefined);
    assert.equal(latest().rule, "manager-edit");
    fs.rmSync(operator);
    assert.equal(exec("touch notes.md"), undefined);
    assert.equal(latest().rule, "manager-shell-write");
    assert.equal(latest().outcome, "warn");
    assert.equal(exec("true", { tool_name: "CronCreate", agent_id: "worker" })?.permissionDecision, "deny");
    write({ "manager-edit": "off", "worker-automation": "off" });
    assert.equal(edit(path.join(directory, "notes.md")), undefined);
    assert.equal(latest().rule, "manager-edit");
  });

  test("routine bookkeeping accounting still exempts recognized Manager commands", () => {
    const session = "manager-bookkeeping";
    browserPrompt(session, "Record the work.");
    for (let index = 0; index < 5; index++) assert.equal(browserCall(session, "Read"), null);
    for (const command of ostromBookkeepingCommands) {
      assert.equal(browserCall(session, "Bash", { command }, { cwd: directory }), null, command);
    }
    const result = browserCall(session, "Bash", { command: "ostrom decision list" }, { cwd: directory });
    assert.match(result.additionalContext, /6 counted calls; limit 5/);
  });

  test("a Worker can open a fresh public browser without access to other sessions' tabs", () => {
    const scope = { agent_id: "worker" };
    const session = "public-browser";
    const url = "https://example.test/";
    assert.equal(preview(session, "open", { profileId: "incognito", reuseExistingTab: false, url }, scope), null);
    assert.equal(preview(session, "navigate", { url }, scope).permissionDecision, "deny");
    assert.equal(preview(session, "navigate", { tabId: "another-tab", url: "https://example.test/" }, scope)
      .permissionDecision, "deny");
    assert.equal(denialEntries().at(-1).rule, "browser-state");
  });

  test("GitHub's API shape is a default and local jq credential access stays protected", () => {
    assertAllowed("gh api repos/org/repo --method POST", directory);
    const result = bashDecision("gh api repos/org/repo --jq 'env'", directory);
    assert.equal(result.permissionDecision, "deny");
    assert.match(result.permissionDecisionReason, /shell environment/);
    assert.deepEqual(denialEntries().map(({ rule, outcome }) => [rule, outcome]), [
      ["github-api-shape", "override"], ["github-api-shape", "override"], ["github-jq-secret", "block"],
    ]);
  });

  test("a polling parser failure leaves Git history and credential safeguards active", () => {
    const prefix = "TAG=$(printf note # ( is a comment\n)\n";
    for (const [command, rule] of [
      ["git push origin HEAD:main", "protected-branch-push"],
      ["gh api repos/org/repo --jq 'env'", "github-jq-secret"],
    ]) {
      assert.equal(bashDecision(prefix + command, directory)?.permissionDecision, "deny");
      assert.deepEqual(denialEntries().slice(-2).map((entry) => entry.rule), ["policy-error", rule]);
    }
    assert.match(bashDecision(prefix + "git status", directory)?.additionalContext, /Could not evaluate/);
  });

  test("routine sleep loops and artifact downloads rely on native permissions", () => {
    assertAllowed("while true; do sleep 1; done", directory);
    assertAllowed("gh run download 27", directory);
    assert.deepEqual(denialEntries(), []);
  });

  test("thread conventions record deviations and the L3 reservation remains independent", () => {
    const call = (name, args) => browserCall("thread-policy", `mcp__t3_code__${name}`, args, { cwd: directory });
    browserPrompt("thread-policy", "Set up follow-up work.");
    assert.equal(call("t3_thread_launch", { modelSelection: { model: "example/routine-model" } }), null);
    const launch = { modelSelection: { model: "claude-opus-5-5" }, message: "Review the design." };
    assert.match(call("t3_thread_launch", launch).permissionDecisionReason, /needs the user's approval/);
    assert.equal(call("t3_thread_launch", { ...launch, message: "L3 approval: https://example.test/approval" }), null);
    assert.ok(denialEntries().some(({ rule, group }) => rule === "thread-launch" && group === "default"));
    assert.ok(denialEntries().some(({ rule, group }) => rule === "l3-approval" && group === "hard"));
  });

  test("Claude scheduling requires a registered Manager and verifies stored destinations", () => {
    const manager = "schedule-manager";
    const worker = "schedule-worker";
    const projectId = "schedule-project-fixture";
    const env = { ...t3Env(manager), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, ["native-manager"], "claudeAgent", null, { projectId });
    mapT3Sessions(env.T3CODE_HOME, worker, { relationshipToParent: "subagent", parentThreadId: manager },
      ["native-worker"], "claudeAgent");
    const taskId = "schedule-id-fixture";
    seedSchedules(env.T3CODE_HOME, [
      { id: taskId, threadId: manager, projectId },
      { id: "foreign-task", threadId: worker, projectId },
      { id: "foreign-project", threadId: manager, projectId: "other" },
      { id: "unbound-task", threadId: null, projectId },
      { id: "webhook-task", threadId: manager, projectId, enabled: false, schedule: { type: "webhook" } },
      { id: "scheduled-task:command:mcp:other-session-mcp:schedule-task:schedule-request-fixture", threadId: worker, projectId },
    ]);
    const call = (session_id, tool_name, tool_input, meta = {}) => invoke(JSON.stringify({
      session_id, tool_name, tool_input, cwd: directory, ...meta,
    }), env);
    const create = { title: "schedule-title-fixture", prompt: "schedule-prompt-fixture", clientRequestId: "schedule-request-fixture",
      schedule: { type: "interval", everyMs: 60000 } };
    const direct = "mcp__t3-code-direct__schedule_task";
    const runNow = "mcp__t3_code__run_scheduled_task_now";
    const wrapped = "mcp__t3_code__tool_call";
    const wrap = (arguments_) => ({ name: "schedule_task", arguments: arguments_ });
    for (const [tool, input] of [[direct, create], ["CronCreate", { prompt: create.prompt }]]) {
      assert.equal(call("native-manager", tool, input)?.permissionDecision, "deny");
    }
    configureChief(undefined, [manager, worker]);
    const key = call("native-manager", direct, create).updatedInput.clientRequestId;
    assert.match(key, /^awb-[a-f0-9]{64}$/);
    assert.equal(call("native-worker", direct, create)?.permissionDecision, "deny");
    for (const [tool, input] of [
      [wrapped, wrap({ scheduledTaskId: taskId, prompt: create.prompt })],
      [direct, { scheduledTaskId: taskId, enabled: true }],
      [direct, { scheduledTaskId: taskId, schedule: { type: "fixed_time", timeOfDay: "09:00" } }],
      [runNow, { taskId }],
      ["CronCreate", { cron: "0 9 * * *", prompt: create.prompt, recurring: true }],
      ["ScheduleWakeup", { prompt: create.prompt }],
    ]) {
      assert.equal(call("native-manager", tool, input), null, tool);
      // The ambient thread still points at the Manager in this delegated invocation.
      assert.equal(call("native-worker", tool, input)?.permissionDecision, "deny", tool);
      assert.equal(denialEntries().at(-1).rule, "worker-automation");
    }
    assert.equal(call("native-manager", direct, create, { agent_id: "native-agent" })?.permissionDecision, "deny");
    assert.equal(call("unmapped", direct, create)?.permissionDecision, "deny");
    assert.equal(call("unmapped", "ScheduleWakeup", { prompt: create.prompt })?.permissionDecision, "deny");
    assert.equal(call("native-worker", direct, { ...create, enabled: false })?.permissionDecision, "deny");
    assert.equal(call("native-worker", direct, { scheduledTaskId: taskId, enabled: false, freshSession: true })
      ?.permissionDecision, "deny");
    assert.equal(call("native-worker", direct, { scheduledTaskId: taskId, enabled: false }), null);
    assert.equal(call("native-worker", "mcp__t3_code__list_scheduled_tasks", {}), null);
    const deleteInput = { scheduledTaskId: taskId };
    for (const [tool, input] of [["mcp__t3_code__delete_scheduled_task", deleteInput],
      [wrapped, { name: "delete_scheduled_task", arguments: deleteInput }]]) {
      assert.equal(call("native-worker", tool, input), null);
      assert.match(call("native-worker", tool, input, { agent_type: "haiku-review" })?.permissionDecisionReason, readOnlyDenial);
      assert.equal(denialEntries().at(-1).rule, "read-only-worker");
    }
    assert.equal(call("native-worker", "CronDelete", { id: taskId }), null);
    assert.equal(call("native-manager", direct, { ...create, environmentId: "env-1", projectId }).updatedInput.clientRequestId, key);
    for (const id of ["foreign-task", "foreign-project", "unbound-task", "webhook-task", "missing-task"]) {
      for (const [tool, input] of [[direct, { scheduledTaskId: id, enabled: true }], [runNow, { taskId: id }]]) {
        assert.equal(call("native-manager", tool, input)?.permissionDecision, "deny", id);
        assert.equal(denialEntries().at(-1).rule, "schedule-scope");
      }
    }
    for (const webhook of [{ ...create, schedule: { type: "webhook" }, enabled: false },
      { ...create, schedule: '{"type":"webhook"}' },
      { scheduledTaskId: taskId, schedule: { type: "webhook" } }]) {
      assert.equal(call("native-manager", direct, webhook)?.permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "schedule-scope");
    }
    assert.equal(call("native-worker", direct, { scheduledTaskId: "webhook-task", enabled: false }), null);
    for (const target of [{ environmentId: "other", projectId }, { projectId: "other", bindToCurrentThread: true },
      { projectId, bindToCurrentThread: false }]) {
      assert.equal(call("native-manager", direct, { ...create, ...target })?.permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "schedule-scope");
    }
    const events = denialEntries();
    assert.ok(events.some(({ rule, group }) => rule === "schedule-authority" && group === "monitored"));
    assert.ok(events.some((row) => row.schedule_operation === "run-now" && row.schedule_cadence === "interval"));
    assert.ok(!events.some(({ rule }) => rule === "schedule"));
    assert.doesNotMatch(JSON.stringify(events), /schedule-(?:title|prompt|request|id|project)-fixture/);
  });

  test("configured T3 schedule preferences produce advice when supplied fields differ", () => {
    const manager = "schedule-preference-manager";
    const projectId = "preferences-project";
    const model = "registered-schedule-model";
    const env = { ...t3Env(manager), HOME: directory, USERPROFILE: directory, NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, manager, { relationshipToParent: null }, ["schedule-preference"], "claudeAgent", null,
      { projectId, modelSelection: { model } });
    const taskId = "example-task";
    const schedule = { type: "interval", everyMs: 120000 };
    seedSchedules(env.T3CODE_HOME, [{ id: taskId, threadId: manager, projectId, schedule }]);
    const overlay = path.join(directory, "schedule-workers.yml");
    const schedules = [{ thread: manager, name: "Regular check", task_id: taskId, schedule }];
    fs.writeFileSync(overlay, JSON.stringify({ policy: { schedules, manager_model_pairs: [{ thread: manager, model }] } }));
    writeBundle([overlay]);
    const call = (tool_input) => invoke(JSON.stringify({
      session_id: "schedule-preference", tool_name: "mcp__t3_code__schedule_task", tool_input, cwd: directory,
    }), env);
    const authority = ["schedule-authority", "monitored"];
    const advisory = ["schedule", "default"];
    assert.equal(call({ scheduledTaskId: taskId, enabled: true }), null);
    assert.equal(call({ scheduledTaskId: taskId, schedule, freshSession: false }), null);
    assert.equal(call({ scheduledTaskId: taskId, schedule: { ...schedule, everyMs: 60000 } }), null);
    assert.deepEqual(denialEntries().map(({ rule, group }) => [rule, group]),
      [authority, authority, authority, advisory]);
    const operator = path.join(directory, ".config", "agent-workbench", "operator.json");
    fs.mkdirSync(path.dirname(operator), { recursive: true });
    fs.writeFileSync(operator, JSON.stringify({ ruleModes: { "schedule-authority": "off" } }), { mode: 0o600 });
    const offset = denialEntries().length;
    assert.equal(call({ scheduledTaskId: taskId, enabled: true }), null);
    assert.equal(call({ scheduledTaskId: taskId, projectId: "other-project" }).permissionDecision, "deny");
    assert.deepEqual(denialEntries().slice(offset).map(({ rule, outcome }) => [rule, outcome]), [
      ["schedule-scope", "block"],
    ]);
  });

  test("T3 schedule safeguards use native tasks and their queued or active runs", () => {
    const threadId = "loop-manager";
    const projectId = "loop-project";
    const session_id = "loop-session";
    const env = { ...t3Env(threadId), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    const home = env.T3CODE_HOME;
    mapT3Sessions(home, threadId, { relationshipToParent: null }, [session_id], "claudeAgent", null, { projectId });
    configureChief(undefined, [threadId]);
    const call = (tool_name, tool_input) => invoke(JSON.stringify({ session_id, tool_name, tool_input, cwd: directory }), env);
    const scheduleTool = "mcp__t3_code__schedule_task";
    const runNow = "mcp__t3_code__run_scheduled_task_now";
    const schedule = { type: "fixed_time", timeOfDay: "09:00", weekdays: [3, 1, 1] };
    const create = { title: "Follow up", prompt: "Check status", schedule };
    const task = { id: "original", projectId, threadId, prompt: create.prompt,
      schedule: { ...schedule, timeOfDay: "9:00", weekdays: [1, 3] } };
    seedSchedules(home, [{ ...task, threadId: "other-manager" }]);
    const stableKey = call(scheduleTool, create).updatedInput.clientRequestId;
    assert.match(stableKey, /^awb-[a-f0-9]{64}$/);
    assert.equal(call(scheduleTool, { ...create, title: "Retry", prompt: ` ${create.prompt} `,
      schedule: task.schedule, clientRequestId: "first-caller-key" }).updatedInput.clientRequestId, stableKey);
    const wrapped = call("mcp__t3_code_direct__tool_call", {
      name: "schedule_task", arguments: { ...create, schedule: JSON.stringify(schedule), clientRequestId: "second-caller-key" },
    });
    assert.equal(wrapped.updatedInput.arguments.clientRequestId, stableKey);
    const otherManager = "other-manager";
    const otherSession = "other-manager-session";
    mapT3Sessions(home, otherManager, { relationshipToParent: null }, [otherSession], "claudeAgent", null, { projectId });
    configureChief(undefined, [threadId, otherManager]);
    const otherKey = invoke(JSON.stringify({ session_id: otherSession, tool_name: scheduleTool,
      tool_input: { ...create, prompt: "Other work", clientRequestId: "first-caller-key" }, cwd: directory,
    }), { ...env, T3CODE_THREAD_ID: otherManager }).updatedInput.clientRequestId;
    assert.notEqual(call(scheduleTool, { ...create, prompt: "Other work" }).updatedInput.clientRequestId, otherKey);
    seedSchedules(home, [task, { ...task, id: "disabled", enabled: false }]);
    const deny = (tool, input, rule) => {
      assert.equal(call(tool, input)?.permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, rule);
    };
    deny(scheduleTool, { ...create, title: "Duplicate" }, "schedule-duplicate");
    deny(scheduleTool, { scheduledTaskId: "disabled", enabled: true }, "schedule-duplicate");
    assert.equal(call(scheduleTool, { scheduledTaskId: task.id, title: "Update existing" }), null);
    assert.notEqual(call(scheduleTool, { ...create, clientRequestId: "separate", freshSession: true }).updatedInput.clientRequestId, stableKey);
    const replayId = `scheduled-task:command:mcp:${session_id}-mcp:schedule-task:${stableKey}`;
    seedSchedules(home, [{ ...task, id: replayId, enabled: false, prompt: "Edited task" }]);
    deny(scheduleTool, { ...create, clientRequestId: "new caller key" }, "schedule-duplicate");
    seedSchedules(home, [{ ...task, id: replayId, threadId: otherManager, enabled: false }]);
    deny(scheduleTool, create, "schedule-scope");
    assert.notEqual(call(scheduleTool, { ...create, prompt: "Other work", clientRequestId: stableKey }).updatedInput.clientRequestId, stableKey);

    const paused = { ...task, prompt: "Paused equivalent", enabled: false };
    seedSchedules(home, [{ ...paused, id: "paused-b" }, { ...paused, id: "paused-a" }]);
    deny(scheduleTool, { scheduledTaskId: "paused-b", enabled: true }, "schedule-duplicate");
    assert.equal(call(scheduleTool, { scheduledTaskId: "paused-a", enabled: true }), null);
    assert.equal(call(scheduleTool, { scheduledTaskId: "paused-b", title: "Edited while paused" }), null);
    seedSchedules(home, [{ ...paused, id: "paused-b", enabled: true }]);
    deny(scheduleTool, { scheduledTaskId: "paused-a", enabled: true }, "schedule-duplicate");
    seedSchedules(home, [{ ...paused, id: "paused-a", enabled: true }]);
    assert.equal(call(scheduleTool, { scheduledTaskId: "paused-b", title: "Edited while enabled" }), null);

    const occurrence = { id: "occurrence", threadId, scheduledTaskId: task.id };
    seedSchedules(home, [], [{ ...occurrence, status: "queued", messageRunId: null }]);
    deny(runNow, { taskId: task.id }, "schedule-overlap");
    assert.equal(call(runNow, { taskId: "disabled" }), null);
    seedSchedules(home, [{ ...task, pendingMessage: "outcome-pending" }], [{ ...occurrence, status: "succeeded" }]);
    deny(runNow, { taskId: task.id }, "schedule-overlap");

    const ordinary = { id: "ordinary-turn", threadId };
    seedSchedules(home, [task], [{ ...occurrence, status: "cancelled", messageRunId: ordinary.id },
      { ...ordinary, status: "waiting" }]);
    deny(runNow, { taskId: task.id }, "schedule-overlap");
    seedSchedules(home, [], [{ ...ordinary, status: "running" }]);
    deny(runNow, { taskId: "disabled" }, "schedule-loop");
    deny(scheduleTool, { scheduledTaskId: task.id, enabled: true }, "schedule-loop");
    deny(scheduleTool, { ...create, prompt: "Different task" }, "schedule-loop");
    deny("ScheduleWakeup", { prompt: "Recur later" }, "schedule-loop");
    assert.equal(call(scheduleTool, { scheduledTaskId: task.id, enabled: false }), null);
    assert.equal(call("mcp__t3_code__delete_scheduled_task", { scheduledTaskId: task.id }), null);
  });

  test("T3 launches and each batch thread enforce approval on the effective model", () => {
    const parent = "parent-with-reserved-model";
    const env = { ...t3Env(parent), NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
    mapT3Sessions(env.T3CODE_HOME, parent, { relationshipToParent: null }, [], "claudeAgent", null, {
      modelSelection: { model: "claude-opus-5-5" },
    });
    const routine = "example/routine-model";
    const approval = "L3 approval: decision:51";
    const call = (name, tool_input, thread = parent) => invoke(JSON.stringify({
      session_id: "thread-model-parent", tool_name: `mcp__t3_code_direct__${name}`, tool_input, model: routine, cwd: directory,
    }), { ...env, T3CODE_THREAD_ID: thread });
    const launch = { title: "Review", message: "Review the design." };
    assert.match(call("t3_thread_launch", launch)?.permissionDecisionReason, /needs the user's approval/);
    assert.match(call("t3_thread_launch", { ...launch, model: routine, prompt: approval })?.permissionDecisionReason, /needs the user's approval/);
    assert.equal(call("t3_thread_launch", { ...launch, message: approval }), null);
    assert.equal(call("t3_thread_launch", { ...launch, modelSelection: { model: routine } }), null);
    assert.match(call("t3_thread_launch", launch, "unmapped")?.permissionDecisionReason, /verify the effective T3 model/);

    const first = { target: { model: routine }, prompt: approval };
    const second = { target: { projectId: "project" }, prompt: "Review this independently." };
    assert.match(call("create_threads", { threads: [first, second], prompt: approval })?.permissionDecisionReason, /needs the user's approval/);
    const approvedSecond = { ...second, prompt: approval };
    assert.match(call("create_threads", { threads: [approvedSecond, second] })?.permissionDecisionReason, /needs the user's approval/);
    assert.equal(call("create_threads", { threads: [first, approvedSecond, approvedSecond,
      { ...second, prompt: "L3 approval: decision:52" }] }), null);
    assert.match(call("t3_thread_configure", { modelSelection: { model: "claude-opus-5-5" }, message: approval })
      ?.permissionDecisionReason, /needs the user's approval/);
    assert.equal(call("t3_thread_configure", {}), null);
    assertLegacyFields(approvalEntries(), [
      { decision_ref: "decision:51", tool: "mcp__t3_code_direct__t3_thread_launch" },
      { decision_ref: "decision:51", tool: "mcp__t3_code_direct__create_threads" },
      { decision_ref: "decision:52", tool: "mcp__t3_code_direct__create_threads" },
    ]);
  });

  test("an unavailable bundle reports routine dispatch and blocks protected dispatch", () => {
    fs.unlinkSync(workers);
    const call = (args) => browserCall("bundle-missing", "mcp__t3_code__delegate_task", {
      task: "Inspect the result.", target: { model: "example/model" }, ...args,
    });
    const routine = call({});
    assert.equal(routine.permissionDecision, undefined);
    assert.match(routine.additionalContext, /configuration is missing/);
    assert.match(routine.updatedInput.task, /^Role: Worker/);
    assert.equal(call({ runtimeMode: "full-access" }).permissionDecision, "deny");
    assert.deepEqual(denialEntries().map(({ rule, outcome }) => [rule, outcome]), [
      ["worker-config-unavailable", "warn"], ["worker-config", "block"],
    ]);

    const entry = { target: { environmentId: "environment", projectId: "project", model: "example/model" } };
    const batch = browserCall("bundle-missing", "mcp__t3_code__create_threads", {
      threads: [{ ...entry, runtimeMode: "full-access" }, entry, entry],
    });
    assert.match(batch.permissionDecisionReason, /configuration is missing/);
    assert.deepEqual(denialEntries().slice(2).map(({ rule, outcome }) => [rule, outcome]), [
      ["thread-launch-authority", "warn"], ["worker-config-unavailable", "warn"], ["worker-config", "block"],
    ]);
  });

  test("invalid dispatch policy cannot bypass safety checks", () => {
    const call = (name, args) => browserCall("bad-dispatch-policy", name, args, { cwd: directory });
    for (const entry of [null, { level: "L3", tiers: null }, { level: "L3", tiers: ["unknown-tier"] }]) {
      bundle.profiles.codex.ladder[2] = entry;
      fs.writeFileSync(workers, JSON.stringify(bundle));
      for (const [tool, input] of [
        ["mcp__t3_code__delegate_task", { task: "Inspect.", target: { model: "example/model" }, runtimeMode: "full-access" }],
        ["mcp__t3_code__t3_thread_launch", { title: "Inspect", modelSelection: { model: "claude-opus-5-5" } }],
        ["spawn_agent", { message: "Inspect.", model: "claude-opus-5-5" }],
        ["Bash", { command: "codex exec -m claude-opus-5-5 'Inspect.'" }],
      ]) {
        assert.equal(call(tool, input)?.permissionDecision, "deny", tool);
        assert.deepEqual(denialEntries().slice(-2).map(({ rule }) => rule), ["policy-error", "worker-config"]);
      }
      assert.equal(call("Read", { file_path: "notes.md" }), null);
    }
    const command = "git push origin HEAD:main && codex exec -m gpt-6-luna 'Inspect.'";
    assert.match(call("Bash", { command })?.permissionDecisionReason, /task branch/);
    assert.deepEqual(denialEntries().slice(-2).map(({ rule }) => rule), ["policy-error", "protected-branch-push"]);
  });

  test("path-qualified Git reports local defaults even when Git is off PATH", async (t) => {
    // The nested test runs beforeEach again, so keep this test's fixture directory.
    const cwd = directory;
    const repository = makeGitRepo(path.join(cwd, "main repo"), "main");
    const gitPath = execFileSync(windows ? "where.exe" : "which", ["git"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    const emptyPath = path.join(cwd, "empty-path");
    fs.mkdirSync(emptyPath);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path"));
    env.PATH = emptyPath;
    assert.equal(spawnSync("git", ["--version"], { env }).error?.code, "ENOENT");

    const gitDecision = (executable, command) => invoke(JSON.stringify({
      tool_name: windows ? "PowerShell" : "Bash", cwd,
      tool_input: { command: `${windows ? "& " : ""}"${executable}" ${command}` },
    }), env);
    const commit = (executable, target) => gitDecision(executable, `-C "${target}" commit -m x`);
    const subdirectory = path.join(repository, "nested");
    fs.mkdirSync(subdirectory);
    const relativeSubdirectory = path.relative(cwd, subdirectory);
    assert.match(commit(gitPath, relativeSubdirectory)?.additionalContext, /Prefer a task branch/);
    assert.match(gitDecision(gitPath, `--git-dir="${path.join(repository, ".git")}" push origin HEAD`)
      ?.permissionDecisionReason, /task branch/);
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
      assert.match(commit(gitPath, alias)?.additionalContext, /Prefer a task branch/);
      // POSIX resolves the symlink before `..`; Windows normalizes the path first.
      if (!windows) {
        for (const target of [`${path.relative(cwd, alias)}/..`, `${alias}/..`]) {
          assert.match(commit(gitPath, target)?.additionalContext, /Prefer a task branch/, target);
        }
      }
    });

    if (!windows) {
      const untrustedGit = path.join(cwd, "git");
      const marker = path.join(cwd, "untrusted-git-ran");
      fs.writeFileSync(untrustedGit, `#!/bin/sh\nprintf main > ${shellQuote(marker)}\nprintf 'main\\n'\n`, { mode: 0o755 });
      assert.match(commit(untrustedGit, relativeSubdirectory)?.additionalContext, /Prefer a task branch/);
      assert.equal(fs.existsSync(marker), false);
    }

    const worktree = path.join(cwd, "linked repo");
    execFileSync("git", ["-C", repository, "switch", "-c", "feature"], { stdio: "pipe" });
    execFileSync("git", ["-C", repository, "worktree", "add", worktree, "main"], { stdio: "pipe" });
    assert.match(commit(gitPath, path.relative(cwd, worktree))?.additionalContext, /Prefer a task branch/);
    assert.equal(commit(gitPath, path.relative(cwd, repository)), null);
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

  test("Git protection resolves the selected repository and the push destination", () => {
    const main = makeGitRepo(path.join(directory, "main"), "main");
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    for (const prefix of ["git --git-dir ../main/.git", "git --git-dir=.git -C ../main",
      'git -C "" --git-dir=../main/.git', "GIT_DIR=../main/.git git"]) {
      assertProtected(`${prefix} push origin HEAD`, feature);
      assertProtected(`${prefix} reset --soft HEAD`, feature);
    }
    assert.match(bashDecision("git --git-dir ../main/.git commit -m x", feature)?.additionalContext, /Prefer a task branch/);

    for (const command of ["git push origin main:task", "git push origin refs/heads/main:refs/heads/task",
      "git push origin HEAD:refs/heads/task", "git --git-dir=../feature/.git push origin HEAD",
      "git reset -- tracked"]) assertAllowed(command, main);

    for (const command of ["git --git-dir=missing.git push", "git --git-dir=missing.git push origin HEAD",
      "git --git-dir=missing.git reset --soft HEAD", "git reset HEAD --", "git push origin main:"]) {
      assertProtected(command, main);
    }
    execFileSync("git", ["-C", feature, "switch", "--detach"], { stdio: "pipe" });
    assertAllowed("git reset --soft HEAD", feature);
  });

  test("compound Git checks carry shell directories and stop using changed refs from the initial checkout", () => {
    const main = makeGitRepo(path.join(directory, "main"), "main");
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    const git = (...args) => execFileSync("git", ["-C", feature, ...args], { stdio: "pipe" });
    git("branch", "main");
    git("config", "remote.origin.url", "https://example.invalid/origin");
    git("config", "push.default", "current");
    const push = "git push --dry-run origin";
    const reset = "git reset --mixed HEAD";
    for (const command of [`git switch main && ${push}`, `git checkout main; git status; ${reset}`,
      `git symbolic-ref HEAD refs/heads/main && ${push}`, `cd ../main && git status; ${reset}`,
      `cd ../main && git status\n${reset}`, `cd "$REPO" && git status; ${reset}`]) {
      assertProtected(command, feature);
    }
    assertProtected(`false && cd ../feature; ${reset}`, main);
    assertProtected(`(cd ../feature); ${reset}`, main);
    assertAllowed(`git status && ${push}`, feature);
    assertAllowed(`cd ../feature && git status; ${reset}`, main);
    assertAllowed(`git -C ../main switch -c topic && ${push}`, feature);
    assertAllowed("git switch -c topic && git push origin HEAD:refs/heads/topic", feature);
    assert.equal(bashDecision("git switch main && git status", feature)?.permissionDecision, undefined);
    git("config", "includeIf.onbranch:main.path", "main-config");
    git("config", "--file", path.join(feature, ".git", "main-config"), "remote.origin.mirror", "true");
    assertProtected("git switch main && git push origin HEAD:refs/heads/topic", feature);
  });

  test("conditional and zero-trip shells leave Git directory and ref changes uncertain", () => {
    const main = makeGitRepo(path.join(directory, "main"), "main");
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    const reset = "git reset --mixed HEAD";
    for (const prefix of [
      "for target in; do cd ../feature; done;",
      "if false; then if true; then :; fi; cd ../feature; fi;",
      "false && cd ../feature && printf ready\n",
      "false && { printf ready; cd ../feature; };",
    ]) {
      assertProtected(`${prefix} ${reset}`, main);
      assertAllowed(`${prefix} git status`, main);
      assertAllowed(`${prefix} git -C "${feature}" reset --mixed HEAD`, main);
    }
    assertProtected("for target in main; do git switch \"$target\"; done; git push origin HEAD", feature);
    assertAllowed("for target in main; do git switch \"$target\"; done; git push origin HEAD:refs/heads/topic", feature);
  });

  test("Windows Git metadata reads skip the current directory and command shims", { skip: !windows }, () => {
    const repo = makeGitRepo(path.join(directory, "feature"), "feature");
    const shims = path.join(directory, "shims");
    fs.mkdirSync(shims);
    fs.copyFileSync(process.execPath, path.join(repo, "git.exe"));
    const marker = path.join(directory, "shim-ran");
    writeNodeTool(shims, "git", `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "unexpected");`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path"));
    env.PATH = [".", repo, shims, process.env.PATH].join(path.delimiter);
    env.AGENT_WORKBENCH_STATE_HOME = path.join(directory, "state");
    const result = run(JSON.stringify({ cwd: repo, tool_name: "PowerShell",
      tool_input: { command: "git.exe push origin HEAD:refs/heads/task" } }), { cwd: repo, env });
    assert.equal(result.stdout, "");
    assert.equal(fs.existsSync(marker), false);
  });

  test("Git push resolves configured destinations using local metadata", () => {
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    const git = (...args) => execFileSync("git", ["-C", feature, ...args], { stdio: "pipe" });
    git("config", "remote.origin.url", "https://example.invalid/origin");
    git("config", "remote.review.url", "https://example.invalid/review");
    git("config", "branch.feature.remote", "origin");
    git("config", "branch.feature.merge", "refs/heads/main");
    git("config", "push.default", "upstream");

    for (const command of ["git push", "git push origin", "git push origin feature",
      "git -c push.default=matching push origin"]) assertProtected(command, feature);
    assertAllowed("git -c push.default=current push origin", feature);
    assertAllowed("git push origin main:task", feature);
    git("config", "branch.feature.merge", "refs/heads/task");
    assertAllowed("git push", feature);

    git("config", "remote.review.push", "refs/heads/feature:refs/heads/master");
    git("config", "remote.pushDefault", "review");
    for (const command of ["git push", "git push review", "git push --repo review", "git push review feature",
      "git --git-dir=feature/.git push review", "git -c remote.origin.push=feature:main push origin"]) {
      assertProtected(command, command.startsWith("git --git-dir=") ? directory : feature);
    }
    assertAllowed("git push origin", feature);
    assertAllowed("git push review main:task", feature);
    git("config", "branch.feature.pushRemote", "origin");
    assertAllowed("git push", feature);
    git("config", "remote.review.push", "refs/heads/feature:refs/heads/task");
    assertAllowed("git push review", feature);
    git("config", "--add", "remote.review.push", "refs/heads/*:refs/heads/*");
    assertProtected("git push review", feature);
  });

  test("upstream changes invalidate implicit destinations while explicit destinations still check mirror mode", () => {
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    const git = (...args) => execFileSync("git", ["-C", feature, ...args], { stdio: "pipe" });
    git("config", "remote.origin.url", "https://example.invalid/origin");
    git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("config", "push.default", "upstream");
    git("config", "branch.feature.remote", "origin");
    git("config", "branch.feature.merge", "refs/heads/topic");

    assertAllowed("git push", feature);
    for (const change of ["git branch --set-upstream-to origin/main", "git branch -u origin/main",
      "git branch --set-upstream-to=origin/main", "git branch --unset-upstream"]) {
      assertProtected(`${change} && git push`, feature);
      assertProtected(`${change} && git push origin feature`, feature);
      assertAllowed(`${change} && git push origin HEAD:refs/heads/topic`, feature);
      assertAllowed(`${change} && git reset --mixed HEAD`, feature);
    }
    assertProtected("git push -u origin HEAD:topic && git push", feature);
    git("config", "remote.mirror.url", "https://example.invalid/mirror");
    git("config", "remote.mirror.mirror", "true");
    assert.match(bashDecision("git branch -u origin/main; git push mirror HEAD:topic", feature)
      ?.permissionDecisionReason, /history rewrites/);
  });

  test("source-only Git pushes use the first effective mapping for the fully qualified ref", () => {
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    const git = (...args) => execFileSync("git", ["-C", feature, ...args], { stdio: "pipe" });
    git("config", "remote.origin.url", "https://example.invalid/origin");
    git("config", "push.default", "current");
    git("branch", "main");
    git("branch", "release/main");

    for (const mapping of ["feature:refs/heads/task", ":", "refs/heads/feature", "refs/tags/*:refs/tags/*",
      "refs/heads/feature:refs/heads/main", "refs/heads/feature:refs/heads/task"]) {
      git("config", "--add", "remote.origin.push", mapping);
    }
    for (const ref of ["feature", "heads/feature", "refs/heads/feature"]) {
      assertProtected(`git push origin ${ref}`, feature);
    }
    for (const ref of ["HEAD", "@"]) assertAllowed(`git push origin ${ref}`, feature);

    git("config", "--replace-all", "remote.origin.push", "refs/heads/main:refs/heads/task");
    for (const ref of ["main", "refs/heads/main"]) assertAllowed(`git push origin ${ref}`, feature);
    git("config", "branch.main.remote", "origin");
    git("config", "branch.main.merge", "refs/heads/master");
    assertAllowed("git -c push.default=upstream push origin main", feature);
    git("config", "--replace-all", "remote.origin.push", "main:refs/heads/task");
    assertProtected("git push origin main", feature);

    git("config", "--replace-all", "remote.origin.push", "refs/heads/release/*:refs/heads/*");
    assertProtected("git push origin release/main", feature);
    assertAllowed("git push origin feature", feature);
    git("config", "--replace-all", "remote.origin.push", "+refs/heads/feature:refs/heads/task");
    assertProtected("git push origin feature", feature);
    git("config", "--add", "remote.origin.push", "^refs/heads/feature");
    assertAllowed("git push origin feature", feature);

    git("tag", "feature");
    assertProtected("git push origin feature", feature);
    assertAllowed("git push origin refs/tags/feature", feature);
  });

  test("tag-only Git pushes check the selected remote for mirror mode", () => {
    const feature = makeGitRepo(path.join(directory, "feature"), "feature");
    const git = (...args) => execFileSync("git", ["-C", feature, ...args], { stdio: "pipe" });
    git("config", "remote.origin.url", "https://example.invalid/origin");
    git("config", "remote.backup.url", "https://example.invalid/backup");
    git("config", "remote.backup.mirror", "true");
    git("config", "remote.pushDefault", "backup");
    git("tag", "release");

    for (const command of ["git push --tags", "git push backup --tags", "git push --repo=backup --tags",
      "git push backup tag release"]) {
      assert.match(bashDecision(command, feature)?.permissionDecisionReason, /Remote history rewrites/, command);
    }
    assertAllowed("git push origin --tags", feature);
    assertAllowed("git push origin tag release", feature);
    assertAllowed("git -c remote.backup.mirror=false push --tags", feature);
  });

  test("a mapped protected push keeps the first denial and records distinct branch, polling, and dispatch advice", () => {
    makeGitRepo(path.join(directory, "feature"), "feature");
    const push = 'git --git-dir="feature/.git" -c remote.origin.url=https://example.invalid/origin ' +
      '-c remote.origin.push=feature:task -c remote.origin.push=refs/heads/feature:refs/heads/main push origin feature';
    const dispatch = "codex exec -m example/unconfigured 'Inspect.'";
    const result = bashDecision([push, "gh pr checks -w", "git switch main", "git checkout master", dispatch, dispatch,
      "codex exec -m claude-opus-5-5 'Inspect.'", "git reset --hard HEAD"].join(" && "), directory);
    assert.equal(result.permissionDecision, "deny");
    assert.match(result.permissionDecisionReason, /task branch/);
    assert.deepEqual(denialEntries().map(({ rule, group, outcome, decision }) => [rule, group, outcome, decision]), [
      ["github-polling", "monitored", "warn", "would-deny"],
      ["protected-branch", "default", "override", "would-deny"],
      ["delegation-tier", "default", "override", "would-deny"],
      ["protected-branch-push", "hard", "block", undefined],
    ]);
    assert.doesNotMatch(JSON.stringify(denialEntries()), /feature|example\.invalid/);
  });

  test("shell home forms and modern trust paths reach the installed path checks", () => {
    const home = path.join(directory, "home");
    const t3Home = path.join(directory, "t3-home");
    fs.mkdirSync(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, T3CODE_HOME: t3Home };
    const decision = (command) => invoke(JSON.stringify({ cwd: directory,
      tool_name: windows ? "PowerShell" : "Bash", tool_input: { command } }), env);
    const orchestration = ".agents/skills/orchestrate-harnesses/config.yml";
    for (const command of [`touch $HOME/${orchestration}`, 'echo x > "${HOME}/' + orchestration + '"']) {
      assert.match(decision(command)?.permissionDecisionReason, /installed one-shot job policy/, command);
    }
    const identity = path.join(t3Home, "userdata", "environment-id");
    assert.match(decision(`touch "${identity}"`)?.permissionDecisionReason, /trusted harness configuration/);
    assert.equal(decision(`touch "${identity}.notes"`), null);
  });

  const antigravity = (toolCall, env, event = {}) => {
    const hookEnv = { ...process.env, AGENT_WORKBENCH_STATE_HOME: path.join(directory, "state"), ...env };
    const result = run(JSON.stringify({ toolCall, ...event }), { env: hookEnv, args: ["--workers", workers, "--host", "antigravity", "--extra", "forwarded"] });
    return result.stdout ? JSON.parse(result.stdout) : null;
  };

  test("Antigravity audit attributes T3 wrappers independently of the nested route", () => {
    const stateHome = path.join(directory, "antigravity-namespace-state");
    const env = { AGENT_WORKBENCH_STATE_HOME: stateHome, T3CODE_THREAD_ID: "" };
    const native = "mcp_t3-code_t3_environment_links";
    const wrapper = "call_mcp_tool";
    const input = { locator: "antigravity-argument-sentinel" };
    const direct = { ToolName: "t3_environment_links", Arguments: input };
    for (const [name, args] of [
      [native, input],
      [wrapper, { ServerName: "t3-code", ...direct }],
      [wrapper, { ServerName: "t3-code", ToolName: "tool_call",
        Arguments: { name: "unknown_antigravity_route_sentinel", arguments: input } }],
      [wrapper, { ServerName: "foreign-server", ...direct }],
    ]) {
      assert.deepEqual(antigravity({ name, args }, env), { decision: "allow" });
    }
    const invocations = policyEntries(stateHome, "invocations");
    assert.deepEqual(invocations.map(({ tool, tool_namespace }) => [tool, tool_namespace]), [
      [native, "t3_code"], [wrapper, "t3_code"], [wrapper, "t3_code"], [wrapper, null],
    ]);
    assert.doesNotMatch(JSON.stringify([...invocations, ...policyEntries(stateHome)]),
      /unknown_antigravity_route_sentinel|antigravity-argument-sentinel|foreign-server/);
  });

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
      const topLevel = JSON.stringify({ lineage: { relationshipToParent: null, parentThreadId: null }, projectId: "project",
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
      assert.equal(managerDenied.decision, "allow");
      assert.match(managerDenied.reason, /at most 25/);
      const workerDenied = antigravity(call("t3_thread_read", { limit: 21 }), { ...env, T3CODE_THREAD_ID: child });
      assert.equal(workerDenied.decision, "allow");
      assert.match(workerDenied.reason, /at most 20/);
    });

    test("Antigravity assumes GitHub when a numbered watch omits the host", { skip: windows }, () => {
      const gh = mockPrStatus();
      const status = { state: "OPEN", isDraft: true, mergeable: "UNKNOWN" };
      const hookEnv = { ...env, ...gh.env(status) };
      const target = { repository: "org/project", number: 27, until: "merged" };
      assert.deepEqual(antigravity(call("watch_pull_request", target), hookEnv), { decision: "allow", reason: PR_WATCH_ADVISORY });
      assert.deepEqual(antigravity(call("watch_pull_request", { ...target, host: "cafe" }), hookEnv), { decision: "allow" });
      assert.deepEqual(gh.calls(), [["pr", "view", "27", "--repo", "github.com/org/project", "--json", "state,isDraft,mergeable"]]);
    });

    test("only enrolled top-level T3 threads have the Manager role", () => {
      // A conversation ID is the native ID, not a substitute for the T3 thread ID.
      assert.deepEqual(antigravity(launch, env, { conversationId: child }), { decision: "allow" });
      for (const id of [child, "thread-other-relation", "thread-unenrolled", "thread-no-row",
        "thread-no-lineage", "thread-no-relationship", "thread-null-lineage", ""]) {
        const result = antigravity(launch, { ...env, T3CODE_THREAD_ID: id }, { conversationId: manager, lastUserInput: approval });
        assert.equal(result.decision, "deny", id);
        assert.match(result.reason, readOnlyDenial);
      }
      for (const invalid of ["{bad JSON", JSON.stringify({ threads: [manager, null] })]) {
        fs.writeFileSync(enrolment, invalid);
        assert.equal(antigravity(launch, env).decision, "deny");
      }
      fs.unlinkSync(enrolment);
      assert.equal(antigravity(launch, env).decision, "deny");
    });

    test("Antigravity uses the same role check on native and wrapped schedule calls", () => {
      seedSchedules(env.T3CODE_HOME, [
        { id: "existing", threadId: manager, projectId: "project" },
        { id: "foreign", threadId: writer, projectId: "project" },
      ]);
      const create = { title: "Follow up", prompt: "Report progress", clientRequestId: "follow-up",
        schedule: { type: "once", runAt: "2027-01-15T09:00:00Z" } };
      assert.match(antigravity(call("schedule_task", create), env).overwrite.clientRequestId, /^awb-[a-f0-9]{64}$/);
      const lazy = (ToolName, Arguments) => ({ name: "call_mcp_tool", args: { ServerName: "t3-code", ToolName, Arguments } });
      const pause = { scheduledTaskId: "existing", enabled: false };
      const mutations = [
        call("schedule_task", create),
        lazy("schedule_task", { ...pause, title: "Renamed" }),
        lazy("tool_call", { name: "schedule_task", arguments: { ...pause, enabled: true } }),
        call("tool_call", { name: "schedule_task", arguments: { scheduledTaskId: "existing", prompt: "New prompt" } }),
        call("run_scheduled_task_now", { taskId: "existing" }),
        { name: "schedule", args: { prompt: create.prompt } },
      ];
      const denials = [
        [writer, "worker-automation"],
        ["thread-unenrolled", "read-only-worker"],
        [child, "read-only-worker"],
      ];
      for (const mutation of mutations) {
        assert.equal(antigravity(mutation, env).decision, "allow", mutation.name);
        for (const [thread, expectedRule] of denials) {
          const result = antigravity(mutation, { ...env, T3CODE_THREAD_ID: thread });
          const { rule, group, outcome } = denialEntries().at(-1);
          assert.deepEqual([result.decision, rule, group, outcome],
            ["deny", expectedRule, "hard", "block"], `${mutation.name}: ${thread}`);
        }
      }
      for (const mutation of [lazy("schedule_task", { scheduledTaskId: "foreign", enabled: true }),
        call("run_scheduled_task_now", { taskId: "foreign" })]) {
        assert.equal(antigravity(mutation, env).decision, "deny");
        assert.equal(denialEntries().at(-1).rule, "schedule-scope");
      }
      const nativeWake = { name: "schedule", args: { prompt: create.prompt } };
      seedSchedules(env.T3CODE_HOME, [], [{ id: "agy-occurrence", threadId: manager, status: "running", scheduledTaskId: "existing" }]);
      assert.equal(antigravity(nativeWake, env).decision, "deny");
      assert.equal(denialEntries().at(-1).rule, "schedule-loop");
      seedSchedules(env.T3CODE_HOME, [], [{ id: "agy-occurrence", threadId: manager, status: "succeeded", scheduledTaskId: "existing" }]);
      const writable = { ...env, T3CODE_THREAD_ID: writer };
      assert.deepEqual(antigravity(lazy("schedule_task", pause), writable), { decision: "allow" });
      const readOnly = { ...env, T3CODE_THREAD_ID: child };
      assert.match(antigravity(lazy("schedule_task", pause), readOnly).reason, readOnlyDenial);
      const deleteInput = { scheduledTaskId: "existing" };
      for (const deletion of [call("delete_scheduled_task", deleteInput), lazy("delete_scheduled_task", deleteInput),
        lazy("tool_call", { name: "delete_scheduled_task", arguments: deleteInput })]) {
        assert.deepEqual(antigravity(deletion, writable), { decision: "allow" });
        assert.match(antigravity(deletion, readOnly).reason, readOnlyDenial);
        assert.equal(denialEntries().at(-1).rule, "read-only-worker");
      }
      assert.match(antigravity({ name: "schedule" }, env).reason, /Prefer T3 schedule_task/);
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
      assert.match(antigravity(ask, env).reason, /Could not verify/);
      fs.unlinkSync(database);
      assert.match(antigravity(ask, env).reason, /Could not verify/);
    });

    test("a T3 Antigravity question needs verified background status even when SQLite times out", () => {
      const db = openBackgroundWorkDatabase();
      try {
        db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?)")
          .run("task", manager, null, "app_owned", "running", '{"completionWake":"always"}');
        const ask = { name: "ask_question" };
        assert.equal(antigravity(ask, env).decision, "deny");
        db.exec("BEGIN EXCLUSIVE");
        const blocked = antigravity(ask, env);
        assert.equal(blocked.decision, "deny");
        assert.match(blocked.reason, /Could not verify/);
        assert.deepEqual(denialEntries().slice(-2).map(({ group, rule }) => [group, rule]), [
          ["monitored", "policy-error"], ["hard", "antigravity-ask-question"],
        ]);
      } finally {
        db.close();
      }
    });

    test("an Antigravity question requires a known T3 thread", () => {
      const db = openBackgroundWorkDatabase();
      db.close();
      for (const T3CODE_THREAD_ID of ["", "unmapped-thread"]) {
        const result = antigravity({ name: "ask_question" }, { ...env, T3CODE_THREAD_ID }, { conversationId: manager });
        assert.equal(result.decision, "deny");
        assert.match(result.reason, /Could not verify/);
        assert.equal(denialEntries().at(-1).rule, "antigravity-ask-question");
      }
      assert.deepEqual(antigravity({ name: "ask_question" }, env), { decision: "allow" });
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
      assert.equal(ninth.decision, "allow", label);
      assert.match(ninth.reason, /Manager turn cap exceeded/);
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
      assertLegacyFields(denialEntries().filter(({ group }) => group === "hard"), [
        { host: "antigravity", tool: "write_to_file", rule: "read-only-worker", role: "unknown", model: writerModel, lane: null },
        { host: "antigravity", tool: "mcp_t3-code_t3_thread_launch", rule: "read-only-worker", role: "unknown", model: writerModel, lane: null },
        { host: "antigravity", tool: "swarm", rule: "read-only-worker", role: "unknown", model: writerModel, lane: null },
        { host: "antigravity", tool: "write_to_file", rule: "read-only-worker", role: "worker", model: readerModel, lane: null },
      ].map((entry) => ({ ...defaultDenialMetadata, ...entry })));
    });

    test("lineage database errors and missing database fall back to Worker", () => {
      fs.writeFileSync(database, "not a database");
      assert.match(antigravity(launch, env).reason, readOnlyDenial);
      assert.match(antigravity(edit(), env).reason, readOnlyDenial);
      fs.unlinkSync(database);
      assert.match(antigravity(launch, env).reason, readOnlyDenial);
      assert.match(antigravity(edit(), env).reason, readOnlyDenial);
      assert.equal(fs.existsSync(database), false);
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
      for (const compound of [`${command}; gh pr checks -w`, `gh pr checks -w && ${command}`]) {
        const offset = denialEntries().length;
        const result = shell(compound, writer);
        assert.equal(result.decision, "deny");
        assert.match(result.reason, /standalone/);
        assert.deepEqual(denialEntries().slice(offset).map(({ rule, outcome }) => [rule, outcome]), [
          ["github-polling", "warn"], ["one-shot-job", "block"],
        ]);
        assert.equal(fs.existsSync(path.join(directory, "state", "agent-workbench", "one-shot-claims")), false);
      }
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
      assert.match(codexShell(command, { command: "pwd" }).permissionDecisionReason, /standalone/);
      assert.match(codexShell(command, { run_in_background: true }).permissionDecisionReason, /foreground/);
      assert.match(codexShell(command, {}, { agent_id: "native-child" }).permissionDecisionReason, /eligible T3 Worker/);
      for (const direct of ["systemd-run --user --wait true", "env FLAG=1 /usr/bin/systemd-run --user --wait true",
        "sudo -n -- /usr/bin/systemd-run --user --wait true", "bash -lc 'systemd-run --user --wait true'",
        `sh -c 'bash -c "systemd-run --user true"'`]) {
        assert.match(shell(direct, writer).reason, /registered one-shot runner/);
        assert.match(codexShell(direct).permissionDecisionReason, /registered one-shot runner/);
      }
      assert.match(shell("systemd-run --user --on-active=5m true", manager).reason, /registered one-shot runner/);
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
        `touch ${shellQuote(path.join(personal, "workers.docs/example.yml"))}`,
        `touch ${shellQuote(path.join(personal, "config.docs/example.yml"))}`, "touch notes.md"]) {
        assert.deepEqual(shell(command), { decision: "allow" }, command);
      }
      assert.match(antigravity(edit("write_to_file", path.join(personal, "workers.yml")), workerEnv).reason, expected);
      assert.match(antigravity({ name: "delete_file", args: { Path: claims } }, workerEnv).reason, expected);

      for (const target of [operator, ...["config.yml", "config.d/example.yml", "automations.yml",
        "workers.d/example.yml", "automations.d/example.yml"]
        .map((file) => path.join(personal, file))]) {
        assert.match(antigravity(edit("write_to_file", target), workerEnv).reason, expected);
        const command = `*** Begin Patch\n*** Add File: ${target}\n+content\n*** End Patch`;
        const result = run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "apply_patch",
          session_id: "worker-patch", tool_input: { command } }), {
          env: { ...process.env, ...workerEnv }, args: ["--host", "codex", "--workers", workers],
        });
        assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, expected);
      }
      bundle.personalPolicyPaths = ["config.yml", "config.d", "automations.yml", "automations.d"]
        .map((file) => path.join(personal, file));
      fs.writeFileSync(workers, JSON.stringify(bundle));
      for (const target of ["workers.yml", "workers.d/example.yml"]) {
        assert.match(shell(`touch ${shellQuote(path.join(personal, target))}`).reason, expected);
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
      assert.match(antigravity(edit("write_to_file", path.join(path.dirname(exceptions), "workers.yml")),
      managerEnv, approved).reason, /installed one-shot job policy/);
      assert.deepEqual(approvalEntries(), []);
    });

    test("Antigravity scopes Manager approval and records a delegated L3 gate", () => {
      const approved = { lastUserInput: "Manager work approval: decision:53" };
      assert.deepEqual(antigravity(edit(), env, approved), { decision: "allow" });
      assert.deepEqual(antigravity(edit(), { ...env, T3CODE_THREAD_ID: writer }, approved), { decision: "allow" });
      const delegated = { name: "call_mcp_tool", args: { ServerName: "t3-code", ToolName: "tool_call",
        Arguments: { name: "delegate_task", arguments: {
          task: "L3 approval: decision:54", target: { model: "claude-opus-5-5" },
        } },
      } };
      assert.equal(antigravity(delegated, { ...env, T3CODE_THREAD_ID: child }).decision, "deny");
      assert.equal(antigravity(delegated, { ...env, T3CODE_THREAD_ID: writer }).decision, "allow");
      assertLegacyFields(approvalEntries(), [
        { rule: "manager-edit", decision_ref: "decision:53", tool: "write_to_file" },
        { rule: "l3-approval", decision_ref: "decision:54", tool: "mcp__t3_code__delegate_task" },
      ]);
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

    test("Antigravity advisory turn caps allow overages with a native reason warning", () => {
      setManagerTurnCapMode("advisory");
      const run = (promptText) => antigravity(
        { name: "run_command", args: { CommandLine: "pwd" } }, env, { lastUserInput: promptText });
      const promptText = "Advisory Manager cap.";
      for (let index = 0; index < 8; index++) assert.deepEqual(run(promptText), { decision: "allow" });
      assert.deepEqual(run(promptText), {
        decision: "allow",
        reason: "Manager turn cap exceeded: 9 counted calls; limit 8.",
      });
    });

    test("ACP file tools and native state changes defer to Manager permissions and deny read-only Workers", () => {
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
        assert.equal(unapproved.decision, "allow", tool.name);
        assert.deepEqual(antigravity(tool, env, { lastUserInput: approval }), { decision: "allow" }, tool.name);
        const worker = antigravity(tool, readOnly, { lastUserInput: approval });
        assert.equal(worker.decision, "deny", tool.name);
        assert.match(worker.reason, readOnlyDenial, tool.name);
      }
    });

    test("Antigravity management tools gate missing, unknown, differently cased, and ambiguous actions", () => {
      const readOnly = { ...env, T3CODE_THREAD_ID: child };
      const inspect = { lastUserInput: "Inspect the workspace." };
      for (const name of ["manage_task", "manage_subagents"]) {
        for (const args of [{}, { Action: "future_action" }, { Action: "LIST" }, { action: "KILL" },
          { Action: "list", action: "kill" }]) {
          const tool = { name, args };
          const label = `${name} ${JSON.stringify(args)}`;
          assert.equal(antigravity(tool, env, inspect).decision, "allow", label);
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
      assert.equal(ninth.decision, "allow");
      assert.match(ninth.reason, /Manager turn cap exceeded/);
      assert.equal(denialEntries().at(-1).rule, "manager-work-limit");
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

    test("Antigravity native child calls require independently verifiable scope", () => {
      for (const name of ["invoke_subagent", "define_subagent", "swarm", "run_workflow"]) {
        for (const thread of [manager, writer]) {
          const result = antigravity({ name }, { ...env, T3CODE_THREAD_ID: thread });
          assert.equal(result.decision, "deny", name);
          assert.match(result.reason, /verify the model or permissions/);
          assert.equal(denialEntries().at(-1).rule, "worker-config");
        }
      }
    });

    test("read-only Antigravity Workers cannot run unparseable shell commands", () => {
      const readOnly = { ...env, T3CODE_THREAD_ID: child };
      const run = (CommandLine) => antigravity({ name: "run_command", args: { CommandLine } }, readOnly);
      const result = run("cat > f <<EOF\nit's\nEOF");
      assert.equal(result.decision, "deny");
      assert.match(result.reason, readOnlyDenial);
      assert.deepEqual(run("git status"), { decision: "allow" });
    });

    test("the Antigravity hook never runs Codex while evaluating a reviewer launch", () => {
      const probe = path.join(directory, "codex-probe");
      writeNodeTool(directory, "codex", `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(probe)}, "unexpected subprocess");
process.stdout.write("[]");
`);
      const hookEnv = { ...env, PATH: directory + path.delimiter + process.env.PATH };
      const run = (CommandLine, T3CODE_THREAD_ID) => antigravity({ name: "run_command", args: { CommandLine, Cwd: directory } },
        { ...hookEnv, T3CODE_THREAD_ID });
      const review = `codex exec -m gpt-6-luna -s read-only ${disableCodexMcpFeatures} 'Review.'`;
      for (const command of [review, review.replace("'Review.'", "-c mcp_servers.sample.enabled=false 'Review.'")]) {
        assert.equal(run(command, manager).decision, "allow");
        assert.equal(run(command, writer).decision, "allow");
        const result = run(command, child);
        assert.equal(result.decision, "deny");
        assert.match(result.reason, /cannot verify that this Codex launch disables MCP.*Ask your Manager to dispatch a read-only reviewer/);
        assert.equal(denialEntries().at(-1).rule, "read-only-worker");
      }
      assert.match(run("codex exec -m gpt-6.2-sol -s read-only 'Review.'", child).reason, readOnlyDenial);
      assert.match(run("codex exec 'Review.'", child).reason, readOnlyDenial);
      for (const command of ["codex review --uncommitted", "codex resume --last", "codex fork --last",
        "codex 'Review.'", "printf ready; command codex review --uncommitted",
        "sh -c 'exec codex review --uncommitted'", "env -i codex review --uncommitted", "codex -- --help"]) {
        assert.match(run(command, child).reason, readOnlyDenial, command);
      }
      for (const command of ["codex --version", "codex help review", "codex review --help", "codex exec review -h"]) {
        assert.deepEqual(run(command, child), { decision: "allow" }, command);
      }
      assert.deepEqual(run("codex review --uncommitted", manager), { decision: "allow" });
      assert.equal(fs.existsSync(probe), false);
    });

    test("Antigravity treats quoted shell examples as data and checks actual commands", () => {
      const run = (CommandLine, T3CODE_THREAD_ID) => antigravity({ name: "run_command", args: { CommandLine, Cwd: directory } },
        { ...env, T3CODE_THREAD_ID });
      const push = "git push origin HEAD:main";
      const review = "codex exec -m gpt-6-luna -s read-only";
      const heredoc = `${review} - <<'BRIEF'\nIt's example data.\nrm sample > example\n${push}\n$(literal)\nBRIEF\n`;
      assert.deepEqual(run(`${review} 'Example: ${push}'`, manager), { decision: "allow" });
      assert.deepEqual(run(heredoc, manager), { decision: "allow" });
      assert.match(run(`${heredoc}${push}`, manager).reason, /task branch/);
      assert.deepEqual(run(`printf '%s' '${review} ${push}'`, child), { decision: "allow" });
      assert.deepEqual(run("git status", child), { decision: "allow" });
      assert.match(run("git status > report", child).reason, readOnlyDenial);
      assert.deepEqual(run("cat <<'TEXT'\nIt's data.\ntouch report\nTEXT", child), { decision: "allow" });
      assert.deepEqual(run("sh <<'SCRIPT'\ngit status\nSCRIPT", child), { decision: "allow" });
      assert.match(run("sh <<'SCRIPT'\ntouch report\nSCRIPT", child).reason, readOnlyDenial);
      assert.match(run("bash -s <<'SCRIPT'\nprintf ok > report\nSCRIPT", child).reason, readOnlyDenial);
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

    test("a routine policy error after resolving the role records a warning", () => {
      assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine: "echo \"" } }, env), {
        decision: "allow", reason: "Could not evaluate part of the AWB policy.",
      });
    });

    test("the ninth work call warns until lastUserInput changes", () => {
      const read = { name: "view_file", args: { AbsolutePath: "/workspace/file.mjs" } };
      const prompt = { lastUserInput: "Review this." };
      for (let i = 0; i < 8; i++) assert.deepEqual(antigravity(read, env, prompt), { decision: "allow" });
      fs.writeFileSync(path.join(env.T3CODE_HOME, "userdata/environment-id"), "env-1\n");
      const sent = antigravity(call("t3_thread_send", sendInput("any-target", "queue")), env, prompt);
      assert.equal(sent.decision, "allow");
      assert.equal(sent.overwrite.clientRequestId, / id=(\S+)/.exec(sent.overwrite.message)[1]);
      const ninth = antigravity(read, env, prompt);
      assert.equal(ninth.decision, "allow");
      assert.match(ninth.reason, /Manager turn cap exceeded/);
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
      assert.equal(ninth.decision, "allow");
      assert.match(ninth.reason, /Manager turn cap exceeded/);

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
      assert.equal(antigravity(edit(), env, prompt).decision, "allow");
    });

    test("read-only Workers cannot change thread state or open a credentialed browser", () => {
      const worker = { ...env, T3CODE_THREAD_ID: child };
      for (const tool of [call("t3_thread_configure", { modelSelection: { model: "gpt-6-luna" } }),
        call("t3_thread_configure"), call("create_threads"),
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
      const browserAudit = path.join(directory, "state", "agent-workbench", "browser-audit.jsonl");
      const before = fs.readFileSync(browserAudit, "utf8");
      assert.deepEqual(antigravity({ name: "call_mcp_tool", args: {
        ServerName: "t3-code", ToolName: "preview_unknown_antigravity_route_sentinel",
        Arguments: { locator: "antigravity-browser-field-sentinel" },
      } }, env, granted), { decision: "allow" });
      assert.equal(fs.readFileSync(browserAudit, "utf8"), before);
      assert.match(antigravity(call("preview_evaluate"), env, granted).reason, /Script evaluation is blocked/);
      assert.match(antigravity(call("preview_open"), env, { lastUserInput: "Next task." }).reason, /needs a Browser task grant/);
      assertLegacyFields(approvalEntries(), [
        { rule: "browser-grant", tool: open.name, decision_ref: null },
        { rule: "browser-grant", tool: "call_mcp_tool", tool_namespace: "t3_code", decision_ref: null },
      ]);
      assert.doesNotMatch(JSON.stringify([...policyEntries(), ...policyEntries(undefined, "invocations")]),
        /preview_unknown_antigravity_route_sentinel|antigravity-browser-field-sentinel/);
    });

    test("an Antigravity browser call cannot consume a newer turn's grant", () => {
      configureBrowser();
      const previous = { lastUserInput: "Inspect the workspace." };
      const open = call("preview_open", { profileId: BOT, url: BOT_URL, reuseExistingTab: false });
      assert.match(antigravity(open, env, previous).reason, /needs a Browser task grant/);
      const suffix = createHash("sha256").update(manager).digest("hex");
      const stateFile = path.join(directory, "state/agent-workbench/manager-turns", `antigravity-${suffix}.json`);
      const next = { worker: false, count: 3, approved: true, turn: "next-turn", botProfile: BOT, browser: [BOT],
        approved_at: "2000-01-01T00:00:00.000Z", approval_ref: "decision:102" };
      const navigate = call("preview_navigate", { url: BOT_URL });
      const result = antigravity(navigate, { ...env, NODE_OPTIONS: replaceTurnAtCounterLock(stateFile, next) }, previous);

      assert.equal(result.decision, "deny");
      assert.match(result.reason, /needs a Browser task grant/);
      assert.deepEqual(approvalEntries(), []);
      assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")), next);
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
    assert.deepEqual(send(message, env), { decision: "allow" });
    assert.equal(denialEntries().at(-1).rule, "wb-msg-footer");
  });

  test("Antigravity retains empty successful output on invalid hook JSON", () => {
    assert.equal(run("{invalid", { args: ["--host", "antigravity"] }).stdout, "");
  });

  test("Antigravity logs the workspace lane when a monitored command supplies a different cwd", () => {
    const result = antigravity({
      name: "run_command", args: { CommandLine: "gh run watch 123", Cwd: path.join(directory, "Other Checkout") },
    }, t3Env("denial-antigravity-command"), { cwd: path.join(directory, "Workspace Checkout") });
    assert.equal(result.decision, "allow");
    assertLegacyFields(denialEntries(), [{
      host: "antigravity", machine: os.hostname(), rule: "github-polling", lane: "workspace-checkout",
      group: "monitored", outcome: "warn", decision: "would-deny",
    }]);
  });

  test("Antigravity PreToolUse adapter shares Bash classification without role metadata", () => {
    if (!windows) assert.ok(fs.statSync(HOOK).mode & 0o111, "the configured hook entry point must be executable");
    assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine: "gh run watch 123" } }), {
      decision: "allow", reason: "This command waits on GitHub and may consume API quota. Use the PR watcher when available.",
    });
    assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine: "git status --short" } }), { decision: "allow" });
    for (const CommandLine of exactHelpCommands) {
      assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine } }), { decision: "allow" });
    }
    assert.deepEqual(antigravity({ name: "run_command", args: { CommandLine: "gh run watch --help" } }), {
      decision: "allow", reason: "This command waits on GitHub and may consume API quota. Use the PR watcher when available.",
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

  test("GitHub polling warns and defers to native permissions", () => {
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
      assert.equal(decision?.permissionDecision, undefined, command);
      assert.match(decision.additionalContext, /Use the PR watcher/);
      assert.match(decision.additionalContext, /may consume API quota/);
    }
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
        additionalContext: "Manager turn cap exceeded: 6 counted calls; limit 5.",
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
      for (let index = 0; index < 6; index++) assert.notEqual(tool(session, "Read")?.permissionDecision, "deny");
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

      const blocked = bash(session, "git push origin HEAD:main", { cwd: repo });
      assert.equal(blocked.permissionDecision, "deny");
      assert.match(blocked.permissionDecisionReason, /task branch/);
      assert.equal(denialEntries(path.join(directory, "state")).at(-1).rule, "protected-branch-push");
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
        for (const command of [...shellReads, githubApiReads[0]]) {
          if (windows && name === "exec_command" && command.startsWith("git ")) {
            assert.match(shell(command).permissionDecisionReason, readOnlyDenial, command);
          } else assert.equal(shell(command), null, command);
        }
        if (windows && name === "exec_command") {
          for (const command of ["gh pr view 1 --web", "gh pr checks 1 --watch", "gh pr view 1 > notes.md",
            "gh api 'repos/o/r/issues?per_page=1&state=open'"]) {
            assert.match(shell(command)?.permissionDecisionReason, readOnlyDenial, command);
          }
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
            ["git.exe push origin HEAD:main", feature],
            ["git.exe push origin main", feature],
            [String.raw`& "C:\Program Files\Git\bin\GIT.EXE" push origin HEAD`, main],
            ["/usr/bin/git push origin HEAD", main],
          ]) {
            assert.match(call(command, workdir).permissionDecisionReason, /task branch/, command);
          }
          assert.equal(call("git.exe commit -m x", feature), null);
          if (name === "PowerShell" || windows) {
            assert.match(call(String.raw`C:\Git\bin\git.exe push origin HEAD`, main).permissionDecisionReason,
              /task branch/);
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
      const { approved_at, ...state } = JSON.parse(fs.readFileSync(stateFile("manager"), "utf8"));
      assert.equal(new Date(approved_at).toISOString(), approved_at);
      assert.deepEqual(state, {
        worker: false, approved: true, approval_ref: null, count: 0, turn: "turn-1",
      });
    });

    test("Codex records Manager approval receipt once and clears it at the next turn", () => {
      const session = "approval-receipt";
      enrol(session);
      prompt(session, "Manager work approval: Decision #103", { turn_id: "approved-turn" });
      const stored = () => JSON.parse(fs.readFileSync(stateFile(session), "utf8"));
      const receipt = stored();
      assert.equal(new Date(receipt.approved_at).toISOString(), receipt.approved_at);
      assert.equal(receipt.approval_ref, "decision:103");
      prompt(session, "Continue this turn.", { turn_id: "approved-turn" });
      assert.deepEqual(stored(), receipt);
      assert.equal(patch(session), null);
      const [use] = approvalEntries();
      assert.equal(use.decision_ref, receipt.approval_ref);
      assert.ok(use.time >= receipt.approved_at);
      assert.equal(Object.hasOwn(use, "approved_at"), false);
      assert.equal(stored().approved_at, receipt.approved_at);

      prompt(session, "Start the next turn.");
      assert.equal(stored().approved, false);
      assert.equal(Object.hasOwn(stored(), "approved_at"), false);
      assert.equal(Object.hasOwn(stored(), "approval_ref"), false);
      patch(session, { turn_id: "approved-turn" });
      assert.equal(approvalEntries().length, 1);
    });

    test("conflicting Codex command fields audit only common L3 uses", () => {
      const dispatch = (ref) => `codex exec -m claude-opus-5-5 'L3 approval: ${ref}'`;
      const first = dispatch("decision:104");
      const common = dispatch("Decision #104");
      const shell = (command, cmd) => tool("conflicting-dispatch", "exec_command", { command, cmd, workdir: directory });
      assert.equal(shell(first, common), null);
      assert.equal(shell(first, dispatch("decision:105")), null);
      assert.equal(shell(first, "pwd"), null);
      assert.equal(shell(dispatch("https://example.test/a"), dispatch("https://example.test/b")), null);
      assert.match(shell(first, `${common}; codex exec -m claude-opus-5-5 'Inspect.'`).permissionDecisionReason,
        /needs the user's approval/);
      assertLegacyFields(approvalEntries(), [{ rule: "l3-approval", tool: "exec_command", decision_ref: "decision:104" }]);
    });

    test("conflicting Codex command fields audit a common Manager shell-write use once", () => {
      const session = "conflicting-manager-shell";
      enrol(session);
      prompt(session, "Manager work approval: decision:106");
      const shell = (command, cmd) => tool(session, "exec_command", { command, cmd, workdir: directory });
      assert.equal(shell("touch alpha.txt", "touch beta.txt"), null);
      assert.equal(shell("touch alpha.txt", "pwd"), null);
      assert.equal(shell("touch alpha.txt", "gh api rate_limit"), null);
      assertLegacyFields(approvalEntries(), [
        { rule: "manager-shell-write", tool: "exec_command", decision_ref: "decision:106" },
      ]);
    });

    test("Codex records a Manager approval use for git status in native Windows shells", () => {
      const session = "approved-git-status";
      enrol(session);
      prompt(session, "Manager work approval: decision:107");
      assert.equal(tool(session, "exec_command", { cmd: "git status" }), null);
      assert.equal(tool(session, "PowerShell", { command: "git status" }), null);
      const nativeWindowsTools = windows ? ["exec_command", "PowerShell"] : ["PowerShell"];
      assertLegacyFields(approvalEntries(), nativeWindowsTools.map((tool) => ({
        rule: "manager-shell-write", group: "default", outcome: "override", tool,
        decision_ref: "decision:107", turn_id: turns.get(session),
      })));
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
        assert.equal(tool(session, "request_secret"), null);
      }
    });

    test("Codex Managers can create and change every time-based schedule without a configured entry", () => {
      const thread = "codex-schedule-manager";
      const session = "codex-schedule-session";
      const projectId = "codex-schedule-project";
      mapCodexSessions(thread, { relationshipToParent: null }, [session, "unenrolled"], null, { projectId });
      seedSchedules(t3Home(), [
        { id: "existing", threadId: thread, projectId },
        { id: "foreign", threadId: "other-manager", projectId },
      ]);
      writeEnrolment({ sessions: [session, "standalone"] });
      const schedule = "mcp__t3_code__schedule_task";
      const direct = "mcp__t3_code_direct__schedule_task";
      const wrapped = "mcp__t3_code_direct__tool_call";
      const wrappedSchedule = (arguments_) => ({ name: "schedule_task", arguments: arguments_ });
      const pause = { scheduledTaskId: "existing", enabled: false };
      for (const cadence of [{ type: "interval", everyMs: 60000 }, { type: "fixed_time", timeOfDay: "09:00" },
        { type: "once", runAt: "2027-01-15T09:00:00Z" }]) {
        const create = { title: "Follow up", prompt: "Report progress", bindToCurrentThread: true,
          clientRequestId: "follow-up", schedule: cadence };
        assert.match(tool(session, schedule, create).updatedInput.clientRequestId, /^awb-[a-f0-9]{64}$/);
        assert.equal(tool(session, direct, { scheduledTaskId: "existing", schedule: cadence }), null);
        for (const caller of ["unenrolled", "standalone", "unknown"]) {
          assert.equal(tool(caller, wrapped, wrappedSchedule(create))?.permissionDecision, "deny", caller);
          assert.equal(denialEntries().at(-1).rule, "worker-automation");
        }
      }
      assert.equal(tool(session, wrapped, wrappedSchedule({ ...pause, enabled: true })), null);
      assert.equal(tool("unenrolled", wrapped, wrappedSchedule({ ...pause, enabled: true }))?.permissionDecision, "deny");
      assert.equal(tool("unenrolled", direct, pause), null);
      const runNow = "mcp__t3_code_direct__run_scheduled_task_now";
      assert.equal(tool(session, runNow, { taskId: "existing" }), null);
      assert.equal(tool(session, runNow, { taskId: "foreign" })?.permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "schedule-scope");
      assert.equal(tool(session, "ScheduleWakeup", { prompt: "Report progress" }), null);
      assert.equal(tool("unknown", "ScheduleWakeup", { prompt: "Report progress" })?.permissionDecision, "deny");
      assert.ok(denialEntries().some(({ rule, group }) => rule === "schedule-authority" && group === "monitored"));
      assert.ok(denialEntries().some(({ rule, group }) => rule === "unknown-automation" && group === "monitored"));
    });

    const abbreviatedSystemctlActivations = [
      "systemctl --no-pag restart app.timer",
      "systemctl --wai restart app.timer",
      "systemctl --user --job-mod fail reload-or-restart app.timer",
      "systemctl --user --job-mod=fail reload-or-restart app.timer",
    ];
    const abbreviatedSystemctlReads = [
      "systemctl --no-pag status restart",
      "systemctl --wai status restart",
      "systemctl --prop restart status enable",
      "systemctl --prop=restart status enable",
      "systemctl --user --job-mod fail status reload-or-restart",
      "systemctl --user --job-mod=fail status reload-or-restart",
    ];

    test("writable Codex Workers cannot start persistent automation", { skip: windows }, () => {
      const session = "automation-worker";
      for (const cmd of ["nohup true", "daemonize /bin/true", "setsid /bin/true", "systemctl --user start app.service",
        "systemctl --user reload-or-restart app.timer", "systemctl --user -- reload-or-restart app.timer",
        "systemctl --user --job-mode fail reload-or-restart app.timer",
        "systemctl --user --job-mode=fail reload-or-restart app.timer",
        "systemctl --user --job-mode fail -- reload-or-restart app.timer",
        ...abbreviatedSystemctlActivations,
        "systemctl --user --job-mod fail --mach .host reload-or-restart app.timer",
        // Unknown options are synthetic. Cover both possible arities, including a verb-like value.
        "systemctl --future-option restart app.timer",
        "systemctl --future-option status restart app.timer",
        "systemctl --future-option --property restart app.timer",
        // A prefix that matches both arities still uses the conservative check.
        "systemctl --re status restart app.timer",
        "systemctl --user --machine .host reload-or-restart app.timer",
        "systemctl --user -qM .host reload-or-restart app.timer",
        "systemctl --user -qM.host reload-or-restart app.timer",
        "sudo -n /usr/bin/systemctl --job-mode fail reload-or-restart app.timer",
        "bash -lc 'systemctl --user --job-mode fail reload-or-restart app.timer'",
        "systemctl --user force-reload app.timer", "systemctl condrestart app.timer",
        "sudo -n -- /usr/bin/systemd-run --user --wait true", "bash -lc 'sudo -u runner systemd-run --wait true'"]) {
        assert.equal(tool(session, "exec_command", { cmd }, { agent_id: "worker" })?.permissionDecision, "deny", cmd);
        assert.equal(denialEntries().at(-1).rule, "worker-automation");
      }
      for (const cmd of ["printf '%s' 'nohup true'", "systemctl --user status app.service", "systemctl --user is-enabled app.timer",
        "systemctl --user --job-mode fail status app.timer", "systemctl --property restart status app.timer",
        ...abbreviatedSystemctlReads, "systemctl --future-option=restart status app.timer",
        "systemctl --future-option status app.timer", "systemctl --no-pager status restart app.timer",
        "systemctl -qp restart show app.timer", "systemctl -qprestart show app.timer",
        "systemctl --user status -- restart app.timer",
        "crontab -l", "at -l"]) {
        assert.equal(tool(session, "exec_command", { cmd }, { agent_id: "worker" }), null, cmd);
      }
    });

    test("Codex Manager timer activation respects the scheduled-turn guard", { skip: windows }, () => {
      const thread = "timer-manager";
      const session = "timer-manager-session";
      mapCodexSessions(thread, { relationshipToParent: null }, [session]);
      enrol(session);
      seedSchedules(t3Home());
      const shell = (cmd) => tool(session, "exec_command", { cmd, workdir: directory });
      const activations = [
        ...abbreviatedSystemctlActivations,
        "systemctl --user --job-mode fail reload-or-restart app.timer",
        "sudo -n -- /usr/bin/systemctl --user --job-mod fail -- reload-or-restart app.timer",
        "systemctl --future-option status reload-or-restart app.timer",
      ];
      for (const cmd of [...activations, ...abbreviatedSystemctlReads]) assert.equal(shell(cmd), null, cmd);

      seedSchedules(t3Home(), [], [{ id: "timer-occurrence", threadId: thread, status: "running", scheduledTaskId: "existing" }]);
      for (const cmd of activations) {
        assert.equal(shell(cmd)?.permissionDecision, "deny", cmd);
        assert.equal(denialEntries().at(-1).rule, "schedule-loop");
      }
      for (const cmd of abbreviatedSystemctlReads) assert.equal(shell(cmd), null, cmd);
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
      assert.equal(tool("writer", "exec_command", automation)?.permissionDecision, "deny");
      assert.ok(denialEntries().some(({ rule, group }) => rule === "worker-persistent-automation" && group === "monitored"));
      assert.equal(denialEntries().at(-1).rule, "worker-automation");
      assert.equal(tool("writer", "exec_command", { cmd: "crontab -l" }), null);
      assert.equal(tool("writer", "exec_command", { cmd: "crontab -r" }), null);
      const persistent = tool("writer", "exec_command", { cmd: "nohup true" });
      assert.equal(persistent?.permissionDecision, "deny");
      assert.equal(persistent.permissionDecisionReason,
        "Only registered Managers can create, change, enable, or trigger schedules or persistent automation. Ask your Manager to schedule the work.");
      assert.equal(denialEntries().at(-1).rule, "worker-automation");
      assert.equal(tool("writer", "mcp__t3_code_direct__schedule_task", { scheduledTaskId: "existing", title: "new" })
        ?.permissionDecision, "deny");
      assert.equal(tool("reader", "mcp__t3_code_direct__schedule_task", { scheduledTaskId: "existing", title: "new" })
        ?.permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "read-only-worker");

      const cleanup = { scheduledTaskId: "existing" };
      for (const [name, input] of [["mcp__t3_code_direct__delete_scheduled_task", cleanup],
        ["mcp__t3_code__tool_call", { name: "delete_scheduled_task", arguments: cleanup }]]) {
        assert.equal(tool("writer", name, input), null);
        assert.match(tool("reader", name, input)?.permissionDecisionReason, readOnlyDenial);
      }

      const watch = {};
      const tool_name = "request_secret";
      assert.match(tool("writer", tool_name, watch)?.permissionDecisionReason, /Only Managers can request secrets/);
      for (const session of ["standalone", "ambiguous", "node-owned"]) {
        prompt(session, "Role: Worker\nEdit the assigned file.");
        const output = event("PreToolUse", session, { tool_name, tool_input: watch }, { T3CODE_THREAD_ID: writer });
        assert.match(output?.permissionDecisionReason, /Only Managers can request secrets/);
        assert.equal(denialEntries().at(-1).rule, "worker-secret");
        assert.ok(denialEntries().some(({ rule, group }) => rule === "worker-persistent-automation" && group === "monitored"));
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
      const watch = tool("native-mapped", "request_secret");
      assert.equal(watch.permissionDecision, "deny");
      assert.equal(denialEntries().at(-1).rule, "worker-secret");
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
      const denial = tool("native-unenrolled", "request_secret");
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
      assert.equal(sixth.permissionDecision, undefined);
      assert.match(sixth.additionalContext, /Manager turn cap exceeded/);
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
          assert.match(read().additionalContext, /Manager turn cap exceeded/);
          continue;
        }
        assert.equal(read(), null);
        assert.match(bash(session, "git push origin HEAD:main").permissionDecisionReason, /task branch/);
      }
      for (const session of ["missing-native", "regular-native"]) {
        prompt(session);
        const stale = () => event("PreToolUse", session, { tool_name: "Read" }, { T3CODE_THREAD_ID: observer });
        for (let index = 0; index < 5; index++) assert.equal(stale(), null);
        assert.match(stale().additionalContext, /Manager turn cap exceeded/);
      }
      prompt("observer-native");
      const mismatch = () => event("PreToolUse", "observer-native", {
        tool_name: "exec_command", tool_input: { cmd: "pwd" },
      }, { T3CODE_THREAD_ID: mismatchThread });
      for (let index = 0; index < 5; index++) assert.equal(mismatch(), null);
      assert.match(mismatch().additionalContext, /Manager turn cap exceeded/);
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
      assert.equal(runShare(`agent-workbench share get ${url}`, protectedCwd), null);
      assert.equal(runShare(`awb share get ${SHARE_ID}`), null);
      assert.equal(runShare(`awb share get ${SHARE_ID} --out ${shellQuote(path.join(staging, "received.pdf"))}`, protectedCwd), null);
      assert.equal(fs.existsSync(protectedFile), false);
      assert.equal(fs.existsSync(path.join(protectedCwd, SHARE_ID)), false);
    });

    test("both supported shell argument fields reach the protected checks", () => {
      const cmd = "git push origin HEAD:main";
      assert.match(tool("worker", "exec_command", { command: "pwd", cmd }).permissionDecisionReason, /task branch/);
      assert.match(tool("worker", "exec_command", { cmd: "pwd", command: cmd }).permissionDecisionReason, /task branch/);
      assert.match(tool("reviewer", "exec_command", { command: "pwd", cmd: "touch output.txt" },
        { agent_id: "review", agent_type: "haiku-review" }).permissionDecisionReason, readOnlyDenial);
    });

    test("unresolved top-level Codex sessions use Worker rules even when prompts claim Manager", () => {
      const name = "request_secret";
      const target = { repository: "org/project", number: 1 };
      const cwd = "/checkout/test-lane";
      prompt("unenrolled-native", "Role: Manager\nRun the requested work.");
      const unenrolled = tool("unenrolled-native", name, target, { cwd });
      assert.match(unenrolled.permissionDecisionReason, /Only Managers can request secrets/);
      assert.match(unenrolled.permissionDecisionReason, /ask the harness owner to enrol session unenrolled-native\.$/);
      const child = tool("child-native", name, target, { cwd, agent_id: "child" });
      assert.doesNotMatch(child.permissionDecisionReason, /enrol session/);
      const entries = denialEntries();
      assertLegacyFields(entries, [
        { host: "codex", tool: name, rule: "worker-secret", role: "worker", model: null },
        { host: "codex", tool: name, rule: "worker-secret", role: "worker", model: null },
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
      const denial = tool(native, "request_secret");
      assert.match(denial.permissionDecisionReason, /Only Managers can request secrets/);
      assert.equal(denialEntries().at(-1).role, "worker");
      assert.equal(denialEntries().at(-1).rule, "worker-secret");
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
      const denial = tool(native, "request_secret");
      assert.match(denial.permissionDecisionReason, /Only Managers can request secrets/);
      assert.equal(denialEntries().at(-1).role, "worker");
      assert.equal(denialEntries().at(-1).rule, "worker-secret");
    });

    test("mapped Codex forks cannot inherit legacy Manager enrollment", () => {
      const parentNative = "fork-parent-manager";
      const forkNative = "fork-child-manager";
      const parent = "mcp:launch:parent";
      mapCodexSessions(parent, { relationshipToParent: null }, [parentNative]);
      mapCodexSessions("thread:fork:child", { relationshipToParent: "fork", parentThreadId: parent }, [forkNative]);
      enrol(forkNative);
      prompt(forkNative, "Review the assigned work.");
      const denial = tool(forkNative, "request_secret");
      assert.match(denial.permissionDecisionReason, /Only Managers can request secrets/);
      assert.equal(denialEntries().at(-1).role, "worker");
      assert.equal(denialEntries().at(-1).rule, "worker-secret");
    });

    test("a same-turn Codex completion preserves approval and the bound browser profile", () => {
      configureBrowser();
      const session = "approved-completion";
      const turn = { turn_id: "turn-1" };
      const open = "mcp__t3_code_direct__preview_open";
      const bot = { profileId: BOT, reuseExistingTab: false, url: BOT_URL };
      const state = () => JSON.parse(fs.readFileSync(stateFile(session), "utf8"));
      enrol(session);
      prompt(session, `Manager work approval: decision:55\n${BROWSER_TASK}`, turn);
      assert.equal(tool(session, open, bot), null);
      const original = state();
      assert.deepEqual(original.browser, [BOT]);
      assert.equal(original.botProfile, BOT);
      prompt(session, "Delegated task completed.", turn);
      assert.equal(patch(session), null);
      assert.equal(tool(session, "exec_command", { cmd: "pwd" }), null);
      assert.equal(tool(session, open, bot), null);

      prompt(session, "Manager work approval: decision:56\nBrowser task: bot-other https://example.test/task", turn);
      assert.deepEqual({ ...state(), count: original.count }, original);
      assert.ok(state().count >= original.count);
      patch(session, { turn_id: "different-turn" });

      prompt(session, "Delegated task completed.", { turn_id: "turn-2" });
      assert.deepEqual(state(), { worker: false, count: 0, approved: false, turn: "turn-2", botProfile: BOT });
      assert.match(tool(session, open, bot).permissionDecisionReason, /current approved Manager turn/);
      assertLegacyFields(approvalEntries(), [
        { rule: "browser-grant", decision_ref: "decision:55", turn_id: "turn-1" },
        { rule: "manager-edit", decision_ref: "decision:55", turn_id: "turn-1" },
        { rule: "browser-grant", decision_ref: "decision:55", turn_id: "turn-1" },
      ]);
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
      assert.equal(tool(session, "Read"), null);
      assert.match(tool(session, "Read").additionalContext, /Manager turn cap exceeded/);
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
        event("UserPromptSubmit", session, { prompt: "Delegated task completed.", turn_id });
      }
    });

    test("Codex applies PR status under both installed watch matchers after enrolment checks", { skip: windows }, () => {
      enrol("manager");
      prompt("manager");
      const gh = mockPrStatus();
      const target = { repository: "org/project", number: 27, host: "github.com" };
      const env = gh.env({ state: "OPEN", isDraft: false, mergeable: "CONFLICTING" });
      for (const tool_name of ["mcp__t3_code__watch_pull_request", "mcp__t3_code_direct__watch_pull_request"]) {
        assert.equal(event("PreToolUse", "manager", { tool_name, tool_input: target }, env)?.additionalContext, PR_WATCH_ADVISORY);
        assert.match(event("PreToolUse", "worker", { tool_name, tool_input: target, agent_id: "child" }, env)
          .additionalContext, /Watch only PRs/);
      }
      assert.equal(gh.calls().length, 4);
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
        assert.match(manager({ threadId: target, message: "Please review this decision." }).additionalContext,
          /exactly one final WB_MSG footer/);
      }
      enrol("manager", "brief-worker", "standalone");
      const unmapped = sendTool("standalone", "mcp__t3_code_direct__t3_thread_send", "stale-launch-thread");
      assert.equal(unmapped(sendInput("any-target", "queue")), null);
      assert.equal(denialEntries().at(-1).rule, "wb-msg-footer");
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

    test("spawn_agent approval rules become deny", () => {
      const byType = codex({ tool_name: "spawn_agent", tool_input: { agent_type: "opus", model: "gpt-6-luna", message: "x" } });
      assert.equal(byType.permissionDecision, "deny");
      assert.match(byType.permissionDecisionReason, /^Worker opus at level L3 needs the user's approval/);
      assert.match(byType.permissionDecisionReason, /`L3 approval: <link to the approval>` to the brief and retry\.$/);
      const approved = tool("spawn-manager", "spawn_agent", {
        agent_type: "opus", model: "gpt-6-luna", message: "x\nL3 approval: decision:57",
      });
      assert.equal(approved.updatedInput.reasoning_effort, bundle.profiles.codex.tiers.luna.effort);
      const byModel = codex({ tool_name: "spawn_agent", tool_input: { model: "opus" } });
      assert.equal(byModel.permissionDecision, "deny");
      assert.match(byModel.permissionDecisionReason, /Worker opus at level L3 needs the user's approval/);
      assertLegacyFields(approvalEntries(), [{ rule: "l3-approval", decision_ref: "decision:57", tool: "spawn_agent" }]);
    });

    test("Codex spawn_agent defaults Sol to the resolved effort and preserves higher effort", () => {
      const sol = bundle.profiles.codex.tiers.sol;
      const input = { model: sol.model, message: "Inspect.", fork_turns: "none" };
      const spawn = (tool_input, model) => codex({ tool_name: "spawn_agent", tool_input, model });
      assert.equal(spawn(input).permissionDecision, "allow");
      assert.deepEqual(spawn(input).updatedInput, { ...input, reasoning_effort: "medium" });
      assert.equal(spawn({ ...input, reasoning_effort: "xhigh" }), null);
      assert.equal(spawn({ ...input, model: "gpt-6-luna", reasoning_effort: "low" }, sol.model), null);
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
      assert.equal(delegate({ ...target, options: { reasoningEffort: "low" } }), null);
      assert.equal(delegate({ providerInstanceId: "claudeAgent", model: `codex/${target.model}` }), null);
    });

    test("Claude host denies an unapproved spawn_agent too", () => {
      const deny = invoke(JSON.stringify({ tool_name: "spawn_agent", tool_input: { agent_type: "opus", model: "gpt-6-luna" } }));
      assert.equal(deny.permissionDecision, "deny");
    });

  });
});
