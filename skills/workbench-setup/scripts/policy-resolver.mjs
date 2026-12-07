import { isAlias, isMap, isScalar, isSeq } from "../vendor/yaml/index.js";
import { loadRepositoryConfigWithDocument, RepositoryConfigError } from "./repository-config.mjs";

const decisions = new Map([["allow", 0], ["ask", 1], ["deny", 2]]);

function fail(file, message, node, lines) {
  const position = node?.range ? lines.linePos(node.range[0]) : undefined;
  throw new RepositoryConfigError(file, message, { position });
}

function keyName(node) {
  return isScalar(node) && typeof node.value === "string" ? node.value : null;
}

function mapping(file, node, lines, label) {
  if (isAlias(node) || !isMap(node) || (node.tag && node.tag !== "tag:yaml.org,2002:map" && node.tag !== "tag:yaml.org,2002:set")) {
    fail(file, `${label} must be a mapping`, node, lines);
  }
  if (node.tag === "tag:yaml.org,2002:set") fail(file, `${label} must be an ordinary mapping`, node, lines);
  const entries = new Map();
  for (const pair of node.items) {
    const name = keyName(pair.key);
    if (name === null) fail(file, `${label} keys must be strings`, pair.key, lines);
    if (!pair.value || (isScalar(pair.value) && pair.value.value === null)) {
      fail(file, `${name} must have a value`, pair.key, lines);
    }
    entries.set(name, pair);
  }
  return entries;
}

function scalar(file, node, lines, label) {
  if (isAlias(node) || !isScalar(node) || node.value === null || (node.tag && !node.tag.startsWith("tag:yaml.org,2002:"))) {
    fail(file, `${label} must be a scalar value`, node, lines);
  }
  return node.value;
}

function ensureKeys(file, entries, allowed, lines, label) {
  for (const [name, pair] of entries) {
    if (!allowed.has(name)) {
      const detail = name === "exceptions" ? "exceptions are user-only" : `unknown ${label} key ${name}`;
      fail(file, detail, pair.key, lines);
    }
  }
}

function requireUserLayer(userLayer) {
  if (!userLayer || typeof userLayer !== "object" || !Array.isArray(userLayer.rules) || !userLayer.policy ||
      (userLayer.policy.max_auto_rework !== undefined && (!Number.isSafeInteger(userLayer.policy.max_auto_rework) || userLayer.policy.max_auto_rework < 0)) || userLayer.policy.origin == null) {
    throw new TypeError("userLayer must include rules and policy origin evidence with an optional nonnegative max_auto_rework");
  }
  const rules = new Map();
  for (const rule of userLayer.rules) {
    if (!rule || typeof rule.id !== "string" || !decisions.has(rule.decide) || rule.origin == null) {
      throw new TypeError("userLayer.rules must contain existing rules with id, decide, and origin evidence");
    }
    if (rules.has(rule.id)) throw new TypeError(`userLayer contains duplicate rule id ${rule.id}`);
    rules.set(rule.id, rule);
  }
  return rules;
}

function userOrigin(value) { return value?.origin ?? null; }

/** Resolve repository overrides over an explicit user policy layer. */
export function resolveRepositoryPolicy(repositoryRoot, userLayer) {
  const userRules = requireUserLayer(userLayer);
  const loaded = loadRepositoryConfigWithDocument(repositoryRoot);
  const rules = userLayer.rules.map((rule) => {
    const resolved = { ...rule, decide: rule.decide, origin: userOrigin(rule), reason: "user layer" };
    delete resolved.effective;
    delete resolved.shadowed;
    return resolved;
  });
  const policy = { ...userLayer.policy, origin: userOrigin(userLayer.policy), reason: "user layer" };
  delete policy.effective;
  delete policy.shadowed;
  if (!loaded) return { rules, policy };

  const { file, document, lines } = loaded;
  const root = document.contents;
  const rootEntries = mapping(file, root, lines, "configuration");
  ensureKeys(file, rootEntries, new Set(["version", "rules", "policy"]), lines, "repository configuration");
  const versionPair = rootEntries.get("version");
  if (!versionPair || scalar(file, versionPair.value, lines, "version") !== 1) fail(file, "version must be 1", versionPair?.value ?? root, lines);

  const overrides = new Map();
  const rulesPair = rootEntries.get("rules");
  if (rulesPair) {
    if (isAlias(rulesPair.value) || !isSeq(rulesPair.value) || (rulesPair.value.tag && rulesPair.value.tag !== "tag:yaml.org,2002:seq")) {
      fail(file, "rules must be a sequence", rulesPair.value, lines);
    }
    for (const item of rulesPair.value.items) {
      const fields = mapping(file, item, lines, "rule");
      ensureKeys(file, fields, new Set(["id", "decide"]), lines, "rule");
      const idPair = fields.get("id");
      const id = idPair && scalar(file, idPair.value, lines, "rule id");
      if (typeof id !== "string") fail(file, "rule id must be a string", idPair?.value ?? item, lines);
      if (overrides.has(id)) fail(file, `duplicate rule id ${id}`, idPair.value, lines);
      const userRule = userRules.get(id);
      if (!userRule) fail(file, `unknown rule id ${id}`, idPair.value, lines);
      const decidePair = fields.get("decide");
      const decide = decidePair && scalar(file, decidePair.value, lines, "decision");
      if (!decisions.has(decide)) fail(file, `unsupported decision ${String(decide)}`, decidePair?.value ?? item, lines);
      if (decisions.get(decide) < decisions.get(userRule.decide)) {
        fail(file, `repository decision ${decide} loosens user decision ${userRule.decide}`, decidePair.value, lines);
      }
      overrides.set(id, { decide, node: decidePair.value });
    }
  }

  for (let index = 0; index < rules.length; index++) {
    const userRule = userLayer.rules[index];
    const override = overrides.get(userRule.id);
    if (!override || override.decide === userRule.decide) continue;
    const position = lines.linePos(override.node.range[0]);
    rules[index] = {
      ...rules[index], decide: override.decide,
      origin: { file, line: position.line, column: position.col },
      reason: `repository policy tightens ${userRule.decide} to ${override.decide}`,
      shadowed: { decide: userRule.decide, origin: userOrigin(userRule) },
    };
  }

  const policyPair = rootEntries.get("policy");
  if (policyPair) {
    const fields = mapping(file, policyPair.value, lines, "policy");
    ensureKeys(file, fields, new Set(["max_auto_rework"]), lines, "policy");
    const retryPair = fields.get("max_auto_rework");
    if (retryPair) {
      const retry = scalar(file, retryPair.value, lines, "max_auto_rework");
      if (!Number.isSafeInteger(retry) || retry < 0) fail(file, "max_auto_rework must be a nonnegative integer", retryPair.value, lines);
      if (!Number.isSafeInteger(userLayer.policy.max_auto_rework)) fail(file, "repository retry override requires an explicit user retry limit", retryPair.value, lines);
      if (retry > userLayer.policy.max_auto_rework) fail(file, "max_auto_rework cannot exceed the explicit user retry limit", retryPair.value, lines);
      if (retry < userLayer.policy.max_auto_rework) {
        const position = lines.linePos(retryPair.value.range[0]);
        Object.assign(policy, {
          max_auto_rework: retry,
          origin: { file, line: position.line, column: position.col },
          reason: `repository policy lowers max_auto_rework from ${userLayer.policy.max_auto_rework} to ${retry}`,
          shadowed: { max_auto_rework: userLayer.policy.max_auto_rework, origin: userOrigin(userLayer.policy) },
        });
      }
    }
  }
  return { rules, policy };
}
