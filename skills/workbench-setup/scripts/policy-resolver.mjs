import { loadRepositoryLayer } from "./shared-config.mjs";

const decisions = new Map([["allow", 0], ["ask", 1], ["deny", 2]]);

function requireUserLayer(userLayer) {
  if (!userLayer || typeof userLayer !== "object" || !Array.isArray(userLayer.rules) || !userLayer.policy ||
      (userLayer.policy.max_auto_rework !== undefined && (!Number.isSafeInteger(userLayer.policy.max_auto_rework) || userLayer.policy.max_auto_rework < 0)) || userLayer.policy.origin == null) {
    throw new TypeError("userLayer must include rules and policy origin evidence with an optional nonnegative max_auto_rework");
  }
  const ruleIndexes = new Map();
  for (const [index, rule] of userLayer.rules.entries()) {
    if (!rule || typeof rule.id !== "string" || !decisions.has(rule.decide) || rule.origin == null) {
      throw new TypeError("userLayer.rules must contain existing rules with id, decide, and origin evidence");
    }
    if (ruleIndexes.has(rule.id)) throw new TypeError("userLayer contains duplicate rule id");
    ruleIndexes.set(rule.id, index);
  }
  return ruleIndexes;
}

function userOrigin(value) { return value?.origin ?? null; }

/** Resolve repository overrides over an explicit user policy layer. */
export function resolveRepositoryPolicy(repositoryRoot, userLayer, options) {
  const ruleIndexes = requireUserLayer(userLayer);
  const loaded = loadRepositoryLayer(repositoryRoot, { ...userLayer.policy, rules: userLayer.rules }, options);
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

  for (const { rule: { id, decide }, origin } of loaded.overrides) {
    const index = ruleIndexes.get(id);
    const userRule = userLayer.rules[index];
    if (decide === userRule.decide) continue;
    rules[index] = {
      ...rules[index], decide, origin,
      reason: `repository policy tightens ${userRule.decide} to ${decide}`,
      shadowed: { decide: userRule.decide, origin: userOrigin(userRule) },
    };
  }

  for (const { rule, idOrigin: origin } of loaded.additions) {
    rules.push({ ...rule, origin });
  }

  const retry = loaded.policy.max_auto_rework;
  if (retry !== undefined) {
    const { policyOrigin: origin } = loaded;
    const userRetry = userLayer.policy.max_auto_rework;
    if (retry < userRetry) {
      Object.assign(policy, {
        max_auto_rework: retry, origin,
        reason: `repository policy lowers max_auto_rework from ${userRetry} to ${retry}`,
        shadowed: { max_auto_rework: userRetry, origin: userOrigin(userLayer.policy) },
      });
    }
  }
  if (loaded.policy.thread_limits) {
    policy.thread_limits = { ...policy.thread_limits, ...loaded.policy.thread_limits };
  }
  if (loaded.policy.manager_turn_cap_mode !== undefined) {
    policy.manager_turn_cap_mode = loaded.policy.manager_turn_cap_mode;
  }
  return { rules, policy };
}
