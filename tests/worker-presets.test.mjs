import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { effectiveWorkers, Setup, workerBundle } from "../skills/workbench-setup/scripts/workbench-runtime.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = path.join(ROOT, "skills/orchestrate-harnesses/workers.yml");
const EXAMPLES = path.join(ROOT, "docs/examples/workers");

function generatedAgents(bundle) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-worker-presets-")));
  try {
    fs.cpSync(path.join(ROOT, "skills/workbench-setup"), path.join(home, ".agents/skills/workbench-setup"), { recursive: true });
    fs.cpSync(path.join(ROOT, "skills/orchestrate-harnesses"), path.join(home, ".agents/skills/orchestrate-harnesses"), { recursive: true });
    return new Setup(home).desiredAgents({ warn: false, bundle });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("example worker presets resolve the ladder and generated Claude agents", () => {
  const claudeBundle = workerBundle(BASE, [path.join(EXAMPLES, "claude-pro-max.yml")]);
  const claude = effectiveWorkers(claudeBundle, ROOT);
  assert.equal(claudeBundle.profile, null);
  assert.deepEqual(claude.ladder.map(({ level, tiers }) => [level, tiers]), [
    ["L1", ["haiku", "haiku-review"]], ["L2", ["sonnet", "sonnet-review"]], ["L3", ["opus"]],
  ]);
  assert.match(generatedAgents(claudeBundle).opus.toString(), /^model: "claude-opus-5-5"$/m);

  const codexBundle = workerBundle(BASE, [path.join(EXAMPLES, "chatgpt-codex.yml")]);
  const codex = effectiveWorkers(codexBundle, ROOT);
  assert.equal(codexBundle.profile, "codex");
  assert.deepEqual(Object.keys(codex.tiers), ["luna", "sol", "terra"]);
  assert.deepEqual(codex.ladder.map(({ level, tiers }) => [level, tiers]), [["L1", ["luna"]], ["L2", ["sol"]]]);
  assert.equal(codex.tiers.luna.claude_route, null);
  assert.equal(codex.tiers.sol.claude_route, null);
  assert.equal(codex.tiers.terra.claude_route, null);
  assert.equal(codex.tiers.terra.opt_in, true);
  assert.ok(codexBundle.profiles.codex.ladder.every(({ level }) => level !== "L3"));
  assert.deepEqual(generatedAgents(codexBundle), {});

  const deepseekBundle = workerBundle(BASE, [path.join(EXAMPLES, "deepseek-claude-code.yml")]);
  const deepseek = effectiveWorkers(deepseekBundle, ROOT);
  assert.equal(deepseekBundle.profile, null);
  assert.deepEqual(Object.keys(deepseek.tiers), ["fast", "standard"]);
  assert.deepEqual(deepseek.ladder.map(({ level, tiers }) => [level, tiers]), [["L1", ["fast"]], ["L2", ["standard"]]]);
  assert.deepEqual(Object.fromEntries(Object.entries(deepseek.tiers).map(([name, tier]) => [name, [tier.harness, tier.model]])), {
    fast: ["claude", "deepseek-v4-flash"], standard: ["claude", "deepseek-v4-pro"],
  });
  assert.ok(deepseekBundle.profiles.codex.ladder.every(({ level }) => level !== "L3"));
  const agents = generatedAgents(deepseekBundle);
  assert.deepEqual(Object.keys(agents).sort(), ["fast", "standard"]);
  assert.match(agents.fast.toString(), /^model: "deepseek-v4-flash"$/m);
  assert.match(agents.standard.toString(), /^model: "deepseek-v4-pro"$/m);

  const openrouterBundle = workerBundle(BASE, [path.join(EXAMPLES, "openrouter-claude-code.yml")]);
  const openrouter = effectiveWorkers(openrouterBundle, ROOT);
  assert.equal(openrouterBundle.profile, null);
  assert.deepEqual(Object.keys(openrouter.tiers), ["fast", "standard"]);
  assert.deepEqual(openrouter.ladder.map(({ level, tiers }) => [level, tiers]), [["L1", ["fast"]], ["L2", ["standard"]]]);
  assert.deepEqual(Object.fromEntries(Object.entries(openrouter.tiers).map(([name, tier]) => [name, [tier.harness, tier.model]])), {
    fast: ["claude", "deepseek/deepseek-v4.1-flash-1017"], standard: ["claude", "deepseek/deepseek-v4.1-flash-1017"],
  });
  assert.ok(openrouterBundle.profiles.codex.ladder.every(({ level }) => level !== "L3"));
  const openrouterAgents = generatedAgents(openrouterBundle);
  assert.deepEqual(Object.keys(openrouterAgents).sort(), ["fast", "standard"]);
  assert.match(openrouterAgents.fast.toString(), /^model: "deepseek\/deepseek-v4\.1-flash-1017"$/m);
  assert.match(openrouterAgents.standard.toString(), /^model: "deepseek\/deepseek-v4\.1-flash-1017"$/m);
});
