import fs from "node:fs";
import path from "node:path";
import { inspect, workbenchStateDir } from "./cli.mjs";
import { isEscalationAddress } from "./escalate.mjs";

const help = `Usage: awb rules list [--json]
       awb rules show <id> [--json]
       awb rules test --action <name> --repo <path> [options]

List local policy rules or inspect one by ID. Add --json for structured output.
Use awb rules test --help for dry-run options.`;

export const rulesTestHelp = `Usage: awb rules test --action <name> --repo <path> [--facts <json-object>] [--show-origin]
       awb rules test --action <name> --fixture demo --repo <path>

Evaluate one action against the installed distributed rules, local user rules,
and optional .awb/config.yml at the supplied repository root. This is a dry run only.

Options:
  --action <name>   One exact harness-neutral action name
  --fixture demo    Use the built-in trusted demonstration user layer
  --repo <path>     Git worktree root containing the optional .awb/config.yml
  --facts <json>    Fact object for the typed rules (default: {})
  --show-origin     Show winning rule locations and their full shadow chains`;

export const isRulesTestHelp = ([command, flag, ...rest]) =>
  command === "test" && ["--help", "-h"].includes(flag) && rest.length === 0;

// This describes the named checks in policy-hook.mjs. The hook remains the
// authority on matching and applying them. Tests check the shipped IDs for drift.
const catalog = [
  ["antigravity-ask-question", "Antigravity questions", "deny", "Blocks questions when background work can interrupt them or its status is unavailable."],
  ["browser-evaluate", "Bot browser", "deny", "Blocks script evaluation in a bot browser profile."],
  ["browser-grant", "Bot browser", "deny", "Requires a current Manager turn with a matching browser grant."],
  ["browser-manager", "Browser", "advisory", "Flags browser use outside an eligible Manager turn."],
  ["browser-profile", "Bot browser", "deny", "Requires a configured bot browser profile."],
  ["browser-profile-switch", "Bot browser", "deny", "Blocks switching bot profiles within a session."],
  ["browser-state", "Browser", "deny", "Requires a usable browser session and, for bot profiles, a recorded assignment."],
  ["browser-tab", "Browser", "deny", "Requires a fresh tab with explicit options where the browser check applies."],
  ["browser-url", "Bot browser", "deny", "Requires a URL within the profile's allowed HTTPS prefixes."],
  ["chief-inbox", "Inbox sends", "advisory", "Records advice on routine messages, footer admission, or result checkpointing for configured inboxes."],
  ["chief-routing", "Chief inbox sends", "advisory", "Flags senders outside the configured routing policy."],
  ["chief-routing-failover", "Chief inbox failover audit", "deny", "Blocks a failover send if its required audit entry cannot be recorded."],
  ["delegation-isolation", "Worker dispatch", "advisory", "Flags a dispatch outside the selected tier's preferred isolation."],
  ["delegation-model", "Worker dispatch", "advisory", "Flags missing dispatch model details."],
  ["delegation-tier", "Worker dispatch", "advisory", "Flags a mismatch with the configured Worker tiers."],
  ["exception-state", "Installed exceptions", "deny", "Blocks agent writes to exception configuration or claims."],
  ["force-push", "Git pushes", "deny", "Blocks remote history rewrites identified by the protected Git check."],
  ["github-api-shape", "GitHub shell commands", "advisory", "Flags GitHub API commands outside recognized read-only forms."],
  ["github-jq-secret", "GitHub shell commands", "deny", "Blocks GitHub API filters that can read environment or local file inputs."],
  ["github-polling", "GitHub shell commands", "advisory", "Flags GitHub waits and polling."],
  ["host-job-admission", "Local host jobs", "deny", "Requires registered one-shot execution for matching host jobs."],
  ["inherited-model", "Worker dispatch", "advisory", "Flags Worker dispatches whose model cannot be confirmed."],
  ["l3-approval", "Worker dispatch and thread launch", "deny", "Blocks model or tier selections that require an absent approval reference."],
  ["manager-edit", "Manager file edits", "advisory", "Flags matching edits without current-turn approval."],
  ["manager-share-path", "Manager share transfers", "advisory", "Flags share transfers that differ from staging or path guidance."],
  ["manager-shell-write", "Manager shell commands", "advisory", "Flags matching shell writes without current-turn approval."],
  ["manager-turn-grant", "Browser", "deny", "Blocks browser calls when the required session assignment cannot be verified."],
  ["manager-work-limit", "Manager turns", "advisory", "Records when counted calls exceed the per-turn limit."],
  ["model-override", "Worker dispatch", "advisory", "Flags an explicit model that overrides a named Worker's model."],
  ["native-subagent", "Antigravity native subagents", "advisory", "Flags native Antigravity subagent calls."],
  ["node-runtime", "Hook startup", "advisory", "Records an unsupported Node.js version when hook startup fails."],
  ["one-shot-job", "Registered one-shot jobs", "deny", "Requires an eligible Worker, a valid assignment, and a standalone foreground call."],
  ["one-shot-state", "One-shot job state", "deny", "Blocks protected changes to one-shot policy, the registry, or claims."],
  ["ostrom-checkpoint", "Ostrom shell commands", "advisory", "Flags checkpoint commands that do not match the approved form."],
  ["ostrom-connect", "Ostrom shell commands", "deny", "Blocks direct Ostrom connection commands identified by the shell check."],
  ["policy-error", "Hook evaluation", "advisory", "Records errors encountered while evaluating hook policy."],
  ["pr-watch-status", "PR watches", "advisory", "Flags watches on closed PRs, draft PRs watched until merge, or PRs with conflicts."],
  ["pr-watch-target", "PR watches", "advisory", "Flags watches missing an explicit PR or thread target."],
  ["protected-branch", "Local Git operations", "advisory", "Flags local work on protected branches."],
  ["protected-branch-push", "Git pushes", "deny", "Blocks pushes to protected branches or when their destination cannot be verified."],
  ["protected-branch-reset", "Local Git operations", "deny", "Blocks matching resets and forced branch changes that may discard work or rewrite protected history."],
  ["protected-config-write", "Installed configuration", "deny", "Blocks agent writes to credentials, grants, or trusted configuration."],
  ["read-only-worker", "Read-only Worker actions", "deny", "Blocks actions that require write access for an assigned read-only Worker."],
  ["reviewer-isolation", "Worker dispatch", "deny", "Blocks unsupported isolation or sandbox selections for read-only Workers."],
  ["schedule", "Manager scheduling", "advisory", "Flags scheduling that differs from configured preferences or uses native wakeups."],
  ["schedule-authority", "Manager scheduling", "advisory", "Records scheduling authority and operation metadata where available."],
  ["schedule-duplicate", "Manager scheduling", "deny", "Blocks creation or enablement when an equivalent task already exists in the thread."],
  ["schedule-loop", "Manager scheduling", "deny", "Blocks creating, changing, enabling, or triggering a schedule from a scheduled turn."],
  ["schedule-overlap", "Manager scheduling", "deny", "Blocks a manual run while the task has an unfinished run."],
  ["schedule-scope", "Manager scheduling", "deny", "Requires a verified time-based schedule bound to the current environment, project, and thread."],
  ["share-safety", "Share transfers", "deny", "Blocks credential uploads and downloads that would overwrite an existing path."],
  ["thread-launch", "T3 thread launches", "advisory", "Flags launches with missing environment, project, or model details."],
  ["thread-launch-authority", "T3 thread changes", "advisory", "Records the check on thread launch or model changes."],
  ["thread-observation", "T3 thread reads", "advisory", "Flags thread reads or lists outside the configured observation limits."],
  ["unknown-automation", "Persistent automation", "advisory", "Records a persistence attempt by a caller whose Worker identity is unconfirmed."],
  ["wb-msg-footer", "Inbox sends and Manager replies", "advisory", "Flags missing, invalid, or unstamped message footers where applicable."],
  ["worker-automation", "Persistent automation", "deny", "Blocks Workers and unverified callers from creating, changing, enabling, or triggering persistent automation. Pause-only and delete forms are outside this check."],
  ["worker-automation", "Worker PR watches", "advisory", "Records Worker PR-watch calls."],
  ["worker-config", "Worker dispatch and thread changes", "deny", "Blocks protected operations when required Worker configuration or model information cannot be verified."],
  ["worker-config-unavailable", "Worker dispatch and thread changes", "advisory", "Flags missing or unreadable Worker configuration."],
  ["worker-effort", "Worker dispatch", "advisory", "Flags an effort value that overrides the configured preference."],
  ["worker-environment-link", "Environment links", "deny", "Blocks Worker link and unlink requests."],
  ["worker-persistent-automation", "Persistent automation", "advisory", "Records a persistence attempt by a known Worker."],
  ["worker-sandbox", "Codex Worker dispatch", "deny", "Blocks unsafe sandbox or approval options in supported Codex dispatch forms."],
  ["worker-secret", "Secret requests", "deny", "Blocks Worker secret requests."],
  ["worker-send-mode", "Worker inbox sends", "deny", "Requires queue mode for Worker sends to recognized Managers or configured intake."],
];

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, ...keys) => record(value) && Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const inboxAddress = (value) => exactKeys(value, "environment", "thread") && isEscalationAddress(value);

