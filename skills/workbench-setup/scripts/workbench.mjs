#!/usr/bin/env node
// Explicit, local global-instruction setup. Node 22.20+.
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { isRulesTestHelp, runRulesInventory } from "./rules-inventory.mjs";

const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 20)) {
  console.error(`awb: Node 22.20 or newer is required (found ${process.versions.node}).`);
  process.exit(1);
}
// Agent Workbench release; tests keep it equal to package.json.
export const RELEASE = "0.3.5";

export const COMMANDS = {
  setup: "Apply distributed setup or refresh an existing installation",
  install: "Apply shared instructions, hooks and settings and regenerate missing or edited workers.json (use --antigravity to include instructions in Antigravity)",
  update: "Update distributed skills, then apply them and regenerate missing or edited workers.json",
  status: "Check setup status (supports --json and --verbose)",
  lanes: "Show open PRs and local worktrees (supports --cwd and --json)",
  trust: "Trust installed Codex policy hooks",
  uninstall: "Remove managed setup while keeping private files",
  workers: "Show effective worker configuration",
  prune: "Remove local worktrees and branches with merged PRs",
  ops: "Run host operations",
  escalate: "Prepare an escalation for the Coordinator or Chief PM",
  share: "Transfer files through a private R2 bucket",
  rules: "Inspect local policy rules or evaluate them in a dry run",
  decide: "Evaluate a decision from JSON on stdin using the configured System One provider",
  triage: "Report local Claude prompt triage",
  version: "Print the installed Agent Workbench version",
  sync: "Fetch and validate the Ostrom lane roster snapshot",
  mode: "Set lane identity mode (legacy or shadow)",
};
export const USAGE = "usage: awb [--home HOME] [--skills-cmd SKILLS_CMD] [--cwd CWD] " +
  `{${Object.keys(COMMANDS).join(",")}}`;

function parseArguments(argv) {
  const options = { home: os.homedir(), skillsCmd: undefined, cwd: process.cwd(), workspace: undefined, command: undefined, json: false, verbose: false, antigravity: false, help: false, helpCommand: undefined };
  const fail = (message) => {
    console.error(`${USAGE}\nawb: error: ${message}`);
    process.exit(2);
  };
  const flags = { "--home": "home", "--skills-cmd": "skillsCmd", "--cwd": "cwd", "--workspace": "workspace" };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--help" || argv[index] === "-h") {
      options.help = true;
      if (options.command) options.helpCommand = options.command;
      continue;
    }
    if (argv[index] === "--json") { options.json = true; continue; }
    if (argv[index] === "--verbose") { options.verbose = true; continue; }
    if (argv[index] === "--from-setup" && options.command === "install") { options.fromSetup = true; continue; }
    if (argv[index] === "--antigravity") { options.antigravity = true; continue; }
    if (argv[index] === "--version" && options.command === undefined) { options.command = "version"; continue; }
    const [flag, inline] = argv[index].startsWith("--") && argv[index].includes("=") ?
      [argv[index].slice(0, argv[index].indexOf("=")), argv[index].slice(argv[index].indexOf("=") + 1)] : [argv[index]];
    if (Object.hasOwn(flags, flag)) {
      const value = inline ?? argv[++index];
      if (value === undefined) fail(`argument ${flag}: expected one argument`);
      options[flags[flag]] = value;
      if (flag === "--home") options.explicitHome = true;
    } else if (flag.startsWith("-")) {
      fail(`unrecognized arguments: ${argv[index]}`);
    } else if (options.command === undefined) {
      options.command = flag;
      if (["ops", "prune", "escalate", "share", "rules", "decide", "triage"].includes(flag)) {
        options.subcommandArgs = argv.slice(index + 1);
        if (flag === "decide" && options.subcommandArgs.some((arg) => arg === "--help" || arg === "-h")) {
          options.help = true;
          options.helpCommand = "decide";
        }
        break;
      }
    } else if (options.command === "help") {
      options.helpCommand = flag;
    } else if (options.command === "mode" && options.subcommandArgs === undefined) {
      options.subcommandArgs = [flag];
    } else {
      fail(`unrecognized arguments: ${flag}`);
    }
  }
  if (options.command === undefined && options.help) return options;
  if (options.command === undefined) fail("the following arguments are required: command");
  if (options.workspace !== undefined && (!options.antigravity || !["install", "uninstall"].includes(options.command))) {
    fail("--workspace requires install or uninstall with --antigravity");
  }
  if (options.command === "help") {
    options.command = undefined;
    options.help = true;
    if (options.helpCommand !== undefined && !Object.hasOwn(COMMANDS, options.helpCommand)) fail(`unknown command '${options.helpCommand}'`);
    return options;
  }
  if (!Object.hasOwn(COMMANDS, options.command)) {
    fail(`argument command: invalid choice: '${options.command}' (choose from ${Object.keys(COMMANDS).map((item) => `'${item}'`).join(", ")})`);
  }
  return options;
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  if (args.help && (args.helpCommand ?? args.command) === "rules") return runRulesInventory([]);
  if (args.command === "rules" && (args.subcommandArgs[0] !== "test" || isRulesTestHelp(args.subcommandArgs))) {
    return runRulesInventory(args.subcommandArgs, { home: args.home, json: args.json });
  }
  const { runWorkbench } = await import("./workbench-runtime.mjs");
  return runWorkbench(args);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((status) => { process.exitCode = status; }).catch((error) => {
    console.error(`awb: ${error.message}`);
    process.exitCode = 1;
  });
}
