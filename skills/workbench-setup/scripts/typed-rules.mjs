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
