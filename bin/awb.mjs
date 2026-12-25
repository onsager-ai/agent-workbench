#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkNativeHomes, Conflict, inspect, LIMIT, NATIVE_SKILLS, notInstalled, npmInvocation, present, PUBLIC_SKILLS, shellSplit, skillsHomeEnvironment, validNativeRefreshEntry } from "../skills/workbench-setup/scripts/cli.mjs";
import { checkRefreshedRuntime, compareReleases, hasLauncherDiagnostics, hasPathReleaseMismatch, launcherReport, printIncompleteStatus,
  printLauncherReport, readRuntimeRelease, setupRecord, workbenchScript } from "../skills/workbench-setup/scripts/launchers.mjs";
import { runPrune } from "../skills/workbench-setup/scripts/prune.mjs";
import { runOps } from "../skills/workbench-setup/scripts/ops.mjs";
import { runEscalate } from "../skills/workbench-setup/scripts/escalate.mjs";
import { runShare } from "../skills/workbench-setup/scripts/share.mjs";
import { readUserConfig, selectedPersonalSkill, userConfigDirectory } from "../skills/workbench-setup/scripts/config-source.mjs";
import { runDecide } from "../skills/workbench-setup/scripts/decide.mjs";
import { runTriageReport } from "../skills/workbench-setup/scripts/prompt-triage.mjs";
import { interpretWorkbenchCommand, invalidWorkbenchCommand, modeHelp, rulesTestHelp } from "../skills/workbench-setup/scripts/operator-command.mjs";
import { rulesInventoryHelp, runRulesInventory } from "../skills/workbench-setup/scripts/rules-inventory.mjs";
import { assertUpgradeComplete } from "../skills/workbench-setup/scripts/upgrade-journal.mjs";

const managed = ["install", "update", "status", "lanes", "trust", "uninstall", "workers", "rules", "sync", "mode"];
const standalone = ["prune", "ops", "escalate", "share", "decide", "triage"];
const usage = `Usage: awb <command> [options]

Commands:
  setup      Install Agent Workbench skills and apply global setup
  install    Apply or refresh global setup
  update     Update installed skills and setup
  upgrade    Review and apply a pinned operator upgrade
  status     Show setup status
  lanes      Show open PRs and local worktrees
  trust      Trust installed Codex policy hooks
  uninstall  Remove managed setup
  workers    Show effective Worker configuration
  prune      Remove local worktrees and branches with merged PRs
  ops        Run host operations
  escalate   Prepare an escalation for the Coordinator or Chief PM
  share      Transfer files through a private R2 bucket
  rules      List, inspect, or dry-run policy rules
  policy     Preview, approve, and apply advisory policies
  decide     Evaluate an advisory decision from JSON on stdin
  sync       Fetch and validate the Ostrom lane roster snapshot
  mode       Set lane identity mode (legacy or shadow)
  triage     Report local Claude prompt triage
  version    Show the effective awb version
  help       Show this help`;

const packageVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const bundledWorkbench = fileURLToPath(new URL("../skills/workbench-setup/scripts/workbench.mjs", import.meta.url));
const realHome = path.resolve(os.homedir());
const executable = process.argv[1];
const invocationEnv = { ...process.env, AWB_INVOKED_AS: executable, AWB_PACKAGE_VERSION: packageVersion };
const source = "onsager-ai/agent-workbench";

function options(argv) {
  let home = realHome;
  let explicitHome = false;
  let skillsCmd;
  const args = [];
  for (let i = 0; i < argv.length; i += 1) {
    const match = /^(--home|--skills-cmd)(?:=(.*))?$/.exec(argv[i]);
    if (!args.length && ["ops", "rules", "prune", "escalate", "share", "triage", "upgrade"].includes(argv[i])) {
      args.push(...argv.slice(i));
      break;
    }
    if (!match) args.push(argv[i]);
    else {
      const value = match[2] ?? argv[++i];
      if (!value) throw new Conflict(`${match[1]} requires ${match[1] === "--home" ? "a path" : "a command"}`);
      if (match[1] === "--home") {
        home = path.resolve(value);
        explicitHome = true;
      } else skillsCmd = value;
    }
  }
  return { home, explicitHome, skillsCmd, args };
}

