import assert from "node:assert/strict";
import { test } from "node:test";
import { composeRules, evaluateRules, ruleEffect, validateRules } from "../skills/workbench-setup/scripts/typed-rules.mjs";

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

function locatedRules(file, rules) {
  return { rules, locations: rules.map((_, index) => ({ file, line: index + 1, column: 1 })) };
}

test("distributed-only composition preserves evaluation and guard effects", () => {
  const rules = [allow, ask, queue, workerSchedule];
  const composed = composeRules({ distributed: locatedRules("base.yml", rules) });
  assert.deepEqual(composed.distributedRules, rules);
  assert.deepEqual(composed.rules, rules);
  for (const [action, facts] of [
    [send, { intakeEnabled: false }],
    [send, { ...routineFacts, toChief: false }],
    [send, routineFacts],
    [schedule, { senderRole: "worker", scheduleOperation: "create" }],
  ]) {
    const result = evaluateRules(composed.rules, action, facts);
    const expected = evaluateRules(rules, action, facts);
    assert.deepEqual(result, expected);
    assert.deepEqual(ruleEffect(result), ruleEffect(expected));
  }
});

test("composition freezes independent rule snapshots and provenance", () => {
  const inherited = structuredClone(queue);
  const overridden = structuredClone(ask);
  const distributed = locatedRules("base.yml", [inherited, overridden]);
  const repository = locatedRules(".awb.yml", [{ id: overridden.id, decide: "deny" }]);
  const composed = composeRules({ distributed, repository });

  assert.notStrictEqual(composed.rules, composed.distributedRules);
  for (const [index, input] of distributed.rules.entries()) {
    const effective = composed.rules[index];
    const baseline = composed.distributedRules[index];
    assert.notStrictEqual(effective, baseline);
    assert.notStrictEqual(effective, input);
    assert.notStrictEqual(baseline, input);
    assert.notStrictEqual(effective.when, baseline.when);
    const choiceFact = index === 0 ? "sendMode" : "messageKind";
    assert.notStrictEqual(effective.when[choiceFact], baseline.when[choiceFact]);
    assert.throws(() => { effective.when[choiceFact][0] = "changed"; }, TypeError);
    assert.throws(() => { delete baseline.when[choiceFact]; }, TypeError);
  }
  assert.deepEqual(composed.distributedRules, [queue, ask]);
  assert.deepEqual(composed.rules, [queue, { ...ask, decide: "deny" }]);

  const provenance = composed.provenance[overridden.id];
  assert.throws(() => { composed.rules = []; }, TypeError);
  assert.throws(() => { composed.rules.pop(); }, TypeError);
  assert.throws(() => { delete composed.provenance[overridden.id]; }, TypeError);
  assert.throws(() => { provenance.shadowed.pop(); }, TypeError);
  assert.throws(() => { provenance.origin.file = "changed"; }, TypeError);
  assert.throws(() => { provenance.shadowed[0].decide = "allow"; }, TypeError);
  assert.throws(() => { provenance.shadowed[0].origin.line = 99; }, TypeError);

  inherited.when.sendMode[0] = "queue";
  overridden.when.messageKind[0] = "other";
  repository.locations[0].line = 99;
  assert.deepEqual(composed.distributedRules, [queue, ask]);
  assert.deepEqual(composed.rules, [queue, { ...ask, decide: "deny" }]);
  assert.equal(provenance.origin.line, 1);
});

test("composition accepts equivalent conditions and retains all replaced origins", () => {
  const distributed = { file: "base.yml", line: 4, column: 7 };
  const personal = { file: "personal.yml", line: 9, column: 5 };
  const repository = { file: ".awb.yml", line: 3, column: 3 };
  const tightened = {
    ...allow,
    when: { messageKind: ["ack", "progress", "eta", "status", "status"], intakeEnabled: [true] },
    decide: "ask",
    reason: "Confirm routine updates.",
  };
  const personalOnly = { ...ask, id: "personal-only", when: { intakeEnabled: false } };
  const composed = composeRules({
    distributed: { rules: [allow], locations: [distributed] },
    personal: { rules: [tightened, personalOnly], locations: [personal, personal] },
    repository: {
      rules: [{ id: allow.id, decide: "deny" }, { id: personalOnly.id, decide: "deny" }],
      locations: [repository, repository],
    },
  });

  assert.deepEqual(composed.distributedRules, [allow]);
  assert.equal(composed.distributedRules[0].decide, "allow");
  assert.deepEqual(composed.rules, [{ ...tightened, decide: "deny" }, { ...personalOnly, decide: "deny" }]);
  assert.deepEqual(composed.provenance, {
    [allow.id]: {
      origin: { layer: "repository", ...repository },
      shadowed: [
        { decide: "ask", origin: { layer: "personal", ...personal } },
        { decide: "allow", origin: { layer: "distributed", ...distributed } },
      ],
    },
    [personalOnly.id]: {
      origin: { layer: "repository", ...repository },
      shadowed: [{ decide: "ask", origin: { layer: "personal", ...personal } }],
    },
  });
  assert.deepEqual(evaluateRules(composed.rules, send, routineFacts), {
    decision: "deny",
    matches: [{ id: allow.id, reason: tightened.reason }],
  });
  assert.equal(ruleEffect(evaluateRules(composed.rules, send, { intakeEnabled: true })).effect, "unenforced");
});

