import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect, warnLegacyConfig } from "./cli.mjs";
import {
  checkDecisionKey, decisionKeyPath, legacyConfigAvailable, normalizeDecisionKey,
  readUserConfig, userConfigDirectory, validateDecisionEndpoint,
} from "./config-source.mjs";

export { validateDecisionEndpoint };

const DEFAULT_OPTIONS = ["prune", "ignore", "reply", "prioritize"];

function validateItems(value) {
  const items = Array.isArray(value) ? value : [value];
  if (!items.length) throw new Error("request must contain at least one item");
  return items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        typeof item.state !== "string" || typeof item.question !== "string") {
      throw new Error(`item ${index + 1} must have string state and question`);
    }
    const options = item.options ?? DEFAULT_OPTIONS;
    if (!Array.isArray(options) || !options.length || options.length > 255 ||
        options.some((option) => typeof option !== "string" || !option.trim()) ||
        new Set(options).size !== options.length) {
      throw new Error(`item ${index + 1} options must be distinct, nonblank strings (1–255)`);
    }
    return { state: item.state, question: item.question, options };
  });
}

export function readLegacyDecisionConfig(file, home) {
  inspect(file, home);
  warnLegacyConfig(file);
  let descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : fs.constants.O_NONBLOCK));
  } catch {
    throw new Error(`${file}: could not open legacy decision config`);
  }
  let config;
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`${file}: legacy decision config must be a regular file`);
    if (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw new Error(`${file}: legacy decision config must be owned by the current user and private (mode 0600)`);
    }
    try { config = JSON.parse(fs.readFileSync(descriptor, "utf8")); }
    catch { throw new Error(`${file}: invalid legacy decision JSON`); }
  } finally {
    fs.closeSync(descriptor);
  }
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      typeof config.endpoint !== "string" || typeof config.model !== "string" ||
      typeof config.api_key !== "string") {
    throw new Error(`${file}: legacy decision config requires endpoint, model, and api_key strings`);
  }
  let endpoint;
  try { endpoint = validateDecisionEndpoint(config.endpoint); }
  catch (error) { throw new Error(`${file}: ${error.message}`); }
  if (!config.model.trim() || config.model.includes("\0")) throw new Error(`${file}: decision config model must be nonblank`);
  return { endpoint, model: config.model, apiKey: normalizeDecisionKey(config.api_key, file) };
}

export function readDecisionConfig(selectedHome) {
  const home = selectedHome ?? os.homedir();
  const directory = userConfigDirectory(selectedHome);
  const user = readUserConfig(directory, home);
  const decide = user?.data.decide;
  if (decide) {
    if (!decide.endpoint || !decide.model) throw new Error(`${user.file}: decide requires endpoint and model`);
    return { endpoint: decide.endpoint, model: decide.model,
      apiKey: checkDecisionKey(decisionKeyPath(directory, decide), { read: true }) };
  }
  const legacy = path.join(home, ".config", "agent-workbench", "decide.json");
  if (legacyConfigAvailable(home, legacy)) return readLegacyDecisionConfig(legacy, home);
  throw new Error(`${path.join(directory, "config.yml")}: configure decide.endpoint and decide.model`);
}

function shuffled(items, draw = Math.random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(draw() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export async function evaluateItem(item, config, { fetchImpl = fetch, draw = Math.random } = {}) {
  const presented = shuffled(item.options, draw);
  const identities = presented.map((option) => ({ id: crypto.randomUUID(), option }));
  const criteria = Object.fromEntries(identities.map(({ id, option }) => [id, option]));
  let response;
  try {
    response = await fetchImpl(config.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        state: { state: item.state, question: item.question },
        questions: { decision: {
          type: "choice",
          instructions: item.question,
          criteria,
        } },
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error("decision provider request failed");
  }
  if (!response.ok) throw new Error(`decision provider returned HTTP ${response.status}`);
  let body;
  try { body = await response.json(); } catch { throw new Error("decision provider returned invalid JSON"); }
  const answer = body?.answers?.decision;
  if (!body || typeof body.model !== "string" || !body.usage ||
      !Number.isInteger(body.usage.input_tokens) || !Number.isInteger(body.usage.output_tokens) ||
      !answer || answer.type !== "choice" || typeof answer.choice !== "string" ||
      !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1 ||
      !answer.probabilities || typeof answer.probabilities !== "object" || Array.isArray(answer.probabilities)) {
    throw new Error("decision provider returned an invalid choice answer");
  }
  const ids = identities.map(({ id }) => id);
  const probabilities = answer.probabilities;
  if (!ids.includes(answer.choice) ||
      Object.keys(probabilities).length !== ids.length || ids.some((id) =>
        !Number.isFinite(probabilities[id]) || probabilities[id] < 0 || probabilities[id] > 1) ||
      Math.abs(ids.reduce((sum, id) => sum + probabilities[id], 0) - 1) > 0.05 ||
      probabilities[answer.choice] !== Math.max(...ids.map((id) => probabilities[id]))) {
    throw new Error("decision provider returned malformed choice probabilities");
  }
  const ranked = identities.map(({ id, option }) => ({ id, option, probability: probabilities[id] }))
    .sort((a, b) => b.probability - a.probability);
  const chosen = identities.find(({ id }) => id === answer.choice).option;
  const runner = ranked.find(({ option }) => option !== chosen);
  return {
    model: body.model,
    usage: { input_tokens: body.usage.input_tokens, output_tokens: body.usage.output_tokens },
    chosen,
    options: item.options.map((option) => {
      const row = ranked.find((entry) => entry.option === option);
      const reason = option === chosen
        ? `highest score ${row.probability.toFixed(3)}${runner ? `; runner-up ${runner.option} ${runner.probability.toFixed(3)}` : ""}`
        : `score ${row.probability.toFixed(3)}; chosen ${chosen} ${probabilities[answer.choice].toFixed(3)}`;
      return { option, probability: row.probability, reason };
    }),
  };
}

export async function runDecide(home, input = process.stdin, output = process.stdout, errorOutput = process.stderr) {
  try {
    let raw = "";
    for await (const chunk of input) raw += chunk;
    let request;
    try { request = JSON.parse(raw); } catch { throw new Error("stdin must contain one JSON item or an array of items"); }
    const items = validateItems(request);
    const config = readDecisionConfig(home);
    const results = [];
    for (const item of items) results.push(await evaluateItem(item, config));
    output.write(JSON.stringify(results) + "\n");
    return 0;
  } catch (error) {
    errorOutput.write(`awb decide: ${error.message}\n`);
    return 1;
  }
}
