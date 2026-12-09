// Callers supply normalized facts derived by the adapter.
const factValues = new Map([
  ["toChief", new Set([true, false])],
  ["intakeEnabled", new Set([true, false])],
  ["messageKind", new Set(["decision-request", "blocked", "alert", "result", "status", "eta", "progress", "ack", "other"])],
  ["hasFinalFooter", new Set([true, false])],
  ["hasChiefReference", new Set([true, false])],
  ["hasValidEta", new Set([true, false])],
  ["senderRole", new Set(["manager", "worker"])],
  ["sendMode", new Set(["auto", "queue", "steer", "restart"])],
  ["scheduleOperation", new Set(["create", "update", "pause"])],
]);
const actionFacts = new Map([
  ["inbox.send", new Set(["toChief", "intakeEnabled", "messageKind", "hasFinalFooter",
    "hasChiefReference", "hasValidEta", "senderRole", "sendMode"])],
  ["schedule.write", new Set(["senderRole", "scheduleOperation"])],
]);
const strictness = new Map([["allow", 0], ["ask", 1], ["deny", 2]]);

export function normalizeMessageKind(kind) {
  return factValues.get("messageKind").has(kind) ? kind : "other";
}

function isRecord(value) {
  return value !== null && typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function hasFields(value, fields) {
  return isRecord(value) && Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field));
}

function isNonemptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

const choicesFor = (value) => Array.isArray(value) ? value : [value];

export function validateRules(rules) {
  if (!Array.isArray(rules)) throw new TypeError("rules must be a list");
  const ids = new Set();
  for (const [index, rule] of rules.entries()) {
    if (!hasFields(rule, ["id", "action", "when", "decide", "reason"]) ||
        ![rule.id, rule.reason].every(isNonemptyString)) {
      throw new TypeError(`invalid rule at index ${index}: expected id, action, when, decide, and reason`);
    }
    if (ids.has(rule.id)) throw new TypeError(`duplicate rule ID ${rule.id}`);
    ids.add(rule.id);
    const known = actionFacts.get(rule.action);
    if (!known) throw new TypeError(`unknown action in rule ${rule.id}`);
    if (!strictness.has(rule.decide)) throw new TypeError(`unknown decision in rule ${rule.id}`);
    if (!isRecord(rule.when) || Reflect.ownKeys(rule.when).length === 0) {
      throw new TypeError(`rule ${rule.id} when must be a nonempty mapping`);
    }
    for (const fact of Reflect.ownKeys(rule.when)) {
      if (!known.has(fact)) throw new TypeError(`unknown condition fact ${String(fact)} in rule ${rule.id}`);
      const allowed = factValues.get(fact);
      const choices = choicesFor(rule.when[fact]);
      if (choices.length === 0 || [...choices].some((choice) => !allowed.has(choice))) {
        throw new TypeError(`invalid condition value for ${fact} in rule ${rule.id}`);
      }
    }
  }
}

function equivalentConditions(left, right) {
  const conditions = Object.entries(left);
  return conditions.length === Object.keys(right).length && conditions.every(([fact, value]) => {
    if (!Object.hasOwn(right, fact)) return false;
    const leftChoices = new Set(choicesFor(value));
    const rightChoices = new Set(choicesFor(right[fact]));
    return leftChoices.size === rightChoices.size && [...leftChoices].every((choice) => rightChoices.has(choice));
  });
}

function validateRepositoryRules(rules) {
  if (!Array.isArray(rules)) throw new TypeError("repository rules must be a list");
  const ids = new Set();
  for (const [index, rule] of rules.entries()) {
    if (!hasFields(rule, ["id", "decide"]) || !isNonemptyString(rule.id)) {
      throw new TypeError(`invalid repository rule at index ${index}: expected id and decide`);
    }
    if (ids.has(rule.id)) throw new TypeError(`duplicate repository rule ID ${rule.id}`);
    if (!strictness.has(rule.decide)) throw new TypeError(`unknown decision in repository rule ${rule.id}`);
    ids.add(rule.id);
  }
}

