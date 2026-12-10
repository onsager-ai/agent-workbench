import { whichAll } from "./cli.mjs";

export function ruleToolAvailable(tool) {
  return Boolean(process.env.PATH && whichAll(tool).length);
}

export function missingRuleDependencies(policy) {
  const dependencies = [];
  if (policy?.manager_result_checkpoint === "ostrom") {
    dependencies.push({ action: "inbox.send", rule: "policy.manager_result_checkpoint", tool: "ostrom" });
  }
  if (policy?.inbox_intake?.coordinator) {
    dependencies.push({ action: "inbox.send", rule: "policy.inbox_intake", tool: "ostrom" });
  }
  return dependencies.filter(({ tool }) => !ruleToolAvailable(tool));
}

export function ruleDependencyWarning({ action, rule, tool }) {
  return `${action} (${rule}) references ${tool}, which is unavailable on PATH`;
}