test("equal decisions preserve the inherited rule and origin", () => {
  const composed = composeRules({
    distributed: locatedRules("base.yml", [routine]),
    personal: locatedRules("personal.yml", [{ ...routine, reason: "Different rationale." }]),
    repository: locatedRules(".awb.yml", [{ id: routine.id, decide: routine.decide }]),
  });
  assert.deepEqual(composed.rules, [routine]);
  assert.deepEqual(composed.provenance[routine.id].origin, {
    layer: "distributed", file: "base.yml", line: 1, column: 1,
  });
  assert.deepEqual(composed.provenance[routine.id].shadowed, []);
});

test("composition rejects unsupported or weaker overrides", () => {
  const distributed = locatedRules("base.yml", [ask]);
  const tightened = { ...ask, decide: "deny" };
  for (const [rule, error] of [
    [{ ...ask, decide: "allow" }, /cannot weaken/],
    [{ ...ask, when: { ...ask.when, messageKind: "status" } }, /preserve its action and conditions/],
    [{ ...workerSchedule, id: ask.id }, /preserve its action and conditions/],
    [{ ...ask, origin: {} }, /invalid rule/],
  ]) {
    assert.throws(() => composeRules({ distributed, personal: locatedRules("personal.yml", [rule]) }), error);
  }
  for (const [rules, error] of [
    [[{ id: ask.id, decide: "ask" }], /cannot weaken deny to ask/],
    [[{ id: "unknown", decide: "deny" }], /unknown repository rule ID/],
    [[{ id: ask.id, decide: "observe" }], /unknown decision/],
    [[{ id: ask.id, decide: "deny", reason: "extra" }], /invalid repository rule/],
    [[{ id: ask.id, decide: "deny" }, { id: ask.id, decide: "deny" }], /duplicate repository rule ID/],
  ]) {
    assert.throws(() => composeRules({
      distributed,
      personal: locatedRules("personal.yml", [tightened]),
      repository: locatedRules(".awb.yml", rules),
    }), error);
  }
});

test("composition rejects malformed or unrecognized layers", () => {
  for (const [layers, error] of [
    [[], /rule layers must be a record/],
    [{ profiles: {} }, /rule layers must be a record/],
    [{ repo: {} }, /rule layers must be a record/],
    [{ distributed: [routine] }, /distributed layer must be a record/],
    [{ personal: null }, /personal layer must be a record/],
    [{ personal: undefined }, /personal layer must be a record/],
    [{ repository: { location: [] } }, /repository layer must be a record/],
  ]) {
    assert.throws(() => composeRules(layers), error);
  }
});

test("composition requires both arrays for each supplied layer", () => {
  const empty = { distributedRules: [], rules: [], provenance: {} };
  assert.deepEqual(composeRules(), empty);
  assert.deepEqual(composeRules({}), empty);
  for (const layer of ["distributed", "personal", "repository"]) {
    for (const value of [{}, { rules: [] }, { locations: [] }]) {
      assert.throws(() => composeRules({ [layer]: value }), /requires both rules and locations arrays/);
    }
    assert.throws(() => composeRules({ [layer]: { rules: undefined, locations: [] } }), /rules must be a list/);
    assert.throws(() => composeRules({ [layer]: { rules: [], locations: undefined } }),
      /locations must have one entry per rule/);
    assert.deepEqual(composeRules({ [layer]: { rules: [], locations: [] } }), empty);
  }
});

test("composition validates provenance even for equal decisions", () => {
  const distributed = locatedRules("base.yml", [routine]);
  assert.throws(() => composeRules({ distributed: { rules: [routine] } }),
    /distributed layer requires both rules and locations arrays/);
  assert.throws(() => composeRules({ distributed, repository: { rules: [{ id: routine.id, decide: "deny" }] } }),
    /repository layer requires both rules and locations arrays/);

  for (const locations of [undefined, null, {}, [], [{ file: "personal.yml", line: 2, column: 3 }, {}]]) {
    assert.throws(() => composeRules({ distributed, personal: { rules: [routine], locations } }),
      /personal locations must have one entry per rule/);
  }
  for (const locations of [
    Array(1),
    [{ file: "personal.yml", line: 2, col: 3 }],
    [{ file: "", line: 2, column: 3 }],
    [{ file: "personal.yml", line: 0, column: 3 }],
    [{ file: "personal.yml", line: 2, column: 1.5 }],
  ]) {
    assert.throws(() => composeRules({ distributed, personal: { rules: [routine], locations } }),
      /invalid personal rule location/);
  }
});

