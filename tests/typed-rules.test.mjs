import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateRules, ruleEffect, validateRules } from "../skills/workbench-setup/scripts/typed-rules.mjs";

const send = "inbox.send";
const schedule = "schedule.write";
const routine = {
  id: "intake-routine-updates",
  action: send,
  reason: "Record routine updates in the activity log.",
  decide: "deny",
  when: { intakeEnabled: true, messageKind: ["status", "eta", "progress", "ack"] },
};
const queue = {
  id: "worker-needs-explicit-queue",
  action: send,
  reason: "Workers must explicitly queue sends to the Chief.",
  decide: "deny",
  when: { toChief: true, senderRole: "worker", sendMode: ["auto", "steer", "restart"] },
};
const workerSchedule = {
  id: "worker-schedule-write",
  action: schedule,
  reason: "Workers may only pause schedules.",
  decide: "deny",
  when: { senderRole: "worker", scheduleOperation: ["create", "update"] },
};

function reverseRules(rules) {
  return rules.toReversed().map((rule) => ({
    ...rule,
    when: Object.fromEntries(Object.entries(rule.when).reverse().map(([fact, value]) =>
      [fact, Array.isArray(value) ? value.toReversed() : value])),
  }));
}

test("inbox and worker queue decisions are independent of rule, condition, and value order", () => {
  const rules = [routine, queue];
  const queuedRequest = {
    toChief: true, intakeEnabled: true, messageKind: "decision-request", senderRole: "worker", sendMode: "queue",
  };
  const cases = [
    [queuedRequest, []],
    [{ ...queuedRequest, sendMode: "auto" }, [queue]],
    [{ ...queuedRequest, messageKind: "progress" }, [routine]],
    [{ ...queuedRequest, messageKind: "progress", sendMode: "steer" }, [routine, queue]],
    [{ ...queuedRequest, messageKind: "progress", intakeEnabled: false }, []],
  ];
  for (const [facts, matchingRules] of cases) {
    const expected = matchingRules.length > 0
      ? { decision: "deny", matches: matchingRules.map(({ id, reason }) => ({ id, reason })) }
      : { decision: "allow" };
    const original = evaluateRules(rules, send, facts);
    const reversed = evaluateRules(reverseRules(rules), send, Object.fromEntries(Object.entries(facts).reverse()));
    assert.deepEqual(original, expected);
    assert.equal(reversed.decision, expected.decision);
    assert.deepEqual(new Set(reversed.matches), new Set(expected.matches));
  }
});

test("schedule fixtures deny worker creates and updates", () => {
  const rules = [routine, queue, workerSchedule];
  for (const scheduleOperation of ["create", "update", "pause"]) {
    const decision = evaluateRules(rules, schedule, { senderRole: "worker", scheduleOperation });
    assert.equal(decision.decision, scheduleOperation === "pause" ? "allow" : "deny");
  }
  assert.deepEqual(evaluateRules(rules, schedule, { senderRole: "manager", scheduleOperation: "create" }),
    { decision: "allow" });
});

test("unavailable facts only affect rules that can still match", () => {
  const workerSend = { toChief: true, senderRole: "worker", sendMode: "auto" };
  const cases = [
    [[], send, {}, { decision: "allow" }],
    [[routine], send, { intakeEnabled: true }, { decision: "allow", missingFacts: true }],
    [[routine], send, { intakeEnabled: false }, { decision: "allow" }],
    [[routine], schedule, {}, { decision: "allow" }],
    [[routine, queue], send, workerSend, { decision: "deny", matches: [{ id: queue.id, reason: queue.reason }] }],
  ];
  for (const [rules, action, facts, expected] of cases) {
    const result = evaluateRules(rules, action, facts);
    assert.deepEqual(result, expected);
    assert.deepEqual(evaluateRules(reverseRules(rules), action, facts), expected);
    if (expected.missingFacts) assert.equal(ruleEffect(result).effect, "unenforced");
  }
});

