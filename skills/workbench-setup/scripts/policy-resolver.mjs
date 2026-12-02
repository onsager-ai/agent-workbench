import { isMap, isScalar, isSeq } from "../vendor/yaml/index.js";
import { loadRepositoryConfigWithDocument, RepositoryConfigError } from "./repository-config.mjs";

const decisions = new Map([["allow", 0], ["ask", 1], ["deny", 2]]);

function fail(file, message, node, lines) {
  const position = node?.range ? lines.linePos(node.range[0]) : undefined;
  throw new RepositoryConfigError(file, message, { position });
}

function scalarKey(node) {
  return isScalar(node) && typeof node.value === "string" ? node.value : null;
}

function mappingEntries(node) {
  return new Map(node.items.map(({ key, value }) => [scalarKey(key), { key, value }]));
}

function ensureKeys(file, mapping, allowed, lines, label) {
  for (const { key } of mapping.items) {
    const name = scalarKey(key);
    if (!allowed.has(name)) {
      const detail = name === "exceptions" ? "exceptions are user-only" : `unknown ${label} key ${String(name)}`;
      fail(file, detail, key, lines);
    }
  }
}

function requireUserLayer(userLayer) {
  if (!userLayer || typeof userLayer !== "object" || !Array.isArray(userLayer.rules) || !userLayer.policy ||
      !Number.isSafeInteger(userLayer.policy.max_auto_rework) || userLayer.policy.max_auto_rework < 0 || userLayer.policy.origin == null) {
    throw new TypeError("userLayer must include rules and an explicit nonnegative policy.max_auto_rework with origin evidence");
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

function userOrigin(value) {
  return value?.origin ?? null;
}

/**
 * Resolve the first repository policy subset over an explicit user layer.
 * User rules are {id, decide, origin, ...}; policy has max_auto_rework and origin.
 * Returned rules retain their user fields and add effective decision provenance.
 */
export function resolveRepositoryPolicy(repositoryRoot, userLayer) {
  const userRules = requireUserLayer(userLayer);
  const loaded = loadRepositoryConfigWithDocument(repositoryRoot);
  const rules = userLayer.rules.map((rule) => ({
    ...rule,
    effective: { decide: rule.decide, origin: userOrigin(rule), reason: "user layer" },
  }));
  const policy = {
    max_auto_rework: userLayer.policy.max_auto_rework,
    origin: userOrigin(userLayer.policy),
    reason: "user layer",
  };
  if (!loaded) return { rules, policy };

  const { file, config, document, lines } = loaded;
  const root = document.contents;
  const rootEntries = mappingEntries(root);
  ensureKeys(file, root, new Set(["version", "rules", "policy"]), lines, "repository configuration");
  const versionNode = rootEntries.get("version")?.value;
  if (!Number.isSafeInteger(config.version) || config.version !== 1) fail(file, "version must be 1", versionNode ?? root, lines);

  const repoRuleEntries = new Map();
  const rulesNode = rootEntries.get("rules")?.value;
  if (rulesNode !== undefined) {
    if (!isSeq(rulesNode) || !Array.isArray(config.rules)) fail(file, "rules must be a sequence", rulesNode, lines);
    for (let index = 0; index < rulesNode.items.length; index++) {
      const node = rulesNode.items[index];
      if (!isMap(node)) fail(file, "each rule must be a mapping", node, lines);
      ensureKeys(file, node, new Set(["id", "decide"]), lines, "rule");
      const entries = mappingEntries(node);
      const idNode = entries.get("id")?.value;
      const id = config.rules[index]?.id;
      if (typeof id !== "string" || !idNode) fail(file, "rule id must be a string", idNode ?? node, lines);
      if (repoRuleEntries.has(id)) fail(file, `duplicate rule id ${id}`, idNode, lines);
      const userRule = userRules.get(id);
      if (!userRule) fail(file, `unknown rule id ${id}`, idNode, lines);
      const decideNode = entries.get("decide")?.value;
      const decide = config.rules[index]?.decide;
      if (!decisions.has(decide)) fail(file, `unsupported decision ${String(decide)}`, decideNode ?? node, lines);
      if (decisions.get(decide) < decisions.get(userRule.decide)) {
        fail(file, `repository decision ${decide} loosens user decision ${userRule.decide}`, decideNode, lines);
      }
      repoRuleEntries.set(id, { decide, node: decideNode });
    }
  }

  for (let index = 0; index < rules.length; index++) {
    const userRule = userLayer.rules[index];
    const override = repoRuleEntries.get(userRule.id);
    if (!override || override.decide === userRule.decide) continue;
    const position = lines.linePos(override.node.range[0]);
    rules[index].effective = {
      decide: override.decide,
      origin: { file, line: position.line, column: position.col },
      reason: `repository policy tightens ${userRule.decide} to ${override.decide}`,
      shadowed: { decide: userRule.decide, origin: userOrigin(userRule) },
    };
  }

  const policyNode = rootEntries.get("policy")?.value;
  if (policyNode !== undefined) {
    if (!isMap(policyNode) || config.policy === null || typeof config.policy !== "object" || Array.isArray(config.policy)) {
      fail(file, "policy must be a mapping", policyNode, lines);
    }
    ensureKeys(file, policyNode, new Set(["max_auto_rework"]), lines, "policy");
    const policyEntries = mappingEntries(policyNode);
    const retryNode = policyEntries.get("max_auto_rework")?.value;
    if (retryNode !== undefined) {
      const retry = config.policy.max_auto_rework;
      if (!Number.isSafeInteger(retry) || retry < 0) fail(file, "max_auto_rework must be a nonnegative integer", retryNode, lines);
      if (retry > userLayer.policy.max_auto_rework) {
        fail(file, "max_auto_rework cannot exceed the explicit user retry limit", retryNode, lines);
      }
      if (retry < userLayer.policy.max_auto_rework) {
        const position = lines.linePos(retryNode.range[0]);
        policy.max_auto_rework = retry;
        policy.origin = { file, line: position.line, column: position.col };
        policy.reason = `repository policy lowers max_auto_rework from ${userLayer.policy.max_auto_rework} to ${retry}`;
        policy.shadowed = { max_auto_rework: userLayer.policy.max_auto_rework, origin: userOrigin(userLayer.policy) };
      }
    }
  }
  return { rules, policy };
}