// Each layer provides rules and optional, index-aligned { file, line, column }
// locations. Provenance is keyed by ID, with shadowed entries newest first.
export function composeRules({ distributed = {}, personal = {}, repository = {} } = {}) {
  const { rules: distributedRules = [] } = distributed;
  const { rules: personalRules = [] } = personal;
  const { rules: repositoryRules = [] } = repository;
  validateRules(distributedRules);
  validateRules(personalRules);
  validateRepositoryRules(repositoryRules);

  const effective = new Map();
  for (const [layer, rules, locations] of [
    ["distributed", distributedRules, distributed.locations],
    ["personal", personalRules, personal.locations],
    ["repository", repositoryRules, repository.locations],
  ]) {
    for (const [index, rule] of rules.entries()) {
      const previous = effective.get(rule.id);
      if (layer === "repository" && !previous) throw new TypeError(`unknown repository rule ID ${rule.id}`);
      if (previous) {
        const inherited = previous.rule;
        if (layer === "personal" && (rule.action !== inherited.action ||
            !equivalentConditions(rule.when, inherited.when))) {
          throw new TypeError(`personal rule ${rule.id} must preserve its action and conditions`);
        }
        if (strictness.get(rule.decide) < strictness.get(inherited.decide)) {
          throw new TypeError(`${layer} rule ${rule.id} cannot weaken ${inherited.decide} to ${rule.decide}`);
        }
        if (rule.decide === inherited.decide) continue;
      }
      const { file, line, column } = locations?.[index] ?? {};
      effective.set(rule.id, {
        rule: layer === "repository" ? { ...previous.rule, decide: rule.decide } : rule,
        origin: { layer, file, line, column },
        shadowed: previous
          ? [{ decide: previous.rule.decide, origin: previous.origin }, ...previous.shadowed]
          : [],
      });
    }
  }
  return {
    distributedRules: [...distributedRules],
    rules: [...effective.values()].map(({ rule }) => rule),
    provenance: Object.fromEntries([...effective].map(([id, { origin, shadowed }]) => [id, { origin, shadowed }])),
  };
}

// Omit unavailable facts. Return all full matches at the winning strictness,
// and report unresolved rows that could have made the decision stricter.
export function evaluateRules(rules, action, facts = {}) {
  validateRules(rules);
  const known = actionFacts.get(action);
  if (!known) throw new TypeError("unknown action");
  if (!isRecord(facts)) throw new TypeError("facts must be a record");
  for (const fact of Reflect.ownKeys(facts)) {
    if (!known.has(fact)) throw new TypeError(`unknown fact ${String(fact)}`);
    if (!factValues.get(fact).has(facts[fact])) throw new TypeError(`invalid value for fact ${fact}`);
  }
  let decision = "allow";
  let unresolved = 0;
  const matches = [];
  for (const rule of rules) {
    if (rule.action !== action) continue;
    const conditions = Object.entries(rule.when);
    // A false condition rules out the whole row even if another fact is missing.
    if (conditions.some(([fact, value]) => Object.hasOwn(facts, fact) && !choicesFor(value).includes(facts[fact]))) continue;

    const rank = strictness.get(rule.decide);
    if (conditions.some(([fact]) => !Object.hasOwn(facts, fact))) {
      unresolved = Math.max(unresolved, rank);
      continue;
    }
    if (rank < strictness.get(decision)) continue;
    if (rank > strictness.get(decision)) {
      decision = rule.decide;
      matches.length = 0;
    }
    matches.push({ id: rule.id, reason: rule.reason });
  }
  return {
    decision,
    ...(matches.length > 0 && { matches }),
    ...(unresolved > strictness.get(decision) && { missingFacts: true }),
  };
}

// These are proposed effects. Only trusted adapter state can establish prompt
// delivery, and the existing guard decides whether the action may proceed.
export function ruleEffect(result, { approvalBypassed, promptDeliveryProven } = {}) {
  if (result.missingFacts) return { effect: "unenforced", reason: "Required facts are unavailable. The existing guard applies." };
  if (result.decision === "allow") return { effect: "keep-guard", reason: "Rules-layer allow grants no authority. The existing guard applies." };
  if (result.decision === "ask" && (approvalBypassed !== false || promptDeliveryProven !== true)) {
    return { effect: "unenforced", reason: "Human prompt delivery is unproven. The existing guard applies." };
  }
  return { effect: result.decision };
}
