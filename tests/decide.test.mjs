import assert from "node:assert/strict";
import test from "node:test";
import { evaluateItem } from "../skills/workbench-setup/scripts/decide.mjs";

const config = { endpoint: "https://example.test/v1/systemone", model: "jev-1.14.0", apiKey: "test-only" };

test("decide randomizes criteria identity and maps returned scores to caller options", async () => {
  let request;
  const result = await evaluateItem({ state: "private state", question: "Choose", options: ["A", "B", "C"] }, { ...config, model: "typesafe/jev-latest" }, {
    draw: () => 0,
    fetchImpl: async (_url, options) => {
      request = { headers: options.headers, body: JSON.parse(options.body) };
      const ids = Object.keys(request.body.questions.decision.criteria);
      return { ok: true, json: async () => ({ model: "jev-1.14.0", usage: { input_tokens: 10, output_tokens: 2 }, answers: { decision: {
        type: "choice", choice: ids[0], confidence: 0.8,
        probabilities: Object.fromEntries(ids.map((id, index) => [id, [0.8, 0.15, 0.05][index]])),
      } } }) };
    },
  });
  assert.equal(request.headers.authorization, "Bearer test-only");
  assert.equal(request.body.model, "typesafe/jev-latest");
  assert.deepEqual(Object.values(request.body.questions.decision.criteria), ["B", "C", "A"]);
  assert.deepEqual(request.body.state, { state: "private state", question: "Choose" });
  assert.equal(result.chosen, "B");
  assert.equal(result.model, "jev-1.14.0");
  assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 2 });
  assert.deepEqual(result.options.map(({ option }) => option), ["A", "B", "C"]);
  assert.deepEqual(result.options.map(({ probability }) => probability), [0.05, 0.8, 0.15]);
  assert.match(result.options[1].reason, /highest score 0.800; runner-up C 0.150/);
});

test("decide rejects malformed provider probabilities without guessing", async () => {
  await assert.rejects(evaluateItem({ state: "s", question: "q", options: ["a", "b"] }, config, {
    fetchImpl: async (_url, options) => {
      const ids = Object.keys(JSON.parse(options.body).questions.decision.criteria);
      return { ok: true, json: async () => ({ model: "jev-1.14.0", usage: { input_tokens: 10, output_tokens: 2 }, answers: { decision: {
        type: "choice", choice: ids[0], confidence: 0.9, probabilities: { [ids[0]]: 0.9, unexpected: 0.1 },
      } } }) };
    },
  }), /malformed choice probabilities/);
});