// The hook reads the base policy for inbox sends. Source YAML, profiles and
// repository dry-run layers do not establish the installed inbox mode.
function inboxMode(home) {
  const file = path.join(workbenchStateDir(home), "workers.json");
  const unknown = (cause) => ({ effectiveMode: "unknown", cause });
  let policy;
  try {
    inspect(file, home);
    policy = JSON.parse(fs.readFileSync(file, "utf8"))?.base?.policy;
  } catch (error) {
    if (error.code === "ENOENT") return unknown("Compiled workers.json is missing.");
    if (error instanceof SyntaxError) return unknown("Compiled workers.json contains invalid JSON.");
    return unknown("Compiled workers.json could not be read safely.");
  }
  if (!record(policy)) return unknown("Compiled workers.json has no valid base policy.");
  const { chief_pm: chief, inbox_intake: intake } = policy;
  if (chief !== undefined && !inboxAddress(chief)) {
    return unknown("Compiled workers.json has an invalid inbox destination in base.policy.chief_pm.");
  }
  if (intake !== undefined && intake !== false) {
    if (!exactKeys(intake, "coordinator")) {
      return unknown("Compiled workers.json has an invalid base.policy.inbox_intake shape.");
    }
    const { coordinator } = intake;
    if (!inboxAddress(coordinator)) {
      return unknown("Compiled workers.json has an invalid inbox destination in base.policy.inbox_intake.coordinator.");
    }
    if (!chief) return unknown("Compiled workers.json enables inbox intake without a Chief address.");
    if (chief.environment === coordinator.environment && chief.thread === coordinator.thread) {
      return unknown("Compiled workers.json uses the same address for the Chief and Coordinator.");
    }
  }
  return { effectiveMode: chief ? "advisory" : "inactive" };
}

