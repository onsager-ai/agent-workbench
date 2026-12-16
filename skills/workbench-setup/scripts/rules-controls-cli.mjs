import fs from "node:fs";
import path from "node:path";
import { Conflict, inspect, operatorConfigPath, readRuleControls, workbenchStateDir } from "./cli.mjs";
import { rulesFromPolicy, validateRules } from "./typed-rules.mjs";

export const ruleControlsHelp = `Usage: awb rules list [--json]
       awb rules show <id> [--json]
       awb rules enable|disable <id>
       awb rules set <id> <off|observe|advisory|enforce>

Enable restores the shipped mode. Each rule lists its supported changes.
Only use the mutation commands from the local operator's terminal.`;

function installedTypedRules(home) {
  const file = path.join(workbenchStateDir(home), "workers.json");
  try {
    inspect(file, home);
    const rules = rulesFromPolicy(JSON.parse(fs.readFileSync(file, "utf8")).base);
    validateRules(rules);
    return rules;
  } catch {
    return null;
  }
}

function describeRules(home, state, registry) {
  const { chiefInboxTypedRule, hookRules, ruleMode, RULE } = registry;
  const installed = installedTypedRules(home);
  const typed = new Map(installed?.map((rule) => [rule.id, rule]));
  const inboxRule = chiefInboxTypedRule(installed);
  const rows = [...hookRules.values()].map((rule) => {
    const mode = ruleMode(rule.id, state.modes);
    const row = {
      id: rule.id,
      origin: state.modes?.has(rule.id) ? "local operator" : "shipped hook",
      scope: "host",
      applies_to: rule.appliesTo,
      mode,
      effect_on_match: rule.effect ?? (mode === "off" ? "reporting off" : mode),
      supported_modes: rule.supportedModes ?? [],
      approval: "unknown",
      enforced_outcome: "unknown",
    };
    if (rule.id === RULE.chiefInbox) {
      row.typed_input = installed === null ? "unknown" : inboxRule ? "compiled distributed policy" : "legacy hook fallback";
      if (inboxRule) row.typed_decision = inboxRule.decide;
    }
    return row;
  });
  for (const rule of typed.values()) {
    if (hookRules.has(rule.id)) continue;
    rows.push({
      id: rule.id, origin: "compiled distributed policy", scope: "host", applies_to: rule.action,
      mode: "off", effect_on_match: "no live hook adapter", typed_decision: rule.decide, supported_modes: [],
      approval: "unknown", enforced_outcome: "unknown",
    });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id, "en"));
}

export async function runRuleControls(args, { home, json, write }) {
  const registry = await import("../../orchestrate-harnesses/scripts/rule-controls.mjs");
  const { hookRules, ruleControlCommands, validateRuleModes } = registry;
  const [command, ...operands] = args;
  if (ruleControlCommands.includes(command)) {
    if (operands.length !== (command === "set" ? 2 : 1)) throw new Conflict(ruleControlsHelp);
    const [id, requested] = operands;
    const rule = hookRules.get(id);
    const mode = command === "disable" ? "off" : command === "enable" ? rule?.mode : requested;
    if (!rule?.supportedModes?.includes(mode)) throw new Conflict(`unsupported mode change for rule ${JSON.stringify(id)}`);
    if (process.env.T3CODE_THREAD_ID || process.env.CLAUDECODE || process.env.CODEX_THREAD_ID ||
        process.env.COPILOT_AGENT_SESSION_ID || process.env.COPILOT_CLI === "1") {
      throw new Conflict("change local rule controls from the operator's terminal");
    }
    write(operatorConfigPath(home), () => {
      const { config, modes = new Map() } = readRuleControls(home, validateRuleModes);
      modes.set(id, mode);
      return Buffer.from(JSON.stringify({ ...config, ruleModes: Object.fromEntries(modes) }, null, 2) + "\n");
    });
    console.log(`${id}: ${mode}`);
    return 0;
  }
  if (operands.at(-1) === "--json") {
    json = true;
    operands.pop();
  }
  if (!((command === "list" && operands.length === 0) || (command === "show" && operands.length === 1))) {
    throw new Conflict(ruleControlsHelp);
  }
  let state;
  try {
    state = readRuleControls(home, validateRuleModes);
  } catch {
    state = { state: "invalid" };
  }
  const rules = describeRules(home, state, registry);
  const rule = command === "show" ? rules.find(({ id }) => id === operands[0]) : undefined;
  if (command === "show" && !rule) throw new Conflict(`unknown rule ${JSON.stringify(operands[0])}`);
  if (json) {
    console.log(JSON.stringify({ operator_copy: state.state, ...(rule ? { rule } : { rules }) }, null, 2));
  } else {
    console.log(`Operator copy: ${state.state}`);
    for (const row of rule ? [rule] : rules) {
      console.log(`${row.id} | ${row.origin} | ${row.scope} (${row.applies_to}) | ${row.mode} | ${row.effect_on_match} | enforced outcome: ${row.enforced_outcome}`);
    }
    if (rule) {
      console.log(`Supported modes: ${rule.supported_modes.join(", ") || "none"}`);
      console.log(`Approval: ${rule.approval}`);
      if (rule.typed_input) console.log(`Typed input: ${rule.typed_input}`);
      if (rule.typed_decision) console.log(`Typed decision: ${rule.typed_decision}`);
    }
  }
  return 0;
}