test("composition rejects hidden fields that would disappear when copying rules and locations", () => {
  const hidden = (record, field) => Object.defineProperty(record, field, { enumerable: false });
  const location = { file: "base.yml", line: 4, column: 7 };
  const withoutReason = { ...routine };
  delete withoutReason.reason;
  for (const [rule, origin, error] of [
    [routine, hidden({ ...location }, "column"), /invalid distributed rule location/],
    [hidden({ ...routine }, "reason"), location, /invalid rule/],
    [withoutReason, location, /invalid rule/],
    [{ ...routine, reason: " " }, location, /invalid rule/],
    [{ ...routine, when: hidden({ ...routine.when }, "intakeEnabled") }, location, /nonempty mapping/],
    [{ ...routine, when: { messageKind: hidden(["status"], "0") } }, location, /invalid condition value/],
  ]) {
    assert.throws(() => composeRules({ distributed: { rules: [rule], locations: [origin] } }), error);
  }
});

test("composition rejects invalid facts and malformed choice lists", () => {
  for (const [when, error] of [
    [{ scheduleOperation: "create" }, /unknown condition fact/],
    [{ messageKind: ["unknown"] }, /invalid condition value/],
    [{ messageKind: Array(1) }, /invalid condition value/],
    [{ messageKind: Object.assign(Array(1), { extra: "status" }) }, /invalid condition value/],
  ]) {
    assert.throws(() => composeRules({
      distributed: locatedRules("base.yml", [{ ...routine, when }]),
    }), error);
  }
});

test("composition rejects accessors without invoking them", () => {
  const accessor = (record, field) => Object.defineProperty(record, field, {
    enumerable: true,
    get() { assert.fail(`read accessor ${field}`); },
  });
  const distributed = locatedRules("base.yml", [ask]);
  const repository = locatedRules(".awb.yml", [{ id: ask.id, decide: "deny" }]);
  for (const [layers, error] of [
    [accessor({ distributed }, "distributed"), /rule layers must be a record/],
    [{ distributed: accessor({ ...distributed }, "rules") }, /distributed layer must be a record/],
    [{ distributed: accessor({ ...distributed }, "locations") }, /distributed layer must be a record/],
    [{ distributed: { ...distributed, rules: accessor([ask], "0") } }, /rules must be a list/],
    [{ distributed: locatedRules("base.yml", [accessor({ ...ask }, "reason")]) }, /invalid rule/],
    [{ distributed: locatedRules("base.yml", [accessor({ ...ask }, "when")]) }, /invalid rule/],
    [{ distributed: locatedRules("base.yml", [{ ...ask, when: accessor({ ...ask.when }, "intakeEnabled") }]) },
      /nonempty mapping/],
    [{ distributed: locatedRules("base.yml", [{ ...ask, when: { messageKind: accessor(["status"], "0") } }]) },
      /invalid condition value/],
    [{ distributed: { ...distributed, locations: accessor([...distributed.locations], "0") } },
      /invalid distributed rule location/],
    [{ distributed: { ...distributed, locations: [accessor({ ...distributed.locations[0] }, "column")] } },
      /invalid distributed rule location/],
    [{ distributed, repository: { ...repository, rules: [accessor({ ...repository.rules[0] }, "decide")] } },
      /invalid repository rule/],
  ]) {
    assert.throws(() => composeRules(layers), error);
  }
});

test("composition and evaluation use the captured data rather than reading foreign properties", () => {
  const descriptorsOnly = (value) => new Proxy(value, {
    get(_, key) { assert.fail(`read foreign property ${String(key)}`); },
  });
  const choices = ["status"];
  const when = { intakeEnabled: true, messageKind: descriptorsOnly(choices) };
  const rule = { ...ask, when: descriptorsOnly(when) };
  const location = { file: "base.yml", line: 4, column: 7 };
  const distributed = descriptorsOnly({
    rules: descriptorsOnly([descriptorsOnly(rule)]),
    locations: descriptorsOnly([descriptorsOnly(location)]),
  });
  const composed = composeRules(descriptorsOnly({ distributed }));
  choices[0] = "eta";
  when.intakeEnabled = false;
  rule.reason = "Changed after composition.";
  location.column = 99;

  const original = { ...ask, when: { intakeEnabled: true, messageKind: ["status"] } };
  assert.deepEqual(composed.distributedRules, [original]);
  assert.deepEqual(composed.rules, [original]);
  assert.deepEqual(evaluateRules(composed.rules, send, routineFacts), {
    decision: "ask",
    matches: [{ id: ask.id, reason: ask.reason }],
  });
  assert.deepEqual(composed.provenance[ask.id], {
    origin: { layer: "distributed", file: "base.yml", line: 4, column: 7 },
    shadowed: [],
  });
});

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
