// Trusted callers supply normalized facts from this fixture vocabulary.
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

/**
 * Evaluate in-memory fixture rows { id, action, reason, conditions }.
 * Every row denies on a full match. Omit an unavailable fact from the facts record.
 */
export function evaluateDenyRules(rules, action, facts = {}) {
  if (!Array.isArray(rules)) throw new TypeError("rules must be an array");
  if (!isNonemptyString(action)) throw new TypeError("action must be a nonempty string");
  if (!isRecord(facts)) throw new TypeError("facts must be a record");
  for (const fact of Reflect.ownKeys(facts)) {
    const allowed = factValues.get(fact);
    if (!allowed) throw new TypeError(`unknown fact ${String(fact)}`);
    if (!allowed.has(facts[fact])) throw new TypeError(`invalid value for fact ${fact}`);
  }

  const ids = new Set();
  const matches = [];
  let unavailable = false;
  for (const rule of rules) {
    if (!hasFields(rule, ["id", "action", "reason", "conditions"]) ||
        ![rule.id, rule.action, rule.reason].every(isNonemptyString) ||
        !Array.isArray(rule.conditions) || rule.conditions.length === 0) {
      throw new TypeError("invalid deny rule: expected id, action, reason, and a nonempty conditions array");
    }
    if (ids.has(rule.id)) throw new TypeError(`duplicate rule ID ${rule.id}`);
    ids.add(rule.id);

    let mismatch = rule.action !== action;
    let missingFact = false;
    for (const condition of rule.conditions) {
      if (!hasFields(condition, ["fact", "op", "value"])) {
        throw new TypeError(`invalid condition in rule ${rule.id}`);
      }
      const { fact, op, value } = condition;
      if (op !== "eq" && op !== "in") throw new TypeError(`unknown condition operator in rule ${rule.id}`);
      const allowed = factValues.get(fact);
      if (!allowed) throw new TypeError(`unknown condition fact in rule ${rule.id}`);
      const choices = op === "eq" ? [value] : value;
      if (!Array.isArray(choices) || choices.length === 0 ||
          [...choices].some((choice) => !allowed.has(choice))) {
        throw new TypeError(`invalid condition value for ${fact} in rule ${rule.id}`);
      }
      if (!Object.hasOwn(facts, fact)) missingFact = true;
      else if (!choices.includes(facts[fact])) mismatch = true;
    }

    // A false condition rules out the whole row even if another fact is missing.
    if (mismatch) continue;
    if (missingFact) unavailable = true;
    else matches.push({ id: rule.id, reason: rule.reason });
  }

  if (matches.length > 0) return { decision: "deny", matches };
  return { decision: unavailable ? "unavailable" : "allow" };
}
