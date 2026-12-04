import { resolveRepositoryPolicy } from "./policy-resolver.mjs";

export const rulesTestHelp = `Usage: awb rules test --action <name> --fixture demo --repo <path>

Evaluate one exact action against the trusted in-memory demo user layer and the
optional .awb.yml at the supplied repository root. This is a dry run only.

Options:
  --action <name>   One exact harness-neutral action name
  --fixture demo    Use the built-in trusted demonstration user layer
  --repo <path>     Repository root containing the optional .awb.yml`;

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
  return { resolvedPolicy, result: evaluateAction(resolvedPolicy, action) };
}

export function runRulesTest(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(rulesTestHelp);
    return 0;
  }
  try {
    const options = new Map();
    for (let index = 0; index < args.length; index += 1) {
      const flag = args[index];
      if (!["--action", "--fixture", "--repo"].includes(flag)) throw new Error(`unknown option ${flag}`);
      if (options.has(flag)) throw new Error(`${flag} may be supplied only once`);
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`${flag} requires a value`);
      options.set(flag, args[++index]);
    }
    const action = options.get("--action");
    if (!action) throw new Error("--action is required");
    if (options.get("--fixture") !== "demo") throw new Error("--fixture demo is required");
    const repositoryRoot = options.get("--repo");
    if (!repositoryRoot) throw new Error("--repo is required");

    const { result } = evaluateActionAtRepository(repositoryRoot, action);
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
    console.log("Dry run only: this result does not authorize or enforce an action.");
    return 0;
  } catch (error) {
    console.error(`awb rules test: ${error.message}\n\n${rulesTestHelp}`);
    return 2;
  }
}