test("invalid definitions and supplied facts are rejected", () => {
  const invalidRules = [
    [{ ...routine, id: "" }, /invalid rule/],
    [{ ...routine, action: "other" }, /unknown action/],
    [{ ...routine, reason: "" }, /invalid rule/],
    [{ ...routine, decide: "observe" }, /unknown decision/],
    [{ ...routine, mode: "observe" }, /invalid rule/],
    [{ ...routine, when: null }, /nonempty mapping/],
    [{ ...routine, when: [] }, /nonempty mapping/],
    [{ ...routine, when: {} }, /nonempty mapping/],
    [{ ...routine, when: { mode: "queue" } }, /unknown condition fact/],
    [{ ...routine, when: { scheduleOperation: "create" } }, /unknown condition fact/],
    [{ ...routine, when: { intakeEnabled: "true" } }, /invalid condition value/],
    [{ ...routine, when: { intakeEnabled: { eq: true } } }, /invalid condition value/],
    [{ ...routine, when: { messageKind: "unknown" } }, /invalid condition value/],
    [{ ...routine, when: { messageKind: [] } }, /invalid condition value/],
    [{ ...routine, when: { messageKind: ["status", false] } }, /invalid condition value/],
  ];
  for (const [rule, error] of invalidRules) {
    assert.throws(() => validateRules([workerSchedule, rule]), error);
  }
  assert.throws(() => validateRules([routine, { ...workerSchedule, id: routine.id }]), /duplicate rule ID/);
  assert.throws(() => evaluateRules([routine], send, { kind: "status" }), /unknown fact/);
  assert.throws(() => evaluateRules([routine], send, { intakeEnabled: "true" }), /invalid value for fact/);
  assert.throws(() => evaluateRules([routine], send, { messageKind: undefined }), /invalid value for fact/);
});

const ask = { ...routine, id: "confirm-routine", decide: "ask", reason: "Confirm this send." };
const allow = { ...routine, id: "allow-routine", decide: "allow", reason: "No additional restriction." };
const routineFacts = { intakeEnabled: true, messageKind: "status" };

test("the strictest full match wins and allow always leaves the guard in charge", () => {
  for (const [rules, winner] of [[[routine, ask, allow], routine], [[ask, allow], ask], [[allow], allow]]) {
    const expected = { decision: winner.decide, matches: [{ id: winner.id, reason: winner.reason }] };
    assert.deepEqual(evaluateRules(rules, send, routineFacts), expected);
    assert.deepEqual(evaluateRules(reverseRules(rules), send, routineFacts), expected);
  }
  const defaultEffect = ruleEffect(evaluateRules([], send, routineFacts));
  assert.deepEqual(ruleEffect(evaluateRules([allow], send, routineFacts)), defaultEffect);
  assert.match(defaultEffect.reason, /grants no authority/);

  const partialDeny = evaluateRules([ask, { ...queue, when: { ...queue.when, ...routine.when } }], send, routineFacts);
  assert.equal(partialDeny.decision, "ask");
  assert.equal(ruleEffect(partialDeny, { approvalBypassed: false, promptDeliveryProven: true }).effect, "unenforced");
});

// Fixture inputs represent trusted adapter capability checks, independent of the
// requested tool arguments. These cases do not exercise native prompt delivery.
for (const [adapter, bypassMode] of [
  ["Claude Code", "bypassPermissions"],
  ["Codex", "danger-full-access with approvals set to never"],
  ["Antigravity", "full-access"],
]) {
  test(`${adapter} ask is unenforced in ${bypassMode} or when prompt delivery is unproven`, () => {
    const result = evaluateRules([ask, allow], send, routineFacts);
    assert.equal(result.decision, "ask");
    for (const capability of [
      { approvalBypassed: true, promptDeliveryProven: true },
      { approvalBypassed: false, promptDeliveryProven: false },
      { promptDeliveryProven: true },
    ]) {
      assert.equal(ruleEffect(result, capability).effect, "unenforced");
    }
    assert.equal(ruleEffect(result, { approvalBypassed: false, promptDeliveryProven: true }).effect, "ask");
    assert.equal(ruleEffect(evaluateRules([routine, ask, allow], send, routineFacts)).effect, "deny");
  });
}
