#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { homeEnvironment, NATIVE_SKILLS, notInstalled, npmInvocation, shellSplit } from "../skills/workbench-setup/scripts/cli.mjs";
import { runPrune } from "../skills/workbench-setup/scripts/prune.mjs";
import { runOps } from "../skills/workbench-setup/scripts/ops.mjs";
import { runEscalate } from "../skills/workbench-setup/scripts/escalate.mjs";
import { runShare } from "../skills/workbench-setup/scripts/share.mjs";
import { readUserConfig, selectedPersonalSkill, userConfigDirectory } from "../skills/workbench-setup/scripts/config-source.mjs";
import { runDecide } from "../skills/workbench-setup/scripts/decide.mjs";
import { runTriageReport } from "../skills/workbench-setup/scripts/prompt-triage.mjs";

const commands = ["install", "update", "status", "lanes", "trust", "uninstall", "workers", "ops", "rules", "decide", "sync", "mode"];
const usage = `Usage: awb <command> [options]

Commands:
  setup      Install Agent Workbench skills and apply global setup
  install    Apply or refresh global setup
  update     Update installed skills and setup
  status     Show setup status
  lanes      Show open PRs and local worktrees
  trust      Trust installed Codex policy hooks
  uninstall  Remove managed setup
  workers    Show effective Worker configuration
  prune      Remove local worktrees and branches with merged PRs
  ops        Run host operations
  escalate   Prepare an escalation for the Coordinator or Chief PM
  share      Transfer files through a private R2 bucket
  rules      Evaluate repository policy rules (dry run)
  decide     Evaluate an advisory decision from JSON on stdin
  sync       Fetch and validate the Ostrom lane roster snapshot
  mode       Set lane identity mode (legacy or shadow)
  triage     Report local Claude prompt triage
  version    Show the awb version
  help       Show this help`;

const argv = process.argv.slice(2);
const realHome = path.resolve(os.homedir());
let home = realHome;
let explicitHome = false;
let skillsCmd;
const args = [];
for (let i = 0; i < argv.length; i += 1) {
  if (!args.length && argv[i] === "prune") {
    process.exit(runPrune(argv.slice(i + 1)));
  } else if (!args.length && argv[i] === "escalate") {
    process.exit(runEscalate(argv.slice(i + 1), { home }));
  } else if (!args.length && argv[i] === "share") {
    process.exit(await runShare(argv.slice(i + 1), home));
  } else if (!args.length && argv[i] === "triage") {
    process.exit(runTriageReport(argv.slice(i + 1), home));
  } else if (!args.length && ["ops", "rules"].includes(argv[i])) {
    args.push(...argv.slice(i));
    break;
  } else if (argv[i] === "--home") {
    if (!argv[i + 1]) {
      console.error("awb: --home requires a path");
      process.exit(2);
    }
    home = path.resolve(argv[++i]);
    explicitHome = true;
  } else if (argv[i] === "--skills-cmd") {
    if (!argv[i + 1]) {
      console.error("awb: --skills-cmd requires a command");
      process.exit(2);
    }
    skillsCmd = argv[++i];
  } else {
    args.push(argv[i]);
  }
}

const command = args[0] ?? "help";
if (command === "setup" && (args.includes("--help") || args.includes("-h"))) {
  console.log(`Usage: awb setup [options]

Install Agent Workbench skills and apply global setup.

Options:
  --home <path>          Use a selected home directory
  --skills-cmd <command> Use a skills CLI command instead of npx`);
  process.exit(0);
}
if (command === "version" && (args.includes("--help") || args.includes("-h"))) {
  console.log(`Usage: awb version

Print the awb version.`);
  process.exit(0);
}
if (command === "version" || command === "--version") {
  console.log(JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  process.exit(0);
}
if (command === "decide") {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: awb decide\n\nRead one JSON item or an array from stdin and print advisory choices as JSON.");
    process.exit(0);
  }
  process.exit(await runDecide(explicitHome ? home : undefined));
}