function run(executable, parameters, env) {
  const result = spawnSync(executable, parameters, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function nativeLock(file, root) {
  inspect(file, root);
  if (!present(file)) return {};
  try {
    const { version, skills } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (version === 3 && skills && typeof skills === "object" && !Array.isArray(skills)) return skills;
  } catch {}
  throw new Conflict(`invalid native Skills lock: ${file}; restore it before retrying setup`);
}

function bootstrap(home, explicitHome, skillsCmd, runWorkbench) {
  const args = skillsCmd ? shellSplit(skillsCmd) : ["npx", "--yes", NATIVE_SKILLS];
  if (!args.length) throw new Conflict("--skills-cmd must name a command");
  const [skills, ...prefix] = args;
  if (home === realHome) checkNativeHomes(home);
  const env = skillsHomeEnvironment(home);
  const lockRoot = path.resolve(env.XDG_STATE_HOME || home);
  const lockPath = path.join(lockRoot, env.XDG_STATE_HOME ? "skills/.skill-lock.json" : ".agents/.skill-lock.json");
  const personal = selectedPersonalSkill(home, readUserConfig(userConfigDirectory(explicitHome ? home : undefined), home));
  const lock = nativeLock(lockPath, lockRoot);
  const refreshPersonal = personal && Object.hasOwn(lock, personal) && present(path.join(home, ".agents", "skills", personal));
  if (refreshPersonal && !validNativeRefreshEntry(lock[personal])) {
    throw new Conflict(`invalid native Skills lock entry for ${personal}; restore it before retrying setup`);
  }
  const missing = PUBLIC_SKILLS.filter((name) => {
    const folder = path.join(home, ".agents", "skills", name);
    inspect(folder, home, { directory: true });
    const entry = lock[name];
    if (Object.hasOwn(lock, name) && (entry?.source !== source || entry?.sourceType !== "github")) {
      throw new Conflict(`native Skills lock has foreign ownership for ${name}; resolve it before retrying setup`);
    }
    if (name === "workbench-setup" && present(folder)) {
      throw new Conflict(`partial setup runtime at ${folder}; restore the missing files before retrying setup`);
    }
    // Leave existing skill copies in place. The native updater owns refreshes.
    return !present(folder);
  });
  const runSkills = (parameters) => run(...npmInvocation(skills, [...prefix, ...parameters]), env);
  const result = runSkills(["add", source, "-g", "-a", "codex", "-a", "claude-code", "--skill",
    ...(missing.length === PUBLIC_SKILLS.length ? ["*"] : missing), "-y"]);
  if (result !== 0) return result;
  checkRefreshedRuntime(workbenchScript(home), home, packageVersion);
  if (refreshPersonal) {
    const updated = runSkills(["update", personal, "-g", "-y"]);
    if (updated !== 0) return updated;
  }
  return runWorkbench(["install", "--from-setup"]);
}

function status(home, script, parameters, { json, verbose }) {
  let state = null;
  let release = null;
  let diagnostic;
  try {
    state = setupRecord(home);
    if (script) release = readRuntimeRelease(script, home);
  } catch (error) { diagnostic = error.message; }
  const runtime = launcherReport(home, state, { script, release, executable, packageVersion });
  const legacy = script && !hasLauncherDiagnostics(script);
  if (script && !diagnostic) {
    // Legacy human status probes npm on PATH. Use that runtime's offline JSON report.
    const result = spawnSync(process.execPath, legacy ? [...parameters.filter((arg) => arg !== "--verbose" && arg !== "--json"), "--json"] : parameters,
      { env: invocationEnv, encoding: "utf8", maxBuffer: LIMIT, stdio: ["inherit", "pipe", "pipe"] });
    if (result.stderr) fs.writeSync(2, result.stderr);
    if (result.stdout && !legacy) {
      fs.writeSync(1, result.stdout);
      return result.status ?? 1;
    }
    if (legacy && result.stdout) {
      try {
        const report = JSON.parse(result.stdout);
        const setupState = !state ? "missing" : result.status !== 0 ? "partial"
          : state.release !== release || hasPathReleaseMismatch(runtime) ? "stale" : "current";
        if (json) console.log(JSON.stringify({ ...report, setup_state: setupState, runtime }, null, 2));
        else {
          console.log(`AWB version: ${release ?? "unknown"}`);
          printLauncherReport(runtime, verbose);
          console.log(`Setup: ${setupState} (last applied: ${report.installed_release ?? "unknown"}). Use status --json for hook registrations and trust.`);
        }
        return result.status ?? 1;
      } catch {}
    }
    diagnostic = result.error?.message ?? "the canonical runtime could not report status; inspect its files and rerun setup";
  }
  const partial = Boolean(diagnostic || state || script || present(workbenchScript(home)) ||
    present(path.dirname(path.dirname(workbenchScript(home)))));
  const setupError = diagnostic ?? (partial ? "restore the missing canonical runtime files before running setup" : notInstalled(home));
  printIncompleteStatus({
    setup_state: partial ? "partial" : "missing", setup_error: setupError,
    installed_version: state?.version ?? null, available_version: null,
    installed_release: state?.release ?? null, available_release: release,
    runtime,
  }, { json, verbose });
  console.error(`awb: ${setupError}`);
  return 1;
}

async function main({ home, explicitHome, skillsCmd, args }, operator) {
  const command = args[0] ?? "help";
  const help = operator ? operator.kind === "help" : command === "help" || args.includes("--help") || args.includes("-h");
  const topic = operator?.kind === "help" ? operator.topic : command === "help" ? args[1] : command;
  if (operator?.topic === "upgrade") {
    // Recovery must still start if either active launcher or its imports were interrupted.
    const { main: bundledMain } = await import("../skills/workbench-setup/scripts/workbench.mjs");
    return bundledMain(process.argv.slice(2));
  }
  if (!help && ["setup", "install", "update", "uninstall", "trust"].includes(command)) assertUpgradeComplete(home);
  if (help && topic === "setup") {
    console.log(`Usage: awb setup [options]

Install or refresh Agent Workbench skills and apply global setup.

Options:
  --home <path>          Use a selected home directory
  --skills-cmd <command> Use a skills CLI command instead of npx`);
    return 0;
  }
  if (help && topic === "version") {
    console.log("Usage: awb version\n\nPrint the effective awb version.");
    return 0;
  }

  const script = workbenchScript(home);
  const installed = present(script);
  const parameters = (forwarded, entry = script) => [entry, ...(explicitHome ? ["--home", home] : []),
    ...(skillsCmd ? ["--skills-cmd", skillsCmd] : []), ...forwarded];
  const runWorkbench = (forwarded, entry = script) => {
    inspect(script, home);
    return run(process.execPath, parameters(forwarded, entry), invocationEnv);
  };
  if (command === "status" && !help) {
    return status(home, installed ? script : null, parameters(args), { json: args.includes("--json"), verbose: args.includes("--verbose") });
  }
  if (installed) {
    if (command === "setup") {
      const release = readRuntimeRelease(script, home);
      if (release && compareReleases(release, packageVersion) >= 0) {
        if (hasLauncherDiagnostics(script)) return runWorkbench(["setup"]);
        if (!setupRecord(home)) return runWorkbench(["install", "--from-setup"]);
      }
      // The bundled updater can check the outcome before handing off to a stale or legacy runtime.
      return runWorkbench(["setup"], bundledWorkbench);
    }
    if ([...managed, ...standalone, "version", "--version"].includes(command) ||
        (help && [...managed, ...standalone].includes(topic))) return runWorkbench(args.length ? args : ["help"]);
  } else if (command === "setup") {
    if (setupRecord(home)) throw new Conflict("applied setup is present but the canonical runtime is missing; restore the matching skills before retrying setup");
    return bootstrap(home, explicitHome, skillsCmd, runWorkbench);
  } else if (command === "version" || command === "--version") {
    if (present(path.dirname(path.dirname(script))) || present(path.join(home, ".local", "state", "agent-workbench", "state.json"))) {
      throw new Conflict("the canonical runtime is missing; run awb status to diagnose the partial setup");
    }
    console.log(packageVersion);
    return 0;
  }

  // Standalone commands remain usable with only the npm package installed.
  if (topic === "prune") return runPrune(help && command === "help" ? ["--help"] : args.slice(1));
  if (topic === "escalate") return runEscalate(help && command === "help" ? ["--help"] : args.slice(1), { home });
  if (topic === "share") return runShare(help && command === "help" ? ["--help"] : args.slice(1), home);
  if (topic === "triage") return runTriageReport(help && command === "help" ? ["--help"] : args.slice(1), home);
  if (topic === "ops") return runOps(help && command === "help" ? ["--help"] : args.slice(1), home);
  if (command === "decide") {
    if (help) {
      console.log("Usage: awb decide\n\nRead one JSON item or an array from stdin and print advisory choices as JSON.");
      return 0;
    }
    return runDecide(explicitHome ? home : undefined);
  }
  if (help && operator && topic) {
    console.log(`Usage: awb ${topic} [--home HOME]\n\n${usage}`);
    return 0;
  }
  if (command === "help" || command === "--help" || command === "-h" || (command === "status" && help)) {
    console.log(usage);
    return 0;
  }
  if (managed.includes(command)) throw new Conflict(notInstalled(home));
  console.error(`awb: unknown command '${command}'\n\n${usage}`);
  return 2;
}

function runPolicy(args) {
  const platform = process.platform;
  const architecture = process.arch;
  const target = platform === "linux" && architecture === "x64" ? "linux-x64"
    : platform === "darwin" && architecture === "arm64" ? "darwin-arm64"
      : platform === "win32" && architecture === "x64" ? "win32-x64" : null;
  if (!target) {
    console.error(`awb: policy is not supported on ${platform}/${architecture}; supported platforms are linux/x64, darwin/arm64, and win32/x64`);
    process.exitCode = 1;
  } else {
    const binary = path.join(path.dirname(fileURLToPath(import.meta.url)), "native", `awb-${target}${platform === "win32" ? ".exe" : ""}`);
    const result = spawnSync(binary, args, { stdio: "inherit" });
    if (result.error) {
      console.error(`awb: cannot run bundled policy CLI: ${result.error.message}`);
      process.exitCode = 1;
    } else process.exitCode = result.status ?? 1;
  }
}

const argv = process.argv.slice(2);
const operator = interpretWorkbenchCommand(argv);
if (argv[0] === "policy") {
  runPolicy(argv);
} else if (argv.length === 2 && argv[0] === "help" && argv[1] === "policy") {
  runPolicy(["policy", "--help"]);
} else if (operator?.kind === "invalid") {
  console.error(invalidWorkbenchCommand(operator));
  process.exitCode = 2;
} else if (operator?.kind === "inventory") {
  process.exitCode = runRulesInventory({ ...operator, home: operator.home ?? realHome });
} else if (operator?.kind === "help" && operator.topic === undefined) {
  console.log(usage);
} else if (operator?.topic === "mode") {
  console.log(modeHelp);
} else if (operator?.topic === "rules" || operator?.topic === "rules test") {
  console.log(operator.topic === "rules" ? rulesInventoryHelp : rulesTestHelp);
} else {
  let parsed;
  try { parsed = options(argv); }
  catch (error) {
    console.error(`awb: ${error.message}`);
    process.exit(2);
  }
  try { process.exitCode = await main(parsed, operator); }
  catch (error) {
    console.error(`awb: ${error.message}`);
    process.exitCode = 1;
  }
}
