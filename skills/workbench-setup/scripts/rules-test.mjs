import { warnLegacyConfig } from "./cli.mjs";
import { resolveRepositoryPolicy } from "./policy-resolver.mjs";
import { loadRepositoryConfigV04, RepositoryConfigError } from "./repository-config.mjs";
import { composeRules, evaluateRules, ruleEffect } from "./typed-rules.mjs";

export const rulesTestHelp = `Usage: awb rules test --action <name> --repo <path> [--facts <json-object>] [--show-origin]
       awb rules test --action <name> --fixture demo --repo <path>

Evaluate one action against the installed distributed rules, local user rules,
and optional .awb.yml at the supplied repository root. This is a dry run only.

Options:
  --action <name>   One exact harness-neutral action name
  --fixture demo    Use the built-in trusted demonstration user layer
  --repo <path>     Git worktree root containing the optional .awb.yml
  --facts <json>    Fact object for the typed rules (default: {})
  --show-origin     Show winning rule locations and their full shadow chains`;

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
export function evaluateActionAtRepository(repositoryRoot, action) {
  const resolvedPolicy = resolveRepositoryPolicy(repositoryRoot, userLayer);
  return evaluateAction(resolvedPolicy, action);
}

export function composeSourceRules(layers, repository = []) {
  try {
    return composeRules({ ...layers, repository: {
      rules: repository.map(({ id, decide }) => ({ id, decide })),
      locations: repository.map(({ origin }) => origin),
    } });
  } catch (error) {
    const failure = error.cause;
    if (!failure) throw error;
    const { layer, index, code } = failure;
    const row = repository[index];
    const origin = layer === "repository"
      ? (code === "unknown-id" ? row.idOrigin : row.origin)
      : layers[layer].locations[index];
    const message = {
      "unknown-id": "unknown rule id",
      "changed-match": "personal rule must preserve its action and conditions",
      "weaker-decision": "decision weaker than the upstream rule",
    }[code];
    throw new RepositoryConfigError(origin.file, message, { position: { line: origin.line, col: origin.column } });
  }
}

function runSourceRulesTest(action, repositoryRoot, options, loadLayers) {
  let facts;
  try {
    facts = JSON.parse(options.get("--facts") ?? "{}");
  } catch {
    throw new Error("--facts must contain a JSON object");
  }
  const repository = loadRepositoryConfigV04(repositoryRoot);
  if (repository) warnLegacyConfig(repository.file);
  const { rules, provenance } = composeSourceRules(loadLayers(), repository?.config.rules);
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

export function runRulesTest(args, loadLayers) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(rulesTestHelp);
    return 0;
  }
  try {
    const options = new Map();
    for (let index = 0; index < args.length; index += 1) {
      const flag = args[index];
      if (!["--action", "--fixture", "--repo", "--facts", "--show-origin"].includes(flag)) throw new Error(`unknown option ${flag}`);
      if (options.has(flag)) throw new Error(`${flag} may be supplied only once`);
      if (flag === "--show-origin") {
        options.set(flag, true);
        continue;
      }
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`${flag} requires a value`);
      options.set(flag, args[++index]);
    }
    const action = options.get("--action");
    if (!action) throw new Error("--action is required");
    const repositoryRoot = options.get("--repo");
    if (!repositoryRoot) throw new Error("--repo is required");
    if (!options.has("--fixture")) return runSourceRulesTest(action, repositoryRoot, options, loadLayers);
    if (options.get("--fixture") !== "demo") throw new Error("--fixture must be demo");
    if (options.has("--facts") || options.has("--show-origin")) throw new Error("--facts and --show-origin apply only to typed rules");

    const result = evaluateActionAtRepository(repositoryRoot, action);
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
