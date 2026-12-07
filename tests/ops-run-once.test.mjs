import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { quotaEnforced, runOnce, runOnceArguments, runOnceCommand } from "../skills/workbench-setup/scripts/run-once.mjs";

const runner = fileURLToPath(new URL("../skills/workbench-setup/scripts/run-once.mjs", import.meta.url));
const awb = fileURLToPath(new URL("../bin/awb.mjs", import.meta.url));
const installedCli = fileURLToPath(new URL("../skills/workbench-setup/scripts/workbench.mjs", import.meta.url));
const linuxOnly = { skip: process.platform !== "linux" };

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-once-")));
  const state = path.join(home, ".local/state/agent-workbench");
  fs.mkdirSync(state, { recursive: true });
  const operatorConfig = path.join(home, ".config/agent-workbench/operator.json");
  fs.mkdirSync(path.dirname(operatorConfig), { recursive: true });
  const t3 = path.join(home, "t3", "userdata");
  fs.mkdirSync(t3, { recursive: true });
  const db = new DatabaseSync(path.join(t3, "statev2.sqlite"));
  db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)");
  for (const [thread, relationshipToParent, parentThreadId, model] of [
    ["allowed-child", "subagent", "authorized-manager", "writer-model"],
    ["wrong-parent", "subagent", "other-manager", "writer-model"],
    ["read-only-child", "subagent", "authorized-manager", "reader-model"],
    ["authorized-manager", null, null, "writer-model"],
  ]) insert.run(thread, JSON.stringify({ lineage: { relationshipToParent, parentThreadId }, modelSelection: { model } }));
  db.close();
  for (const [key, value] of Object.entries({ T3CODE_HOME: path.dirname(t3), T3CODE_THREAD_ID: "allowed-child" })) {
    const saved = process.env[key];
    process.env[key] = value;
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const job = {
    id: "example-once", host: os.hostname().split(".")[0], parent_thread: "authorized-manager", cwd: home,
    argv: ["/usr/bin/true", "literal $HOME argument"], cpu_quota_percent: 25, timeout_s: 60,
    expires_at: "2999-12-01T00:00:00Z",
  };
  const install = (entry = job, enrollment = { one_shot_thermal_hosts: [] }) => fs.writeFileSync(path.join(state, "workers.json"), JSON.stringify({
    profile: null, profiles: {}, select: [], base: {
      policy: { one_shot_jobs: [entry], ...enrollment }, tiers: {
        writer: { model: "writer-model" }, reader: { model: "reader-model", access: "read-only" },
      },
    },
  }));
  install();
  return { home, state, job, install, operatorConfig };
}

test("run-once help works on all platforms", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "awb-once-help-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const cliArgs of [[awb, "--home", home, "ops", "run-once"],
    [installedCli, "--home", home, "ops", "run-once"], [runner]]) {
    for (const flag of ["--help", "-h"]) {
      const result = spawnSync(process.execPath, [...cliArgs, flag], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Usage: awb ops run-once <job-id>/);
    }
  }
});

test("run-once reports its Linux requirement on other platforms", { skip: process.platform === "linux" }, (t) => {
  const { home } = fixture(t);
  for (const cli of [awb, installedCli]) {
    const result = spawnSync(process.execPath, [cli, "--home", home, "ops", "run-once", "example-once"], { encoding: "utf8" });
    assert.equal(result.status, 69, result.stderr);
    assert.match(result.stderr, /awb ops run-once requires Linux.*systemd.*cgroup v2/);
  }
});

test("without an operator file a public job claims once, even with concurrent calls and a failed start", linuxOnly, async (t) => {
  const { home, state, job, operatorConfig } = fixture(t);
  assert.equal(fs.existsSync(operatorConfig), false);
  let starts = 0;
  const launch = (program, args, options) => {
    starts++;
    assert.equal(program, "/usr/bin/systemd-run");
    assert.ok(fs.statSync(path.join(state, "one-shot-claims", job.id)).isDirectory());
    assert.deepEqual(options.stdio, ["ignore", "inherit", "inherit"]);
    assert.deepEqual(args.slice(0, -5), ["--user", "--wait", "--pipe", "--collect", "--expand-environment=no",
      "--unit=awb-once-example-once.service", "--service-type=oneshot", "--property=CPUQuota=25%",
      "--property=Nice=19", "--property=TimeoutStartSec=60s", "--property=TimeoutStartFailureMode=kill",
      "--property=TimeoutStopSec=2s", "--property=KillMode=control-group", "--property=Restart=no"]);
    assert.equal(args.at(-4), process.execPath);
    assert.equal(args.at(-3), runner);
    assert.deepEqual(JSON.parse(Buffer.from(args.at(-2), "base64url")), job);
    return { status: 7 };
  };
  const statuses = await Promise.all([runOnce(job.id, home, { launch }), runOnce(job.id, home, { launch })]);
  assert.deepEqual(statuses.sort(), [1, 7]);
  assert.equal(await runOnce(job.id, home, { launch }), 1);
  assert.equal(starts, 1);
});

