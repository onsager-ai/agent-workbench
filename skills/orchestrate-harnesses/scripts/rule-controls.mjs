const enforce = (id, appliesTo, effect = "deny on match") => ({ id, appliesTo, mode: "enforce", effect });
const observe = (id, appliesTo, configurable = false) => ({
  id, appliesTo, mode: "observe",
  ...(configurable && { supportedModes: ["off", "observe"] }),
});
const advisory = (id, appliesTo, configurable = false) => ({
  id, appliesTo, mode: "advisory",
  ...(configurable && { supportedModes: ["off", "observe", "advisory"] }),
});

// These IDs are shared by the hook, its audit events, and rules list/show.
// Only reporting branches may consult a local mode.
const definitions = {
  protectedBranch: advisory("protected-branch", "local Git"),
  protectedPush: enforce("protected-branch-push", "Git push"),
  protectedReset: enforce("protected-branch-reset", "local Git"),
  forcePush: enforce("force-push", "Git push"),
  protectedConfig: enforce("protected-config-write", "trusted configuration and credentials"),
  operatorRuleControls: enforce("operator-rule-controls", "local rule control changes"),
  polling: observe("github-polling", "shell"),
  githubApiShape: advisory("github-api-shape", "GitHub CLI"),
  githubJqSecret: enforce("github-jq-secret", "GitHub CLI"),
  delegationModel: advisory("delegation-model", "Worker delegation", true),
  delegationTier: advisory("delegation-tier", "Worker delegation", true),
  delegationIsolation: advisory("delegation-isolation", "Worker delegation", true),
  reviewerIsolation: enforce("reviewer-isolation", "read-only Worker delegation"),
  l3Approval: enforce("l3-approval", "delegation and model selection requiring approval"),
  workerConfig: enforce("worker-config", "protected Worker and thread operations"),
  workerConfigUnavailable: observe("worker-config-unavailable", "Worker delegation"),
  workerEffort: advisory("worker-effort", "Worker delegation", true),
  workerSandbox: enforce("worker-sandbox", "shell delegation"),
  threadLaunch: advisory("thread-launch", "thread launch"),
  threadLaunchAuthority: observe("thread-launch-authority", "thread launch"),
  schedule: advisory("schedule", "Manager schedule preferences", true),
  scheduleAuthority: observe("schedule-authority", "Manager scheduling that passes AWB checks", true),
  scheduleScope: enforce("schedule-scope", "schedule ownership and cadence"),
  scheduleDuplicate: enforce("schedule-duplicate", "duplicate schedules"),
  scheduleLoop: enforce("schedule-loop", "scheduled turns"),
  scheduleOverlap: enforce("schedule-overlap", "overlapping scheduled runs"),
  managerWorkLimit: observe("manager-work-limit", "Manager turn call count", true),
  managerEdit: advisory("manager-edit", "routine Manager edits", true),
  managerShellWrite: observe("manager-shell-write", "routine Manager shell writes", true),
  managerSharePath: advisory("manager-share-path", "Manager file transfers"),
  shareSafety: enforce("share-safety", "file transfers"),
  modelOverride: advisory("model-override", "Worker delegation", true),
  inheritedModel: advisory("inherited-model", "Worker delegation", true),
  nativeSubagent: advisory("native-subagent", "Antigravity delegation"),
  managerTurnGrant: enforce("manager-turn-grant", "protected Manager turn grants"),
  browserManager: advisory("browser-manager", "browser use outside a Manager turn"),
  browserGrant: enforce("browser-grant", "private browser access"),
  browserProfile: enforce("browser-profile", "private browser profiles"),
  browserEvaluate: enforce("browser-evaluate", "private browser script execution"),
  browserTab: enforce("browser-tab", "browser tab isolation"),
  browserUrl: enforce("browser-url", "private browser navigation"),
  browserProfileSwitch: enforce("browser-profile-switch", "private browser profiles"),
  browserState: enforce("browser-state", "protected browser state"),
  readOnlyWorker: enforce("read-only-worker", "read-only Worker operations"),
  workerSecret: enforce("worker-secret", "secret requests"),
  prWatchTarget: advisory("pr-watch-target", "PR watches"),
  prWatchStatus: advisory("pr-watch-status", "PR watches"),
  workerAutomation: enforce("worker-automation", "Worker and unverified caller scheduling",
    "deny on match for persistence and scheduling, advise on Worker PR watches"),
  workerPersistentAutomation: observe("worker-persistent-automation", "denied Worker persistence"),
  unknownAutomation: observe("unknown-automation", "denied unverified persistence"),
  workerEnvironmentLink: enforce("worker-environment-link", "environment linking"),
  oneShotJob: enforce("one-shot-job", "registered jobs"),
  oneShotState: enforce("one-shot-state", "trusted job and operator configuration"),
  hostJobAdmission: enforce("host-job-admission", "host job admission"),
  policyError: observe("policy-error", "hook diagnostics"),
  nodeRuntime: observe("node-runtime", "hook runtime diagnostics"),
  exceptionState: enforce("exception-state", "exception configuration and claims"),
  chiefInbox: advisory("chief-inbox", "routine inbox communication", true),
  chiefRouting: advisory("chief-routing", "routine inbox routing", true),
  chiefFailover: enforce("chief-routing-failover", "failover sends", "deny if required audit fails"),
  workerSendMode: enforce("worker-send-mode", "Worker messages to Managers"),
  wbMsgFooter: advisory("wb-msg-footer", "communication footer guidance", true),
  antigravityAskQuestion: enforce("antigravity-ask-question", "Antigravity questions during background work"),
  ostromConnect: enforce("ostrom-connect", "Ostrom connection commands"),
  ostromCheckpoint: advisory("ostrom-checkpoint", "Ostrom checkpoint commands"),
  threadObservation: advisory("thread-observation", "thread list and read limits"),
};

export const RULE = Object.fromEntries(Object.entries(definitions).map(([key, rule]) => [key, rule.id]));
export const hookRules = new Map(Object.values(definitions).map((rule) => [rule.id, rule]));
export const ruleControlCommands = ["enable", "disable", "set"];

export function chiefInboxTypedRule(rules) {
  return Array.isArray(rules) ? rules.find((rule) =>
    rule?.id === RULE.chiefInbox && rule.action === "inbox.send" && rule.decide === "deny") : undefined;
}

export function validateRuleModes(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("operator ruleModes must be a mapping");
  }
  for (const [id, mode] of Object.entries(value)) {
    if (!hookRules.get(id)?.supportedModes?.includes(mode)) {
      throw new TypeError("operator ruleModes contains an unknown rule or unsupported mode");
    }
  }
  return new Map(Object.entries(value));
}

export function ruleMode(id, modes) {
  return modes?.get(id) ?? hookRules.get(id)?.mode;
}
