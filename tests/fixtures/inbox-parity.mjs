import { evaluateDenyRules } from "./deny-rules.mjs";

const action = "inbox.send";
const chiefKinds = ["decision-request", "blocked", "alert", "result"];
const routineKinds = ["status", "eta", "progress", "ack"];
const kinds = [...chiefKinds, ...routineKinds];
const modesRequiringQueue = ["auto", "steer", "restart"];
const eq = (fact, value) => ({ fact, op: "eq", value });
const oneOf = (fact, value) => ({ fact, op: "in", value });
const deny = (id, reason, ...conditions) => ({ id, action, reason, conditions });

const workerMode = [eq("senderRole", "worker"), oneOf("sendMode", modesRequiringQueue)];
const managerToChief = [eq("senderRole", "manager"), eq("toChief", true)];
const legacyChiefStatus = [...managerToChief, eq("intakeEnabled", false), eq("messageKind", "status")];
const rules = [
  deny("worker-chief-mode", "Workers must explicitly queue sends to the Chief.", eq("toChief", true), ...workerMode),
  deny("worker-intake-mode", "Workers must explicitly queue sends to intake.", eq("intakeEnabled", true), ...workerMode),
  deny("routine-intake", "Record routine updates in the lane record.", eq("intakeEnabled", true), oneOf("messageKind", routineKinds)),
  deny("chief-footer", "The Chief requires a final footer.", ...managerToChief, eq("hasFinalFooter", false)),
  deny("chief-result-reference", "A result must reference a Chief message.", ...managerToChief,
    eq("messageKind", "result"), eq("hasChiefReference", false)),
  deny("legacy-chief-kind", "The Chief does not accept this message kind.", ...managerToChief,
    eq("intakeEnabled", false), oneOf("messageKind", ["eta", "progress", "ack", "other"])),
  deny("queue-chief-kind", "The Chief does not accept this message kind.", ...managerToChief,
    eq("intakeEnabled", true), eq("messageKind", "other")),
  deny("legacy-status-reference", "A status must reference a Chief message.", ...legacyChiefStatus, eq("hasChiefReference", false)),
  deny("legacy-status-eta", "A status must include a valid UTC ETA.", ...legacyChiefStatus, eq("hasValidEta", false)),
];

export function evaluateInboxFixture({ input, chief, intake, localEnvironment, role, messageFacts }) {
  const environment = input.environmentId?.trim() || localEnvironment;
  const matches = (address) => input.threadId.trim() === address.thread && environment === address.environment;
  const toChief = matches(chief);
  // This fact describes the addressed call. An enabled setting does not put peers in intake.
  const intakeEnabled = Boolean(intake?.coordinator && (toChief || matches(intake.coordinator)));
  return evaluateDenyRules(rules, action, {
    toChief,
    intakeEnabled,
    senderRole: role,
    sendMode: input.mode ?? "auto",
    ...messageFacts,
  });
}

export function inboxParityCases(chief, coordinator) {
  const reference = `${chief.thread.slice(-8)}:42`;
  const eta = "2028-02-29T08:00Z";
  const enabled = { coordinator };
  const fixtures = [
    { name: "legacy absent preserves omitted mode and local environment", intake: undefined, kind: "alert", target: { thread: chief.thread }, mode: undefined },
    { name: "legacy false admits a correlated ETA", intake: false, kind: "status", reference, eta,
      messageFacts: { hasChiefReference: true, hasValidEta: true } },
    { name: "legacy false needs an ETA for correlated status", intake: false, kind: "status", reference, denial: "admission",
      messageFacts: { hasChiefReference: true, hasValidEta: false } },
    { name: "legacy false needs a valid ETA for correlated status", intake: false, kind: "status", reference,
      eta: "2027-02-29T08:00Z", denial: "admission", messageFacts: { hasChiefReference: true, hasValidEta: false } },
    { name: "legacy false needs a Chief reference for status", intake: false, kind: "status", eta, denial: "admission",
      messageFacts: { hasChiefReference: false, hasValidEta: true } },
    { name: "legacy false leaves coordinator traffic alone", intake: false, kind: "status", target: coordinator },
    { name: "legacy worker needs an explicit queue", intake: undefined, kind: "alert", role: "worker", mode: undefined, denial: "mode" },
    { name: "Chief admits a decision request with omitted mode", kind: "decision-request", mode: undefined, forwardMode: "queue" },
    { name: "Chief admits a blocker", kind: "blocked", forwardMode: "queue" },
    { name: "Chief admits an alert", kind: "alert", forwardMode: "queue" },
    { name: "Chief needs a final footer", kind: "alert", afterFooter: "\nMore body.", denial: "admission",
      messageFacts: { hasFinalFooter: false } },
    { name: "Chief admits a correlated result", kind: "result", reference, forwardMode: "queue",
      messageFacts: { hasChiefReference: true } },
    { name: "Chief needs a result reference", kind: "result", denial: "admission",
      messageFacts: { hasChiefReference: false } },
    { name: "Chief needs its own result reference", kind: "result", reference: "peer:42", denial: "admission",
      messageFacts: { hasChiefReference: false } },
    { name: "Chief denies a missing footer", denial: "admission" },
    { name: "Chief denies another footer kind", kind: "request", denial: "admission" },
    { name: "coordinator queues an unfooted send", target: coordinator, forwardMode: "queue" },
    { name: "intake denies correlated status with ETA", kind: "status", reference, eta, denial: "routine" },
    { name: "intake denies ETA kind", kind: "eta", target: coordinator, denial: "routine" },
    { name: "intake denies progress", kind: "progress", denial: "routine" },
    { name: "intake denies acknowledgment", kind: "ack", target: coordinator, denial: "routine" },
    { name: "Chief thread in another environment keeps its mode", kind: "status", target: { ...chief, environment: "another-env" } },
    { name: "coordinator thread in another environment keeps its mode", kind: "status", target: { ...coordinator, environment: "another-env" } },
    { name: "worker cannot omit mode for the Chief", kind: "alert", role: "worker", mode: undefined, denial: "mode" },
    { name: "worker cannot steer the coordinator", kind: "alert", role: "worker", target: coordinator, denial: "mode" },
    { name: "worker mode is checked before routine intake", kind: "status", role: "worker", denial: "mode" },
    { name: "explicit queue still denies routine worker intake", kind: "status", role: "worker", mode: "queue", denial: "routine" },
    { name: "worker may queue an unfooted send to the Chief", role: "worker", mode: "queue" },
  ];
  return fixtures.map((fixture) => {
    const { target = chief, kind, reference, eta, afterFooter = "" } = fixture;
    const mode = Object.hasOwn(fixture, "mode") ? fixture.mode : "steer";
    const footer = kind ? `\n\n-- WB_MSG kind=${kind}${reference ? ` re=${reference}` : ""}${eta ? ` eta=${eta}` : ""}` : "";
    return {
      ...fixture,
      role: fixture.role ?? "manager",
      intake: Object.hasOwn(fixture, "intake") ? fixture.intake : enabled,
      // Facts describe the authored example. The hook reads only the raw message below.
      messageFacts: {
        messageKind: kinds.includes(kind) ? kind : "other",
        hasFinalFooter: Boolean(kind),
        ...fixture.messageFacts,
      },
      input: {
        threadId: target.thread,
        ...(target.environment !== undefined && { environmentId: target.environment }),
        ...(mode !== undefined && { mode }),
        message: `Fixture message.${footer}${afterFooter}`,
      },
    };
  });
}
