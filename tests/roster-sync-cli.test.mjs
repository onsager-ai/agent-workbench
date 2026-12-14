import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { npmInvocation } from "../skills/workbench-setup/scripts/cli.mjs";
import { windows, writeNodeTool } from "./fixtures/executables.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin/awb.mjs");
const WORKBENCH_SETUP = path.join(ROOT, "skills/workbench-setup");
const ORCHESTRATION = path.join(ROOT, "skills/orchestrate-harnesses");
const makeSnapshot = (generation = 1) => Buffer.from(JSON.stringify({ schema: "ostrom-roster/v1", generation,
  as_of: "2026-12-08T00:00:00Z", generated_at: "2026-12-08T00:00:00Z", lanes: [] }));

function installRosterDependencies(home) {
  fs.cpSync(WORKBENCH_SETUP, path.join(home, ".agents/skills/workbench-setup"), { recursive: true });
  fs.cpSync(ORCHESTRATION, path.join(home, ".agents/skills/orchestrate-harnesses"), { recursive: true });
}

test("public awb sync passes the exact ETag, preserves bytes, and reports roster health", (t) => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "awb-sync-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "fixture & bin");
  const log = path.join(home, "ostrom-args.json");
  const body = `
import fs from "node:fs";
fs.writeFileSync(process.env.AWB_TEST_ARGS, JSON.stringify(process.argv.slice(2)));
const code = Number(process.env.AWB_TEST_EXIT || 0);
if (code === 0) process.stdout.write(Buffer.from(process.env.AWB_TEST_BYTES, "base64"));
process.exit(code);
`;
  if (windows) {
    const pkg = path.join(home, "ostrom-fixture");
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "ostrom-fixture", version: "1.0.0",
      type: "module", bin: { ostrom: "ostrom.mjs" } }));
    fs.writeFileSync(path.join(pkg, "ostrom.mjs"), "#!/usr/bin/env node\n" + body);
    const [executable, args] = npmInvocation("npm", ["install", "--global", "--prefix", bin, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", pkg]);
    const installed = spawnSync(executable, args, { encoding: "utf8", env: { ...process.env, npm_config_cache: path.join(home, "npm-cache") } });
    assert.equal(installed.status, 0, installed.stderr);
    assert.ok(fs.existsSync(path.join(bin, "ostrom.cmd")));
  } else {
    fs.mkdirSync(bin);
    writeNodeTool(bin, "ostrom", body);
  }
  const baseEnv = { ...process.env, PATH: [bin, path.dirname(process.execPath)].join(path.delimiter), AWB_TEST_ARGS: log,
    T3CODE_HOME: path.join(home, ".t3") };
  installRosterDependencies(home);
  fs.mkdirSync(path.join(baseEnv.T3CODE_HOME, "userdata"), { recursive: true });
  fs.writeFileSync(path.join(baseEnv.T3CODE_HOME, "userdata/environment-id"), "env-local\n");
  const run = (args, extra = {}) => spawnSync(process.execPath, [CLI, "--home", home, ...args], {
    encoding: "utf8", env: { ...baseEnv, HOME: home, AGENT_WORKBENCH_STATE_HOME: "", XDG_STATE_HOME: "", ...extra },
  });
  const sync = (extra) => run(["sync"], extra);
  const status = (...args) => {
    const result = run(["status", ...args]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const install = run(["install"]);
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const failedFirstSync = sync({ AWB_TEST_EXIT: "1" });
  assert.equal(failedFirstSync.status, 1, failedFirstSync.stderr);
  const firstStatus = status();
  assert.match(firstStatus, /^action needed  Lane roster: legacy \(default\); missing; last sync failed: .*run awb sync$/m);
  assert.doesNotMatch(firstStatus, /Roster shadow observation/);

  const bytes = makeSnapshot();
  const first = sync({ AWB_TEST_BYTES: bytes.toString("base64") });
  assert.equal(first.status, 0, first.stderr);
  const state = path.join(home, ".local/state/agent-workbench");
  const roster = path.join(state, "roster.json");
  const record = path.join(state, "roster-status.json");
  assert.deepEqual(fs.readFileSync(roster), bytes);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, "utf8")), ["roster", "snapshot"]);
  const unchanged = sync({ AWB_TEST_EXIT: "3" });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, "utf8")), ["roster", "snapshot", "--if-none-match", '"ostrom-roster-v1-1"']);
  const syncedStatus = status("--verbose");
  assert.match(syncedStatus, /^ok  Lane roster: legacy \(default\); valid, generation 1$/m);
  assert.doesNotMatch(syncedStatus, /Roster shadow observation/);
  const syncRecord = JSON.parse(fs.readFileSync(record, "utf8"));
  fs.writeFileSync(record, JSON.stringify({ ...syncRecord, synced_at: "2000-01-01T00:00:00Z" }));
  assert.match(status(), /^action needed  Lane roster: .*last successful sync is missing or older than 24 hours/m);

  const failure = sync({ AWB_TEST_EXIT: "1" });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /transport, timeout, HTTP, or size limit/);
  assert.deepEqual(fs.readFileSync(roster), bytes);

  fs.unlinkSync(log);
  fs.unlinkSync(roster);
  fs.mkdirSync(roster);
  const invalidRoster = sync();
  assert.equal(invalidRoster.status, 1);
  assert.match(invalidRoster.stderr, /snapshot is present but invalid/);
  assert.match(JSON.parse(fs.readFileSync(record, "utf8")).last_failure, /snapshot is present but invalid/);
  assert.match(status(), /^action needed  Lane roster: .*restore a verified copy of the last accepted roster/m);
  assert.ok(!fs.existsSync(log));
  fs.rmdirSync(roster);
  fs.writeFileSync(roster, bytes);
  if (windows) {
    fs.writeFileSync(path.join(bin, "ostrom.cmd"), "@echo off\r\nexit /b 3\r\n");
    const foreign = sync();
    assert.equal(foreign.status, 1);
    assert.match(foreign.stderr, /not a usable npm Node shim/);
  }
});

