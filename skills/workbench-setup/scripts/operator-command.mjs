// Interpret the policy-sensitive part of AWB's argv. The caller handles the
// shell or package manager, and ordinary AWB commands keep their own parsers.
export const WORKBENCH_VALUE_OPTIONS = new Map([
  ["--home", "home"], ["--skills-cmd", "skillsCmd"], ["--cwd", "cwd"], ["--workspace", "workspace"],
]);
export const WORKBENCH_BOOLEAN_OPTIONS = new Map([
  ["--json", "json"], ["--verbose", "verbose"], ["--antigravity", "antigravity"],
]);
const SETUP_COMMANDS = new Set(["setup", "install", "update", "uninstall", "trust"]);
const HELP_FLAGS = new Set(["--help", "-h"]);
export const IDENTITY_MODES = Object.freeze(["legacy", "shadow", "roster"]);
export const modeHelp = "Usage: awb mode <legacy|shadow> [--home HOME]";
const invalid = { kind: "invalid" };
const help = (topic) => ({ kind: "help", topic });
const protectedCommand = (word) => word === "rules" || word === "mode" || word === "upgrade" || SETUP_COMMANDS.has(word);

export function workbenchThermalArgs(argv) {
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index];
    if (word === "ops" && argv[index + 1] === "thermal") return argv.slice(index + 2);
    if (WORKBENCH_BOOLEAN_OPTIONS.has(word)) continue;
    const [flag] = word.split("=", 1);
    if (!WORKBENCH_VALUE_OPTIONS.has(flag)) return;
    if (flag === word) index++;
  }
}

export function parseRulesTest(args) {
  const options = new Map();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!["--action", "--fixture", "--repo", "--facts", "--show-origin"].includes(flag)) throw new Error("unknown option");
    if (options.has(flag)) throw new Error(`${flag} may be supplied only once`);
    if (flag === "--show-origin") {
      options.set(flag, true);
      continue;
    }
    if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`${flag} requires a value`);
    options.set(flag, args[++index]);
  }
  if (!options.has("--action")) throw new Error("--action is required");
  if (!options.has("--repo")) throw new Error("--repo is required");
  if (options.has("--fixture")) {
    if (options.get("--fixture") !== "demo") throw new Error("--fixture must be demo");
    if (options.has("--facts") || options.has("--show-origin")) throw new Error("--facts and --show-origin apply only to typed rules");
  }
  let facts;
  try {
    facts = JSON.parse(options.get("--facts") ?? "{}");
  } catch {
    throw new Error("--facts must contain a JSON object");
  }
  if (facts === null || typeof facts !== "object" || Array.isArray(facts)) throw new Error("facts must be a record");
  return { options, facts };
}

function rulesCommand(args, home, json) {
  const [operation, ...rest] = args;
  if (operation === undefined || (rest.length === 0 && (operation === "help" || HELP_FLAGS.has(operation)))) {
    return help("rules");
  }
  if (operation === "test") {
    if (rest.length === 1 && HELP_FLAGS.has(rest[0])) return help("rules test");
    try {
      return { kind: "test", ...parseRulesTest(rest) };
    } catch (error) {
      return { ...invalid, testError: error.message };
    }
  }
  if (operation !== "list" && operation !== "show") return invalid;
  const positional = rest.filter((word) => word !== "--json" && !HELP_FLAGS.has(word));
  const helpCount = rest.filter((word) => HELP_FLAGS.has(word)).length;
  const jsonCount = rest.length - positional.length - helpCount;
  const id = positional[0];
  if (helpCount > 1 || jsonCount > 1 || positional.length > (operation === "show" ? 1 : 0) ||
      (id !== undefined && (!id || id.startsWith("-")))) return invalid;
  if (helpCount) return help("rules");
  if (operation === "show" && id === undefined) return invalid;
  return { kind: "inventory", operation, id, home, json: json || jsonCount === 1 };
}

export function interpretWorkbenchCommand(argv, isDynamic = () => false) {
  let command;
  let mode;
  let home;
  let json = false;
  let wantsHelp = false;
  let workspace = false;
  let antigravity = false;
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index];
    if (isDynamic(word)) return invalid;
    const equals = word.indexOf("=");
    const option = equals === -1 ? word : word.slice(0, equals);
    if (WORKBENCH_VALUE_OPTIONS.has(option)) {
      const value = equals === -1 ? argv[++index] : word.slice(equals + 1);
      if (!value) return invalid;
      // A literal --help in a value position is a path or command value.
      if (option === "--home") home = value;
      if (option === "--workspace") workspace = true;
    } else if (HELP_FLAGS.has(word)) {
      wantsHelp = true;
    } else if (WORKBENCH_BOOLEAN_OPTIONS.has(word)) {
      if (word === "--json") json = true;
      if (word === "--antigravity") antigravity = true;
    } else if (word === "--from-setup") {
      if (command !== "install") return invalid;
    } else if (command) {
      if (command !== "mode" || mode !== undefined || !IDENTITY_MODES.includes(word)) return invalid;
      mode = word;
    } else if (word === "help") {
      const [topic, subtopic, ...extra] = argv.slice(index + 1);
      if (topic === undefined) return help();
      if (isDynamic(topic)) return invalid;
      if (!protectedCommand(topic)) return null;
      if (topic === "rules" && subtopic === "test" && extra.length === 0) return help("rules test");
      return subtopic === undefined ? help(topic) : invalid;
    } else if (word === "rules") {
      if (wantsHelp) return index === argv.length - 1 ? help("rules") : invalid;
      return rulesCommand(argv.slice(index + 1), home, json);
    } else if (word === "upgrade") {
      const args = argv.slice(index + 1);
      if (json || workspace || antigravity || args.some(isDynamic)) return invalid;
      if (wantsHelp) return args.length ? invalid : help("upgrade");
      if (args.length === 1 && HELP_FLAGS.has(args[0])) return help("upgrade");
      return { kind: "mutation", topic: "upgrade" };
    } else if (protectedCommand(word)) {
      command = word;
    } else if (word.startsWith("-")) {
      return argv.slice(index + 1).some((arg) => protectedCommand(arg) || isDynamic(arg)) ? invalid : null;
    } else return null;
  }
  if (wantsHelp || argv.length === 0) return help(command);
  if (command === "mode" && mode === undefined) return invalid;
  if (command && workspace && (!antigravity || !["install", "uninstall"].includes(command))) return invalid;
  return command ? { kind: "mutation" } : null;
}

export function invalidWorkbenchCommand({ testError }) {
  return testError ? `awb rules test: ${testError}\n\n${rulesTestHelp}`
    : "awb: invalid policy, setup, or identity mode command. Use awb help or awb rules --help.";
}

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