test("a configured thermal refusal leaves the claim available for another attempt", linuxOnly, async (t) => {
  const { home, state, job, install } = fixture(t);
  install(job, { one_shot_thermal_hosts: [job.host] });
  let starts = 0;
  const launch = (program, args) => {
    starts++;
    assert.equal(program, "/usr/bin/systemd-run");
    assert.deepEqual(args.slice(-6, -2), ["--", process.execPath, runner, "--thermal"]);
    assert.equal(args.at(-1), home);
    assert.deepEqual(JSON.parse(Buffer.from(args.at(-2), "base64url")), job);
    assert.equal(fs.existsSync(path.join(state, "one-shot-claims")), false);
    return { status: 75 };
  };
  assert.equal(await runOnce(job.id, path.relative(process.cwd(), home), { launch }), 75);
  assert.equal(await runOnce(job.id, home, { launch }), 75);
  assert.equal(starts, 2);
  assert.equal(fs.existsSync(path.join(state, "one-shot-claims")), false);
});

test("legacy and invalid Worker bundles require a refresh before startup", linuxOnly, async (t) => {
  const { home, state, job, install } = fixture(t);
  const launch = () => assert.fail("invalid Worker bundle reached systemd");
  const diagnostics = t.mock.method(console, "error", () => {});
  for (const enrollment of [{}, { one_shot_thermal_hosts: job.host }, { one_shot_thermal_hosts: ["invalid.host"] }]) {
    install(job, enrollment);
    assert.equal(await runOnce(job.id, home, { launch }), 1);
    assert.match(diagnostics.mock.calls.at(-1).arguments[0], /one_shot_thermal_hosts.*run awb install/);
  }
  assert.equal(fs.existsSync(path.join(state, "one-shot-claims")), false);
});

test("unsafe operator config paths prevent claim and startup", linuxOnly, async (t) => {
  const { home, state, job, operatorConfig } = fixture(t);
  const launch = () => assert.fail("invalid operator configuration reached systemd");
  const diagnostics = t.mock.method(console, "error", () => {});
  fs.writeFileSync(operatorConfig, JSON.stringify({ thermalHosts: [job.host] }));
  assert.equal(await runOnce(job.id, home, { launch }), 1);
  assert.match(diagnostics.mock.calls.at(-1).arguments[0], /move thermalHosts.*policy.one_shot_thermal_hosts/);
  const linked = path.join(home, "linked-config");
  fs.renameSync(path.dirname(operatorConfig), linked);
  fs.symlinkSync(linked, path.dirname(operatorConfig));
  assert.equal(await runOnce(job.id, home, { launch }), 1);
  assert.match(diagnostics.mock.calls.at(-1).arguments[0], /unsafe parent directory/);
  assert.equal(fs.existsSync(path.join(state, "one-shot-claims")), false);
});

test("wrong parent, read-only and missing Workers, host mismatch, and expiry never reach systemd", linuxOnly, async (t) => {
  const { home, state, job, install } = fixture(t);
  const launch = () => assert.fail("an unauthorized job reached systemd-run");
  for (const thread of ["wrong-parent", "read-only-child", "authorized-manager", "unknown-child"]) {
    process.env.T3CODE_THREAD_ID = thread;
    assert.equal(await runOnce(job.id, home, { launch }), 1, thread);
  }
  process.env.T3CODE_THREAD_ID = "allowed-child";
  assert.equal(await runOnce(job.id, home, { launch, host: "wrong-host" }), 1);
  install({ ...job, expires_at: "2000-01-01T00:00:00Z" });
  assert.equal(await runOnce(job.id, home, { launch }), 1);
  assert.equal(runOnceCommand([job.id, "extra"], home), 64);
  assert.equal(fs.existsSync(path.join(state, "one-shot-claims")), false);
});

test("the executor refuses unbounded quotas and will not run the approved argv outside its unit", linuxOnly, (t) => {
  const { home, job } = fixture(t);
  assert.equal(quotaEnforced("25000 100000\n", 25), true);
  for (const cpuMax of ["max 100000", "26000 100000", "0 100000", "25000 0", "invalid"]) {
    assert.equal(quotaEnforced(cpuMax, 25), false, cpuMax);
  }
  const marker = path.join(home, "must-not-run");
  const args = runOnceArguments({ ...job, argv: ["/usr/bin/touch", marker] }, home);
  const child = spawnSync(args.at(-4), args.slice(-3), { encoding: "utf8" });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /requires an enforced systemd cgroup v2 quota/);
  assert.equal(fs.existsSync(marker), false);
  for (const phase of ["--thermal", "--after-thermal"]) {
    const gatedChild = spawnSync(process.execPath, [runner, phase, ...args.slice(-2)], { encoding: "utf8" });
    assert.equal(gatedChild.status, 1, gatedChild.stderr);
    assert.match(gatedChild.stderr, /requires an enforced systemd cgroup v2 quota/);
    assert.equal(fs.existsSync(path.join(home, ".local/state/agent-workbench/one-shot-claims")), false);
  }

  const expired = { ...job, argv: ["/usr/bin/touch", marker], expires_at: "2000-01-01T00:00:00Z" };
  const encoded = Buffer.from(JSON.stringify(expired)).toString("base64url");
  const afterThermal = spawnSync(process.execPath, [runner, "--after-thermal", encoded, home], { encoding: "utf8" });
  assert.equal(afterThermal.status, 1);
  assert.match(afterThermal.stderr, /expired/);
  assert.equal(fs.existsSync(marker), false);
});
