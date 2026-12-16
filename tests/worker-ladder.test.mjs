// Distributed Worker configuration and schema validation contract.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Conflict, resolveWorkerConfig, workerBundle } from "../skills/workbench-setup/scripts/workbench-runtime.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKERS = path.join(ROOT, "skills/orchestrate-harnesses/workers.yml");

describe("worker configuration", () => {
  let bundle;
  let config;

  beforeEach(() => {
    bundle = workerBundle(WORKERS);
    config = bundle.base;
  });

  test("the overview describes the shipped Worker ladder and rework limit", () => {
    const overview = fs.readFileSync(path.join(ROOT, "docs/overview.md"), "utf8");
    assert.ok(overview.includes(`The shipped limit is ${config.policy.max_auto_rework} automatic rework attempts (` +
      "`policy.max_auto_rework`)."));
    const [first, second, third] = config.ladder.map(({ level, tiers }) => `\`${tiers[0]}\` at ${level}`);
    assert.ok(overview.includes(`The base ladder starts with ${first}, ${second}, and ${third}.`));
    const [lower, upper] = bundle.profiles[bundle.profile].ladder
      .map(({ level, tiers }) => `\`${tiers[0]}\` first at ${level}`);
    assert.ok(overview.includes(`The default \`${bundle.profile}\` profile tries ${lower} and ${upper}.`));
    const approval = config.ladder.find(({ approval }) => approval === "required");
    assert.ok(overview.includes(`${approval.level} needs your approval.`));
  });

  test("distributed ladder and tiers", () => {
    assert.deepEqual(config.ladder.map((entry) => [entry.level, entry.tiers]),
      [["L1", ["haiku", "haiku-review"]], ["L2", ["sonnet", "sonnet-review"]], ["L3", ["opus"]]]);
    assert.deepEqual(config.ladder[1].start_for, ["spike", "research", "architecture"]);
    assert.equal(config.ladder[2].approval, "required");
    const expected = {
      haiku: ["claude", "claude-haiku-5-5", "medium"],
      "haiku-review": ["claude", "claude-haiku-5-5", "medium"],
      sonnet: ["claude", "claude-sonnet-5-5", "medium"],
      "sonnet-review": ["claude", "claude-sonnet-5-5", "medium"],
      opus: ["claude", "claude-opus-5-5", "medium"],
    };
    assert.deepEqual(new Set(Object.keys(config.tiers)), new Set(Object.keys(expected)));
    for (const [name, values] of Object.entries(expected)) {
      const tier = config.tiers[name];
      assert.deepEqual(["harness", "model", "effort"].map((key) => tier[key]), values);
      assert.equal(tier.timeout_s, 7200);
      assert.equal(tier.budget_usd, null);
      assert.equal(tier.opt_in, false);
    }
    assert.equal(config.policy.context.gateway_window, null);
    assert.equal(config.policy.context.manager_window, null);
    assert.deepEqual(config.policy.context.manager_models, ["claude-opus-5-5"]);
    assert.equal(config.policy.stop_classifier, null);
    const codex = bundle.profiles.codex;
    assert.deepEqual(new Set(Object.keys(codex.tiers)), new Set(["haiku", "haiku-review", "sonnet", "sonnet-review", "opus", "luna", "sol", "terra"]));
    assert.deepEqual(codex.ladder.map((entry) => entry.tiers), [["luna", "haiku", "haiku-review"], ["sol", "sonnet", "sonnet-review"], ["opus"]]);
    assert.equal(Object.values(codex.tiers).some((tier) => tier.model.toLowerCase().includes("neon")), false);
    for (const [name, model] of [["luna", "gpt-6-luna"], ["sol", "gpt-6.2-sol"], ["terra", "gpt-6.1-terra"]]) {
      assert.equal(codex.tiers[name].harness, "codex");
      assert.equal(codex.tiers[name].model, model);
      assert.equal(codex.tiers[name].claude_route, null);
      assert.equal(codex.tiers[name].opt_in, name === "terra");
    }
  });

  test("Codex is the default profile and neutral remains a user override", () => {
    const override = path.join(ROOT, "tests/fixtures/neutral-workers.yml");
    const snippet = fs.readFileSync(override, "utf8").replace(/\r\n/g, "\n");
    for (const file of ["docs/reference.md", "skills/orchestrate-harnesses/references/configuration.md"]) {
      assert.ok(fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n").includes("```yaml\n" + snippet + "```"), file);
    }
    assert.equal(bundle.profile, "codex");
    assert.equal(bundle.profiles.neutral, undefined);
    const selected = workerBundle(WORKERS, [override]);
    assert.equal(selected.profile, "neutral");
    const neutral = selected.profiles.neutral;
    assert.deepEqual(neutral.ladder, [
      { level: "L1", tiers: ["fast"] },
      { level: "L2", tiers: ["standard"], start_for: ["spike", "research", "architecture"] },
      { level: "L3", tiers: ["expert"], approval: "required" },
    ]);
    assert.deepEqual(Object.fromEntries(Object.entries(neutral.tiers).map(([name, tier]) => [name, [tier.harness, tier.model]])), {
      "haiku-review": ["claude", "claude-haiku-5-5"], "sonnet-review": ["claude", "claude-sonnet-5-5"],
      fast: ["claude", "haiku"], standard: ["claude", "sonnet"], expert: ["claude", "opus"],
    });
  });

  test("schema rejects bad resolved values", () => {
    const mutations = [
      (c) => { c.tiers.luna.timeout_s = true; },
      (c) => { c.tiers.luna.budget_usd = 1; },
      (c) => { c.tiers.sonnet.budget_usd = Infinity; },
      (c) => { c.tiers.sonnet.claude_route = null; },
      (c) => { c.tiers.sol.weekly_brake_percent = 101; },
      (c) => { c.tiers.sol.opt_in = true; },
      (c) => { c.ladder[0].tiers.push("unknown"); },
      (c) => { c.ladder[1].tiers.push("luna"); },
      (c) => { c.ladder[1].level = "L1"; },
      (c) => { c.ladder[0].approval = "optional"; },
      (c) => { c.policy.context.max_tokens = 0; },
      (c) => { c.policy.context.codex_compact_tokens = "370000"; },
      (c) => { c.policy.max_auto_rework = -1; },
      (c) => { c.policy.stop_classifier = { url: "ftp://localhost", model: "x" }; },
      (c) => { c.policy.stop_classifier = { url: "http://localhost", model: "" }; },
      (c) => { c.policy.stop_classifier = { url: "http://localhost", model: "x", token: "secret" }; },
      (c) => { c.tiers.luna.cli = "codex"; },
    ];
    for (const mutate of mutations) {
      const candidate = structuredClone(bundle.profiles.codex);
      mutate(candidate);
      assert.throws(() => resolveWorkerConfig(candidate), Conflict, String(mutate));
    }
  });
});