test("public awb mode command allows shadow and rollback but blocks roster promotion", () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "awb-mode-cli-"));
  installRosterDependencies(home);
  try {
    const roster = path.join(home, ".local/state/agent-workbench/roster.json");
    fs.mkdirSync(path.dirname(roster), { recursive: true });
    fs.writeFileSync(roster, makeSnapshot());
    const run = (mode) => spawnSync(process.execPath, [CLI, "--home", home, "mode", mode], {
      encoding: "utf8", env: { ...process.env, HOME: home, AGENT_WORKBENCH_STATE_HOME: "", XDG_STATE_HOME: "" },
    });
    const modeFile = path.join(path.dirname(roster), "identity-mode.json");
    const result = run("shadow");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /lane identity mode: shadow/);
    const promotion = run("roster");
    assert.equal(promotion.status, 1);
    assert.match(promotion.stderr, /roster authority is disabled/);
    assert.equal(JSON.parse(fs.readFileSync(modeFile, "utf8")).mode, "shadow");
    const rollback = run("legacy");
    assert.equal(rollback.status, 0, rollback.stderr);
    assert.equal(JSON.parse(fs.readFileSync(modeFile, "utf8")).mode, "legacy");
    assert.deepEqual(fs.readFileSync(roster), makeSnapshot());
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("public sync and mode use one roster directory with environment precedence", () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "awb-state-root-cli-"));
  installRosterDependencies(home);
  const agentRoot = path.join(home, "agent-state");
  const xdgRoot = path.join(home, "xdg-state");
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  const syncBytes = makeSnapshot(2);
  writeNodeTool(bin, "ostrom", `process.stdout.write(Buffer.from(${JSON.stringify(syncBytes.toString("base64"))}, "base64"));\n`);
  const run = (args, extra = {}) => spawnSync(process.execPath, [CLI, "--home", home, ...args], {
    encoding: "utf8", env: { ...process.env, PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
      AGENT_WORKBENCH_STATE_HOME: agentRoot, XDG_STATE_HOME: xdgRoot, ...extra },
  });
  try {
    const selectedRoster = path.join(agentRoot, "agent-workbench/roster.json");
    fs.mkdirSync(path.dirname(selectedRoster), { recursive: true });
    fs.writeFileSync(selectedRoster, makeSnapshot());
    const mode = run(["mode", "shadow"]);
    assert.equal(mode.status, 0, mode.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(selectedRoster), "identity-mode.json"), "utf8")).mode, "shadow");
    assert.equal(fs.existsSync(path.join(xdgRoot, "agent-workbench/identity-mode.json")), false);
    if (!windows) {
      const synced = run(["sync"]);
      assert.equal(synced.status, 0, synced.stderr);
      assert.deepEqual(fs.readFileSync(path.join(agentRoot, "agent-workbench/roster.json")), syncBytes);
    }

    const xdgRoster = path.join(xdgRoot, "agent-workbench/roster.json");
    fs.mkdirSync(path.dirname(xdgRoster), { recursive: true });
    fs.writeFileSync(xdgRoster, makeSnapshot());
    const xdgOnly = run(["mode", "shadow"], { AGENT_WORKBENCH_STATE_HOME: "", XDG_STATE_HOME: xdgRoot });
    assert.equal(xdgOnly.status, 0, xdgOnly.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(xdgRoster), "identity-mode.json"), "utf8")).mode, "shadow");

    const directRoot = path.join(home, "already-agent-workbench");
    fs.mkdirSync(directRoot);
    const suffixedRoot = path.join(directRoot, "agent-workbench");
    fs.mkdirSync(suffixedRoot);
    fs.writeFileSync(path.join(suffixedRoot, "roster.json"), makeSnapshot());
    const direct = run(["mode", "shadow"], { AGENT_WORKBENCH_STATE_HOME: directRoot, XDG_STATE_HOME: "" });
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(suffixedRoot, "identity-mode.json"), "utf8")).mode, "shadow");

    const relative = run(["mode", "shadow"], { AGENT_WORKBENCH_STATE_HOME: "relative-state", XDG_STATE_HOME: xdgRoot });
    assert.notEqual(relative.status, 0);
    assert.match(relative.stderr, /winning state-home override to be absolute/);
    const relativeSync = run(["sync"], { AGENT_WORKBENCH_STATE_HOME: "relative-state", XDG_STATE_HOME: xdgRoot });
    assert.notEqual(relativeSync.status, 0);
    assert.match(relativeSync.stderr, /winning state-home override to be absolute/);
    const installedSetup = run(["install"], { AGENT_WORKBENCH_STATE_HOME: "", XDG_STATE_HOME: "" });
    assert.equal(installedSetup.status, 0, installedSetup.stderr);
    const status = run(["status", "--json"], { AGENT_WORKBENCH_STATE_HOME: "relative-state", XDG_STATE_HOME: xdgRoot });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).roster_root, path.resolve("relative-state/agent-workbench"));

    fs.writeFileSync(path.join(path.dirname(selectedRoster), "roster-status.json"), "null");
    const invalidStatus = run(["status", "--json"]);
    assert.equal(invalidStatus.status, 0, invalidStatus.stderr);
    assert.equal(JSON.parse(invalidStatus.stdout).roster_sync_status_state, "invalid");
    const humanStatus = run(["status", "--verbose"]);
    assert.equal(humanStatus.status, 0, humanStatus.stderr);
    assert.ok(humanStatus.stdout.includes(`ok  Roster root: ${path.join(agentRoot, "agent-workbench")}`));
    assert.match(humanStatus.stdout, /invalid local sync status/);

    const selectedHome = path.join(home, "selected-home");
    fs.mkdirSync(selectedHome);
    installRosterDependencies(selectedHome);
    const fallback = spawnSync(process.execPath, [CLI, "--home", selectedHome, "mode", "legacy"], {
      encoding: "utf8", env: { ...process.env, HOME: selectedHome, AGENT_WORKBENCH_STATE_HOME: "", XDG_STATE_HOME: "" },
    });
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(selectedHome, ".local/state/agent-workbench/identity-mode.json"), "utf8")).mode, "legacy");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