function describe(rows, home) {
  const rules = new Map();
  for (const [id, scope, supportedMode, expectedEffect] of rows) {
    if (!rules.has(id)) rules.set(id, { id, origin: "policy-hook.mjs", checks: [], approval: "unknown", actualOutcome: "unknown" });
    const mode = id === "chief-inbox"
      ? { modeSource: "workers.json (base.policy)", ...inboxMode(home) }
      : { effectiveMode: supportedMode };
    rules.get(id).checks.push({ scope, supportedMode, ...mode, expectedEffect });
  }
  return [...rules.values()];
}

function printRule(rule) {
  console.log(`${rule.id} (origin: ${rule.origin})`);
  for (const { scope, supportedMode, effectiveMode, expectedEffect, modeSource, cause } of rule.checks) {
    console.log(`  ${scope} — supported ${supportedMode}, effective ${effectiveMode}`);
    if (modeSource) console.log(`    Mode source: ${modeSource}${cause ? ` (${cause})` : ""}`);
    console.log(`    Expected effect: ${expectedEffect}`);
  }
  console.log(`  Approval: ${rule.approval}. Actual outcome: ${rule.actualOutcome}.`);
}

export function runRulesInventory([command, ...args], { home, json = false } = {}) {
  if (isRulesTestHelp([command, ...args])) {
    console.log(rulesTestHelp);
    return 0;
  }
  if (command === undefined || ["help", "--help", "-h"].includes(command) ||
      args.some((arg) => arg === "--help" || arg === "-h")) {
    console.log(help);
    return 0;
  }
  const positionals = args.filter((arg) => arg !== "--json");
  const [id] = positionals;
  if (positionals.some((arg) => arg.startsWith("-")) ||
      !((command === "list" && positionals.length === 0) ||
        (command === "show" && positionals.length === 1))) {
    console.error(`awb rules: expected 'list' or 'show <id>'.\n\n${help}`);
    return 2;
  }
  const rows = id === undefined ? catalog : catalog.filter((row) => row[0] === id);
  if (rows.length === 0) {
    console.error(`awb rules: unknown rule ID ${JSON.stringify(id)}. Run awb rules list for available IDs.`);
    return 2;
  }
  const rules = describe(rows, path.resolve(home));
  if (json || args.includes("--json")) console.log(JSON.stringify(id === undefined ? rules : rules[0], null, 2));
  else for (const rule of rules) printRule(rule);
  return 0;
}
