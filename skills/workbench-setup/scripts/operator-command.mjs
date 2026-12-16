// Interpret the policy-sensitive part of AWB's argv. The caller handles the
// shell or package manager, and ordinary AWB commands keep their own parsers.
export const WORKBENCH_VALUE_OPTIONS = new Map([
  ["--home", "home"], ["--skills-cmd", "skillsCmd"], ["--cwd", "cwd"], ["--workspace", "workspace"],
]);
const SETUP_COMMANDS = new Set(["setup", "install", "update", "uninstall", "trust"]);
const SETUP_FLAGS = new Set(["--json", "--verbose", "--antigravity", "--from-setup"]);
const HELP_FLAGS = new Set(["--help", "-h"]);
const invalid = { kind: "invalid" };
const help = (topic) => ({ kind: "help", topic });
const protectedCommand = (word) => word === "rules" || SETUP_COMMANDS.has(word);

function rulesCommand(args, home, json) {
  const [operation, ...rest] = args;
  if (operation === undefined || (rest.length === 0 && (operation === "help" || HELP_FLAGS.has(operation)))) {
    return help("rules");
  }
  if (operation === "test") {
    if (rest.length === 1 && HELP_FLAGS.has(rest[0])) return help("rules test");
    return { kind: "test" };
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

export function interpretWorkbenchCommand(argv) {
  let command;
  let home;
  let json = false;
  let wantsHelp = false;
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index];
    const equals = word.indexOf("=");
    const option = equals === -1 ? word : word.slice(0, equals);
    if (WORKBENCH_VALUE_OPTIONS.has(option)) {
      const value = equals === -1 ? argv[++index] : word.slice(equals + 1);
      if (!value) return invalid;
      // A literal --help in a value position is a path or command value.
      if (option === "--home") home = value;
    } else if (HELP_FLAGS.has(word)) {
      wantsHelp = true;
    } else if (SETUP_FLAGS.has(word)) {
      if (word === "--json") json = true;
    } else if (command) {
      return invalid;
    } else if (word === "help") {
      const [topic, subtopic, ...extra] = argv.slice(index + 1);
      if (topic === undefined) return help();
      if (!protectedCommand(topic)) return null;
      if (topic === "rules" && subtopic === "test" && extra.length === 0) return help("rules test");
      return subtopic === undefined ? help(topic) : invalid;
    } else if (word === "rules") {
      if (wantsHelp) return index === argv.length - 1 ? help("rules") : invalid;
      return rulesCommand(argv.slice(index + 1), home, json);
    } else if (SETUP_COMMANDS.has(word)) {
      command = word;
    } else if (word.startsWith("-")) {
      return argv.slice(index + 1).some(protectedCommand) ? invalid : null;
    } else return null;
  }
  if (wantsHelp || argv.length === 0) return help(command);
  return command ? { kind: "mutation" } : null;
}

export const invalidWorkbenchCommand = "awb: invalid policy or setup command. Use awb help or awb rules --help.";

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
