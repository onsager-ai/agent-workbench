import { resolveRepositoryPolicy } from "./policy-resolver.mjs";
import { RepositoryConfigError } from "./repository-config.mjs";
import { composeRepositoryRules, loadRepositoryLayer } from "./shared-config.mjs";
import { composeRules, evaluateRules, ruleEffect } from "./typed-rules.mjs";
import { parseRulesTest, rulesTestHelp } from "./operator-command.mjs";

const dryRunNotice = "Dry run only: this result does not authorize or enforce an action.";

const userLayer = Object.freeze({
  rules: Object.freeze([Object.freeze({
    id: "demo-worker-dispatch",
    action: "worker.dispatch",
    decide: "ask",
    origin: Object.freeze({ file: "built-in demo user layer", line: 1, column: 1 }),
  })]),
  policy: Object.freeze({ origin: Object.freeze({ file: "built-in demo user layer", line: 1, column: 1 }) }),
});

const rank = new Map([["allow", 0], ["ask", 1], ["deny", 2]]);

/** Evaluate exact action matches from a resolved user policy without enforcement. */
export function evaluateAction(resolvedPolicy, action) {
  if (typeof action !== "string" || action.length === 0) throw new TypeError("action must be a nonempty string");
  const matches = resolvedPolicy.rules.filter((rule) => rule.action === action);
  if (matches.length === 0) return { matched: false, action };
  const winner = matches.reduce((current, candidate) => rank.get(candidate.decide) > rank.get(current.decide) ? candidate : current);
  return { matched: true, action, rule: winner };
}

/** Resolve the built-in exact-action demo layer and evaluate it for a repository. */
export function evaluateActionAtRepository(repositoryRoot, action, { policy, ...options } = {}) {
  const resolvedPolicy = resolveRepositoryPolicy(repositoryRoot, {
    ...userLayer, policy: { ...policy, ...userLayer.policy },
  }, options);
  return evaluateAction(resolvedPolicy, action);
}

export function composeSourceRules(layers) {
  try {
    return composeRules(layers);
  } catch (error) {
    if (!error.cause) throw error;
    const { layer, index, code } = error.cause;
    const { file, line, column } = layers[layer].locations[index];
    const message = code === "changed-match" ? "personal rule must preserve its action and conditions"
      : "decision weaker than the upstream rule";
    throw new RepositoryConfigError(file, message, { position: { line, col: column } });
  }
}

function runSourceRulesTest(action, repositoryRoot, options, facts, loadLayers, home) {
  const { layers, policy } = loadLayers(repositoryRoot);
  const upstream = composeSourceRules(layers);
  const repository = loadRepositoryLayer(repositoryRoot, { ...policy, rules: upstream.rules }, { home });
  const { rules, provenance } = repository ? composeRepositoryRules(layers, repository) : upstream;
  const result = evaluateRules(rules, action, facts);
  const { effect, reason } = ruleEffect(result);
  const formatOrigin = ({ layer, file, line, column }) => `${layer} ${file}:${line}:${column}`;
  console.log(`Action: ${action}`);
  console.log(`Decision: ${result.decision}`);
  console.log(`Effect: ${effect}`);
  if (reason) console.log(`Effect reason: ${reason}`);
  for (const match of result.matches ?? []) {
    console.log(`Rule: ${match.id}`);
    console.log(`Rationale: ${match.reason}`);
    if (options.has("--show-origin")) {
      const { origin, shadowed } = provenance[match.id];
      console.log(`Origin: ${formatOrigin(origin)}`);
      for (const older of shadowed) console.log(`Shadowed: ${older.decide} from ${formatOrigin(older.origin)}`);
    }
  }
  console.log(dryRunNotice);
  return 0;
}

export function runRulesTest(args, loadLayers, { home, parsed } = {}) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(rulesTestHelp);
    return 0;
  }
  try {
    const { options, facts } = parsed ?? parseRulesTest(args);
    const action = options.get("--action");
    const repositoryRoot = options.get("--repo");
    if (!options.has("--fixture")) return runSourceRulesTest(action, repositoryRoot, options, facts, loadLayers, home);

    const result = evaluateActionAtRepository(repositoryRoot, action, { home });
    if (!result.matched) {
      console.log(`Unmatched action: ${JSON.stringify(action)} (no rule in fixture '${options.get("--fixture")}')`);
      return 0;
    }
    const { rule } = result;
    const origin = (value) => `${value.file}${value.line ? `:${value.line}:${value.column}` : ""}`;
    console.log(`Action: ${action}`);
    console.log(`Decision: ${rule.decide}`);
    console.log(`Rule: ${rule.id}`);
    console.log(`Rationale: ${rule.reason}`);
    console.log(`Origin: ${origin(rule.origin)}`);
    if (rule.shadowed) console.log(`Shadowed: ${rule.shadowed.decide} from ${origin(rule.shadowed.origin)}`);
    console.log(dryRunNotice);
    return 0;
  } catch (error) {
    console.error(`awb rules test: ${error.message}\n\n${rulesTestHelp}`);
    return 2;
  }
}