const script = path.join(home, ".agents", "skills", "workbench-setup", "scripts", "workbench.mjs");
const run = (executable, parameters, options = {}) => {
  const result = spawnSync(executable, parameters, { ...options, stdio: "inherit" });
  if (result.error) {
    console.error(`awb: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
};
const runWorkbench = (parameters) => run(process.execPath, [script, ...(explicitHome ? ["--home", home] : []), ...parameters]);

const topic = command === "help" ? args[1] : undefined;
if (command === "ops" || topic === "ops") {
  const opsArgs = topic === "ops" ? ["--help"] : args.slice(1);
  if (!pathExists(script) || opsArgs[0] === "thermal") process.exit(runOps(opsArgs, home));
  if ([undefined, "help", "--help", "-h"].includes(opsArgs[0])) {
    process.exit(runWorkbench(["help", "ops"]));
  }
}

if (command === "help" || command === "--help" || command === "-h") {
  if (topic === "prune") process.exit(runPrune(["--help"]));
  if (topic === "escalate") process.exit(runEscalate(["--help"]));
  if (topic === "share") process.exit(await runShare(["--help"], home));
  if (topic === "triage") process.exit(runTriageReport(["--help"], home));
  if ([...commands, "setup", "version"].includes(topic) && pathExists(script)) {
    process.exit(runWorkbench([topic, "--help"]));
  }
  console.log(usage);
  process.exit(0);
}

if (command === "setup") {
  let skillArgs;
  try {
    skillArgs = skillsCmd ? shellSplit(skillsCmd) : ["npx", "--yes", NATIVE_SKILLS];
  } catch (error) {
    console.error(`awb: ${error.message}`);
    process.exit(2);
  }
  if (!skillArgs.length) {
    console.error("awb: --skills-cmd must name a command");
    process.exit(2);
  }
  let personal;
  try {
    personal = selectedPersonalSkill(home, readUserConfig(userConfigDirectory(explicitHome ? home : undefined), home));
  } catch (error) {
    console.error(`awb: ${error.message}`);
    process.exit(1);
  }
  const [skills, ...prefix] = skillArgs;
  const env = homeEnvironment(home);
  if (home !== realHome) delete env.XDG_STATE_HOME;
  const runSkills = (parameters) => run(...npmInvocation(skills, [...prefix, ...parameters]), { env });
  const result = runSkills([
    "add", "onsager-ai/agent-workbench", "-g", "-a", "codex",
    "-a", "claude-code", "--skill", "*", "-y",
  ]);
  if (result !== 0) process.exit(result);
  const lock = env.XDG_STATE_HOME
    ? path.join(env.XDG_STATE_HOME, "skills", ".skill-lock.json")
    : path.join(home, ".agents", ".skill-lock.json");
  if (personal && pathExists(path.join(home, ".agents", "skills", personal)) && hasLockedPersonalSkill(lock, personal)) {
    const updateResult = runSkills(["update", personal, "-g", "-y"]);
    if (updateResult !== 0) process.exit(updateResult);
  }
  process.exit(runWorkbench(["install", "--from-setup"]));
}

if (!commands.includes(command)) {
  console.error(`awb: unknown command '${command}'\n\n${usage}`);
  process.exit(2);
}
if (!pathExists(script)) {
  console.error(`awb: ${notInstalled(home)}`);
  process.exit(1);
}
process.exit(runWorkbench(args));

function hasLockedPersonalSkill(lock, personal) {
  try {
    const native = JSON.parse(fs.readFileSync(lock, "utf8"));
    const skills = native?.skills;
    if (native?.version !== 3 || !skills || typeof skills !== "object" || Array.isArray(skills)) {
      throw new Error("unsupported native skills lock");
    }
    if (!Object.hasOwn(skills, personal)) return false;
    const entry = skills[personal];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("invalid personal skill entry");
    return true;
  } catch {
    console.error("awb: skipping personal skill refresh because the native skills lock is unreadable or invalid");
    return false;
  }
}

function pathExists(file) {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}
