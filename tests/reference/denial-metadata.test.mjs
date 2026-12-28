import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { denialLane, denialModel } from "../skills/orchestrate-harnesses/scripts/denial-metadata.mjs";

test("denial models match configured IDs and known model formats", () => {
  const effectiveWorkers = {
    tiers: { worker: { model: "Catalog/Example-Worker" } },
    policy: {
      manager_models: ["Manager-Model"],
      manager_model_pairs: [{ model: "Paired-Model" }],
      context: { manager_models: ["Context-Model"] },
    },
  };
  for (const model of ["catalog/example-worker", "manager-model", "paired-model", "context-model"]) {
    assert.equal(denialModel(` ${model.toUpperCase()} `, effectiveWorkers), model);
  }
  for (const model of [
    "gpt-6.2-sol", "onsager/codex/gpt-6.2-astra", "claude-sonnet-5-5", "gemini-4-neon", "o3-mini",
    "openrouter/deepseek/deepseek-v4.1-flash-1017",
  ]) {
    assert.equal(denialModel(` ${model.toUpperCase()} `), model);
  }
});

test("denial models reject unknown IDs and invalid syntax", () => {
  const invalid = [
    null, "", "   ", "not a model", "secret-token-12345", "alpha/beta/gamma/delta", "foo:bar/baz",
    "openai/private/notes.txt", "o3secret123", "codex/anything-random", "claude-evil-token", "gpt-6.2-sol-secret",
    "/gpt-test", "~/gpt-test", "gpt-test\\variant", "gpt-test..variant", "openai//model", "openai/gpt test",
    `gpt-${"a".repeat(37)}`, `openrouter/${"a".repeat(40)}/${"b".repeat(40)}`,
  ];
  for (const model of invalid) assert.equal(denialModel(model), null, String(model));
  assert.equal(denialModel("catalog/../model", { tiers: { worker: { model: "catalog/../model" } } }), null);
});

test("denial lanes use only the normalized workspace basename", () => {
  const homeDir = path.resolve("local", "account");
  const root = path.parse(homeDir).root;
  assert.equal(denialLane(path.join(root, "checkouts", ".__Mixed  Case.Work_Tree--"), homeDir), "mixed-case.work_tree");
  assert.equal(denialLane(path.join(root, `${"A".repeat(63)}-_rest`), homeDir), "a".repeat(63));
  assert.equal(denialLane(path.join(root, "A".repeat(70)), homeDir), "a".repeat(64));
  assert.equal(denialLane(path.join(root, "---"), homeDir), null);
  assert.equal(denialLane(root, homeDir), null);
  assert.equal(denialLane(homeDir + path.sep, homeDir), null);
  assert.equal(denialLane("", homeDir), null);
  assert.equal(denialLane(undefined, homeDir), null);
});
