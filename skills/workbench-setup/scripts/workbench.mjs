#!/usr/bin/env node
// Explicit, local global-instruction setup. Node 22.20+.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { runOps, opsHelp } from "./ops.mjs";
import { runOnceCommand, validOneShotJob, validOneShotThermalHosts } from "./run-once.mjs";
import { showLanes } from "./lanes.mjs";
import { checkNativeHomes, Conflict, inspect, isExecutable, isRelativeTo, isSymlink, LIMIT, NATIVE_SKILLS, notInstalled, npmInvocation, present, runFixedCommand, shellSplit, skillsHomeEnvironment, validNativeRefreshEntry, warnLegacyConfig, whichAll, workbenchStateDir } from "./cli.mjs";
import { checkRefreshedRuntime, compareReleases, hasLauncherDiagnostics, hasPathReleaseMismatch, isOwnAwbBin, launcherKind, launcherReport,
  managedLauncher, printIncompleteStatus, printLauncherReport, readRuntimeRelease, sameFile, workbenchScript } from "./launchers.mjs";
import { runPrune } from "./prune.mjs";
import { isChiefRoutingEntry, validateChiefRouting } from "./chief-routing.mjs";
import { escalateHelp, isEscalationAddress, runEscalate } from "./escalate.mjs";
import { runShare, shareHelp } from "./share.mjs";
import { composeSourceRules, runRulesTest } from "./rules-test.mjs";
import { IDENTITY_MODES, interpretWorkbenchCommand, invalidWorkbenchCommand, modeHelp, rulesTestHelp,
  WORKBENCH_BOOLEAN_OPTIONS, WORKBENCH_VALUE_OPTIONS } from "./operator-command.mjs";
import { rulesInventoryHelp, runRulesInventory } from "./rules-inventory.mjs";
import { CLAUDE_T3_SEND_MATCHER } from "./claude-hook-matchers.mjs";
import { runDecide } from "./decide.mjs";
import { inspectConfigFile, legacyConfigAvailable, migrationMarker, readConfig, readUserConfig,
  selectedPersonalSkill, userConfigDirectory } from "./config-source.mjs";
import { planConfigMigration } from "./config-migration.mjs";
import { sourceRules, validateLayer } from "./shared-config.mjs";
import { runTriageReport, triageHelp } from "./prompt-triage.mjs";
import { validateRules } from "./typed-rules.mjs";
import { readPolicyExceptions } from "./policy-exceptions.mjs";
import { RepositoryConfigError } from "./repository-config.mjs";
import { missingRuleDependencies, ruleDependencyWarning } from "./rule-dependencies.mjs";
import { operatorUpgradeHelp, runOperatorUpgrade } from "./operator-upgrade.mjs";
import { assertUpgradeComplete } from "./upgrade-journal.mjs";
import { isMergeKey } from "../vendor/yaml/dist/schema/yaml-1.1/merge.js";

const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 20)) {
  console.error(`awb: Node 22.20 or newer is required (found ${process.versions.node}).`);
  process.exit(1);
}
const { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, visit } = await import("../vendor/yaml/index.js");
const { parse: parseToml } = await import("../vendor/smol-toml/index.js");
const parseCodexToml = (text, onStatement) => parseToml(text, { integersAsBigInt: true, onStatement });

export const VERSION = "1";
// Agent Workbench release; tests keep it equal to package.json.
export const RELEASE = "0.3.10";
const SOURCE = "onsager-ai/agent-workbench";
const RETIRED_PUBLIC_SKILLS = {
  "review-storybook": {
    skillPath: "skills/review-storybook/SKILL.md",
    hashes: ["24414d23c4dd200e8075a4dd3e7de42bdc68ccac82a3c4b46de8cb793eda1cec"],
  },
  "app-build-publish": {
    skillPath: "skills/app-build-publish/SKILL.md",
    hashes: ["99d6b31441c6e25a1a3492674a78ced3ef1a49a1b184a79793a5d90c260e6588"],
  },
};
const RULES_SKILL = "orchestrate-harnesses";
const RULES_SOURCE_DIR = `skills/${RULES_SKILL}`;
const require = createRequire(import.meta.url);
const WORKERS_SOURCE_MISSING = "regeneration needs workers.yml restored";
const serializeWorkers = (bundle) => Buffer.from(dumps(bundle, { indent: 2 }) + "\n");
const BEGIN = Buffer.from("<!-- BEGIN agent-workbench -->");
const END = Buffer.from("<!-- END agent-workbench -->");
const PERSONAL_BEGIN = Buffer.from("<!-- BEGIN agent-workbench personal -->");
const PERSONAL_END = Buffer.from("<!-- END agent-workbench personal -->");
const MARKERS = [BEGIN, END, PERSONAL_BEGIN, PERSONAL_END];
const IMPORT = Buffer.from("@~/.agents/AGENTS.md");
const AGY_IMPORT = Buffer.from("@[Work instructions](~/.agents/AGENTS.md)");
const ROLE = /^[a-z][a-z0-9-]*$/;
const THREAD_LIMIT_KEYS = ["list_limit", "read_limit", "run_limit"];
const LEGACY_PRETOOLUSE_MATCHERS = new Set(["Agent|Task", "Bash", "mcp__t3-code__delegate_task", "mcp__t3-code__t3_thread_send"]);
const CLAUDE_HOOK_MATCHERS = {
  PreToolUse: [".*"],
  UserPromptSubmit: [undefined],
  PostToolUse: ["Agent|Task", CLAUDE_T3_SEND_MATCHER.source],
  Stop: [undefined],
};
const claudeHookKey = (event, matcher) => matcher === undefined ? event : `${event}:${matcher}`;
const windows = process.platform === "win32";
const CODEX_DIRECT_DELEGATION_MATCHER = "^mcp__t3_code_direct__(delegate_task|t3_thread_launch|t3_thread_configure|create_threads|schedule_task)$";
const CODEX_265_COMBINED_MATCHER = "^mcp__t3_code_direct__(delegate_task|t3_thread_(list|read|launch|configure)|create_threads|schedule_task)$";
const CODEX_DIRECT_OBSERVATION_MATCHER = "^mcp__t3_code_direct__t3_thread_(list|read)$";
const CODEX_HOOK_MATCHERS = ["Agent|spawn_agent", "Bash", "mcp__t3_code__delegate_task", "mcp__t3_code__t3_thread_send", "mcp__t3_code__t3_thread_launch", "mcp__t3_code__t3_thread_configure", "mcp__t3_code__schedule_task", "mcp__t3_code__create_threads", "mcp__t3_code__watch_pull_request", "mcp__t3_code__preview_.*", "mcp__t3_code__t3_preview_.*", "mcp__t3_code_direct__(preview_|t3_preview_).*", "^apply_patch$",
  CODEX_DIRECT_DELEGATION_MATCHER,
  "^mcp__t3_code_direct__watch_pull_request$", "^exec_command$", "^mcp__t3_code_direct__t3_thread_send$", "^mcp__t3_code__tool_call$",
  "^mcp__t3_code_direct__tool_call$", "mcp__t3_code__t3_thread_(list|read)", CODEX_DIRECT_OBSERVATION_MATCHER,
  "^(?:mcp__t3_code(?:_direct)?__)?request_secret$",
  ...(windows ? ["^(PowerShell|powershell)$"] : []), "^mcp__t3_code(?:_direct)?__t3_environment_(?:un)?link$",
  "^mcp__t3_code(?:_direct)?__run_scheduled_task_now$", "^ScheduleWakeup$", "^mcp__t3_code(?:_direct)?__delete_scheduled_task$"];
const CODEX_HOOK_LEGACY_MATCHERS = new Set(["Read|Grep|Glob", CODEX_265_COMBINED_MATCHER]);

const CODEX_POLICY_EVENTS = ["PreToolUse", "Stop", "UserPromptSubmit"];
// HookEventsToml in Codex 0.177.4 (codex-rs/protocol/src/hooks.rs).
const CODEX_NATIVE_EVENTS = [...CODEX_POLICY_EVENTS, "PreModelRequest", "PostModelRequest",
  "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact", "SessionStart", "SessionEnd",
  "SubagentStart", "SubagentStop", "Interrupt"];
// Existing ownership records have no event field: a matcher identifies PreToolUse, otherwise Stop.
const codexPolicyEvent = (entry) => entry.event ?? (has(entry, "matcher") ? "PreToolUse" : "Stop");
const CODEX_HOOK_TIMEOUT = 30;

export { Conflict, shellSplit };

const powershellQuote = (word) => "'" + word.replaceAll("'", "''") + "'";

const CONTEXT_INTEGER_KEYS = ["max_tokens", "gateway_window", "codex_window", "codex_compact_tokens", "manager_window", "worker_window"];
const INTEGER_KEYS = new Set(["version", "timeout_s", "max_auto_rework", "everyMs", "cpu_quota_percent", ...CONTEXT_INTEGER_KEYS]);

class WorkerYamlIntegerError extends Error {}

// Parse like PyYAML's safe_load: YAML 1.1, repeated keys keep the last value, keys must be strings
// (YAML 1.1 reads `no`, `on` and `null` as non-strings), and floats are not accepted in integer fields.
function parseWorkersDocument(text, lineCounter) {
  const document = parseDocument(text, { version: "1.1", uniqueKeys: false, intAsBigInt: true,
    lineCounter, prettyErrors: !lineCounter });
  if (document.errors.length) throw document.errors[0];
  if (lineCounter) document.options.logLevel = "silent";
  visit(document, {
    Pair(_, pair) {
      if (isScalar(pair.key) && typeof pair.key.value !== "string") {
        throw new Error(`mapping keys must be strings: ${pair.key.value}`);
      }
      if (isScalar(pair.key) && INTEGER_KEYS.has(pair.key.value) &&
          isScalar(pair.value) && typeof pair.value.value === "number") {
        throw new WorkerYamlIntegerError(`${pair.key.value} must be an integer`);
      }
    },
  });
  const plain = (value) => {
    if (typeof value === "bigint") return Number(value);
    if (Array.isArray(value)) return value.map(plain);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
    return value;
  };
  return { config: plain(document.toJS()), document };
}

function parseWorkersYaml(text) {
  return parseWorkersDocument(text).config;
}

const isDict = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (object, key) => Object.hasOwn(object, key);

function rulesFromPolicy(config) {
  if (!isDict(config) || (has(config, "policy") && !isDict(config.policy))) {
    throw new TypeError("invalid Worker policy");
  }
  return config.policy && has(config.policy, "rules") ? config.policy.rules : [];
}

function resolveAlias(document, node) {
  return isAlias(node) ? node.resolve(document) : node;
}

// Follow the YAML converter's map order, including repeated keys and merge sources.
function workerYamlValue(document, node, key) {
  const map = resolveAlias(document, node);
  if (!isMap(map)) return undefined;
  let found;
  for (const pair of map.items) {
    if (pair.key?.addToJSMap || isMergeKey({ doc: document }, pair.key)) {
      if (found !== undefined) continue;
      const sources = resolveAlias(document, pair.value);
      for (const source of isSeq(sources) ? sources.items : [sources]) {
        found = workerYamlValue(document, source, key);
        if (found !== undefined) break;
      }
    } else if (resolveAlias(document, pair.key)?.value === key) {
      found = pair.value;
    }
  }
  return found;
}

export function readWorkerRuleSource(file) {
  const lines = new LineCounter();
  let config;
  let document;
  try {
    ({ config, document } = parseWorkersDocument(utf8(read(file)), lines));
  } catch (error) {
    const position = error.pos ? lines.linePos(error.pos[0]) : undefined;
    const message = error instanceof WorkerYamlIntegerError ? error.message : "invalid Worker YAML";
    throw new RepositoryConfigError(file, message, { position });
  }
  const policyNode = workerYamlValue(document, document.contents, "policy");
  const rulesNode = workerYamlValue(document, policyNode, "rules");
  let rules;
  try {
    rules = rulesFromPolicy(config);
    validateRules(rules);
  } catch {
    const node = rulesNode ?? policyNode ?? document.contents;
    const position = node?.range ? lines.linePos(node.range[0]) : undefined;
    throw new RepositoryConfigError(file, "invalid Worker policy.rules", { position });
  }
  const sequence = resolveAlias(document, rulesNode);
  const locations = rules.map((_, index) => {
    // An aliased rule's source is its use site, not the aliased anchor definition.
    const { line, col } = lines.linePos(sequence.items[index].range[0]);
    return { file, line, column: col };
  });
  return { config, layer: { rules, locations } };
}

function policyStateDirectory(home = os.homedir()) {
  const root = process.env.AGENT_WORKBENCH_STATE_HOME || process.env.XDG_STATE_HOME;
  return root ? path.join(root, "agent-workbench") : workbenchStateDir(home);
}

function recentDenialSummary(now = Date.now()) {
  const day = 24 * 60 * 60 * 1000;
  const cutoff = now - day;
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - day).toISOString().slice(0, 10);
  const directory = path.join(policyStateDirectory(), "denials");
  const groups = new Map();
  const lanes = new Map();
  let unlabeled = 0;
  let total = 0;
  let incomplete = false;
  try {
    if (!fs.lstatSync(directory).isDirectory()) return { groups, total, incomplete: true };
  } catch (error) {
    if (error.code === "ENOENT") return { groups, total, incomplete };
    return { groups, total, incomplete: true };
  }
  for (const date of new Set([yesterday, today])) {
    const file = path.join(directory, `${date}.jsonl`);
    let descriptor;
    let text = "";
    try {
      const before = fs.lstatSync(file);
      if (!before.isFile()) { incomplete = true; continue; }
      const noFollow = fs.constants.O_NOFOLLOW ?? 0;
      descriptor = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
      const after = fs.fstatSync(descriptor);
      if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino) { incomplete = true; continue; }
      const limit = 9 * 1024 * 1024;
      const start = Math.max(0, after.size - limit);
      if (start > 0) incomplete = true;
      const buffer = Buffer.alloc(Math.min(after.size, limit));
      let read = 0;
      while (read < buffer.length) {
        const amount = fs.readSync(descriptor, buffer, read, buffer.length - read, start + read);
        if (!amount) break;
        read += amount;
      }
      text = buffer.subarray(0, read).toString("utf8");
      if (start > 0) {
        const previous = Buffer.alloc(1);
        fs.readSync(descriptor, previous, 0, 1, start - 1);
        if (previous[0] !== 0x0a) {
          const newline = text.indexOf("\n");
          if (newline < 0) { incomplete = true; continue; }
          text = text.slice(newline + 1);
        }
      }
    }
    catch (error) {
      if (error.code !== "ENOENT") incomplete = true;
      continue;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    const lines = text.split(/\r?\n/);
    if (text && !text.endsWith("\n")) {
      incomplete = true;
      lines.pop();
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); }
      catch {
        const match = line.match(/"time"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/);
        const time = match ? Date.parse(match[1]) : NaN;
        if (!Number.isFinite(time) || (time >= cutoff && time <= now)) incomplete = true;
        continue;
      }
      const time = typeof entry?.time === "string" ? Date.parse(entry.time) : NaN;
      if (!Number.isFinite(time)) { incomplete = true; continue; }
      if (time < cutoff || time > now) continue;
      if (entry?.schema === "awb-hook/v1" && (entry.event_kind !== "rule" || entry.outcome !== "block")) continue;
      if (["would-deny", "repository-warning", "exception-used"].includes(entry?.decision)) continue;
      if (["warn", "override"].includes(entry?.outcome)) continue;
      if (!isDict(entry) || typeof entry.rule !== "string" || !entry.rule.trim() || typeof entry.host !== "string" || !entry.host.trim()) {
        incomplete = true;
        continue;
      }
      const rule = entry.rule.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ").slice(0, 120);
      const harness = entry.host.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ").slice(0, 40);
      if (!rule || !harness) { incomplete = true; continue; }
      const group = groups.get(rule) ?? { count: 0, harnesses: new Set() };
      group.count += 1;
      total += 1;
      group.harnesses.add(harness);
      groups.set(rule, group);
      if (typeof entry.lane === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(entry.lane)) {
        lanes.set(entry.lane, (lanes.get(entry.lane) ?? 0) + 1);
      } else {
        unlabeled += 1;
      }
    }
  }
  return { groups, lanes, unlabeled, total, incomplete, exists: true };
}

const clone = (value) => structuredClone(value);
const isInt = (value) => Number.isInteger(value);

// Equivalent of Python json.dumps (default separators, optional indent, sort_keys, ensure_ascii).
export function dumps(value, { indent = null, sortKeys = false, ascii = true } = {}) {
  const string = (text) => {
    const encoded = JSON.stringify(text);
    return ascii ? encoded.replace(/[\u007f-￿]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")) : encoded;
  };
  const encode = (item, level) => {
    if (item === null || item === undefined) return "null";
    if (typeof item === "string") return string(item);
    if (typeof item !== "object") return JSON.stringify(item);
    const inner = indent === null ? "" : "\n" + " ".repeat(indent * (level + 1));
    const outer = indent === null ? "" : "\n" + " ".repeat(indent * level);
    const separator = indent === null ? ", " : "," + inner;
    if (Array.isArray(item)) {
      if (!item.length) return "[]";
      return "[" + inner + item.map((entry) => encode(entry, level + 1)).join(separator) + outer + "]";
    }
    let names = Object.keys(item).filter((name) => item[name] !== undefined);
    if (sortKeys) names = names.sort();
    if (!names.length) return "{}";
    return "{" + inner + names.map((name) => `${string(name)}: ${encode(item[name], level + 1)}`).join(separator) + outer + "}";
  };
  return encode(value, 0);
}

// Equivalent of Python shlex.join / shlex.quote.
export function shellQuote(word) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`;
}

export function mergeWorkers(base, overlay) {
  // Mappings merge recursively; lists replace; null deletes a tier.
  const result = clone(base);
  for (const [key, value] of Object.entries(overlay)) {
    if (key === "thread_limits" && isDict(value) && isDict(result[key])) {
      for (const name of THREAD_LIMIT_KEYS) {
        if (!has(value, name)) continue;
        const prior = result[key][name];
        const next = value[name];
        if (Number.isSafeInteger(next) && next > 0) {
          result[key][name] = Number.isSafeInteger(prior) && prior > 0 ? Math.min(prior, next) : next;
        }
      }
    } else if (key === "tiers" && isDict(value)) {
      if (!has(result, key)) result[key] = {};
      const tiers = result[key];
      if (!isDict(tiers)) throw new Conflict("tiers must be a mapping; edit workers.yml to use a mapping, then rerun the command");
      for (const [name, tier] of Object.entries(value)) {
        if (tier === null) tiers[name] = null;
        else if (isDict(tier) && isDict(tiers[name])) tiers[name] = mergeWorkers(tiers[name], tier);
        else tiers[name] = clone(tier);
      }
    } else if (isDict(value) && isDict(result[key])) {
      result[key] = mergeWorkers(result[key], value);
    } else {
      result[key] = clone(value);
    }
  }
  return result;
}

function keys(value, allowed, where) {
  if (!isDict(value)) throw new Conflict(`${where} must be a mapping; edit the named worker configuration and rerun the command`);
  const permitted = new Set(Array.isArray(allowed) ? allowed : Object.keys(allowed));
  const unknown = Object.keys(value).filter((name) => !permitted.has(name));
  if (unknown.length) throw new Conflict(`unknown keys in ${where}: ${unknown.join(", ")}; remove or correct those keys in workers.yml, then rerun the command`);
}

const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
const nonEmptyString = (value) => typeof value === "string" && value !== "";

export function validateWorkerShape(config, { profile = false, allowRules = false } = {}) {
  keys(config, profile ? ["defaults", "tiers", "ladder", "policy", "routing"] :
    ["version", "defaults", "tiers", "ladder", "policy", "routing", "profiles", "profile", "select"], "workers");
  if (has(config, "defaults")) keys(config.defaults, ["effort", "timeout_s", "budget_usd"], "defaults");
  if (has(config, "tiers")) {
    keys(config.tiers, config.tiers, "tiers");
    for (const [name, tier] of Object.entries(config.tiers)) {
      if (!ROLE.test(name)) throw new Conflict(`invalid tier name: ${name}; rename it to lowercase letters, numbers or hyphens in workers.yml`);
      if (tier !== null) {
        keys(tier, ["harness", "model", "effort", "timeout_s", "budget_usd", "claude_route", "weekly_brake_percent", "opt_in",
          "provider", "options", "access", "isolation", "stamp"], `tier ${name}`);
      }
    }
  }
  if (has(config, "policy")) {
    keys(config.policy, ["max_auto_rework", "thread_limits", "manager_turn_cap_mode", "context", "stop_classifier", "browser", "schedules", "manager_models",
      "manager_threads", "observer_threads", "manager_model_pairs", "one_shot_jobs", "one_shot_thermal_hosts", "chief_pm",
      "prompt_triage", "inbox_intake", "manager_result_checkpoint", "rules"], "policy");
    if (has(config.policy, "rules")) {
      if (!allowRules) throw new Conflict("policy.rules belongs in the distributed base workers.yml");
      try { validateRules(config.policy.rules); }
      catch (error) { throw new Conflict(`policy.rules: ${error.message}; correct the distributed workers.yml`); }
    }
    if (has(config.policy, "prompt_triage") && typeof config.policy.prompt_triage !== "boolean") {
      throw new Conflict("policy.prompt_triage must be a boolean in the base policy");
    }
    if (has(config.policy, "thread_limits")) {
      keys(config.policy.thread_limits, THREAD_LIMIT_KEYS, "policy.thread_limits");
      for (const key of THREAD_LIMIT_KEYS) {
        const value = config.policy.thread_limits[key];
        if (has(config.policy.thread_limits, key) && (!Number.isSafeInteger(value) || value <= 0)) {
          throw new Conflict(`policy.thread_limits.${key} must be a positive integer; correct it in workers.yml`);
        }
      }
    }
    if (has(config.policy, "manager_turn_cap_mode") && !["block", "advisory"].includes(config.policy.manager_turn_cap_mode)) {
      throw new Conflict("policy.manager_turn_cap_mode must be block or advisory; correct it in workers.yml");
    }
    if (has(config.policy, "chief_pm")) {
      const chief = config.policy.chief_pm;
      keys(chief, ["environment", "thread"], "policy.chief_pm");
      if (!isEscalationAddress(chief)) {
        throw new Conflict("policy.chief_pm requires exact nonblank environment and thread IDs");
      }
    }
    if (has(config.policy, "inbox_intake") && config.policy.inbox_intake !== false) {
      const intake = config.policy.inbox_intake;
      keys(intake, ["coordinator"], "policy.inbox_intake");
      keys(intake.coordinator, ["environment", "thread"], "policy.inbox_intake.coordinator");
      if (!isEscalationAddress(intake.coordinator)) {
        throw new Conflict("policy.inbox_intake.coordinator requires exact nonblank environment and thread IDs");
      }
    }
    if (has(config.policy, "manager_result_checkpoint") &&
        config.policy.manager_result_checkpoint !== false && config.policy.manager_result_checkpoint !== "ostrom") {
      throw new Conflict("policy.manager_result_checkpoint must be false or ostrom in the base policy");
    }
    if (has(config.policy, "one_shot_thermal_hosts") && !validOneShotThermalHosts(config.policy.one_shot_thermal_hosts)) {
      throw new Conflict("policy.one_shot_thermal_hosts must be a list of short hostnames; correct it in workers.yml");
    }
    if (has(config.policy, "one_shot_jobs")) {
      const { one_shot_jobs } = config.policy;
      if (!Array.isArray(one_shot_jobs)) {
        throw new Conflict("policy.one_shot_jobs must be a list; correct it in workers.yml");
      }
      const ids = new Set();
      for (const [index, job] of one_shot_jobs.entries()) {
        const where = `policy.one_shot_jobs[${index}]`;
        keys(job, ["id", "host", "parent_thread", "argv", "cwd", "cpu_quota_percent", "timeout_s", "expires_at"], where);
        if (!validOneShotJob(job)) throw new Conflict(`${where} does not describe a valid registered one-shot job`);
        if (ids.has(job.id)) throw new Conflict(`${where} repeats job ID ${job.id}`);
        ids.add(job.id);
      }
    }
    if (has(config.policy, "manager_models")) {
      const { manager_models } = config.policy;
      if (!Array.isArray(manager_models) || manager_models.some((model) => typeof model !== "string" || !model.trim())) {
        throw new Conflict("policy.manager_models must be a list of nonblank model strings; correct it in workers.yml");
      }
    }
    for (const key of ["manager_threads", "observer_threads"]) {
      if (!has(config.policy, key)) continue;
      const threads = config.policy[key];
      if (!Array.isArray(threads) || threads.some((id) => typeof id !== "string" || !id.trim())) {
        throw new Conflict(`policy.${key} must be a list of nonblank T3 thread ID strings; correct it in workers.yml`);
      }
    }
    if (has(config.policy, "manager_model_pairs")) {
      const { manager_model_pairs } = config.policy;
      if (!Array.isArray(manager_model_pairs)) throw new Conflict("policy.manager_model_pairs must be a list; correct it in workers.yml");
      for (const [index, pair] of manager_model_pairs.entries()) {
        const where = `policy.manager_model_pairs[${index}]`;
        keys(pair, ["thread", "model"], where);
        if (![pair.thread, pair.model].every((value) => nonEmptyString(value) && value === value.trim())) {
          throw new Conflict(`${where} must contain nonblank thread and model IDs without surrounding whitespace`);
        }
      }
    }
    if (has(config.policy, "browser")) {
      const { browser } = config.policy;
      keys(browser, ["profiles"], "policy.browser");
      if (has(browser, "profiles")) {
        keys(browser.profiles, browser.profiles, "policy.browser.profiles");
        for (const [id, profile] of Object.entries(browser.profiles)) {
          if (!/^\S+$/.test(id) || ["default", "incognito", "__proto__"].includes(id)) {
            throw new Conflict(`invalid bot profile ID ${id}; correct it in policy.browser.profiles`);
          }
          const where = `policy.browser.profiles.${id}`;
          keys(profile, ["urls"], where);
          if (!Array.isArray(profile.urls) || profile.urls.some((url) => {
            if (typeof url !== "string" || !/^https:\/\/[^/?#@\\\s]+(?=[/?#]|$)/i.test(url)) return true;
            try {
              const parsed = new URL(url);
              return parsed.protocol !== "https:" || parsed.username || parsed.password;
            } catch {
              return true;
            }
          })) throw new Conflict(`${where}.urls must be a list of absolute HTTPS URLs without credentials`);
        }
      }
    }
    if (has(config.policy, "schedules")) {
      const { schedules } = config.policy;
      if (!Array.isArray(schedules)) throw new Conflict("policy.schedules must be a list; correct it in workers.yml");
      for (const [index, entry] of schedules.entries()) {
        const where = `policy.schedules[${index}]`;
        keys(entry, ["name", "thread", "schedule", "task_id", "fresh_session", "allow_interval_enable"], where);
        const stringKeys = has(entry, "task_id") ? ["name", "thread", "task_id"] : ["name", "thread"];
        for (const key of stringKeys) {
          if (typeof entry[key] !== "string" || !entry[key].trim()) {
            throw new Conflict(`${where}.${key} must be a nonblank string; correct it in workers.yml`);
          }
        }
        if (has(entry, "fresh_session") && typeof entry.fresh_session !== "boolean") {
          throw new Conflict(`${where}.fresh_session must be a boolean; correct it in workers.yml`);
        }
        const { schedule } = entry;
        if (has(entry, "allow_interval_enable") && (typeof entry.allow_interval_enable !== "boolean" ||
            schedule?.type !== "interval" || !has(entry, "task_id"))) {
          throw new Conflict(`${where}.allow_interval_enable must be a boolean on an existing interval with a task_id`);
        }
        if (schedule?.type === "interval") {
          keys(schedule, ["type", "everyMs"], `${where}.schedule`);
          if (!Number.isSafeInteger(schedule.everyMs) || schedule.everyMs < 60000) {
            throw new Conflict(`${where}.schedule.everyMs must be a safe integer of at least 60000; correct it in workers.yml`);
          }
        } else if (schedule?.type === "fixed_time") {
          keys(schedule, ["type", "timeOfDay", "weekdays"], `${where}.schedule`);
          if (typeof schedule.timeOfDay !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(schedule.timeOfDay)) {
            throw new Conflict(`${where}.schedule.timeOfDay must be a 24-hour HH:MM string; correct it in workers.yml`);
          }
          if (has(schedule, "weekdays") && (!Array.isArray(schedule.weekdays) ||
              schedule.weekdays.some((day) => !isInt(day) || day < 0 || day > 6))) {
            throw new Conflict(`${where}.schedule.weekdays must be a list of integers from 0 to 6; correct it in workers.yml`);
          }
        } else if (schedule?.type === "once") {
          keys(schedule, ["type", "runAt"], `${where}.schedule`);
          const timestamp = typeof schedule.runAt === "string" &&
            /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(schedule.runAt);
          // Date can normalize impossible dates, so check the original day in UTC.
          if (!timestamp || timestamp[0] !== schedule.runAt ||
              new Date(`${timestamp[1]}T00:00:00Z`).getUTCDate() !== Number(timestamp[1].slice(-2))) {
            throw new Conflict(`${where}.schedule.runAt must be an ISO 8601 timestamp with a timezone; correct it in workers.yml`);
          }
        } else {
          throw new Conflict(`${where}.schedule.type must be interval, fixed_time, or once; correct it in workers.yml`);
        }
      }
    }
    if (has(config.policy, "stop_classifier") && config.policy.stop_classifier !== null) {
      keys(config.policy.stop_classifier, ["url", "model"], "policy.stop_classifier");
      const { url, model } = config.policy.stop_classifier;
      let parsedUrl;
      try { parsedUrl = new URL(url); } catch {}
      if (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol)) {
        throw new Conflict("policy.stop_classifier.url must be an http(s) URL; correct it in workers.yml");
      }
      if (!nonEmptyString(model)) {
        throw new Conflict("policy.stop_classifier.model must be a nonempty string; correct it in workers.yml");
      }
    }
    if (has(config.policy, "context")) {
      keys(config.policy.context, [...CONTEXT_INTEGER_KEYS, "manager_models"], "policy.context");
    }
  }
  if (has(config, "ladder")) {
    if (!Array.isArray(config.ladder)) throw new Conflict("ladder must be a list; edit workers.yml to use a list");
    for (const level of config.ladder) keys(level, ["level", "tiers", "approval", "start_for"], "ladder entry");
  }
}

export function resolveWorkerConfig(config, { allowRules = false } = {}) {
  validateWorkerShape(config, { profile: true, allowRules });
  const defaults = config.defaults ?? {};
  if (!nonEmptyString(defaults.effort)) throw new Conflict("defaults.effort must be a nonempty string; set it in workers.yml");
  if (!isInt(defaults.timeout_s) || defaults.timeout_s <= 0) throw new Conflict("defaults.timeout_s must be a positive integer; set it in workers.yml");
  if (defaults.budget_usd != null && !positive(defaults.budget_usd)) {
    throw new Conflict("defaults.budget_usd must be positive and finite or null; correct it in workers.yml");
  }
  const result = clone(config);
  const tiers = {};
  for (const [name, tier] of Object.entries(result.tiers ?? {})) if (tier !== null) tiers[name] = tier;
  result.tiers = tiers;
  for (const [name, raw] of Object.entries(tiers)) {
    if (!isDict(raw)) throw new Conflict(`tier ${name} must be a mapping; edit its entry in workers.yml`);
    const tier = { ...defaults, opt_in: false, ...raw };
    tiers[name] = tier;
    const harness = tier.harness;
    const hasProvider = has(tier, "provider");
    if (hasProvider && (!nonEmptyString(tier.provider) || !tier.provider.trim())) {
      throw new Conflict(`tier ${name}: provider must be a nonblank string; correct it in workers.yml`);
    }
    if (!nonEmptyString(tier.model) || ((!hasProvider || has(tier, "harness")) && !["codex", "claude"].includes(harness))) {
      throw new Conflict(`tier ${name} needs a model string and, unless provider is set, a harness; correct its entry in workers.yml`);
    }
    if (has(tier, "options") && (!isDict(tier.options) ||
        Object.values(tier.options).some((value) => typeof value !== "string" && typeof value !== "boolean"))) {
      throw new Conflict(`tier ${name}: options must be a mapping of strings or booleans; correct it in workers.yml`);
    }
    if (has(tier, "access") && !["write", "read-only"].includes(tier.access)) {
      throw new Conflict(`tier ${name}: access must be write or read-only; correct it in workers.yml`);
    }
    if (has(tier, "isolation")) {
      if (!Array.isArray(tier.isolation) || !tier.isolation.length ||
          tier.isolation.some((value) => !["shared", "worktree"].includes(value))) {
        throw new Conflict(`tier ${name}: isolation must be a nonempty list of shared or worktree; correct it in workers.yml`);
      }
      if (tier.access === "read-only" && tier.isolation.includes("worktree")) {
        throw new Conflict(`tier ${name}: read-only tiers cannot list worktree in isolation; correct it in workers.yml`);
      }
    }
    if (has(tier, "stamp") && (typeof tier.stamp !== "string" || !tier.stamp.trim())) {
      throw new Conflict(`tier ${name}: stamp must be a nonblank string; correct it in workers.yml`);
    }
    if (!nonEmptyString(tier.effort)) throw new Conflict(`tier ${name}: effort must be a nonempty string; set it in workers.yml`);
    if (!isInt(tier.timeout_s) || tier.timeout_s <= 0) throw new Conflict(`tier ${name}: timeout_s must be a positive integer; correct it in workers.yml`);
    const budget = tier.budget_usd;
    if (budget != null && (harness !== "claude" || !positive(budget))) {
      throw new Conflict(`tier ${name}: budget_usd must be positive and finite or null, and Claude only; correct it in workers.yml`);
    }
    if (has(tier, "claude_route") && (harness !== "codex" ||
        (tier.claude_route !== null && !nonEmptyString(tier.claude_route)))) {
      throw new Conflict(`tier ${name}: claude_route is a Codex-only string or null; correct it in workers.yml`);
    }
    if (typeof tier.opt_in !== "boolean") throw new Conflict(`tier ${name}: opt_in must be boolean; correct it in workers.yml`);
    if (has(tier, "weekly_brake_percent") && (!positive(tier.weekly_brake_percent) || tier.weekly_brake_percent > 100)) {
      throw new Conflict(`tier ${name}: weekly_brake_percent must be > 0 and <= 100; correct it in workers.yml`);
    }
  }
  if (has(result, "routing")) {
    keys(result.routing, result.routing, "routing");
    try {
      if (validateChiefRouting(result.routing) && !isEscalationAddress(result.policy?.chief_pm)) {
        throw new Error("routing.chief requires policy.chief_pm");
      }
    } catch (error) {
      throw new Conflict(error.message);
    }
    for (const [kind, names] of Object.entries(result.routing)) {
      if (isChiefRoutingEntry(kind, names)) continue;
      if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || !has(tiers, name))) {
        throw new Conflict(`routing for ${kind} must be a list of configured tier names; correct it in workers.yml`);
      }
    }
  }
  const seenLevels = new Set();
  const seenTiers = new Set();
  if (!Array.isArray(result.ladder) || !result.ladder.length) throw new Conflict("ladder must be a nonempty list; correct it in workers.yml");
  for (const level of result.ladder) {
    const name = level.level;
    if (!nonEmptyString(name) || seenLevels.has(name)) throw new Conflict("ladder level must be a unique nonempty string; correct levels in workers.yml");
    seenLevels.add(name);
    const names = level.tiers;
    if (!Array.isArray(names) || !names.length) throw new Conflict(`level ${name}: tiers must be a nonempty list; correct it in workers.yml`);
    for (const tier of names) {
      if (typeof tier !== "string" || !has(tiers, tier)) throw new Conflict(`level ${name}: undefined tier ${tier}; define it in tiers or remove it from the ladder in workers.yml`);
      if (seenTiers.has(tier)) throw new Conflict(`tier ${tier} occurs in multiple ladder entries; keep it in one ladder entry in workers.yml`);
      if (tiers[tier].opt_in) throw new Conflict(`opt_in tier ${tier} cannot appear in the ladder; remove it from the ladder in workers.yml`);
      seenTiers.add(tier);
    }
    if (has(level, "approval") && level.approval !== "required") throw new Conflict("ladder approval must be required or absent; correct it in workers.yml");
    if (has(level, "start_for") && (!Array.isArray(level.start_for) || level.start_for.some((kind) => !nonEmptyString(kind)))) {
      throw new Conflict("start_for must be a list of task-kind strings; correct it in workers.yml");
    }
  }
  const policy = result.policy ?? {};
  if (!isInt(policy.max_auto_rework) || policy.max_auto_rework < 0) {
    throw new Conflict("policy.max_auto_rework must be a nonnegative integer; correct it in workers.yml");
  }
  policy.observer_threads ??= [];
  const context = policy.context ?? {};
  for (const key of CONTEXT_INTEGER_KEYS) {
    const value = context[key];
    if (key !== "max_tokens" && value == null) continue;
    if (!isInt(value) || value <= 0) {
      throw new Conflict(`policy.context.${key} must be a positive integer` + (key !== "max_tokens" ? " or null" : "") + "; correct it in workers.yml");
    }
  }
  if (context.worker_window != null && context.worker_window < 100000) {
    throw new Conflict("policy.context.worker_window must be at least 100000 or null; correct it in workers.yml");
  }
  if (has(context, "manager_models") && (!Array.isArray(context.manager_models) ||
      context.manager_models.some((model) => !nonEmptyString(model) || !model.trim()))) {
    throw new Conflict("policy.context.manager_models must be a list of model strings; correct it in workers.yml");
  }
  if (!has(context, "manager_models")) context.manager_models = ["claude-opus-5-5"];
  return result;
}

export const FRAGMENT_POLICY_KEYS = ["schedules", "manager_threads", "manager_model_pairs"];

export function mergePersonalWorkerFragments(config, personal, fragments, load) {
  if (!fragments.length) return config;
  const sources = [[personal, config.policy ?? {}], ...fragments.map((file) => [file, load(file, { fragment: true }).policy])];
  config.policy ??= {};
  for (const key of FRAGMENT_POLICY_KEYS) {
    const seen = new Map();
    let combined;
    for (const [file, policy] of sources) {
      if (!has(policy, key)) continue;
      combined ??= [];
      for (const entry of policy[key]) {
        let identities;
        if (key === "schedules") {
          identities = [["thread and name", [entry.thread, entry.name]]];
          if (has(entry, "task_id")) identities.push(["task_id", entry.task_id]);
        } else if (key === "manager_model_pairs") {
          identities = [["thread and model", [entry.thread, entry.model]]];
        } else {
          identities = [["thread", entry]];
        }
        for (const [kind, value] of identities) {
          const identity = JSON.stringify([kind, value]);
          if (seen.has(identity)) {
            throw new Conflict(`duplicate policy.${key} ${kind} ${JSON.stringify(value)} in ${file}; already listed in ${seen.get(identity)}`);
          }
          seen.set(identity, file);
        }
        combined.push(entry);
      }
    }
    if (combined) config.policy[key] = combined;
  }
  return config;
}

export function validateWorkerProfiles(config) {
  const profiles = has(config, "profiles") ? config.profiles : {};
  keys(profiles, profiles, "profiles");
  for (const [name, profile] of Object.entries(profiles)) {
    if (!name) throw new Conflict("profile name must be a nonempty string; assign a name in workers.yml");
    validateWorkerShape(profile, { profile: true });
    if (isDict(profile.routing) && Object.entries(profile.routing).some(([key, value]) => isChiefRoutingEntry(key, value))) {
      throw new Conflict("Chief routing belongs in base routing in workers.yml");
    }
    for (const key of ["one_shot_jobs", "one_shot_thermal_hosts", "inbox_intake", "manager_result_checkpoint"]) {
      if (profile.policy && has(profile.policy, key)) {
        throw new Conflict(`policy.${key} belongs in the base policy; move it out of the profile in workers.yml`);
      }
    }
    if (profile.policy && has(profile.policy, "chief_pm")) {
      throw new Conflict("policy.chief_pm belongs in the base policy; move it out of the profile in workers.yml");
    }
    if (profile.policy && has(profile.policy, "prompt_triage")) {
      throw new Conflict("policy.prompt_triage belongs in the base policy; move it out of the profile in workers.yml");
    }
  }
}

function loadWorkerConfig(file, { fragment = false, distributedBase = false, config, modern = false } = {}) {
  if (modern) return validateLayer(readConfig(file), distributedBase ? "shipped" : fragment ? "fragment" : "team");
  if (config === undefined) {
    try {
      config = parseWorkersYaml(utf8(read(file)));
    } catch (error) {
      throw new Conflict(`invalid YAML in ${file}: ${error.message}; correct the file and rerun the command`);
    }
  }
  if (fragment) {
    try {
      keys(config, ["version", "policy"], "workers fragment");
      keys(config.policy, FRAGMENT_POLICY_KEYS, "fragment policy");
      validateWorkerShape(config);
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
      throw new Conflict(`${file}: ${error.message}`);
    }
  } else validateWorkerShape(config, { allowRules: distributedBase });
  if (has(config, "version") && config.version !== 2) throw new Conflict(`${file}: version must be 2; correct the file and rerun the command`);
  validateWorkerProfiles(config);
  return config;
}

export function workerBundle(distributed, overlays = [], home = null, {
  personal, fragments = [], localOverride, userLayer, team, modernBase = false,
} = {}) {
  const local = userLayer
    ? { config: validateLayer(userLayer, "user"), layer: sourceRules(userLayer) }
    : localOverride && present(localOverride) ? readWorkerRuleSource(localOverride) : null;
  let distributedSource;
  if (local?.layer.rules.length) {
    distributedSource = modernBase ? { layer: sourceRules(readConfig(distributed)) } : readWorkerRuleSource(distributed);
    composeSourceRules({ distributed: distributedSource.layer, personal: local.layer });
  }
  // User rules are evaluated by the dry run. The existing hook bundle uses distributed rules.
  if (local?.config.policy) {
    local.config.policy = { ...local.config.policy };
    delete local.config.policy.rules;
  }
  let config = loadWorkerConfig(distributed, { distributedBase: true, modern: modernBase, config: distributedSource?.config });
  if (config.version !== (modernBase ? 3 : 2)) throw new Conflict(`${distributed}: invalid distributed Worker configuration version`);
  if (personal) config = mergeWorkers(config, mergePersonalWorkerFragments(present(personal) ? loadWorkerConfig(personal) : {}, personal, fragments, loadWorkerConfig));
  if (team) config = mergeWorkers(config, team);
  for (const overlay of overlays) if (present(overlay)) config = mergeWorkers(config, loadWorkerConfig(overlay));
  if (local) config = mergeWorkers(config, userLayer ? local.config : loadWorkerConfig(localOverride, { config: local.config }));
  return resolveWorkerBundle(config, home);
}

export function resolveWorkerBundle(config, home) {
  const base = {};
  for (const key of ["defaults", "tiers", "ladder", "policy", "routing"]) if (has(config, key)) base[key] = config[key];
  const { chief_pm: chief, inbox_intake: intake } = base.policy ?? {};
  if (intake && (!chief || (chief.environment === intake.coordinator.environment && chief.thread === intake.coordinator.thread))) {
    throw new Conflict("policy.inbox_intake requires a policy.chief_pm address distinct from its Coordinator");
  }
  const profiles = {};
  // Each input was validated before merging, so any inherited rules came from the distributed base.
  for (const [name, profile] of Object.entries(has(config, "profiles") ? config.profiles : {})) {
    profiles[name] = resolveWorkerConfig(mergeWorkers(base, profile), { allowRules: true });
  }
  const selected = config.profile ?? null;
  if (selected !== null && (typeof selected !== "string" || !has(profiles, selected))) {
    throw new Conflict(`undefined default profile: ${selected}; select a defined profile in workers.yml`);
  }
  const rules = has(config, "select") ? config.select : [];
  if (!Array.isArray(rules)) throw new Conflict("select must be a list; correct it in workers.yml");
  const resolvedRules = [];
  for (const rule of rules) {
    keys(rule, ["path", "profile"], "select entry");
    if (typeof rule.profile !== "string" || !has(profiles, rule.profile)) {
      throw new Conflict(`select references undefined profile: ${rule.profile ?? "None"}; select a defined profile in workers.yml`);
    }
    let rulePath = rule.path;
    if (!nonEmptyString(rulePath)) throw new Conflict("select.path must be a nonempty string; correct it in workers.yml");
    if (rulePath === "~" || rulePath.startsWith("~/") || (windows && rulePath.startsWith("~\\"))) {
      rulePath = String(home || os.homedir()) + rulePath.slice(1);
    }
    resolvedRules.push({ path: resolvePath(rulePath), profile: rule.profile });
  }
  return { base: resolveWorkerConfig(base, { allowRules: true }), profiles, profile: selected, select: resolvedRules };
}

export function effectiveWorkers(bundle, cwd) {
  const directory = resolvePath(cwd);
  let profile = bundle.profile;
  for (const rule of bundle.select) {
    if (isRelativeTo(directory, rule.path)) {
      profile = rule.profile;
      break;
    }
  }
  return { ...clone(profile ? bundle.profiles[profile] : bundle.base), profile };
}

const digest = (data) => crypto.createHash("sha256").update(data).digest("hex");

function retiredSkillDigest(directory) {
  const files = [];
  let total = 0;
  function collect(current, prefix = "") {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        if (fs.readdirSync(file).length === 0) return false;
        if (!collect(file, `${prefix}${entry.name}/`)) return false;
      } else if (entry.isFile()) {
        const info = fs.lstatSync(file);
        if (info.size > LIMIT || (total += info.size) > LIMIT) return false;
        const content = fs.readFileSync(file);
        files.push([Buffer.from(`${prefix}${entry.name}`), content]);
      } else return false;
    }
    return true;
  }
  if (!collect(directory) || files.length === 0) return null;
  const hash = crypto.createHash("sha256");
  for (const [name, content] of files.sort(([a], [b]) => Buffer.compare(a, b))) {
    hash.update(name);
    hash.update("\0");
    hash.update(String(content.length));
    hash.update("\0");
    hash.update(content);
  }
  return hash.digest("hex");
}
const personalIdentityMatches = (saved, current) => isDict(saved) && isDict(current) && saved.name === current.name &&
  ["source", "sourceType", "skillPath"].every((key) => typeof current[key] !== "string" || saved[key] === current[key]);
const sha256File = (file) => {
  const hash = crypto.createHash("sha256");
  const descriptor = fs.openSync(file, "r");
  const chunk = Buffer.alloc(64 * 1024);
  try {
    for (let count; (count = fs.readSync(descriptor, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, count));
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest("hex");
};

function refreshTree(directory, home) {
  inspect(directory, home, { directory: true });
  if (!present(directory)) return null;
  const entries = [];
  function walk(file, isDirectory) {
    inspect(file, home, { directory: isDirectory });
    const mode = fs.lstatSync(file).mode & 0o777;
    entries.push([path.relative(directory, file), mode, isDirectory ? null : sha256File(file)]);
    if (isDirectory) {
      for (const name of fs.readdirSync(file).sort()) {
        const child = path.join(file, name);
        walk(child, fs.lstatSync(child).isDirectory());
      }
    }
  }
  walk(directory, true);
  return entries;
}

const personalManifestFor = (directory, home) => {
  const root = path.resolve(directory);
  inspect(root, home, { directory: true });
  if (!fs.lstatSync(root).isDirectory()) {
    throw new Conflict("personal skill is not in its native canonical directory; resolve its path before running awb install");
  }
  const files = Object.create(null);
  const walk = (current, relative = "") => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (/[\\\t\r\n]/.test(entry.name)) throw new Conflict("personal skill contains a path that cannot be represented in its manifest");
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      const info = fs.lstatSync(full);
      if (info.isDirectory()) walk(full, rel);
      else if (info.isFile()) files[rel] = sha256File(full);
      else throw new Conflict("personal skill contains an unsupported file type; resolve it before running awb install");
    }
  };
  walk(root);
  const sorted = Object.keys(files).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const manifest = Buffer.from(sorted.map((name) => `${name}\t${files[name]}\n`).join(""), "utf8");
  return { files: Object.fromEntries(sorted.map((name) => [name, files[name]])), manifest_sha256: digest(manifest) };
};
// Codex hashes the sorted, normalized declaration (hooks/src/engine/discovery.rs and
// config/src/fingerprint.rs). These fields cover AWB's synchronous command handlers.
const CODEX_EVENT_LABELS = { PreToolUse: "pre_tool_use", PostToolUse: "post_tool_use", Stop: "stop", UserPromptSubmit: "user_prompt_submit" };
const sortedJson = (value) => (Array.isArray(value) ? value.map(sortedJson)
  : isDict(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key])])) : value);

export function codexHookHash(event, matcher, handler) {
  const identity = {
    event_name: CODEX_EVENT_LABELS[event],
    hooks: [{ type: "command", command: handler.command, timeout: Math.max(1, handler.timeout ?? 600), async: handler.async === true }],
  };
  // Codex ignores matchers on Stop and UserPromptSubmit.
  if (event !== "Stop" && event !== "UserPromptSubmit" && matcher != null) identity.matcher = matcher;
  return "sha256:" + digest(Buffer.from(JSON.stringify(sortedJson(identity)), "utf8"));
}

export const codexHookKey = (file, event, group, handler = 0) => `${file}:${CODEX_EVENT_LABELS[event]}:${group}:${handler}`;
const isCodexHookTable = (value) => isDict(value) && !(value instanceof Date);
const CODEX_HOOK_STATE_FIELDS = { enabled: "boolean", trusted_hash: "string", trusted_content_hash: "string" };
const validCodexHookState = (state) => isCodexHookTable(state) &&
  Object.entries(CODEX_HOOK_STATE_FIELDS).every(([key, type]) => !has(state, key) || typeof state[key] === type);
const codexTrustMatches = (state, hash) => validCodexHookState(state) && state.trusted_hash === hash;
function codexTrustAliases(states) {
  const aliases = new Set();
  for (const key of Object.keys(states)) {
    // Rust str::trim uses Unicode White_Space.
    const trimmed = key.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    if (trimmed !== key) aliases.add(trimmed);
  }
  return aliases;
}

function codexTrustStatus({ key, hash }, states, aliases) {
  if (aliases.has(key)) return "modified";
  if (!has(states, key)) return "untrusted";
  return codexTrustMatches(states[key], hash) ? "trusted" : "modified";
}

// The fields consumed by Codex's HooksFile and HookHandlerConfig deserializers.
// Discovery can skip valid declarations, such as prompt hooks, individually.
const optionalHookString = (handler, key) => handler[key] == null || typeof handler[key] === "string";
const optionalHookUnsigned = (handler, key, numberSource) => {
  const value = handler[key];
  if (value == null) return true;
  if (typeof value !== "number") return false;
  const source = numberSource(handler, key);
  return /^\d{1,20}$/.test(source) && BigInt(source) < 2n ** 64n;
};

// MCP hook input is a JSON object whose values must be representable in TOML.
function validCodexMcpInput(handler, key, numberSource) {
  const tomlValue = (container, key) => {
    const value = container[key];
    if (value === null) return false;
    if (typeof value === "object") return Object.keys(value).every((child) => tomlValue(value, child));
    if (typeof value !== "number") return true;
    const source = numberSource(container, key);
    if (!/^\d{1,20}$/.test(source)) return Number.isFinite(value);
    const integer = BigInt(source);
    return integer < 2n ** 63n || (integer >= 2n ** 64n && Number.isFinite(value));
  };
  const input = handler[key];
  return !has(handler, key) || (isDict(input) && Object.keys(input).every((child) => tomlValue(input, child)));
}

const CODEX_HOOK_SHARED_HANDLER_FIELDS = {
  timeout: optionalHookUnsigned,
  additionalContextLimit: optionalHookUnsigned,
  statusMessage: optionalHookString,
  onFailure: (handler, key) => handler[key] == null || ["continue", "block"].includes(handler[key]),
};
const requiredHookString = (handler, key) => typeof handler[key] === "string";
const CODEX_HOOK_HANDLER_FIELDS = {
  command: {
    ...CODEX_HOOK_SHARED_HANDLER_FIELDS,
    command: requiredHookString,
    async: (handler, key) => !has(handler, key) || typeof handler[key] === "boolean",
    commandWindows: optionalHookString,
    command_windows: optionalHookString,
  },
  mcp_tool: {
    ...CODEX_HOOK_SHARED_HANDLER_FIELDS,
    server: requiredHookString,
    tool: requiredHookString,
    input: validCodexMcpInput,
  },
  prompt: {},
  agent: {},
};

function codexHookHandlerFields(handler) {
  if (isDict(handler) && typeof handler.type === "string" && has(CODEX_HOOK_HANDLER_FIELDS, handler.type)) {
    return CODEX_HOOK_HANDLER_FIELDS[handler.type];
  }
}

function validCodexHookHandler(handler, numberSource) {
  const fields = codexHookHandlerFields(handler);
  return fields !== undefined && Object.entries(fields).every(([key, valid]) => valid(handler, key, numberSource)) &&
    (handler.type !== "command" || !(has(handler, "commandWindows") && has(handler, "command_windows")));
}

const CODEX_HOOK_GROUP_FIELDS = { matcher: null, hooks: [codexHookHandlerFields] };
const CODEX_HOOK_FILE_FIELDS = {
  description: null,
  hooks: Object.fromEntries(CODEX_NATIVE_EVENTS.map((event) => [event, [CODEX_HOOK_GROUP_FIELDS]])),
};

// JSON.parse keeps the last value for each key. Scan the validated source for
// repeated fields only at the locations where Codex consumes them.
function hasDuplicateCodexHookFields(source, parsed) {
  const tokens = /[{}\[\],"]/g;
  const stringEnd = /["\\]/g;
  const colon = /[ \t\r\n]*:/y;
  const containers = [];
  for (let token; (token = tokens.exec(source));) {
    const parent = containers.at(-1);
    if (token[0] === "{" || token[0] === "[") {
      const array = token[0] === "[";
      let fields = parent ? parent.child : CODEX_HOOK_FILE_FIELDS;
      const value = fields == null ? undefined : parent ? parent.value?.[parent.key] : parsed;
      if (fields === codexHookHandlerFields) fields = { type: null, ...codexHookHandlerFields(value) };
      if (array ? !Array.isArray(fields) : !isDict(fields)) fields = null;
      containers.push({
        array, fields, value,
        key: array ? 0 : null,
        child: array ? fields?.[0] : null,
        seen: !array && fields ? new Set() : null,
      });
    } else if (token[0] === "}" || token[0] === "]") {
      containers.pop();
    } else if (token[0] === ",") {
      if (parent.array) parent.key++;
    } else {
      stringEnd.lastIndex = tokens.lastIndex;
      while (stringEnd.exec(source)[0] === "\\") stringEnd.lastIndex++;
      tokens.lastIndex = stringEnd.lastIndex;
      colon.lastIndex = stringEnd.lastIndex;
      if (!parent?.seen || !colon.test(source)) continue;
      const key = JSON.parse(source.slice(token.index, stringEnd.lastIndex));
      parent.key = key;
      parent.child = null;
      if (!has(parent.fields, key)) continue;
      if (parent.seen.has(key)) return true;
      parent.seen.add(key);
      parent.child = parent.fields[key];
    }
  }
  return false;
}

const isFile = (target) => {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
};
const read = (target) => (present(target) ? fs.readFileSync(target) : Buffer.alloc(0));

// Like Python Path.resolve(): follow symlinks for the part that exists.
function resolvePath(target) {
  const absolute = path.resolve(target);
  let existing = absolute;
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

const count = (data, needle) => {
  let total = 0;
  for (let at = data.indexOf(needle); at !== -1; at = data.indexOf(needle, at + needle.length)) total++;
  return total;
};

function splitBlock(data, begin = BEGIN, finish = END) {
  if (!count(data, begin) && !count(data, finish)) return [null, data];
  if (count(data, begin) !== 1 || count(data, finish) !== 1) {
    throw new Conflict("duplicate or unbalanced managed markers; repair the markers manually, then rerun the command");
  }
  const start = data.indexOf(begin);
  let end = data.indexOf(finish);
  if (end < start) throw new Conflict("managed markers are reversed; reorder the markers manually, then rerun the command");
  const inside = data.subarray(start + begin.length, end);
  if (MARKERS.some((marker) => inside.includes(marker))) throw new Conflict("managed markers are nested or overlapping; repair the markers manually, then rerun the command");
  end += finish.length;
  if (data[end] === 0x0d && data[end + 1] === 0x0a) end += 1;
  if (data[end] === 0x0a) end += 1;
  return [data.subarray(start, end), Buffer.concat([data.subarray(0, start), data.subarray(end)])];
}

// Python bytes.splitlines(keepends=True): split on \n, \r and \r\n.
function splitByteLines(data) {
  const lines = [];
  let start = 0;
  for (let index = 0; index < data.length; index++) {
    if (data[index] === 0x0a || data[index] === 0x0d) {
      if (data[index] === 0x0d && data[index + 1] === 0x0a) index++;
      lines.push(data.subarray(start, index + 1));
      start = index + 1;
    }
  }
  if (start < data.length) lines.push(data.subarray(start));
  return lines;
}

// Return import lines resolving lexically to the shared instructions.
function importLines(data, home, claudeParent, shared) {
  const matches = [];
  const sharedPath = path.resolve(shared);
  for (const line of splitByteLines(data)) {
    const stripped = line.toString("latin1").replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, "");
    if (!stripped.startsWith("@")) continue;
    const token = Buffer.from(stripped.slice(1), "latin1");
    if (!token.length || token.toString("latin1").split(/[ \t\n\r\v\f]+/).filter(Boolean).length !== 1) continue;
    let target = token.toString("utf8");
    if (target.startsWith("~/")) target = path.join(home, target.slice(2));
    else if (!path.isAbsolute(target)) target = path.join(claudeParent, target);
    if (path.relative(target, sharedPath) === "") matches.push(line);
  }
  return matches;
}

function removeExactLine(data, line) {
  const lines = splitByteLines(data);
  const index = lines.findIndex((current) => current.equals(line));
  if (index === -1) throw new Conflict("managed Claude import missing or modified; left unchanged; restore the import line recorded in state.json, then rerun");
  lines.splice(index, 1);
  return Buffer.concat(lines);
}

const isAgyIncludeLine = (line) => {
  let end = line.length;
  if (end && line[end - 1] === 0x0a) end--;
  if (end && line[end - 1] === 0x0d) end--;
  return line.subarray(0, end).equals(AGY_IMPORT);
};

function removeAgyInclude(data, separator) {
  const lines = splitByteLines(data);
  const index = lines.findIndex(isAgyIncludeLine);
  if (index === -1) throw new Conflict("managed Antigravity include missing or modified; left unchanged; restore it in ~/.gemini/AGENTS.md, then rerun awb install");
  const start = lines.slice(0, index).reduce((total, line) => total + line.length, 0);
  const end = start + lines[index].length;
  const removeStart = separator && end === data.length && start > 0 && data[start - 1] === 0x0a ? start - 1 : start;
  return Buffer.concat([data.subarray(0, removeStart), data.subarray(end)]);
};

function syncDir(directory) {
  if (windows) return;
  const descriptor = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

const temporaryName = (directory) => path.join(directory, `.agent-workbench-${crypto.randomBytes(6).toString("hex")}`);

export function atomic(target, data, mode = 0o600, publish = null) {
  if (!publish && present(target) && !isSymlink(target) && read(target).equals(data)) return false;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const name = temporaryName(path.dirname(target));
  try {
    const descriptor = fs.openSync(name, "wx", 0o600);
    try {
      fs.fchmodSync(descriptor, mode);
      for (let written = 0; written < data.length;) written += fs.writeSync(descriptor, data, written);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    if (publish) publish(name, target);
    else fs.renameSync(name, target);
    syncDir(path.dirname(target));
  } finally {
    if (present(name)) fs.unlinkSync(name);
  }
  return true;
}

function atomicLink(target, destination) {
  if (isSymlink(target) && fs.readlinkSync(target) === destination) return false;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const name = temporaryName(path.dirname(target));
  try {
    fs.symlinkSync(destination, name);
    fs.renameSync(name, target);
    syncDir(path.dirname(target));
  } finally {
    if (present(name)) fs.unlinkSync(name);
  }
  return true;
}

function snapshot(target) {
  if (isSymlink(target)) return ["link", fs.readlinkSync(target), null];
  if (present(target)) return ["file", read(target), fs.statSync(target).mode & 0o7777];
  return ["absent", null, null];
}

const sameValue = (a, b) => (Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b);

function unchangedSnapshot(target, expected) {
  const current = snapshot(target);
  return current[0] === expected[0] && sameValue(current[1], expected[1]) && current[2] === expected[2];
}

// Roll back this operation's writes, retaining independently changed entries.
// An exclusively created file supplies a predicate confirming the write belongs to this transaction.
function transaction(plans, action) {
  const before = new Map([...plans].map(([target, [, , , ownsNewFile]]) =>
    [target, ownsNewFile ? ["absent", null, null] : snapshot(target)]));
  try {
    return action();
  } catch (original) {
    const problems = [];
    for (const target of [...plans.keys()].reverse()) {
      try {
        const planned = plans.get(target);
        const ownsNewFile = planned[3];
        if (ownsNewFile && !ownsNewFile()) continue;
        const current = snapshot(target);
        const old = before.get(target);
        if (current[0] === old[0] && sameValue(current[1], old[1]) && current[2] === old[2]) continue;
        if (current[0] !== planned[0] || !sameValue(current[1], planned[1])) {
          problems.push(`changed foreign entry retained: ${target}`);
          continue;
        }
        const [kind, value, mode] = old;
        if (kind === "absent") fs.unlinkSync(target);
        else if (kind === "link") atomicLink(target, value);
        else atomic(target, value, mode);
      } catch (error) {
        problems.push(`rollback could not restore ${target}: ${error.message}`);
      }
    }
    if (problems.length) throw new Conflict("operation failed; inspect retained backups and state: " + problems.join("; ") + "; resolve each listed file, then retry the operation");
    throw original;
  }
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
};

// A lock is stale when its owner pid is dead. A lock without a readable pid is only stale once its
// creator has had time to write one.
function lockStale(lock) {
  let pid = NaN;
  try {
    pid = Number(fs.readFileSync(path.join(lock, "pid"), "utf8"));
  } catch {}
  try {
    return pid ? !pidAlive(pid) : Date.now() - fs.statSync(lock).mtimeMs > 10000;
  } catch {
    return false;
  }
}

const uniqueName = (lock, label) => `${lock}.${label}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

// Move a stale lock aside before deleting it, then re-check what was moved: another process may
// have replaced the stale lock with a live one between the check and the rename.
function reclaimStaleLock(lock) {
  if (!lockStale(lock)) return false;
  const aside = uniqueName(lock, "stale");
  try {
    fs.renameSync(lock, aside);
  } catch {
    return true;
  }
  if (lockStale(aside)) {
    fs.rmSync(aside, { recursive: true, force: true });
    return true;
  }
  try {
    fs.renameSync(aside, lock);
  } catch {
    fs.rmSync(aside, { recursive: true, force: true });
  }
  return false;
}

// Only the owner (the pid file names this process) removes a lock.
function releaseLock(lock) {
  try {
    if (Number(fs.readFileSync(path.join(lock, "pid"), "utf8")) !== process.pid) return;
    const aside = uniqueName(lock, "done");
    fs.renameSync(lock, aside);
    fs.rmSync(aside, { recursive: true, force: true });
  } catch {}
}

// Create a directory with default modes for parents and the given mode only on the leaf.
function mkdirLeaf(directory, mode) {
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  try {
    fs.mkdirSync(directory, { mode });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  fs.chmodSync(directory, mode);
}

function utf8(data) {
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
}

function strictBase64(text) {
  const decoded = Buffer.from(text, "base64");
  if (decoded.toString("base64") !== text) throw new TypeError("invalid base64");
  return decoded;
}

const need = (object, key) => {
  if (!isDict(object) || !has(object, key)) throw new TypeError(`missing ${key}`);
  return object[key];
};

const NATIVE_TYPES = {
  claude: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "string", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "string" },
  codex: { model_auto_compact_token_limit: "int", model_context_window: "int" },
};
const nativeTypeOk = (type, value) => (type === "string" ? typeof value === "string" : isInt(value));
const MODEL_SETTINGS_PREFIX = "modelSettings.";
const AUTO_COMPACT_SUFFIX = ".autoCompactWindow";
const claudeModelWindow = (key) => key.startsWith(MODEL_SETTINGS_PREFIX) && key.endsWith(AUTO_COMPACT_SUFFIX) &&
  key.length > MODEL_SETTINGS_PREFIX.length + AUTO_COMPACT_SUFFIX.length;
const claudeWindow = (key) => key === "autoCompactWindow" || claudeModelWindow(key);

function claudeSettingPath(key) {
  if (key === "autoCompactWindow") return [key];
  if (claudeModelWindow(key)) {
    return ["modelSettings", key.slice(MODEL_SETTINGS_PREFIX.length, -AUTO_COMPACT_SUFFIX.length), "autoCompactWindow"];
  }
  return ["env", key];
}

function claudeSettingParent(settings, segments, { create = false } = {}) {
  let parent = settings;
  for (const segment of segments.slice(0, -1)) {
    if (!has(parent, segment)) {
      if (!create) return undefined;
      // Model IDs are literal JSON keys, including names inherited from Object.prototype.
      Object.defineProperty(parent, segment, { value: {}, enumerable: true, configurable: true, writable: true });
    }
    parent = parent[segment];
    if (!isDict(parent)) return null;
  }
  return parent;
}

export class Setup {
  constructor(home, { antigravity = false, explicitHome = true, readWorkerConfig = true, stagedSkills } = {}) {
    this.home = path.resolve(home);
    this.explicitHome = explicitHome;
    this.isRealHome = path.relative(this.home, os.homedir()) === "";
    this.configDirectory = userConfigDirectory(explicitHome ? this.home : undefined);
    this.antigravity = antigravity;
    const at = (...parts) => path.join(this.home, ...parts);
    this.shared = at(".agents/AGENTS.md");
    this.codex = at(".codex/AGENTS.md");
    this.claude = at(".claude/CLAUDE.md");
    this.launcher = managedLauncher(this.home, "agent-workbench");
    this.awbLauncher = managedLauncher(this.home, "awb");
    this.root = workbenchStateDir(this.home);
    this.rosterRoot = undefined;
    this.rosterModule = undefined;
    this.statePath = path.join(this.root, "state.json");
    this.script = workbenchScript(this.home);
    this.assetHome = stagedSkills ?? this.home;
    this.assetScript = workbenchScript(this.assetHome);
    this.template = path.join(path.dirname(this.assetScript), "../assets/AGENTS.md");
    this.target = "../.agents/AGENTS.md";
    this.agents = at(".claude/agents");
    const orchestration = path.join(this.assetHome, ".agents", "skills", RULES_SKILL);
    this.claudeSettings = at(".claude/settings.json");
    this.codexSettings = at(".codex/config.toml");
    this.codexHooks = at(".codex/hooks.json");
    this.legacyModels = path.join(orchestration, "workers.yml");
    const modernModels = path.join(orchestration, "config.yml");
    this.models = present(modernModels) ? modernModels : this.legacyModels;
    this.userConfig = readWorkerConfig ? readUserConfig(this.configDirectory, this.home) : null;
    this.selectPersonal(readWorkerConfig ? selectedPersonalSkill(this.home, this.userConfig) : undefined);
    this.gemini = at(".gemini/AGENTS.md");
    this.workersPath = path.join(this.root, "workers.json");
    this.worker = path.join(orchestration, "references/worker.md");
    this.policyHook = at(".agents", "skills", RULES_SKILL, "scripts/policy-hook");
    this.nativePolicyHook = windows ? this.policyHook + ".mjs" : this.policyHook;
    this.nativeHookAsset = path.join(this.assetHome, path.relative(this.home, this.nativePolicyHook));
    this.lockPath = path.join(this.root, "lock.d");
    const xdg = process.env.XDG_CONFIG_HOME ?? "";
    const config = this.isRealHome && xdg && path.isAbsolute(xdg) ? xdg : at(".config");
    this.override = path.join(config, "agent-workbench/workers.yml");
  }

  selectPersonal(name) {
    this.personalName = name;
    this.personal = name ? path.join(this.assetHome, ".agents", "skills", name) : undefined;
    this.personalInstructions = this.personal ? path.join(this.personal, "AGENTS.md") : undefined;
  }

  launcherBytes() {
    if (windows) {
      const [node, script, home] = [process.execPath, this.script, this.home].map((file) => '"' + file.replaceAll("%", "%%") + '"');
      const identity = ['set "AWB_INVOKED_AS=%~f0"', 'set "AWB_PACKAGE_VERSION="'].join("\r\n");
      const legacyComment = "rem Managed by agent-workbench; ownership is recorded in state.json.";
      // Keep the legacy EOF offset when cmd.exe resumes reading after replacing this file.
      // Leave Node on the last line so its exit code becomes the batch exit code.
      const comment = "rem".padEnd(legacyComment.length - identity.length - "\r\n".length);
      const command = [node, script, ...(this.isRealHome ? [] : ["--home", home]), "%*"].join(" ");
      return Buffer.from(["@echo off", "setlocal DisableDelayedExpansion", comment, identity, command, ""].join("\r\n"));
    }
    return Buffer.from("#!/bin/sh\n" +
      "# Managed by agent-workbench; ownership is recorded in state.json.\n" +
      'export AWB_INVOKED_AS="$0" AWB_PACKAGE_VERSION=""\n' +
      `exec node ${shellQuote(this.script)}${this.isRealHome ? "" : " --home " + shellQuote(this.home)} "$@"\n`);
  }

  awbLauncherKind(state) {
    return launcherKind(this.awbLauncher, this.home, state?.awb_launcher_hash);
  }

  hookRuntimeFiles() {
    const files = [...new Set([this.nativePolicyHook, this.policyHook + ".mjs"])];
    return files.map((file) => {
      const asset = path.join(this.assetHome, path.relative(this.home, file));
      inspect(asset, this.assetHome);
      const exists = present(asset);
      return { path: file, sha256: exists ? digest(read(asset)) : null,
        ...(!windows && file === this.nativePolicyHook ? { executable: exists && isExecutable(asset) } : {}) };
    });
  }

  runtimeStatus(state) {
    return launcherReport(this.home, state, {
      executable: process.env.AWB_INVOKED_AS || process.argv[1] || fileURLToPath(import.meta.url),
      script: fileURLToPath(import.meta.url), release: RELEASE, packageVersion: process.env.AWB_PACKAGE_VERSION || null,
      launcherHash: digest(this.launcherBytes()),
    });
  }

  awbCollision(kind) {
    if (kind === "foreign") return this.awbLauncher;
    return whichAll("awb").find((candidate) => !sameFile(candidate, this.awbLauncher) && !isOwnAwbBin(candidate));
  }

  launcherHint(name) {
    const launcher = name === "awb" ? this.awbLauncher : this.launcher;
    // npm exec puts its temporary bin directory on PATH for this invocation only.
    const command = whichAll(name).find((candidate) =>
      !/\/_npx\/[^/]+\/node_modules\/\.bin$/.test(path.dirname(candidate).split(path.sep).join("/")) || !isOwnAwbBin(candidate));
    const onPath = Boolean(command && (sameFile(command, launcher) || isOwnAwbBin(command)));
    if (windows) return { onPath, command: onPath ? name : "& " + powershellQuote(launcher) };
    return { onPath, command: onPath ? name : this.isRealHome ? `~/.local/bin/${name}` : shellQuote(launcher) };
  }

  printPathHint(name) {
    if (windows) {
      console.log("Add " + name + " to PATH and open a new shell: add " + path.dirname(this.launcher) + " to your user Path in Environment Variables.");
      return;
    }
    const shell = path.basename(process.env.SHELL ?? "");
    const fix = shell === "fish" ? "fish_add_path ~/.local/bin" :
      `printf '%s\\n' 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.${shell === "zsh" ? "zshrc" : "bashrc"}`;
    console.log(`Add ${name} to PATH and open a new shell: ${fix}`);
  }

  agentPath(name) {
    return path.join(this.agents, name + ".md");
  }

  personalWorkerLayout() {
    if (!this.personal) return null;
    const layout = (modern) => {
      const stem = modern ? "config" : "workers";
      const file = path.join(this.personal, stem + ".yml");
      const dir = path.join(this.personal, stem + ".d");
      inspect(file, this.assetHome);
      inspect(dir, this.assetHome, { directory: true });
      const fragments = present(dir) ? fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.name.endsWith(".yml") && !entry.isDirectory())
        .map((entry) => path.join(dir, entry.name)).sort() : [];
      const files = present(file) ? [file, ...fragments] : fragments;
      const load = () => {
        if (!modern) for (const source of files) warnLegacyConfig(source);
        for (const fragment of fragments) inspect(fragment, this.assetHome);
        const { version, ...base } = present(file) ? loadWorkerConfig(file, { modern }) : {};
        return mergePersonalWorkerFragments(base, file, fragments,
          (source) => loadWorkerConfig(source, { fragment: true, modern }));
      };
      return { file, dir, files, load };
    };
    const modern = layout(true);
    const legacy = layout(false);
    const selected = modern.files.length ? modern : legacy;
    const config = selected.load();
    if (selected === modern && legacy.files.length && !isDeepStrictEqual(config, legacy.load())) {
      throw new Conflict(`${modern.file} and ${legacy.file}: conflicting team configuration layouts`);
    }
    return { ...selected, config };
  }

  inspectWorkerRuleSources() {
    inspect(this.models, this.assetHome);
    if (this.models !== this.legacyModels && present(this.legacyModels)) {
      inspect(this.legacyModels, this.assetHome);
      warnLegacyConfig(this.legacyModels);
      const { version: oldVersion, ...legacy } = loadWorkerConfig(this.legacyModels, { distributedBase: true });
      const { version: newVersion, ...modern } = loadWorkerConfig(this.models, { distributedBase: true, modern: true });
      if (oldVersion !== 2 || !isDeepStrictEqual(modern, legacy)) {
        throw new Conflict(`${this.models} and ${this.legacyModels}: conflicting distributed configuration layouts`);
      }
    }
  }

  legacyWorkerOverride() {
    if (this.userConfig || !legacyConfigAvailable(this.home, this.override)) return undefined;
    inspectConfigFile(this.override, this.home);
    warnLegacyConfig(this.override);
    return this.override;
  }

  workerRuleInputs(cwd) {
    this.inspectWorkerRuleSources();
    if (!present(this.models)) throw new Conflict("missing Worker configuration; distribute orchestrate-harnesses first");
    const localOverride = this.legacyWorkerOverride();
    if (this.userConfig) validateLayer(this.userConfig, "user");
    const layers = {
      distributed: this.models === this.legacyModels
        ? readWorkerRuleSource(this.models).layer : sourceRules(readConfig(this.models)),
      ...(this.userConfig ? { personal: sourceRules(this.userConfig) }
        : localOverride ? { personal: readWorkerRuleSource(localOverride).layer } : {}),
    };
    const { policy } = effectiveWorkers(this.workersBundle({ localOverride }), cwd);
    return { layers, policy };
  }

  workersBundle({ config = true, layout, localOverride } = {}) {
    this.inspectWorkerRuleSources();
    if (!config || !present(this.models)) return null;
    layout ??= this.personalWorkerLayout();
    const bundle = workerBundle(this.models, [], this.home, {
      localOverride: localOverride ?? this.legacyWorkerOverride(), userLayer: this.userConfig, team: layout?.config,
      modernBase: this.models !== this.legacyModels,
    });
    bundle.personalPolicyPaths = layout ? [layout.file, layout.dir,
      path.join(this.personal, "automations.yml"), path.join(this.personal, "automations.d")]
      .map((file) => path.join(this.home, path.relative(this.assetHome, file))) : [];
    return bundle;
  }

  resolvedWorkersDrift(state, current) {
    const ownedHash = state?.workers_hash;
    if (current === null) return ownedHash ? "missing" : null;
    return digest(current) === ownedHash ? null : "edited";
  }

  nativeLockPath() {
    const xdg = this.isRealHome && process.env.XDG_STATE_HOME;
    const file = path.resolve(xdg || this.home, xdg ? "skills/.skill-lock.json" : ".agents/.skill-lock.json");
    inspect(file, path.resolve(xdg || this.home));
    return file;
  }

  personalCommit() {
    if (!this.personalName || !this.personal) return null;
    try {
      const lock = JSON.parse(utf8(read(this.stagedLock ?? this.nativeLockPath())));
      const entry = lock.version === 3 && isDict(lock.skills) ? lock.skills[this.personalName] : null;
      return isDict(entry) && ["github", "git"].includes(entry.sourceType) && /^[a-f0-9]{40}$/i.test(entry.commit ?? "")
        ? entry.commit.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  personalIdentity() {
    if (!this.personalName || !this.personal) return null;
    const identity = { name: this.personalName };
    try {
      const lock = JSON.parse(utf8(read(this.stagedLock ?? this.nativeLockPath())));
      const entry = lock.version === 3 && isDict(lock.skills) ? lock.skills[this.personalName] : null;
      if (isDict(entry)) Object.assign(identity, Object.fromEntries(["source", "sourceType", "skillPath"]
        .filter((key) => typeof entry[key] === "string").map((key) => [key, entry[key]])));
    } catch {}
    return identity;
  }

  installedRulesCommit() {
    try {
      const lock = JSON.parse(utf8(read(this.stagedLock ?? this.nativeLockPath())));
      const entry = lock.version === 3 && lock.skills?.[RULES_SKILL];
      // Native Skills records the checked-out commit separately from ref and skillFolderHash.
      if (entry?.source === SOURCE && entry.sourceType === "github" &&
          entry.skillPath === `${RULES_SOURCE_DIR}/SKILL.md` &&
          typeof entry.commit === "string" && /^[a-f0-9]{40}$/.test(entry.commit)) return entry.commit;
    } catch {}
    return null;
  }

  async readRulesReference() {
    const commit = this.installedRulesCommit();
    if (!commit || !present(this.models) || this.load()?.policy_rules_reference?.commit === commit) return null;
    // Obtain the reference from the immutable source, independently of local edits.
    try {
      const response = await fetch(`https://raw.githubusercontent.com/${SOURCE}/${commit}/${RULES_SOURCE_DIR}/workers.yml`,
        { signal: AbortSignal.timeout(5000), redirect: "error" });
      if (!response.ok) return null;
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > LIMIT) return null;
        chunks.push(chunk);
      }
      const rules = rulesFromPolicy(parseWorkersYaml(utf8(Buffer.concat(chunks))));
      validateRules(rules);
      return { commit, rules };
    } catch {
      return null;
    }
  }

  policyRulesStatus(state, currentWorkers) {
    const commit = this.installedRulesCommit();
    const reference = state.policy_rules_reference;
    if (!commit || reference?.commit !== commit) return { commit, drift: "unknown" };
    try {
      validateRules(reference.rules);
      inspect(this.models, this.home);
      const distributed = rulesFromPolicy(parseWorkersYaml(utf8(read(this.models))));
      const { base, profiles } = JSON.parse(utf8(currentWorkers));
      const compiled = [base, ...Object.values(profiles)].map(rulesFromPolicy);
      const match = [distributed, ...compiled].every((rules) => isDeepStrictEqual(rules, reference.rules));
      return { commit, drift: match ? "match" : "drift" };
    } catch {
      return { commit, drift: "unknown" };
    }
  }

  checkPersonalBootstrap(state) {
    if (this.personal || !state || this.userConfig || present(migrationMarker(this.home))) return;
    const missing = () => new Conflict(
      `set personal_skill in ${path.join(this.configDirectory, "config.yml")} to preserve the installed personal configuration`);
    if (state.personal_files.length) throw missing();

    inspect(this.workersPath, this.home);
    let policyPaths;
    if (present(this.workersPath)) {
      const current = read(this.workersPath);
      if (!this.resolvedWorkersDrift(state, current)) {
        policyPaths = JSON.parse(utf8(current)).personalPolicyPaths;
      }
    }
    if (Array.isArray(policyPaths)) {
      if (policyPaths.length) throw missing();
      return;
    }

    // Older bundles protected automation policy in installed skills without
    // recording its paths or listing it among the applied personal files.
    const skills = path.join(this.home, ".agents", "skills");
    inspect(skills, this.home, { directory: true });
    if (!present(skills)) return;
    for (const entry of fs.readdirSync(skills, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const root = path.join(skills, entry.name);
      if (["automations.yml", "automations.d"].some((name) => present(path.join(root, name)))) throw missing();
    }
  }

  workers(cwd) {
    this.checkPersonalBootstrap(this.load());
    const bundle = this.workersBundle();
    if (bundle === null) throw new Conflict("missing workers.yml; distribute orchestrate-harnesses first, then rerun awb workers");
    console.log(dumps(effectiveWorkers(bundle, cwd), { indent: 2 }));
  }

  warnCatalog(targets) {
    const [magpie] = whichAll("magpie");
    if (!magpie || !Object.keys(targets).length) return;
    const result = runFixedCommand(magpie, ["models", "claude"], { encoding: "utf8", timeout: 20000 });
    if (result.error || result.status !== 0) {
      console.error("magpie catalog unavailable; tier validation skipped");
      return;
    }
    const catalog = new Map();
    for (const line of result.stdout.split(/\r?\n/)) {
      const fields = line.trim().split(/\s+/).filter(Boolean);
      const last = fields[fields.length - 1];
      if (fields.length >= 2 && last.includes("/") && /^[a-z/]+$/.test(last)) {
        // Preserve routing suffixes for Claude aliases. Codex routes require exact entries.
        const parts = fields[0].split("/");
        for (let i = 0; i < parts.length; i++) {
          const name = parts.slice(i).join("/");
          if (i > 0 && /^(?:onsager\/)?codex\//.test(name)) continue;
          if (!catalog.has(name)) catalog.set(name, new Set());
          for (const effort of last.split("/")) catalog.get(name).add(effort);
        }
      }
    }
    for (const [name, [model, effort]] of Object.entries(targets)) {
      let efforts = catalog.get(model);
      if (efforts === undefined && model.startsWith("onsager/codex/")) {
        efforts = catalog.get(model.slice("onsager/".length));
      } else if (efforts === undefined && model.startsWith("codex/")) {
        efforts = catalog.get("onsager/" + model);
      }
      if (efforts === undefined) {
        console.error(`warning: ${name} tier model '${model}' is absent from magpie models claude`);
      } else if (!efforts.has(effort)) {
        console.error(`warning: ${name} tier effort '${effort}' is not listed for '${model}' by magpie models claude`);
      }
    }
  }

  // Render the union of tiers routable from Claude across all profiles.
  desiredAgents({ warn = true, config = true, bundle = this.workersBundle({ config }) } = {}) {
    inspect(this.worker, this.assetHome);
    if (bundle === null || !present(this.worker)) return {};
    const body = utf8(read(this.worker));
    const workerWindow = bundle.base.policy.context.worker_window;
    const agents = {};
    const targets = {};
    const signatures = {};
    for (const config of [bundle.base, ...Object.values(bundle.profiles)]) {
      for (const [name, tier] of Object.entries(config.tiers)) {
        const model = tier.provider ? null : tier.harness === "claude" ? tier.model : tier.claude_route ?? null;
        const signature = JSON.stringify([tier.model, model, tier.effort, tier.access ?? null]);
        if (has(signatures, name) && signatures[name] !== signature) {
          throw new Conflict(`tier ${name} has different model/route/effort/access across profiles; rename it in workers.yml, then rerun the command`);
        }
        signatures[name] = signature;
        if (model === null) continue;
        const via = tier.harness === "claude" ? "" : " via configured gateway";
        const description = `Agent Workbench Worker (${tier.model}${via})`;
        const readOnly = tier.access === "read-only";
        const reviewerTools = readOnly ? "tools: Read, Grep, Glob, " + [
          "pull_request_read", "pull_request_list", "read_pull_request_guide", "list_thread_pull_requests",
          "ci_logs", "read_issue", "list_issues", "list_thread_issues",
          "t3_project_read", "t3_project_list", "t3_worktree_status", "t3_worktree_list",
        ].map((tool) => `mcp__t3-code__${tool}`).join(", ") + "\n" : "";
        const deniedTools = readOnly ? "AskUserQuestion, Bash, Write, Edit, NotebookEdit, MultiEdit" : "AskUserQuestion";
        agents[name] = Buffer.from("---\n" + `name: ${name}\n` + `description: ${dumps(description)}\n` +
          `model: ${dumps(model)}\n` + `effort: ${dumps(tier.effort)}\n` +
          reviewerTools + `disallowedTools: ${deniedTools}\n` +
          (workerWindow == null ? "" : `autoCompactWindow: ${workerWindow}\n`) +
          "---\n" + "<!-- Managed by agent-workbench; ownership is recorded in state.json. -->\n\n" + body);
        // A frontmatter alias resolves in the Claude session, so catalog checks use literal IDs only.
        if (!/^(haiku|sonnet|opus|fable)$/.test(model)) targets[name] = [model, tier.effort];
      }
    }
    if (warn) this.warnCatalog(targets);
    return agents;
  }

  contextValues(bundle = this.workersBundle()) {
    if (bundle === null) return null;
    const context = bundle.base.policy.context;
    const values = {
      claude: { autoCompactWindow: context.max_tokens },
      codex: { model_auto_compact_token_limit: context.codex_compact_tokens ?? context.max_tokens },
    };
    if (context.manager_window != null) {
      for (const model of context.manager_models) {
        values.claude[`${MODEL_SETTINGS_PREFIX}${model}${AUTO_COMPACT_SUFFIX}`] = context.manager_window;
      }
      const sharedModels = new Map();
      for (const config of [bundle.base, ...Object.values(bundle.profiles)]) {
        for (const [name, tier] of Object.entries(config.tiers)) {
          if (tier.provider) continue;
          const model = tier.harness === "claude" ? tier.model : tier.claude_route;
          if (context.manager_models.includes(model)) sharedModels.set(name, model);
        }
      }
      for (const [name, model] of sharedModels) {
        console.error(`warning: ${name} tier uses Claude model '${model}' and shares the Manager's ${context.manager_window}-token compaction window`);
      }
    }
    if (context.gateway_window != null) values.claude.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(context.gateway_window);
    if (context.codex_window != null) values.codex.model_context_window = context.codex_window;
    return values;
  }

  nativeConfig(kind, settingKeys = [], { createDirectory = false } = {}) {
    const file = kind === "claude" ? this.claudeSettings : this.codexSettings;
    inspect(path.dirname(file), this.home, { directory: true });
    if (!present(path.dirname(file)) && !createDirectory) return [null, null];
    inspect(file, this.home);
    const data = read(file);
    try {
      if (kind === "claude") {
        const parsed = present(file) ? JSON.parse(utf8(data)) : {};
        const env = isDict(parsed) && has(parsed, "env") ? parsed.env : {};
        if (!isDict(parsed) || !isDict(env)) throw new TypeError("settings and env must be objects");
        const current = {};
        for (const key of settingKeys) {
          const segments = claudeSettingPath(key);
          const parent = claudeSettingParent(parsed, segments);
          const leaf = segments.at(-1);
          if (parent === null) current[key] = null;
          else if (parent && has(parent, leaf)) current[key] = parent[leaf];
        }
        return [data, current];
      }
      return [data, parseCodexToml(utf8(data))];
    } catch {
      throw new Conflict(`invalid ${kind} configuration: ${file}; correct the configuration, then rerun the command`);
    }
  }

  nativeEdit(kind, data, changes, codexTrust) {
    if (!Object.keys(changes).length) return data;
    if (kind === "claude") {
      const parsed = data.length ? JSON.parse(data.toString("utf8")) : {};
      for (const [key, value] of Object.entries(changes)) {
        const segments = claudeSettingPath(key);
        const parent = claudeSettingParent(parsed, segments, { create: value !== null });
        const leaf = segments.at(-1);
        if (value === null) delete parent[leaf];
        else parent[leaf] = value;
      }
      return Buffer.from(dumps(parsed, { indent: 2, ascii: false }) + "\n");
    }
    const text = data.toString("utf8");
    const contentStart = text.startsWith("\uFEFF") ? 1 : 0;
    const lineStart = (offset) => Math.max(contentStart, text.lastIndexOf("\n", offset - 1) + 1);
    const assignments = new Map();
    let firstTable;
    const expected = parseCodexToml(text, ({ key, start, valueStart, valueEnd }) => {
      if (firstTable !== undefined) return;
      if (valueStart === undefined) firstTable = lineStart(start);
      else if (key.length === 1 && has(changes, key[0])) assignments.set(key[0], { start, valueStart, valueEnd });
    });
    // Trust can own the separator before the first table, including the newline
    // that terminates a previously unterminated root setting.
    let tableBoundary = firstTable ?? text.length;
    if (firstTable !== undefined) {
      for (const { text: chunk } of codexTrust) {
        const start = firstTable - (chunk.length - chunk.trimStart().length);
        if (start >= contentStart && text.startsWith(chunk, start)) {
          tableBoundary = start;
          break;
        }
      }
    }
    const conflict = () => new Conflict(`cannot safely edit Codex context settings: ${this.codexSettings}; check the root settings, then rerun the command`);
    const edits = [];
    const insertions = [];
    for (const [key, value] of Object.entries(changes)) {
      if (value !== null && !Number.isSafeInteger(value)) {
        throw new Conflict(`invalid Codex setting: ${key} must be a safe integer; correct the configured value, then rerun awb install`);
      }
      const assignment = assignments.get(key);
      if (!assignment) {
        if (value === null || has(expected, key)) throw conflict();
        insertions.push(`${key} = ${value}`);
      } else if (value === null) {
        const { start, valueEnd } = assignment;
        const newline = text.indexOf("\n", valueEnd);
        const end = newline === -1 ? text.length : Math.min(newline + 1, tableBoundary);
        const comment = text.slice(valueEnd, end).indexOf("#");
        // Keep a trailing comment on its own line, with the original indentation.
        edits.push(comment === -1 ? { start: lineStart(start), end, replacement: "" }
          : { start, end: valueEnd + comment, replacement: "" });
      } else {
        edits.push({ start: assignment.valueStart, end: assignment.valueEnd, replacement: String(value) });
      }
      if (value === null) delete expected[key];
      else expected[key] = BigInt(value);
    }
    if (insertions.length) {
      const insertAt = tableBoundary;
      const newline = /\r?\n/.exec(text)?.[0] ?? "\n";
      const prefix = insertAt > contentStart && text[insertAt - 1] !== "\n" ? newline : "";
      edits.push({ start: insertAt, end: insertAt, replacement: prefix + insertions.join(newline) + newline });
    }
    let result = text;
    for (const { start, end, replacement } of edits.sort((a, b) => b.start - a.start)) {
      result = result.slice(0, start) + replacement + result.slice(end);
    }
    // Check the full parsed document before publishing the write plan.
    try {
      if (isDeepStrictEqual(parseCodexToml(result), expected)) return Buffer.from(result, "utf8");
    } catch {}
    throw conflict();
  }

  nativePlans(state, desired, { uninstall = false, status = false, preserveCodex = false } = {}) {
    const owned = state?.native ?? {};
    const plans = new Map();
    const record = {};
    const report = {};
    const adoptionNotes = [];
    for (const kind of ["claude", "codex"]) {
      if (kind === "codex" && preserveCodex) {
        if (has(owned, kind)) record[kind] = owned[kind];
        continue;
      }
      const old = owned[kind] ?? {};
      const wanted = uninstall || desired === null ? {} : desired[kind];
      const settingKeys = [...new Set([...Object.keys(old), ...Object.keys(wanted)])].sort();
      // Install creates the Claude instruction directory and can apply settings in the same transaction.
      const [data, current] = this.nativeConfig(kind, settingKeys, {
        createDirectory: kind === "claude" && !status && !uninstall && settingKeys.length > 0,
      });
      if (data === null) {
        report[kind] = "skipped: config directory missing";
        if (has(owned, kind)) record[kind] = owned[kind];
        continue;
      }
      if (status && !has(owned, kind) && (kind !== "claude" || !settingKeys.length)) {
        report[kind] = "skipped: not applied; run awb install if config directory is available";
        continue;
      }
      const changes = {};
      const entries = {};
      report[kind] = {};
      for (const key of settingKeys) {
        const exists = has(current, key);
        const value = current[key];
        const matches = (expected) => kind === "codex"
          ? Number.isSafeInteger(expected) && value === BigInt(expected)
          : value === expected;
        const expected = has(old, key) ? old[key] : wanted[key];
        const edited = exists && !matches(expected);
        const adopt = edited && has(old, key) && has(wanted, key) && matches(wanted[key]);
        const conflict = edited && !adopt;
        report[kind][key] = conflict ? "conflict" : exists ? "applied" : "missing";
        if (status) continue;
        if (conflict) {
          if (uninstall) continue;
          throw new Conflict(`foreign or edited ${kind} setting: ${key}; resolve that value, then run awb install`);
        }
        if (has(wanted, key)) {
          // An identical user-set window already works and remains user-owned.
          if (kind === "claude" && claudeWindow(key) && exists && !has(old, key)) continue;
          entries[key] = wanted[key];
          if (adopt) adoptionNotes.push(`Adopted managed ${kind} setting ${JSON.stringify(key)}`);
          if (!exists || !matches(wanted[key])) changes[key] = wanted[key];
        } else if (exists && has(old, key)) {
          changes[key] = null;
        }
      }
      if (Object.keys(entries).length) record[kind] = entries;
      if (Object.keys(changes).length) {
        plans.set(kind === "claude" ? this.claudeSettings : this.codexSettings,
          ["file", this.nativeEdit(kind, data, changes, state?.codex_trust ?? []), 0o600]);
      }
    }
    return [plans, record, report, adoptionNotes];
  }

  // Own complete entries, never a matcher or another hook's command.
  hookPlans(state, plans, { uninstall = false, status = false } = {}) {
    const owned = state?.hooks ?? [];
    let [data] = this.nativeConfig("claude");
    if (data === null) {
      if (owned.length) throw new Conflict("owned Claude hooks are missing; restore settings.json, then rerun awb install");
      data = Buffer.alloc(0);
    }
    if (plans.has(this.claudeSettings)) data = plans.get(this.claudeSettings)[1];
    const parsed = data.length ? JSON.parse(data.toString("utf8")) : {};
    const hooks = has(parsed, "hooks") ? parsed.hooks : {};
    const events = Object.entries(CLAUDE_HOOK_MATCHERS);
    if (!isDict(hooks) || events.some(([event]) => has(hooks, event) && !Array.isArray(hooks[event]))) {
      throw new Conflict("invalid Claude hooks.PreToolUse, hooks.PostToolUse, or hooks.Stop configuration; correct settings.json, then rerun awb install");
    }
    let command = null;
    if (!uninstall && present(this.models) && present(this.worker)) {
      inspect(this.nativeHookAsset, this.assetHome);
      if (!isFile(this.nativeHookAsset)) {
        throw new Conflict("missing canonical policy hook; distribute orchestrate-harnesses first, then rerun awb install");
      }
      const args = [this.nativePolicyHook, "--workers", this.workersPath];
      command = windows ? { command: process.execPath, args } : { command: args.map(shellQuote).join(" ") };
    }
    const contains = (list, entry) => list.some((item) => isDeepStrictEqual(item, entry));
    const report = {};
    const record = [];
    const changes = {};
    for (const [event, matchers] of events) {
      const current = hooks[event] ?? [];
      const previous = owned.filter(({ key, matcher }) => key === claudeHookKey(event, matcher));
      const desired = command === null ? [] : matchers.map((matcher) => ({
        ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: "command", ...command }],
      }));
      const updated = [...current];
      for (const { key, ...entry } of previous) {
        const matches = current.filter((item) => isDeepStrictEqual(item, entry));
        if (matches.length > 1) throw new Conflict("owned Claude hook is duplicated; remove the duplicate entry, then rerun awb install");
        const label = event === "PreToolUse" ? entry.matcher : key;
        report[label] = matches.length ? "applied" : "missing";
        if (!status && matches.length && !contains(desired, entry)) {
          updated.splice(updated.indexOf(matches[0]), 1);
        }
      }
      if (status) continue;
      for (const entry of desired) {
        const key = claudeHookKey(event, entry.matcher);
        const exists = contains(updated, entry);
        if (!exists || contains(previous, { ...entry, key })) record.push({ ...entry, key });
        if (!exists) updated.push(entry);
      }
      if (!isDeepStrictEqual(updated, current)) changes[event] = updated;
    }
    if (Object.keys(changes).length) {
      parsed.hooks = { ...hooks, ...changes };
      plans.set(this.claudeSettings, ["file", Buffer.from(dumps(parsed, { indent: 2, ascii: false }) + "\n"), 0o600]);
    }
    return [status ? owned : record, report];
  }

  codexPolicyHandler(nodePath = process.execPath) {
    inspect(this.nativeHookAsset, this.assetHome);
    if (!isFile(this.nativeHookAsset)) {
      throw new Conflict("missing canonical policy hook; distribute orchestrate-harnesses first, then rerun awb install");
    }
    const args = [this.nativePolicyHook, "--host", "codex", "--workers", this.workersPath];
    let command;
    if (windows) {
      // Codex can run this string through COMSPEC or PowerShell. An encoded PowerShell
      // command keeps literal paths out of the outer shell's quoting and expansion.
      const powershell = path.join(process.env.SystemRoot ?? "", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (!/^[a-z]:\\[a-z0-9_.\\-]+$/i.test(powershell)) {
        throw new Conflict("Windows Codex hooks require the built-in Windows PowerShell at its system path");
      }
      const invocation = "& " + [nodePath, ...args].map(powershellQuote).join(" ") +
        "; if ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1";
      command = powershell + " -NoLogo -NoProfile -NonInteractive -EncodedCommand " + Buffer.from(invocation, "utf16le").toString("base64");
    } else command = args.map(shellQuote).join(" ");
    return { type: "command", command, timeout: CODEX_HOOK_TIMEOUT };
  }

  canRefreshWindowsCodexHandler(previous, current) {
    if (!windows || !current || isDeepStrictEqual(previous, current)) return false;
    // Use the old executable path only to recognize an exact AWB command.
    // The replacement always uses the current process.execPath.
    const invocation = Buffer.from(previous.command.split(" ").at(-1), "base64").toString("utf16le");
    const nodePath = /^& '((?:[^']|'')+)' /.exec(invocation)?.[1]?.replaceAll("''", "'");
    return Boolean(nodePath && path.isAbsolute(nodePath) && isDeepStrictEqual(previous, this.codexPolicyHandler(nodePath)));
  }

  readCodexHooks({ trust = false } = {}) {
    inspect(this.codexHooks, this.home);
    const data = read(this.codexHooks);
    const numberSources = new WeakMap();
    let source, parsed;
    try {
      const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      source = present(this.codexHooks) ? decode.decode(data) : "{}";
      // Keep number literals that JS would round or reformat. Codex distinguishes
      // integer fields from floats, and a repair must preserve foreign numbers.
      parsed = JSON.parse(source, function (key, value, context) {
        if (typeof value === "number" && context.source !== JSON.stringify(value)) {
          if (!numberSources.has(this)) numberSources.set(this, new Map());
          numberSources.get(this).set(key, context.source);
        }
        return value;
      });
    } catch {
      throw new Conflict(`invalid Codex hooks configuration: ${this.codexHooks}; correct hooks.json, then rerun the command`);
    }
    if (hasDuplicateCodexHookFields(source, parsed)) {
      throw new Conflict(`duplicate JSON object key in Codex hooks configuration: ${this.codexHooks}; correct hooks.json, then rerun the command`);
    }
    const hooks = isDict(parsed) && has(parsed, "hooks") ? parsed.hooks : {};
    if (!isDict(parsed) || !isDict(hooks)) {
      throw new Conflict(`invalid Codex hooks configuration: ${this.codexHooks}; correct hooks.json, then rerun the command`);
    }
    if (trust) {
      // Codex rejects the whole source if its root has unknown fields.
      if (Object.keys(parsed).some((key) => !has(CODEX_HOOK_FILE_FIELDS, key)) ||
          (parsed.description != null && typeof parsed.description !== "string")) {
        throw new Conflict(`invalid Codex hook field in ${this.codexHooks}; correct the file, then rerun awb trust`);
      }
    }
    const numberSource = (entry, key) => numberSources.get(entry)?.get(key) ?? String(entry[key]);
    const validGroup = (group) => isDict(group) && (group.matcher == null || typeof group.matcher === "string") &&
      (!has(group, "hooks") || (Array.isArray(group.hooks) && group.hooks.every((entry) => validCodexHookHandler(entry, numberSource))));
    for (const event of CODEX_NATIVE_EVENTS) {
      if (!has(hooks, event)) continue;
      if (!Array.isArray(hooks[event]) || !hooks[event].every(validGroup)) {
        throw new Conflict(`invalid Codex hooks.${event} configuration in ${this.codexHooks}; correct hooks.json, then rerun the command`);
      }
    }
    return [parsed, hooks, numberSources];
  }

  // Codex keys native trust by group and handler index. Keep existing entries and append new ones.
  codexHookPlans(state, plans, { uninstall = false, status = false, trust = false } = {}) {
    const owned = state?.codex_hooks ?? [];
    const directory = path.dirname(this.codexHooks);
    inspect(directory, this.home, { directory: true });
    const available = present(directory);
    if (!available && owned.length) throw new Conflict(`owned Codex hooks are missing from ${this.codexHooks}; restore the file, then rerun the command`);
    const [parsed, hooks, numberSources] = this.readCodexHooks({ trust });
    const handler = !uninstall && available && present(this.models) && present(this.worker)
      ? this.codexPolicyHandler() : null;
    const entryFor = (matcher) => ({ ...(matcher === undefined ? {} : { matcher }), hooks: [{ ...handler }] });
    const contains = (list, entry) => list.some((item) => isDeepStrictEqual(item, entry));
    const report = {};
    const record = [];
    const lists = {};
    const changes = {};
    for (const event of CODEX_POLICY_EVENTS) {
      const current = hooks[event] ?? [];
      const previous = owned.filter((entry) => codexPolicyEvent(entry) === event);
      const desired = handler === null ? [] : (event === "PreToolUse" ? CODEX_HOOK_MATCHERS : [undefined]).map(entryFor);
      const updated = [...current];
      const installedMatchers = new Set();
      for (const ownership of previous) {
        const { event: _event, ...entry } = ownership;
        const matches = updated.filter((item) => isDeepStrictEqual(item, entry));
        if (matches.length > 1) {
          throw new Conflict(`owned Codex hook ${entry.matcher ?? event} is duplicated in ${this.codexHooks}; remove the duplicate, then rerun the command`);
        }
        report[entry.matcher ?? event] = matches.length ? "applied" : "missing";
        if (status) continue;
        if (uninstall) {
          if (matches.length) updated.splice(updated.indexOf(matches[0]), 1);
        } else if (matches.length && this.canRefreshWindowsCodexHandler(entry.hooks[0], handler)) {
          const replacement = entryFor(entry.matcher);
          if (contains(updated, replacement)) {
            throw new Conflict(`cannot refresh owned Codex hook ${entry.matcher ?? event} in ${this.codexHooks}; the replacement already exists`);
          }
          updated[updated.indexOf(matches[0])] = replacement;
          record.push({ ...ownership, hooks: replacement.hooks });
          installedMatchers.add(entry.matcher);
        } else {
          record.push(ownership);
          if (matches.length) installedMatchers.add(entry.matcher);
        }
      }
      if (!status) {
        for (const entry of desired) {
          if (installedMatchers.has(CODEX_265_COMBINED_MATCHER) &&
              [CODEX_DIRECT_DELEGATION_MATCHER, CODEX_DIRECT_OBSERVATION_MATCHER].includes(entry.matcher)) continue;
          if (installedMatchers.has(entry.matcher) || contains(updated, entry)) continue;
          const ownership = event === "UserPromptSubmit" ? { ...entry, event } : entry;
          if (!contains(previous, ownership)) record.push(ownership);
          updated.push(entry);
        }
        if (!isDeepStrictEqual(updated, current)) changes[event] = updated;
      }
      lists[event] = updated;
    }
    if (Object.keys(changes).length) {
      parsed.hooks = Object.assign(hooks, changes);
      const text = JSON.stringify(parsed, function (key, value) {
        const source = numberSources.get(this)?.get(key);
        return source === undefined ? value : JSON.rawJSON(source);
      }, 2);
      plans.set(this.codexHooks, ["file", Buffer.from(text + "\n"), 0o600]);
    }
    return [status ? owned : record, report, lists, handler];
  }

  // Trust key and hash for each owned hook entry at its position in the hooks.json lists.
  codexTrustItems(entries, lists, expectedHandler) {
    const items = [];
    for (const owned of entries) {
      const event = codexPolicyEvent(owned);
      const { event: _event, ...entry } = owned;
      const index = lists[event].findIndex((item) => isDeepStrictEqual(item, entry));
      const label = entry.matcher ?? event;
      if (index === -1) {
        if (expectedHandler) {
          throw new Conflict(`owned Codex hook ${label} is missing or changed in ${this.codexHooks}; restore its installed registration, then rerun awb trust`);
        }
        continue;
      }
      const key = codexHookKey(this.codexHooks, event, index);
      if (expectedHandler && !isDeepStrictEqual(entry.hooks[0], expectedHandler)) {
        throw new Conflict(`owned Codex hook ${label} (${key}) has an unexpected handler; run awb install to refresh the registration, then rerun awb trust`);
      }
      items.push({
        label, key,
        hash: codexHookHash(event, entry.matcher, entry.hooks[0]),
      });
    }
    return items;
  }

  codexHookStates(config, { validate = false } = {}) {
    const hooks = config?.hooks;
    const states = hooks?.state;
    if (validate && ((hooks !== undefined && !isCodexHookTable(hooks)) ||
        (states !== undefined && (!isCodexHookTable(states) || !Object.values(states).every(validCodexHookState))))) {
      throw new Conflict(`invalid Codex hooks.state configuration in ${this.codexSettings}; correct config.toml, then rerun the command`);
    }
    return isCodexHookTable(states) ? states : {};
  }

  // Append only absent entries. The native writer also persists trust under hooks.state.
  codexTrustPlans(state, plans, items, mode) {
    const [current, currentConfig] = this.nativeConfig("codex");
    const data = plans.get(this.codexSettings)?.[1] ?? current;
    const config = data === current ? currentConfig : parseCodexToml(data.toString("utf8"));
    const owned = state.codex_trust ?? [];
    if (data === null || (!present(this.codexSettings) && (owned.length || Object.keys(state.native.codex ?? {}).length))) {
      throw new Conflict(`Codex config is missing: ${this.codexSettings}; restore the file, then rerun awb trust`);
    }
    let text = data.toString("utf8");
    const states = this.codexHookStates(config, { validate: true });
    const aliases = codexTrustAliases(states);
    const added = [];
    for (const item of items) {
      const status = codexTrustStatus(item, states, aliases);
      if (status === "modified") {
        throw new Conflict(`foreign or changed Codex trust for ${item.key} in ${this.codexSettings}; review and resolve that hooks.state entry, then rerun awb trust`);
      }
      if (status === "trusted") continue;
      const chunk = (text.length && !text.endsWith("\n") ? "\n" : "") + (text.length ? "\n" : "") +
        `[hooks.state.${JSON.stringify(item.key)}]\ntrusted_hash = ${JSON.stringify(item.hash)}\n`;
      text += chunk;
      added.push({ key: item.key, hash: item.hash, text: chunk });
    }
    if (!added.length) return owned;
    const unsafeEdit = () => new Conflict(`cannot append Codex trust for ${added[0].key} in ${this.codexSettings}; move inline hooks.state entries to TOML tables, then rerun awb trust`);
    let updated;
    try { updated = this.codexHookStates(parseCodexToml(text), { validate: true }); } catch { throw unsafeEdit(); }
    if (!added.every(({ key, hash }) => codexTrustMatches(updated[key], hash))) throw unsafeEdit();
    plans.set(this.codexSettings, ["file", Buffer.from(text, "utf8"), mode]);
    const addedKeys = new Set(added.map(({ key }) => key));
    return [...owned.filter(({ key }) => !addedKeys.has(key)), ...added];
  }

  // Remove only the unmodified trust tables written by AWB.
  removeCodexTrust(owned, plans) {
    if (!owned.length) return [];
    const [data] = this.nativeConfig("codex");
    if (data === null) throw new Conflict(`Codex config is missing: ${this.codexSettings}; restore the file, then rerun the command`);
    const original = (plans.has(this.codexSettings) ? plans.get(this.codexSettings)[1] : data).toString("utf8");
    let text = original;
    const config = parseCodexToml(text);
    const states = this.codexHookStates(config);
    const removed = [];
    for (const record of owned.toReversed()) {
      const { key, hash, text: chunk } = record;
      // Only the final table may lack the newline AWB originally wrote.
      const matched = chunk.endsWith("\n") && text.endsWith(chunk.slice(0, -1)) ? chunk.slice(0, -1) : chunk;
      const at = text.lastIndexOf(matched);
      const entry = states[key];
      if (at === -1 || !isDict(entry) || Object.keys(entry).length !== 1 || entry.trusted_hash !== hash) continue;
      text = text.slice(0, at) + text.slice(at + matched.length);
      delete states[key];
      removed.push(record);
    }
    if (!removed.length) return removed;
    const unsafeEdit = () => new Conflict(`cannot remove owned Codex trust tables safely from ${this.codexSettings}; resolve their layout, then rerun the command`);
    let parsed;
    try { parsed = parseCodexToml(text); } catch { throw unsafeEdit(); }
    // Removing the last table can also remove its implicit parent tables.
    if (!Object.keys(states).length && !has(parsed.hooks ?? {}, "state")) delete config.hooks.state;
    if (!Object.keys(config.hooks).length && !has(parsed, "hooks")) delete config.hooks;
    if (!isDeepStrictEqual(parsed, config)) throw unsafeEdit();
    plans.set(this.codexSettings, ["file", Buffer.from(text, "utf8"), 0o600]);
    return removed;
  }

  // An alias is a conflict because Codex merges it with the exact key.
  codexTrustStatuses(items, { validate = true } = {}) {
    const [, config] = this.nativeConfig("codex");
    const states = this.codexHookStates(config, { validate });
    const aliases = codexTrustAliases(states);
    return items.map((item) => [item.label, codexTrustStatus(item, states, aliases)]);
  }

  // Use the files left after the transaction, including after a failed or skipped rollback.
  codexTrustFailureDetails(owned) {
    if (owned === undefined) {
      try { owned = this.load()?.codex_hooks ?? []; }
      catch { return "\nAWB Codex hook trust status unknown because ownership could not be read."; }
    }
    if (!owned.length) return "";

    const unknownHooks = () => {
      const labels = new Set(owned.map((entry) => entry.matcher ?? codexPolicyEvent(entry)));
      return `\nAWB Codex hooks with unknown trust status: ${[...labels].join(", ")}`;
    };
    let hooks, states;
    try {
      [, hooks] = this.readCodexHooks({ trust: true });
      const [, config] = this.nativeConfig("codex");
      states = this.codexHookStates(config, { validate: true });
    } catch { return unknownHooks(); }
    const aliases = codexTrustAliases(states);
    const untrusted = new Set();
    const unknown = new Set();
    for (const ownership of owned) {
      const event = codexPolicyEvent(ownership);
      const { event: _event, ...entry } = ownership;
      const label = entry.matcher ?? event;
      const hash = codexHookHash(event, entry.matcher, entry.hooks[0]);
      const matches = (hooks[event] ?? []).flatMap((group, index) =>
        isDeepStrictEqual(group, entry) ? [codexHookKey(this.codexHooks, event, index)] : []);
      // Duplicate registrations can have different trust at their different positions.
      if (matches.some((key) => aliases.has(key))) unknown.add(label);
      if (!matches.length || matches.some((key) => !aliases.has(key) && !codexTrustMatches(states[key], hash))) untrusted.add(label);
    }
    return (untrusted.size ? `\nAWB Codex hooks left untrusted: ${[...untrusted].join(", ")}` : "") +
      (unknown.size ? `\nAWB Codex hooks with unknown trust status: ${[...unknown].join(", ")}` : "");
  }

  backupName(file) {
    return { [this.claudeSettings]: "claude_settings", [this.codexSettings]: "codex_settings", [this.codexHooks]: "codex_hooks" }[file];
  }

  checkAgents(state, desired = [], observe) {
    const owned = state ? state.agents : {};
    for (const name of [...new Set([...Object.keys(owned), ...desired])].sort()) {
      const file = this.agentPath(name);
      observe?.(file);
      inspect(file, this.home);
      if (!present(file)) continue;
      if (!has(owned, name)) throw new Conflict(`foreign Claude agent file; left unchanged: ${file}; move it aside or remove it before rerunning awb install`);
      if (digest(read(file)) !== owned[name].hash) throw new Conflict(`owned Claude agent file was edited; left unchanged: ${file}; restore its generated contents or move it aside, then rerun awb install`);
    }
  }

  load() {
    inspect(this.root, this.home, { directory: true });
    inspect(this.statePath, this.home);
    if (!present(this.statePath)) return null;
    try {
      const state = JSON.parse(utf8(read(this.statePath)));
      const invalid = (message) => new TypeError(message);
      const importText = IMPORT.toString();
      if (need(state, "schema") !== 2 || typeof need(state, "block_hash") !== "string"
          || !isDict(need(state, "native")) || !Array.isArray(need(state, "hooks"))
          || (has(state, "post_hooks") && !Array.isArray(state.post_hooks))
          || !isDict(need(state, "agents")) || need(state, "target") !== this.target
          || (windows && !/^[a-f0-9]{64}$/.test(need(state, "codex_hash")))
          || (need(state, "launcher_hash") !== null && typeof state.launcher_hash !== "string")
          || (has(state, "awb_launcher_hash") && state.awb_launcher_hash !== null && typeof state.awb_launcher_hash !== "string")
          || (has(state, "created") && (!isDict(state.created) ||
            ["shared", "codex", "claude"].some((name) => typeof state.created[name] !== "boolean")))
          || typeof need(state, "version") !== "string"
          || (has(state, "release") && typeof state.release !== "string")
          || typeof need(state, "template_hash") !== "string"
          || digest(Buffer.from(need(state, "block_text"), "utf8")) !== state.block_hash
          || typeof need(state, "import_added") !== "boolean"
          || (has(state, "antigravity_import") && state.antigravity_import !== null &&
            (!isDict(state.antigravity_import) || Object.keys(state.antigravity_import).sort().join(",") !== "created,owned,selected,separator" ||
              typeof need(state.antigravity_import, "created") !== "boolean" || typeof need(state.antigravity_import, "owned") !== "boolean" || typeof need(state.antigravity_import, "selected") !== "boolean" ||
              typeof need(state.antigravity_import, "separator") !== "boolean"))
          || !["", importText + "\n", "\n" + importText + "\n"].includes(need(state, "import_suffix"))) {
        throw invalid("invalid ownership metadata");
      }
      const personal = need(state, "personal_block");
      if (personal !== null && (!isDict(personal) || typeof need(personal, "text") !== "string"
          || digest(Buffer.from(personal.text, "utf8")) !== need(personal, "hash"))) {
        throw invalid("invalid personal block ownership metadata");
      }
      if (!Array.isArray(need(state, "personal_files"))
          || state.personal_files.some((name) => typeof name !== "string" ||
            (!["workers.yml", "config.yml", "AGENTS.md"].includes(name) && !/^(workers|config)\.d\/[^/]*\.yml$/.test(name)))) {
        throw invalid("invalid personal file metadata");
      }
      if (has(state, "personal")) {
        const personal = state.personal;
        if (!isDict(personal) || personal.schema !== 1 || !/^[a-f0-9]{40}$/.test(personal.commit ?? "")
            || typeof personal.installed_at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(personal.installed_at)
            || !/^[a-f0-9]{64}$/.test(personal.manifest_sha256 ?? "") || !isDict(personal.files)
            || Object.entries(personal.files).some(([name, hash]) => !name || name.startsWith("/") || name.includes("\\") || /[\t\r\n]/.test(name)
              || name.split("/").some((part) => !part || part === "." || part === "..") || !/^[a-f0-9]{64}$/.test(hash ?? ""))) {
          throw invalid("invalid personal skill provenance metadata");
        }
        const names = Object.keys(personal.files).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        const manifest = Buffer.from(names.map((name) => `${name}\t${personal.files[name]}\n`).join(""), "utf8");
        if (digest(manifest) !== personal.manifest_sha256) throw invalid("invalid personal skill manifest digest");
      }
      if (has(state, "personal_identity") && (!isDict(state.personal_identity)
          || typeof state.personal_identity.name !== "string"
          || ["source", "sourceType", "skillPath"].some((key) => has(state.personal_identity, key) && typeof state.personal_identity[key] !== "string"))) {
        throw invalid("invalid personal skill identity metadata");
      }
      const imported = need(state, "claude_import");
      if (!isDict(imported) || typeof imported.owned !== "boolean" || typeof imported.line !== "string") {
        throw invalid("invalid Claude import ownership metadata");
      }
      strictBase64(imported.line);
      if (need(state, "workers_hash") !== null && typeof state.workers_hash !== "string") {
        throw invalid("invalid Worker ownership metadata");
      }
      for (const [kind, entries] of Object.entries(state.native)) {
        if (!has(NATIVE_TYPES, kind) || !isDict(entries)) throw invalid("invalid native ownership metadata");
        for (const [key, value] of Object.entries(entries)) {
          const type = kind === "claude" && claudeWindow(key) ? "int" :
            has(NATIVE_TYPES[kind], key) ? NATIVE_TYPES[kind][key] : null;
          if (type === null || !nativeTypeOk(type, value)) {
            throw invalid("invalid native ownership metadata");
          }
        }
      }
      const hookKeys = new Set();
      const normalizeHook = (saved, legacyEvent) => {
        if (!isDict(saved)) throw invalid("invalid hook ownership metadata");
        const { key, ...entry } = saved;
        const names = Object.keys(entry).sort().join(",");
        const { matcher, hooks } = entry;
        const event = legacyEvent ?? (typeof key === "string" && key.startsWith("PostToolUse:")
          ? "PostToolUse" : typeof key === "string" && (key === "UserPromptSubmit" || key.startsWith("UserPromptSubmit:"))
            ? "UserPromptSubmit" : has(entry, "matcher") ? "PreToolUse" : "Stop");
        const expectedKey = claudeHookKey(event, matcher);
        const bareKey = event === "PreToolUse" && key === matcher;
        if (names !== (["Stop", "UserPromptSubmit"].includes(event) ? "hooks" : "hooks,matcher") ||
            !(CLAUDE_HOOK_MATCHERS[event]?.includes(matcher) ||
              (event === "PreToolUse" && LEGACY_PRETOOLUSE_MATCHERS.has(matcher)) ||
              (event === "PostToolUse" && matcher === "mcp__t3[-_]code__preview_open")) || hookKeys.has(expectedKey) ||
            (has(saved, "key") && key !== expectedKey && !bareKey) ||
            !Array.isArray(hooks) || hooks.length !== 1 || !isDict(hooks[0]) ||
            !["command,type", "args,command,type"].includes(Object.keys(hooks[0]).sort().join(",")) ||
            (has(hooks[0], "args") && (!Array.isArray(hooks[0].args) || hooks[0].args.some((arg) => typeof arg !== "string"))) ||
            hooks[0].type !== "command" || typeof hooks[0].command !== "string") {
          throw invalid("invalid hook ownership metadata");
        }
        hookKeys.add(expectedKey);
        return { ...entry, key: expectedKey };
      };
      state.hooks = [
        ...state.hooks.map((entry) => normalizeHook(entry)),
        ...(state.post_hooks ?? []).map((entry) => normalizeHook(entry, "PostToolUse")),
      ];
      if (has(state, "codex_hooks") && !Array.isArray(state.codex_hooks)) throw invalid("invalid Codex hook ownership metadata");
      for (const entry of state.codex_hooks ?? []) {
        const names = isDict(entry) ? Object.keys(entry).sort().join(",") : "";
        const inner = isDict(entry) ? entry.hooks : null;
        if (!(names === "hooks,matcher" || names === "hooks" || (names === "event,hooks" && entry.event === "UserPromptSubmit"))
            || (has(entry, "matcher") && !CODEX_HOOK_MATCHERS.includes(entry.matcher) && !CODEX_HOOK_LEGACY_MATCHERS.has(entry.matcher))
            || !Array.isArray(inner) || inner.length !== 1 || !isDict(inner[0])
            || Object.keys(inner[0]).sort().join(",") !== "command,timeout,type"
            || inner[0].type !== "command" || typeof inner[0].command !== "string"
            || !isInt(inner[0].timeout)) {
          throw invalid("invalid Codex hook ownership metadata");
        }
      }
      if (has(state, "codex_trust") && !Array.isArray(state.codex_trust)) throw invalid("invalid Codex trust ownership metadata");
      for (const entry of state.codex_trust ?? []) {
        if (!isDict(entry) || Object.keys(entry).sort().join(",") !== "hash,key,text"
            || Object.values(entry).some((value) => typeof value !== "string")) {
          throw invalid("invalid Codex trust ownership metadata");
        }
      }
      for (const [name, entry] of Object.entries(state.agents)) {
        if (!ROLE.test(name) || typeof need(entry, "hash") !== "string") throw invalid("invalid agent ownership metadata");
      }
      return state;
    } catch {
      throw new Conflict("invalid setup state; retain backups, repair state, then rerun awb install");
    }
  }

  static claudeImportRecord(state) {
    const saved = state.claude_import;
    return { owned: saved.owned, line: strictBase64(saved.line) };
  }

  static encodeClaudeImport(owned, line) {
    return { owned: Boolean(owned), line: line.toString("base64") };
  }

  codexCopyDrift(state) {
    if (!windows || !state) return null;
    const info = fs.lstatSync(this.codex, { throwIfNoEntry: false });
    if (!info) return "missing";
    return info.isFile() && info.size <= LIMIT && digest(read(this.codex)) === state.codex_hash ? null : "edited";
  }

  preflight({ uninstall = false, status = false, config = true, trust = false } = {}) {
    const state = this.load();
    for (const file of [this.shared, this.claude]) inspect(file, this.home);
    const npmOwnsAgentWorkbench = whichAll("agent-workbench").some((candidate) => isOwnAwbBin(candidate));
    if (!status && !(npmOwnsAgentWorkbench && !present(this.launcher))) inspect(this.launcher, this.home, { link: true });
    inspect(this.codex, this.home, { link: !windows });
    if (this.antigravity || state?.antigravity_import?.selected || state?.antigravity_import?.owned) inspect(this.gemini, this.home);
    inspect(this.lockPath, this.home, { directory: true });
    inspect(path.join(this.root, "backups"), this.home, { directory: true });
    for (const name of ["shared", "codex", "claude", "launcher", "awb_launcher", "claude_settings", "codex_settings", "codex_hooks"]) {
      inspect(path.join(this.root, "backups", name + ".json"), this.home);
    }
    const override = path.join(this.home, ".codex/AGENTS.override.md");
    inspect(override, this.home, { link: true });
    if (present(override)) throw new Conflict("Codex AGENTS.override.md masks AGENTS.md; remove or update the override, then rerun the command");
    if (this.isRealHome) {
      if (!status && whichAll("agent-workbench").some((candidate) => !sameFile(candidate, this.launcher) && !isOwnAwbBin(candidate))) {
        throw new Conflict("another agent-workbench command is on PATH; remove it from PATH or resolve the collision, then rerun the command");
      }
      checkNativeHomes(this.home);
    }
    if (isSymlink(this.codex) && fs.readlinkSync(this.codex) !== this.target) {
      throw new Conflict("foreign Codex link; left unchanged; restore the managed link target, then rerun awb install");
    }
    if (!state && isSymlink(this.codex)) throw new Conflict("unowned Codex link; remove it or restore the original file, then rerun awb install");
    if (!windows && state && !isSymlink(this.codex)) throw new Conflict("owned Codex link is missing or replaced; restore the managed link target, then rerun awb install");
    if (!status && !uninstall && this.codexCopyDrift(state) === "edited") {
      throw new Conflict("managed Codex instruction copy was edited; move your changes to the shared instructions, restore the copy, then rerun awb install");
    }
    // A launcher whose bytes match the recorded hash is owned, including a pre-Node Python launcher.
    if (!status && launcherKind(this.launcher, this.home, state?.launcher_hash) === "foreign") {
      throw new Conflict("foreign or edited agent-workbench command; leave it unchanged or move it aside, then rerun awb install");
    }
    if (state?.antigravity_import?.owned && splitByteLines(read(this.gemini)).filter(isAgyIncludeLine).length !== 1) {
      throw new Conflict("managed Antigravity include missing or modified; restore it in ~/.gemini/AGENTS.md, then rerun awb install");
    }
    const data = read(this.shared);
    const [block, afterBlock] = splitBlock(data);
    const [personalBlock, private_] = splitBlock(afterBlock, PERSONAL_BEGIN, PERSONAL_END);
    if (state) {
      if (block === null || digest(block) !== state.block_hash) {
        throw new Conflict("managed block drift; restore the public block recorded in state.json, then rerun awb install");
      }
      const ownedPersonal = state.personal_block;
      if (ownedPersonal !== null) {
        if (personalBlock === null || digest(personalBlock) !== ownedPersonal.hash) {
          throw new Conflict("personal managed block drift; restore the personal block recorded in state.json, then rerun awb install");
        }
      } else if (personalBlock !== null) {
        throw new Conflict("personal managed markers have no ownership record; remove them or repair setup state, then rerun awb install");
      }
    } else if (block !== null || personalBlock !== null) {
      throw new Conflict("managed markers have no ownership record; remove them or restore setup state, then rerun awb install");
    }
    const claude = read(this.claude);
    const lines = importLines(claude, this.home, path.dirname(this.claude), this.shared);
    if (lines.length > 1) throw new Conflict("duplicate Claude imports; keep one import, then rerun awb install");
    if (state && lines.length !== 1) throw new Conflict("managed Claude import is missing or modified; restore the import line from state.json, then rerun awb install");
    if (state) {
      const imported = Setup.claudeImportRecord(state);
      if (imported.owned && !lines[0].equals(imported.line)) {
        throw new Conflict("managed Claude import missing or modified; restore the import line recorded in state.json, then rerun awb install");
      }
    }
    if (!status) this.checkAgents(state);
    inspect(this.workersPath, this.home);
    if (uninstall) {
      const current = present(this.workersPath) ? read(this.workersPath) : null;
      const drift = this.resolvedWorkersDrift(state, current);
      if (drift === "edited") {
        throw new Conflict(`resolved Worker configuration is edited or foreign: ${this.workersPath}; move it aside, then retry uninstall`);
      }
    }
    if (!uninstall) {
      if (!status) this.checkPersonalBootstrap(state);
      if (!trust) this.desiredAgents({ warn: false, config });
      inspect(this.assetScript, this.assetHome);
      inspect(this.template, this.assetHome);
      if (!isFile(this.assetScript) || !isFile(this.template)) {
        throw new Conflict("missing canonical setup resources; distribute workbench-setup globally first, then rerun awb install");
      }
      const template = read(this.template);
      utf8(template);
      if (MARKERS.some((marker) => template.includes(marker))) throw new Conflict("template must not contain managed markers; remove those markers from the distributed template");
      if (this.personal) {
        inspect(this.personal, this.assetHome, { directory: true });
        inspect(this.personalInstructions, this.assetHome);
        const personal = read(this.personalInstructions);
        utf8(personal);
        if (MARKERS.some((marker) => personal.includes(marker))) throw new Conflict("personal instructions must not contain managed markers; remove those markers from the personal instructions file");
      }
    }
    return [state, block, private_];
  }

  // Atomic mkdir lock holding the owner pid. A lock whose owner is gone is stale and removed.
  withLock(action, lockPath = this.lockPath, { operatorUpgrade = false } = {}) {
    const checkPending = () => {
      if (lockPath === this.lockPath && !operatorUpgrade) assertUpgradeComplete(this.home);
    };
    checkPending();
    if (lockPath === this.refreshLock) {
      // The update parent keeps its lock while the fresh installer applies the staged skills.
      const owner = path.join(lockPath, "pid");
      inspect(owner, this.home);
      if (read(owner)?.toString() !== String(process.ppid)) {
        throw new Conflict("the parent AWB update no longer holds the setup lock; rerun awb update");
      }
      return action();
    }
    if (operatorUpgrade) inspect(lockPath, this.home, { directory: true });
    else mkdirLeaf(path.dirname(lockPath), 0o700);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.mkdirSync(lockPath, { mode: 0o700 });
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (attempt > 0 || !reclaimStaleLock(lockPath)) {
          throw new Conflict("another awb operation holds the lock; wait for it to finish, then rerun the command");
        }
      }
    }
    try {
      fs.writeFileSync(path.join(lockPath, "pid"), String(process.pid));
      checkPending();
      return action();
    } finally {
      releaseLock(lockPath);
    }
  }

  loadRoster({ requireAbsoluteOverride = false, allowMissing = false } = {}) {
    const skillRoot = path.join(this.home, ".agents", "skills");
    const orchestration = path.join(skillRoot, RULES_SKILL);
    const identityPath = path.join(orchestration, "scripts", "roster-identity.mjs");
    if (!present(identityPath)) {
      if (allowMissing) return null;
      throw new Conflict("orchestrate-harnesses is not installed; install it before using lane roster commands");
    }
    const { rosterStateDirectory } = require(identityPath);
    try {
      this.rosterRoot = path.resolve(rosterStateDirectory(this.home, process.env, { requireAbsoluteOverride }));
    } catch (error) {
      throw new Conflict(error.message);
    }
    const rosterPath = path.join(skillRoot, "workbench-setup", "scripts", "roster-sync.mjs");
    this.rosterModule = require(rosterPath);
    return this.rosterModule;
  }

  prepareRosterRoot() {
    const root = path.resolve(this.rosterRoot);
    const parsed = path.parse(root).root;
    const parts = root.slice(parsed.length).split(path.sep).filter(Boolean);
    let current = parsed;
    for (const part of parts) {
      current = path.join(current, part);
      try {
        const info = fs.lstatSync(current);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Conflict(`unsafe roster state directory: ${current}`);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(root);
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (info.isSymbolicLink() || !info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
      throw new Conflict(`roster state directory must be an owned directory: ${root}`);
    }
    fs.chmodSync(root, 0o700);
  }

  syncRoster({ recordFailure = true } = {}) {
    const roster = this.rosterModule;
    if (!roster) throw new Conflict("orchestrate-harnesses is not installed; install it before syncing the lane roster");
    this.prepareRosterRoot();
    for (const name of ["roster-status.json", "identity-mode.json", "roster-codex-managers.json", "roster-antigravity-managers.json"]) {
      inspect(path.join(this.rosterRoot, name), this.rosterRoot);
    }
    return roster.syncRoster(this.home, { recordFailure });
  }

  backup(name, target) {
    const backups = path.join(this.root, "backups");
    mkdirLeaf(backups, 0o700);
    const destination = path.join(backups, name + ".json");
    if (!present(destination)) {
      let entry = { type: "absent" };
      if (isSymlink(target)) entry = { type: "symlink", target: fs.readlinkSync(target) };
      else if (present(target)) {
        entry = { type: "file", base64: read(target).toString("base64"), mode: fs.statSync(target).mode & 0o7777 };
      }
      atomic(destination, Buffer.from(dumps(entry, { sortKeys: true }) + "\n"));
    }
  }

  trust() {
    let owned;
    const approve = () => {
      const [state] = this.preflight({ status: true, trust: true });
      if (!state) throw new Conflict(notInstalled(this.home));
      owned = state.codex_hooks ?? [];
      if (!owned.length) {
        console.log("No AWB Codex hooks are installed");
        return;
      }
      for (const file of [this.codexHooks, this.codexSettings]) inspect(file, this.home);
      const hooksBefore = snapshot(this.codexHooks);
      const configBefore = snapshot(this.codexSettings);
      const [, , lists, handler] = this.codexHookPlans(state, new Map(), { status: true, trust: true });
      const items = this.codexTrustItems(owned, lists, handler ?? this.codexPolicyHandler());
      const plans = new Map();
      const record = this.codexTrustPlans(state, plans, items, configBefore[2] ?? 0o600);
      if (!plans.size) {
        console.log("Codex hooks already trusted");
        return;
      }
      this.backup("codex_settings", this.codexSettings);
      const updated = { ...state, codex_trust: record };
      plans.set(this.statePath, ["file", Buffer.from(dumps(updated, { indent: 2, sortKeys: true }) + "\n"), 0o600]);
      transaction(plans, () => {
        const [, config, mode] = plans.get(this.codexSettings);
        atomic(this.codexSettings, config, mode, (temporary, target) => {
          for (const [file, before] of [[this.codexHooks, hooksBefore], [target, configBefore]]) {
            inspect(file, this.home);
            if (!unchangedSnapshot(file, before)) throw new Conflict(`${file} changed during trust; review it, then rerun awb trust`);
          }
          fs.renameSync(temporary, target);
        });
        atomic(this.statePath, plans.get(this.statePath)[1]);
      });
      console.log("Codex hooks trusted");
    };
    try {
      inspect(this.lockPath, this.home, { directory: true });
      this.withLock(approve);
    } catch (error) {
      throw new Conflict(error.message + this.codexTrustFailureDetails(owned), { cause: error });
    }
  }

  install({ workspace, fromSetup = false, rulesReference, operatorMigration, observeAgent } = {}) {
    const operatorPlan = Boolean(operatorMigration);
    if (!operatorPlan) this.preflight({ config: false });
    let changed = false;
    let desired;
    let needsTrust = false;
    let collision;
    let workersAside;
    let preserveCodex;
    let dependencyWarnings;
    const prepare = () => {
      const migration = operatorMigration ?? planConfigMigration({ home: this.home, directory: this.configDirectory, override: this.override });
      this.userConfig = migration.user;
      this.selectPersonal(operatorPlan ? this.userConfig?.data.personal_skill : selectedPersonalSkill(this.home, this.userConfig));
      const [state, oldBlock, private_] = this.preflight();
      if (state?.release && compareReleases(RELEASE, state.release) < 0) {
        throw new Conflict(`cannot apply older setup v${RELEASE} over v${state.release}; restore matching or newer skills, or uninstall before downgrading`);
      }
      // Saving the new release completes the one-time transition.
      preserveCodex = !operatorPlan && state?.release === "0.2.65" && state.codex_hooks?.length > 0;
      const codexBefore = windows ? snapshot(this.codex) : null;
      const aliasKind = launcherKind(this.launcher, this.home, state?.launcher_hash);
      if (aliasKind === "foreign") throw new Conflict("agent-workbench launcher changed during setup; resolve the collision, then rerun awb install");
      const awbKind = this.awbLauncherKind(state);
      if (operatorPlan && ![aliasKind, awbKind].every((kind) => ["managed", "missing"].includes(kind))) {
        throw new Conflict("operator upgrade requires both managed launcher paths to be owned or absent");
      }
      collision = operatorPlan ? undefined : this.awbCollision(awbKind);
      const npmAwb = whichAll("awb").some((candidate) =>
        isOwnAwbBin(candidate) && !/_npx\/[^/]+\/node_modules\/\.bin$/.test(path.dirname(candidate).split(path.sep).join("/")));
      const npmAlias = whichAll("agent-workbench").some((candidate) =>
        isOwnAwbBin(candidate) && !sameFile(candidate, this.launcher) &&
        !/_npx\/[^/]+\/node_modules\/\.bin$/.test(path.dirname(candidate).split(path.sep).join("/")));
      const maintainAlias = aliasKind !== "npm" && !npmAlias;
      const installAwb = !collision && !npmAwb && ["managed", "missing"].includes(awbKind);
      const replaceAwb = npmAwb && awbKind === "managed";
      const replaceAlias = npmAlias && aliasKind === "managed";
      const invokedAs = process.env.AWB_INVOKED_AS;
      // cmd.exe reopens the batch file when Node exits. Legacy wrappers do not identify themselves.
      const canRemoveLauncher = (file) => !windows || (invokedAs && !sameFile(file, invokedAs));
      const removeAwb = replaceAwb && canRemoveLauncher(this.awbLauncher);
      const removeAlias = replaceAlias && canRemoveLauncher(this.launcher);
      let privateText = private_;
      const template = read(this.template);
      const block = Buffer.concat([BEGIN, Buffer.from("\n"), stripTrailingNewlines(template), Buffer.from("\n"), END, Buffer.from("\n")]);
      let personalBlock = null;
      if (present(this.personalInstructions)) {
        personalBlock = Buffer.concat([PERSONAL_BEGIN, Buffer.from("\n"), stripTrailingNewlines(read(this.personalInstructions)),
          Buffer.from("\n"), PERSONAL_END, Buffer.from("\n")]);
      }
      if (!state && present(this.codex)) {
        const codexPrivate = read(this.codex);
        if (MARKERS.some((marker) => codexPrivate.includes(marker))) {
          throw new Conflict(`unmanaged workbench markers in Codex instructions at ${this.codex}; move your private edits to the shared instructions and move the Codex file aside, then rerun awb install`);
        }
        if (!codexPrivate.equals(privateText)) privateText = Buffer.concat([privateText, codexPrivate]);
      }
      let claude = read(this.claude);
      const lines = importLines(claude, this.home, path.dirname(this.claude), this.shared);
      let imported;
      let added;
      let suffix;
      if (state) {
        imported = Setup.claudeImportRecord(state);
        added = state.import_added;
        suffix = state.import_suffix;
      } else {
        added = !lines.length;
        suffix = "";
        imported = lines.length ? { owned: false, line: lines[0] } : { owned: true, line: Buffer.concat([IMPORT, Buffer.from("\n")]) };
      }
      if (!lines.length) {
        suffix = (claude.length && claude[claude.length - 1] !== 0x0a ? "\n" : "") + IMPORT.toString() + "\n";
        claude = Buffer.concat([claude, Buffer.from(suffix)]);
        imported = { owned: true, line: Buffer.concat([IMPORT, Buffer.from("\n")]) };
      }
      const agySelected = this.antigravity || state?.antigravity_import?.selected === true;
      let gemini = null;
      let agyOwned = Boolean(state?.antigravity_import?.owned);
      let agySeparator = Boolean(state?.antigravity_import?.separator);
      let agyCreated = Boolean(state?.antigravity_import?.created);
      if (agySelected || agyOwned) {
        if (!state?.antigravity_import?.selected && !state?.antigravity_import?.owned) agyCreated = !present(this.gemini);
        gemini = read(this.gemini);
        const agyLine = Buffer.concat([AGY_IMPORT, Buffer.from("\n")]);
        const hasAgyLine = splitByteLines(gemini).some(isAgyIncludeLine);
        if (agySelected && !hasAgyLine) {
          agySeparator = gemini.length > 0 && gemini[gemini.length - 1] !== 0x0a;
          gemini = Buffer.concat([gemini, agySeparator ? Buffer.from("\n") : Buffer.alloc(0), agyLine]);
          agyOwned = true;
        } else if (!agySelected && agyOwned) {
          gemini = removeAgyInclude(gemini, agySeparator);
          agyOwned = false;
          agySeparator = false;
        }
      }
      const [nativePlans, nativeRecord, , notes] = this.nativePlans(state, this.contextValues(), { preserveCodex });
      const [hookRecord] = this.hookPlans(state, nativePlans);
      let codexHookRecord = state?.codex_hooks ?? [];
      let codexTrustRecord = state?.codex_trust ?? [];
      let trustChanges = [];
      if (!preserveCodex) {
        const [owned, , lists, handler] = this.codexHookPlans(state, nativePlans, { trust: operatorPlan });
        codexHookRecord = owned;
        const trustItems = this.codexTrustItems(owned, lists, operatorPlan ? handler : undefined);
        let trustStatuses = [];
        let trustConfigValid = true;
        try {
          if (!operatorPlan) this.readCodexHooks({ trust: true });
          trustStatuses = this.codexTrustStatuses(trustItems, { validate: false });
        } catch { trustConfigValid = false; }
        needsTrust = !operatorPlan && trustConfigValid && trustItems.length > 0 &&
          trustStatuses.every(([, status]) => status !== "modified") &&
          trustStatuses.some(([, status]) => status !== "trusted");
        const staleTrust = codexTrustRecord.filter((entry) =>
          !trustItems.some((item) => item.key === entry.key && item.hash === entry.hash));
        const removed = this.removeCodexTrust(staleTrust, nativePlans);
        codexTrustRecord = codexTrustRecord.filter((entry) => !removed.includes(entry));
        if (operatorPlan && trustItems.length) {
          const plannedConfig = nativePlans.get(this.codexSettings)?.[1];
          const config = plannedConfig ? parseCodexToml(utf8(plannedConfig)) : this.nativeConfig("codex")[1];
          const states = this.codexHookStates(config, { validate: true });
          const aliases = codexTrustAliases(states);
          trustChanges = trustItems.filter((item) => codexTrustStatus(item, states, aliases) !== "trusted");
          if (trustChanges.length) {
            codexTrustRecord = this.codexTrustPlans({ ...state, codex_trust: codexTrustRecord }, nativePlans,
              trustChanges, snapshot(this.codexSettings)[2] ?? 0o600);
          }
        }
      }
      const layout = present(this.models) ? this.personalWorkerLayout() : null;
      const bundle = this.workersBundle({ layout });
      desired = this.desiredAgents({ bundle });
      this.checkAgents(state, Object.keys(desired), observeAgent);
      dependencyWarnings = missingRuleDependencies(bundle?.base.policy);
      const workersBytes = bundle ? serializeWorkers(bundle) : null;
      const currentWorkers = present(this.workersPath) ? read(this.workersPath) : null;
      let reference = state?.policy_rules_reference;
      if (operatorPlan && bundle) {
        const commit = this.installedRulesCommit();
        const rules = rulesFromPolicy(parseWorkersYaml(utf8(read(this.models))));
        reference = commit && isDeepStrictEqual(rulesFromPolicy(bundle.base), rules) ? { commit, rules } : null;
      }
      if (bundle && rulesReference && rulesReference.commit === this.installedRulesCommit() &&
          isDeepStrictEqual(rulesFromPolicy(bundle.base), rulesReference.rules)) reference = rulesReference;
      const workersDrift = this.resolvedWorkersDrift(state, currentWorkers);
      if (workersDrift && workersBytes === null) {
        throw new Conflict(`resolved Worker configuration is ${workersDrift}: ${this.workersPath}; ${WORKERS_SOURCE_MISSING}`);
      }
      if (workersDrift === "edited") {
        if (operatorPlan) throw new Conflict(`resolved Worker configuration was edited: ${this.workersPath}; reconcile it before upgrading`);
        const timestamp = new Date().toISOString();
        workersAside = `${this.workersPath}.edited-${windows ? timestamp.replaceAll(":", "-") : timestamp}`;
      }
      const workspacePlan = workspace === undefined ? undefined : planAntigravityWorkspace(workspace, this);
      if (!operatorPlan) {
        for (const name of ["shared", "codex", "claude", "launcher"]) this.backup(name, this[name]);
        if (installAwb) this.backup("awb_launcher", this.awbLauncher);
        for (const file of nativePlans.keys()) this.backup(this.backupName(file), file);
      }
      const launcher = this.launcherBytes();
      const hookRuntime = hookRecord.length || codexHookRecord.length ? this.hookRuntimeFiles() : [];
      const record = {
        workers_hash: workersBytes ? digest(workersBytes) : null,
        ...(reference && { policy_rules_reference: reference }),
        native: nativeRecord, hooks: hookRecord, codex_hooks: codexHookRecord, codex_trust: codexTrustRecord,
        ...(hookRuntime.length > 0 && { hook_runtime_hashes: hookRuntime.map(({ sha256 }) => sha256) }),
        schema: 2, version: VERSION, release: RELEASE, template_hash: digest(template),
        personal_block: personalBlock !== null ? { hash: digest(personalBlock), text: personalBlock.toString("utf8") } : null,
        personal_files: [...(layout?.files ?? []).map((file) => path.relative(this.personal, file).split(path.sep).join("/")),
          ...(personalBlock !== null ? ["AGENTS.md"] : [])],
        block_hash: digest(block), block_text: block.toString("utf8"), target: this.target,
        launcher_hash: maintainAlias ? digest(launcher) : replaceAlias && !removeAlias ? state.launcher_hash : null,
        awb_launcher_hash: installAwb ? digest(launcher) : replaceAwb && !removeAwb ? state.awb_launcher_hash : null,
        created: Object.fromEntries(["shared", "codex", "claude"].map((name) =>
          [name, state ? state.created?.[name] ?? false : !present(this[name])])),
        import_added: Boolean(added),
        import_suffix: suffix,
        claude_import: Setup.encodeClaudeImport(imported.owned, imported.line),
        antigravity_import: { created: agyCreated, owned: agyOwned, selected: agySelected, separator: agySeparator },
        owned: { shared: "managed-block", codex: windows ? "file" : "symlink", claude: "import-line", launcher: "file" },
        agents: Object.fromEntries(Object.entries(desired).map(([name, data]) =>
          [name, { path: path.relative(this.home, this.agentPath(name)), hash: digest(data) }])),
      };
      let personalCommit = null;
      let personalManifest = null;
      let personalIdentity = null;
      if (this.personalName && present(this.personal)) {
        try {
          personalCommit = this.personalCommit();
          personalIdentity = this.personalIdentity();
          if (personalCommit) personalManifest = personalManifestFor(this.personal, this.assetHome);
        } catch {
          personalCommit = null;
          personalManifest = null;
        }
      }
      if (personalCommit && personalManifest) {
        const sameIdentity = state?.personal?.commit === personalCommit && personalIdentityMatches(state.personal_identity, personalIdentity);
        record.personal_identity = sameIdentity ? state.personal_identity : personalIdentity;
        record.personal = sameIdentity ? state.personal : {
          schema: 1, commit: personalCommit, installed_at: new Date().toISOString(), ...personalManifest,
        };
      } else if (state?.personal && personalIdentity && personalIdentityMatches(state.personal_identity, personalIdentity)) {
        record.personal = state.personal;
        record.personal_identity = state.personal_identity;
      }
      let shared = read(this.shared);
      shared = splitBlock(shared, PERSONAL_BEGIN, PERSONAL_END)[1];
      const replacement = Buffer.concat([block, personalBlock ?? Buffer.alloc(0)]);
      if (oldBlock) {
        const at = shared.indexOf(oldBlock);
        shared = at === -1 ? shared : Buffer.concat([shared.subarray(0, at), replacement, shared.subarray(at + oldBlock.length)]);
      } else {
        shared = Buffer.concat([replacement, privateText]);
      }
      if (windows) record.codex_hash = digest(shared);
      const statePlan = ["file", null, 0o600];
      const codexPlan = windows ? ["file", shared, 0o600] : ["link", this.target, null];
      const plans = new Map([[this.shared, ["file", shared, 0o600]], [this.codex, codexPlan],
        [this.claude, ["file", claude, 0o600]], [this.statePath, statePlan]]);
      const launcherPlans = [
        ...(maintainAlias ? [{ file: this.launcher, kind: aliasKind, hash: state?.launcher_hash }] : []),
        ...(installAwb ? [{ file: this.awbLauncher, kind: awbKind, hash: state?.awb_launcher_hash }] : []),
      ];
      for (const plan of launcherPlans) {
        plans.set(plan.file, ["file", launcher, 0o700, plan.kind === "missing" ? () => {
          const current = fs.lstatSync(plan.file, { throwIfNoEntry: false });
          return plan.published && current?.dev === plan.published.dev && current.ino === plan.published.ino;
        } : null]);
      }
      if (removeAwb) plans.set(this.awbLauncher, ["absent", null, null]);
      if (removeAlias) plans.set(this.launcher, ["absent", null, null]);
      if (agySelected || agyOwned || state?.antigravity_import?.owned) plans.set(this.gemini, ["file", gemini, 0o600]);
      const agents = new Map();
      for (const name of new Set([...Object.keys(state ? state.agents : {}), ...Object.keys(desired)])) {
        agents.set(this.agentPath(name), has(desired, name) ? ["file", desired[name], 0o600] : ["absent", null, null]);
      }
      if (workersBytes !== null) agents.set(this.workersPath, ["file", workersBytes, 0o600]);
      else if (state && state.workers_hash) agents.set(this.workersPath, ["absent", null, null]);
      for (const [file, plan] of agents) plans.set(file, plan);
      for (const [file, plan] of nativePlans) plans.set(file, plan);
      if (workspacePlan) for (const [file, plan] of workspacePlan.plans) plans.set(file, plan);
      if (operatorPlan) {
        if (this.personal && !personalManifest) throw new Conflict("cannot record the staged personal skill's pinned identity");
        if (!workersBytes || !hookRuntime.length || hookRuntime.some(({ sha256, executable }) => !sha256 || executable === false)) {
          throw new Conflict("operator upgrade requires compiled Workers and a complete executable policy hook");
        }
        for (const [file, plan] of migration.files ?? []) plans.set(file, plan);
        plans.delete(this.statePath);
        statePlan[1] = Buffer.from(dumps(record, { indent: 2, sortKeys: true }) + "\n");
        plans.set(this.statePath, statePlan);
        const handler = trustChanges.length && this.codexPolicyHandler();
        return { plans, trustChanges: trustChanges.map((item) => ({ ...item, command: handler.command, timeout: handler.timeout })),
          hookRuntime, notes };
      }
      let publishedAside;
      if (workersAside) plans.set(workersAside, ["file", currentWorkers, 0o600, () => {
        if (!publishedAside) return false;
        const current = fs.lstatSync(workersAside, { throwIfNoEntry: false });
        return current?.dev === publishedAside.dev && current.ino === publishedAside.ino;
      }]);
      transaction(plans, () => {
        if (workersAside) atomic(workersAside, currentWorkers, 0o600, (temporary, aside) => {
          const info = fs.lstatSync(temporary);
          try { fs.linkSync(temporary, aside); }
          catch (error) {
            if (error.code !== "EEXIST") throw error;
            throw new Conflict(`resolved Worker configuration backup already exists: ${aside}; rerun awb install`);
          }
          publishedAside = info;
        });
        changed = atomic(this.shared, shared);
        if (windows && !unchangedSnapshot(this.codex, codexBefore)) {
          throw new Conflict("Codex instructions changed during setup; retain the edited file and rerun awb install after resolving it");
        }
        const codexChanged = windows ? atomic(this.codex, shared) : atomicLink(this.codex, this.target);
        changed = codexChanged || changed;
        changed = atomic(this.claude, claude) || changed;
        for (const [file, plan] of agents) {
          if (plan[0] === "absent") {
            if (present(file)) {
              fs.unlinkSync(file);
              changed = true;
            }
          } else {
            changed = atomic(file, plan[1]) || changed;
          }
        }
        for (const [file, plan] of nativePlans) changed = atomic(file, plan[1]) || changed;
        if (agySelected || agyOwned || state?.antigravity_import?.owned) changed = atomic(this.gemini, gemini) || changed;
        const keepForeignLauncher = (file) => {
          if (file === this.launcher) throw new Conflict("agent-workbench launcher changed during setup; resolve the collision, then rerun awb install");
          collision = this.awbLauncher;
          record.awb_launcher_hash = null;
          plans.delete(file);
        };
        for (const plan of launcherPlans) {
          const { file, kind, hash } = plan;
          if (launcherKind(file, this.home, hash) !== kind) {
            keepForeignLauncher(file);
            continue;
          }
          if (kind === "managed" && hash === digest(launcher)) continue;
          atomic(file, launcher, 0o700, (temporary, target) => {
            if (kind === "missing") {
              try { fs.linkSync(temporary, target); }
              catch (error) {
                if (error.code !== "EEXIST") throw error;
                keepForeignLauncher(file);
                return;
              }
              plan.published = fs.lstatSync(temporary);
            } else if (launcherKind(file, this.home, hash) === "managed") fs.renameSync(temporary, target);
            else {
              keepForeignLauncher(file);
              return;
            }
            changed = true;
          });
        }
        if (removeAwb) {
          if (this.awbLauncherKind(state) !== "managed") keepForeignLauncher(this.awbLauncher);
          else {
            fs.unlinkSync(this.awbLauncher);
            syncDir(path.dirname(this.awbLauncher));
            changed = true;
          }
        }
        if (removeAlias) {
          if (launcherKind(this.launcher, this.home, state?.launcher_hash) !== "managed") keepForeignLauncher(this.launcher);
          else {
            fs.unlinkSync(this.launcher);
            syncDir(path.dirname(this.launcher));
            changed = true;
          }
        }
        if (personalCommit && personalManifest && (this.personalCommit() !== personalCommit ||
            !personalIdentityMatches(personalIdentity, this.personalIdentity()) ||
            !isDeepStrictEqual(personalManifestFor(this.personal, this.home), personalManifest))) {
          throw new Conflict("personal skill or native commit changed during install; rerun awb install to record a consistent baseline");
        }
        statePlan[1] = Buffer.from(dumps(record, { indent: 2, sortKeys: true }) + "\n");
        if (workspacePlan) {
          workspacePlan.apply();
          changed = true;
        }
        changed = atomic(this.statePath, statePlan[1]) || changed;
        if (fromSetup) this.status({ internalSetup: true });
        migration.publish?.();
      });
      // Retirement follows a successful install so a failed refresh can restore the original lock and skills.
      let nativeLock;
      try {
        const lockFile = this.nativeLockPath();
        if (present(lockFile)) nativeLock = JSON.parse(utf8(read(lockFile)));
      } catch {}
      if (nativeLock) {
        try { this.retirePublicSkills(nativeLock); }
        catch (error) { console.warn(`warning: could not retire old AWB skills: ${error.message}`); }
      }
      return notes;
    };
    if (operatorPlan) return prepare();
    const adoptionNotes = this.withLock(prepare);
    if (workersAside) console.log(`Regenerated resolved Worker configuration and saved the previous file to ${workersAside}`);
    console.log(changed ? "installed" : "no-op: already installed");
    const names = Object.keys(desired).sort();
    console.log(`claude agents: ${names.join(", ") || "none"}`);
    if (!names.length) console.log("no Claude agents generated: orchestrate-harnesses is not installed");
    if (collision) console.warn(`warning: foreign awb found at ${collision}; use agent-workbench instead.`);
    if (!fromSetup) for (const warning of dependencyWarnings) console.warn(`warning: ${ruleDependencyWarning(warning)}`);
    const name = collision ? "agent-workbench" : "awb";
    const { command, onPath } = this.launcherHint(name);
    if (this.isRealHome && !onPath) this.printPathHint(name);
    refreshAntigravityWorkspaces(this, { skipWorkspace: workspace });
    if (needsTrust) this.trust();
    for (const note of adoptionNotes) console.log(note);
    return command;
  }

  status({ json = false, verbose = false, internalSetup = false } = {}) {
    let state, private_;
    try {
      [state, , private_] = this.preflight({ status: true, config: false });
      if (!state) throw new Conflict(notInstalled(this.home));
    } catch (error) {
      try { state ??= this.load(); } catch {}
      printIncompleteStatus({
        setup_state: present(this.statePath) || !error.message.startsWith("not installed") ? "partial" : "missing",
        setup_error: error.message,
        installed_version: state?.version ?? null, available_version: VERSION,
        installed_release: state?.release ?? null, available_release: RELEASE,
        runtime: this.runtimeStatus(state),
      }, { json, verbose });
      throw error;
    }
    const roster = internalSetup ? null : this.loadRoster({ allowMissing: true });
    const template = read(this.template);
    const errors = [];
    const currentWorkers = present(this.workersPath) ? read(this.workersPath) : null;
    const workersDrift = this.resolvedWorkersDrift(state, currentWorkers);
    const workersRecovery = present(this.models) ? "install will regenerate" : WORKERS_SOURCE_MISSING;
    let workersStatus = workersDrift ? `${workersDrift} (${workersRecovery})` : state.workers_hash ? "applied" : "not installed";
    let personalError;
    try { this.checkPersonalBootstrap(state); } catch (error) { personalError = error.message; }
    let bundle;
    try {
      if (personalError) throw new Conflict(personalError);
      bundle = this.workersBundle();
      if (!workersDrift && bundle && (!currentWorkers || !serializeWorkers(bundle).equals(currentWorkers))) {
        workersStatus = "outdated (run awb install to regenerate)";
      }
    } catch (error) {
      const message = `${error.message}; resolve the Worker configuration, then run awb install`;
      workersStatus = `invalid (${message})`;
      errors.push(new Conflict(message));
    }
    let nativeStatus = {};
    if (bundle !== undefined) {
      try { [, , nativeStatus] = this.nativePlans(state, this.contextValues(bundle), { status: true }); }
      catch (error) { nativeStatus = { error: error.message }; }
    }
    let hookStatus = {};
    try { [, hookStatus] = this.hookPlans(state, new Map(), { status: true }); }
    catch (error) { hookStatus = { error: error.message }; }
    let codexOwned = [];
    let codexHookStatus = {};
    let codexLists = { PreToolUse: [], Stop: [] };
    try { [codexOwned, codexHookStatus, codexLists] = this.codexHookPlans(state, new Map(), { status: true }); }
    catch (error) { codexHookStatus = { error: error.message }; }
    const { commit: rulesCommit, drift: rulesDrift } = this.policyRulesStatus(state, currentWorkers);
    let installedRules = [];
    if (state.workers_hash && !workersDrift && currentWorkers) {
      try {
        const rules = rulesFromPolicy(JSON.parse(utf8(currentWorkers)).base);
        validateRules(rules);
        installedRules = rules;
      } catch {
        // Missing or invalid installed policy leaves no rule eligible for an exception.
      }
    }
    const exceptionStateRoot = [process.env.AGENT_WORKBENCH_STATE_HOME, process.env.XDG_STATE_HOME]
      .find((root) => root && path.isAbsolute(root));
    const exceptions = readPolicyExceptions(path.join(path.dirname(this.override), "exceptions.yml"), {
      rules: installedRules,
      stateDirectory: exceptionStateRoot ? path.join(exceptionStateRoot, "agent-workbench") : workbenchStateDir(this.home),
      host: os.hostname(),
    });
    const report = {
      installed_version: state.version, available_version: VERSION,
      ...(roster ? roster.rosterStatus(this.home) : {}),
      installed_release: state.release ?? null, available_release: RELEASE,
      runtime: this.runtimeStatus(state),
      installed_template_hash: state.template_hash,
      available_template_hash: digest(template),
      native_settings: nativeStatus, hooks: hookStatus, codex_hooks: codexHookStatus,
      codex_trust: {},
      resolved_workers: workersStatus,
      policy_rules_commit: rulesCommit,
      policy_rules_drift: rulesDrift,
      policy_rule_dependency_warnings: missingRuleDependencies(bundle?.base.policy),
      ...(exceptions === undefined ? {} : { policy_exceptions: exceptions }),
      personal_package: { present: present(this.personal), applied_files: state.personal_files,
        ...(personalError ? { error: personalError } : {}) },
      personal: { commit: state.personal?.commit ?? null, manifest_sha256: state.personal?.manifest_sha256 ?? null, local_match: null },
      private_bytes: private_.length, shared: this.shared,
      codex: this.codex, claude: this.claude,
      launcher: this.launcher,
      agents: Object.fromEntries(Object.keys(state.agents).sort().map((name) => [name, this.agentPath(name)])),
    };
    if (!internalSetup && !roster) report.roster = { state: "unavailable", diagnostic: "orchestration not installed" };
    if (roster) report.roster_root = this.rosterRoot;
    if (state.personal) {
      try {
        report.personal.local_match = Boolean(this.personal && present(this.personal) && isDeepStrictEqual(personalManifestFor(this.personal, this.home), {
          files: state.personal.files, manifest_sha256: state.personal.manifest_sha256,
        }));
      } catch {
        report.personal.local_match = false;
      }
    }
    if (windows) {
      const drift = this.codexCopyDrift(state);
      report.codex_instructions = drift ?? "applied";
      if (drift) errors.push(new Conflict(`managed Codex instruction copy is ${drift}; run awb install after restoring any edited bytes`));
    }
    for (const [name, result] of [["native_settings", nativeStatus], ["hooks", hookStatus], ["codex_hooks", codexHookStatus]]) {
      if (Object.hasOwn(result, "error")) errors.push(new Conflict(`${result.error}; run awb install after resolving the configuration`));
    }
    if (!Object.hasOwn(codexHookStatus, "error")) {
      try {
        report.codex_hook_identity = this.codexTrustItems(codexOwned, codexLists);
        report.codex_trust = Object.fromEntries(this.codexTrustStatuses(report.codex_hook_identity));
      }
      catch (error) { report.codex_trust_error = error.message; errors.push(new Conflict(`${error.message}; resolve Codex config.toml, then run awb status --json`)); }
    } else report.codex_trust_error = codexHookStatus.error;
    try {
      const registered = [...Object.values(hookStatus), ...Object.values(codexHookStatus)].includes("applied");
      const files = registered ? this.hookRuntimeFiles() : [];
      const recorded = state.hook_runtime_hashes;
      const fileState = !registered ? "unregistered" : files.some(({ sha256 }) => !sha256) ? "missing"
        : files.some(({ executable }) => executable === false) ? "not-executable"
        : !recorded ? "unrecorded" : isDeepStrictEqual(recorded, files.map(({ sha256 }) => sha256)) ? "current" : "changed";
      report.hook_runtime = { state: fileState, files, rules_source_commit: this.installedRulesCommit() };
    } catch (error) {
      report.hook_runtime = { state: "invalid", error: error.message };
    }
    if (bundle !== undefined) {
      try { this.checkAgents(state, Object.keys(this.desiredAgents({ bundle, warn: false }))); }
      catch (error) { report.agents_error = error.message; errors.push(error); }
    }
    const templateCurrent = state.template_hash === digest(template) && state.version === VERSION;
    if (!templateCurrent) {
      report.update_error = "instruction update is available; run awb install to apply distributed assets";
      errors.push(new Conflict(report.update_error));
    }
    const { awb, "agent-workbench": alias } = report.runtime.launchers;
    const launcherPartial = (state.launcher_hash && ["foreign", "missing"].includes(alias.managed_state)) ||
      (state.awb_launcher_hash && ["missing", "foreign"].includes(awb.managed_state));
    const hookPartial = ["missing", "invalid", "not-executable"].includes(report.hook_runtime.state) ||
      [hookStatus, codexHookStatus].some((hooks) => Object.values(hooks).includes("missing"));
    const localStale = !templateCurrent || state.release !== RELEASE || report.hook_runtime.state === "changed" ||
      [awb, alias].some((launcher) => launcher.managed_state === "stale");
    report.setup_state = launcherPartial || hookPartial || errors.some((error) => error.message !== report.update_error) ? "partial"
      : localStale || hasPathReleaseMismatch(report.runtime) ? "stale" : "current";
    if (json) console.log(dumps(report, { sortKeys: true }));
    else {
      const rows = [];
      const add = (state, name, detail, action = "") => rows.push({ state, name, detail, action });
      const setupCurrent = report.setup_state === "current";
      add(setupCurrent ? "ok" : "action needed", "Setup",
        setupCurrent ? `v${RELEASE} is current` : `${report.setup_state} (last applied: ${state.release ?? "unknown"})`,
        report.setup_state === "partial" || localStale ? "review the paths below, then run awb install" : "");
      const showShadow = roster && (report.identity_mode === "shadow" || report.roster_shadow.log_byte_coverage.state !== "missing");
      if (roster && (showShadow || report.identity_mode_state !== "default" ||
          report.roster.state !== "missing" || report.roster_sync_status_state !== "missing")) {
        const identity = report.roster;
        const modeError = report.identity_mode_error;
        const invalidSyncStatus = report.roster_sync_status_state === "invalid";
        const attention = identity.state !== "valid" || modeError || invalidSyncStatus ||
          report.roster_last_failure || report.roster_stale || report.roster_enrolment_warning;
        const detail = [
          `${report.identity_mode} (${report.identity_mode_state})`,
          `${identity.state}${identity.generation ? `, generation ${identity.generation}` : ""}`,
          modeError,
          invalidSyncStatus && "invalid local sync status",
          report.roster_last_failure && `last sync failed: ${report.roster_last_failure}`,
          report.roster_stale && "last successful sync is missing or older than 24 hours",
          report.roster_enrolment_warning,
        ].filter(Boolean).join("; ");
        add(attention ? "action needed" : "ok", "Lane roster", detail,
          report.roster_recovery ?? (modeError ? "run awb mode legacy or awb mode shadow" : attention ? "run awb sync" : ""));
        add("ok", "Roster root", this.rosterRoot);
      }
      if (showShadow) {
        const { observation, log_byte_coverage: bytes, agreements, disagreements, unavailable, error } = report.roster_shadow;
        const detailBytes = [
          `log byte coverage ${bytes.state}`,
          error,
          !error && bytes.state !== "missing" && `examined bytes [${bytes.from_byte}, ${bytes.to_byte}) of ${bytes.file_bytes}`,
          bytes.invalid_rows > 0 && `${bytes.invalid_rows} invalid rows skipped`,
          bytes.capped && "size cap reached, collection stopped",
          bytes.writer_locked && "writer lock present",
        ].filter(Boolean).join("; ");
        add(observation.state, "Roster shadow observation",
          `${observation.reason}; recorded ${agreements} agreements, ${disagreements} disagreements, ${unavailable} unavailable; ${detailBytes}`);
      }
      if (windows) add(report.codex_instructions === "applied" ? "ok" : "action needed", "Codex instructions",
        report.codex_instructions, report.codex_instructions === "applied" ? "" : "run awb install");
      if (workersStatus === "applied") add("ok", "Resolved Worker configuration", "applied");
      else if (workersStatus === "not installed") add("optional", "Resolved Worker configuration", "not installed; orchestrate-harnesses enables Worker configuration");
      else add("action needed", "Resolved Worker configuration", workersStatus,
        workersStatus.startsWith("invalid") ? "resolve the Worker configuration, then run awb install" : "run awb install");
      add(rulesDrift === "drift" ? "action needed" : "optional", "Policy rules drift",
        rulesCommit ? `${rulesDrift} (${rulesCommit})` : "unknown (installed commit unavailable)");
      for (const warning of report.policy_rule_dependency_warnings) {
        add("warning", "Policy rule dependency", ruleDependencyWarning(warning));
      }
      for (const [kind, settings] of Object.entries(nativeStatus)) {
        if (kind === "error") add("action needed", "Native settings", settings, "resolve the configuration, then run awb install");
        else if (typeof settings === "string") {
          if (settings.startsWith("skipped:")) add("optional", `${kind} settings`, settings.slice("skipped: ".length), "available when this tool is installed");
          else add("action needed", `${kind} settings`, settings, "run awb install");
        } else for (const [key, status] of Object.entries(settings)) {
          if (status === "applied") add("ok", `${kind} setting ${key}`, status);
          else add("action needed", `${kind} setting ${key}`, status,
            status === "conflict" ? "resolve the value, then run awb install" : "run awb install");
        }
      }
      const addHooks = (kind, hooks) => {
        for (const [name, status] of Object.entries(hooks)) {
          if (name === "error") add("action needed", `${kind} hooks`, status, "resolve the hook configuration, then run awb install");
          else add(status === "applied" ? "ok" : "action needed", `${kind} hook ${name}`, status,
            status === "applied" ? "" : "run awb install");
        }
      };
      addHooks("Claude", hookStatus);
      addHooks("Codex", codexHookStatus);
      const hookRuntime = report.hook_runtime;
      if (hookRuntime.files?.length) {
        const engine = hookRuntime.files.find(({ executable }) => executable === false) ?? hookRuntime.files.at(-1);
        add(hookRuntime.state === "current" ? "ok" : "action needed", "Policy hook runtime",
          `${hookRuntime.state}, ${engine.path} (${engine.sha256 ?? "missing"})`,
          hookRuntime.state === "not-executable" ? "restore execute permission on the policy hook wrapper" : "");
      } else if (hookRuntime.error) add("action needed", "Policy hook runtime", hookRuntime.error);
      if (report.codex_trust_error) add("action needed", "Codex hook trust", report.codex_trust_error, "resolve config.toml, then run awb status --json");
      else {
        const trust = Object.values(report.codex_trust);
        const trusted = trust.filter((status) => status === "trusted").length;
        const untrusted = trust.filter((status) => status === "untrusted").length;
        const modified = trust.filter((status) => status === "modified").length;
        const command = this.awbCollision(this.awbLauncherKind(state)) ? this.launcherHint("agent-workbench").command : "awb";
        if (trusted) add("ok", "Codex hook trust", `${trusted}/${trust.length} trusted`);
        if (untrusted) {
          add("action needed", "Codex hook trust", `${untrusted} hook${untrusted === 1 ? " is" : "s are"} untrusted`,
            internalSetup ? "" : `run ${command} trust`);
        }
        if (modified) add("action needed", "Codex hook trust", `${modified} foreign or changed trust entr${modified === 1 ? "y was" : "ies were"} left unchanged`,
          internalSetup ? "" : `run ${command} trust to identify the conflict`);
      }
      if (personalError) add("action needed", "Personal package", personalError);
      else add(report.personal_package.present ? "ok" : "optional", "Personal package",
        report.personal_package.present ? `installed at ${this.personal}` : `not installed in ${this.home}`);
      add(templateCurrent ? "ok" : "action needed", "Instruction template", templateCurrent ? "current" : "update available",
        templateCurrent ? "" : "run awb install");
      add("ok", "Private instructions", `${private_.length} bytes`);
      for (const [name, file] of Object.entries(report.agents)) {
        const applied = fs.existsSync(file);
        add(applied ? "ok" : "action needed", `Claude agent ${name}`, applied ? "applied" : "missing",
          applied ? "" : "run awb install");
      }
      if (report.agents_error) add("action needed", "Claude agents", report.agents_error, "resolve the file conflict, then run awb install");
      const okCount = rows.filter((row) => row.state === "ok").length;
      const platform = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : process.platform;
      console.log(`AWB version: ${RELEASE}`);
      printLauncherReport(report.runtime, verbose);
      console.log(`Hostname: ${os.hostname()}`);
      console.log(`OS: ${platform}`);
      console.log(`Codex home: ${path.dirname(this.codexSettings)}`);
      console.log(`Claude home: ${path.dirname(this.claudeSettings)}`);
      console.log(`${okCount} ok`);
      for (const row of rows) {
        if (!verbose && row.state === "ok") continue;
        console.log(`${row.state}  ${row.name}: ${row.detail}${row.action ? `; ${row.action}` : ""}`);
      }
      for (const exception of report.policy_exceptions ?? []) {
        const name = exception.id ?? (exception.entry ? `entry ${exception.entry}` : "exceptions.yml");
        const detail = exception.status === "invalid" ? exception.reason :
          `rule ${JSON.stringify(exception.rule)}, host ${exception.host}${exception.thread === undefined ? "" : `, thread ${JSON.stringify(exception.thread)}`}, ` +
          `${exception.remaining_uses} uses remaining, expires ${exception.expires_at}`;
        const reason = exception.status !== "invalid" && exception.reason ? ` (${exception.reason})` : "";
        console.log(`Policy exception ${name}: ${exception.status}${reason} (${detail})`);
      }
      const recent = recentDenialSummary();
      if (recent.total || recent.incomplete) {
        console.log(`Recent policy denials (past 24h): ${recent.total}${recent.incomplete ? " (incomplete)" : ""}`);
      } else if (recent.exists) {
        console.log("Recent policy denials (past 24h): none");
      }
      if (verbose && recent.total) {
        for (const [rule, group] of [...recent.groups].sort(([left], [right]) => left.localeCompare(right))) {
          console.log(`  ${rule}: ${group.count} (${group.count === 1 ? "denial" : "denials"}; harnesses: ${[...group.harnesses].sort().join(", ")})`);
        }
        for (const [lane, count] of [...recent.lanes].sort(([left], [right]) => left.localeCompare(right))) {
          console.log(`  lane ${lane}: ${count} ${count === 1 ? "denial" : "denials"}`);
        }
        if (recent.unlabeled) {
          console.log(`  unlabeled lane: ${recent.unlabeled} ${recent.unlabeled === 1 ? "denial" : "denials"}`);
        }
      }
    }
    if (errors.length) {
      throw errors[0];
    }
    return report;
  }

  uninstall() {
    const [first] = this.preflight({ uninstall: true });
    if (!first) {
      console.log(`no-op: ${notInstalled(this.home)}`);
      return;
    }
    this.withLock(() => {
      const [state, , private_] = this.preflight({ uninstall: true });
      let claude = read(this.claude);
      let gemini = null;
      if (state.antigravity_import?.owned) gemini = removeAgyInclude(read(this.gemini), state.antigravity_import.separator);
      const imported = Setup.claudeImportRecord(state);
      if (imported.owned) {
        const suffix = state.import_added ? Buffer.from(state.import_suffix) : Buffer.alloc(0);
        if (suffix.length && claude.subarray(claude.length - suffix.length).equals(suffix) &&
            imported.line.equals(Buffer.concat([IMPORT, Buffer.from("\n")]))) {
          claude = claude.subarray(0, claude.length - suffix.length);
        } else {
          claude = removeExactLine(claude, imported.line);
        }
      }
      const [nativePlans] = this.nativePlans(state, null, { uninstall: true });
      this.hookPlans(state, nativePlans, { uninstall: true });
      this.codexHookPlans(state, nativePlans, { uninstall: true });
      this.removeCodexTrust(state.codex_trust ?? [], nativePlans);
      for (const file of nativePlans.keys()) this.backup(this.backupName(file), file);
      // Keep current personal bytes, never restore an old snapshot over them.
      const agents = new Map(Object.keys(state.agents).map((name) => [this.agentPath(name), ["absent", null, null]]));
      if (state.workers_hash && present(this.workersPath)) agents.set(this.workersPath, ["absent", null, null]);
      const instructions = new Map([["shared", private_], ["codex", private_], ["claude", claude]]
        .map(([name, bytes]) => [this[name], state.created?.[name] && bytes.length === 0
          ? ["absent", null, null] : ["file", bytes, 0o600]]));
      let retainCodex = this.codexCopyDrift(state) === "edited";
      if (retainCodex) instructions.delete(this.codex);
      const launchers = [];
      if (launcherKind(this.launcher, this.home, state.launcher_hash) === "managed") launchers.push(this.launcher);
      if (this.awbLauncherKind(state) === "managed") launchers.push(this.awbLauncher);
      const plans = new Map([...agents, ...instructions, [this.statePath, ["absent", null, null]], ...nativePlans]);
      for (const file of launchers) plans.set(file, ["absent", null, null]);
      if (state.antigravity_import?.owned) plans.set(this.gemini,
        state.antigravity_import.created && gemini.length === 0 ? ["absent", null, null] : ["file", gemini, 0o600]);
      transaction(plans, () => {
        for (const [file, plan] of nativePlans) atomic(file, plan[1]);
        if (state.antigravity_import?.owned) {
          if (state.antigravity_import.created && gemini.length === 0) {
            fs.unlinkSync(this.gemini);
            syncDir(path.dirname(this.gemini));
          } else atomic(this.gemini, gemini);
        }
        for (const [file, plan] of instructions) {
          if (file === this.codex && this.codexCopyDrift(state) === "edited") {
            retainCodex = true;
            plans.delete(file);
          } else if (plan[0] === "file") atomic(file, plan[1]);
          else if (present(file)) {
            fs.unlinkSync(file);
            syncDir(path.dirname(file));
          }
        }
        for (const file of agents.keys()) {
          if (!present(file)) continue;
          if (file === this.workersPath) {
            inspect(file, this.home);
            if (this.resolvedWorkersDrift(state, read(file))) {
              throw new Conflict(`resolved Worker configuration changed during uninstall: ${file}; move it aside, then retry uninstall`);
            }
          }
          fs.unlinkSync(file);
        }
        for (const file of launchers) {
          const hash = file === this.awbLauncher ? state.awb_launcher_hash : state.launcher_hash;
          if (launcherKind(file, this.home, hash) !== "managed") plans.delete(file);
          else fs.unlinkSync(file);
        }
        fs.unlinkSync(this.statePath);
        syncDir(this.root);
      });
      if (retainCodex) console.log(`Retained edited Codex instructions at ${this.codex}`);
    });
    console.log(`uninstalled from ${this.home}; current private instructions and private backups retained`);
    if (!this.isRealHome) return;
    const removeNpm = whichAll("awb").some(isOwnAwbBin) ? "; remove the npm CLI with npm uninstall -g @onsager/awb" : "";
    console.log(`Optional: remove the skills with npx skills remove -g host-ops manage-lane orchestrate-harnesses prompt-for-decisions workbench-setup${removeNpm}`);
  }

  retirePublicSkills(lock) {
    if (lock?.version !== 3 || !isDict(lock.skills)) return [];
    const removed = [];
    const lockFile = this.nativeLockPath();
    for (const [name, baseline] of Object.entries(RETIRED_PUBLIC_SKILLS)) {
      const entry = lock.skills[name];
      if (!isDict(entry) || entry.source !== SOURCE || entry.sourceType !== "github" || entry.skillPath !== baseline.skillPath) continue;
      const canonical = path.join(this.home, ".agents/skills", name);
      const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(this.home, ".claude");
      const codexHome = process.env.CODEX_HOME || path.join(this.home, ".codex");
      const candidates = [canonical, path.join(claudeHome, "skills", name), path.join(codexHome, "skills", name)];
      const verified = [];
      let ambiguous = false;
      for (const candidate of candidates) {
        if (!present(candidate)) continue;
        const candidateBase = path.dirname(candidate);
        if (isSymlink(candidateBase)) {
          const baseTarget = path.resolve(path.dirname(candidateBase), fs.readlinkSync(candidateBase));
          if (baseTarget === path.join(this.home, ".agents/skills")) continue;
        }
        try { inspect(candidate, this.home, { link: true, directory: true }); }
        catch { ambiguous = true; continue; }
        const info = fs.lstatSync(candidate);
        if (info.isSymbolicLink()) {
          const target = path.resolve(path.dirname(candidate), fs.readlinkSync(candidate));
          if (candidate !== canonical && target === canonical) verified.push([candidate, "link"]);
          else ambiguous = true;
        } else if (candidate === canonical || candidate === candidates[1] || candidate === candidates[2]) {
          if (baseline.hashes.includes(retiredSkillDigest(candidate))) verified.push([candidate, "directory"]);
          else ambiguous = true;
        }
      }
      if (!verified.some(([, type]) => type === "directory")) continue;
      const canonicalVerified = verified.some(([file, type]) => file === canonical && type === "directory");
      for (const [file, type] of verified.sort((a, b) => (a[1] === "link" ? -1 : 0) - (b[1] === "link" ? -1 : 0))) {
        if (type === "link" && !canonicalVerified) continue;
        if (type === "link") fs.unlinkSync(file);
        else fs.rmSync(file, { recursive: true });
        removed.push(file);
      }
      if (!ambiguous && verified.length > 0) delete lock.skills[name];
    }
    if (removed.length) {
      atomic(lockFile, Buffer.from(`${JSON.stringify(lock, null, 2)}\n`), fs.statSync(lockFile).mode & 0o777);
      console.log(`retired verified AWB skill copies: ${removed.join(", ")}`);
    }
    return removed;
  }

  refreshSkills(args, lockFile, { state, previousRelease, fromSetup }) {
    this.nativeLockPath();
    const lockBefore = snapshot(lockFile);
    let native, names;
    try {
      native = JSON.parse(utf8(lockBefore[1]));
      if (native.version !== 3 || !isDict(native.skills) || native.skills["workbench-setup"]?.source !== SOURCE ||
          native.skills["workbench-setup"]?.sourceType !== "github") throw new TypeError();
      names = Object.entries(native.skills).filter(([name, entry]) => {
        if (!isDict(entry)) throw new TypeError();
        return name === this.personalName || (entry.source === SOURCE && entry.sourceType === "github");
      }).map(([name]) => name).sort();
      if (names.some((name) => !/^[a-z0-9][a-z0-9-]*$/.test(name))) throw new TypeError();
    } catch {
      throw new Conflict("unsupported native skills lock or missing repository ownership; restore a supported native skills lock, then rerun awb update");
    }
    const skills = path.join(this.home, ".agents", "skills");
    const retired = names.filter((name) => Object.hasOwn(RETIRED_PUBLIC_SKILLS, name));
    for (const name of retired) inspect(path.join(skills, name), this.home, { directory: true });
    names = names.filter((name) => !Object.hasOwn(RETIRED_PUBLIC_SKILLS, name));
    const trees = new Map(names.map((name) => [name, refreshTree(path.join(skills, name), this.home)]));
    // Skills removed upstream and already deleted locally would make the native update warn every run.
    const stale = names.filter((name) => name !== "workbench-setup" && name !== this.personalName && !trees.get(name));
    names = names.filter((name) => !stale.includes(name));
    for (const name of names) {
      if (!validNativeRefreshEntry(native.skills[name])) {
        throw new Conflict(`invalid native skills lock entry for ${name}; restore its source and skill path, then rerun awb update`);
      }
    }

    const stage = fs.mkdtempSync(path.join(skills, ".awb-refresh-"));
    const stagedSkills = path.join(stage, ".agents", "skills");
    const stagedLock = path.join(stage, ".agents", ".skill-lock.json");
    const moved = [];
    let retainStage = false;
    let installFailure;
    let installStatus;
    try {
      fs.mkdirSync(stagedSkills, { recursive: true });
      fs.mkdirSync(path.join(stage, ".codex"));
      for (const name of stale) delete native.skills[name];
      const encode = (lock) => Buffer.from(JSON.stringify(lock, null, 2) + "\n");
      // Skills 1.10.1 reinstalls missing Git and download skills even when their hashes
      // match. For well-known sources, a different digest requests the same reinstall.
      // A fresh canonical directory then proves success even if Skills exits 0 on fetch failure.
      const refreshDigest = "awb-refresh";
      const stagedEntries = Object.fromEntries(names.map((name) => {
        const entry = native.skills[name];
        return [name, entry.sourceType === "well-known" ? { ...entry, wellKnownDigest: refreshDigest } : entry];
      }));
      fs.writeFileSync(stagedLock, encode({ ...native, skills: stagedEntries }), { mode: 0o600 });

      // Skills may replace canonical files and save the lock after each skill. It also writes
      // agent placements, so keep its environment-controlled agent roots inside the temporary home.
      const env = skillsHomeEnvironment(stage);
      for (const key of ["AUTOHAND_HOME", "FLATPAK_XDG_CONFIG_HOME", "GROK_HOME", "HERMES_HOME", "REASONIX_HOME",
        "SARVAM_HOME", "VIBE_HOME", "XDG_DATA_HOME"]) delete env[key];
      if (windows) env.APPDATA = path.join(stage, "AppData", "Roaming");
      if (this.isRealHome) {
        const config = process.env.XDG_CONFIG_HOME || path.join(this.home, ".config");
        env.GH_CONFIG_DIR ??= path.join(windows ? process.env.APPDATA || config : config, "gh");
        const gitConfig = path.join(this.home, ".gitconfig");
        env.GIT_CONFIG_GLOBAL ??= present(gitConfig) ? gitConfig : path.join(config, "git", "config");
        env.npm_config_userconfig ??= path.join(this.home, ".npmrc");
      }
      const [executable, parameters] = npmInvocation(args[0], [...args.slice(1), "update", ...names, "-g", "-y"]);
      const result = spawnSync(executable, parameters, { env, stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Conflict(`native skills update failed (${result.status ?? result.signal}); installed skills and global instructions unchanged; correct the skills update error, then rerun awb update`);
      }

      inspect(stagedLock, stage);
      let refreshed;
      try {
        refreshed = JSON.parse(utf8(read(stagedLock)));
        if (refreshed.version !== 3 || !isDict(refreshed.skills)) throw new TypeError();
      } catch {
        throw new Conflict("native skills refresh returned an invalid lock; correct the skills updater, then rerun awb update");
      }
      const changes = new Map();
      for (const name of names) {
        const staged = path.join(stagedSkills, name);
        const tree = refreshTree(staged, stage);
        if (!tree || !isFile(path.join(staged, "SKILL.md"))) {
          throw new Conflict(`native Skills did not refresh ${name}; check its source and access, then rerun awb update`);
        }
        const entry = refreshed.skills[name];
        const original = native.skills[name];
        if (!validNativeRefreshEntry(entry) || entry.source !== original.source || entry.sourceType !== original.sourceType ||
            entry.ref !== original.ref || entry.wellKnownDigest === refreshDigest) {
          throw new Conflict(`native skills refresh returned invalid ownership for ${name}`);
        }
        // The forced reinstall is evidence of a check. Keep native update's normal behavior
        // for an already installed, unchanged upstream skill, including local bytes and lock metadata.
        const hashField = original.sourceType === "well-known" ? "wellKnownDigest" : "skillFolderHash";
        if (trees.get(name) && original[hashField] && original[hashField] === entry[hashField] &&
            original.skillPath === entry.skillPath) continue;
        if (!isDeepStrictEqual(tree, trees.get(name))) changes.set(name, tree);
        native.skills[name] = entry;
      }
      const runtimeHome = changes.has("workbench-setup") ? stage : this.home;
      const runtimeScript = workbenchScript(runtimeHome);
      checkRefreshedRuntime(runtimeScript, runtimeHome, fromSetup ? process.env.AWB_PACKAGE_VERSION : null,
        state?.release, previousRelease, RELEASE);
      // Legacy installers predate the refresh lock handoff.
      if (!hasLauncherDiagnostics(runtimeScript)) {
        throw new Conflict("native Skills refresh left a legacy setup runtime; use native Skills to point workbench-setup at a release that " +
          `supports staged setup, then rerun awb ${fromSetup ? "setup" : "update"}`);
      }
      if (state?.hook_runtime_hashes && changes.has(RULES_SKILL)) {
        for (const file of [this.nativePolicyHook, this.policyHook + ".mjs"]) {
          const staged = path.join(stage, path.relative(this.home, file));
          if (!isFile(staged) || (!windows && file === this.nativePolicyHook && !isExecutable(staged))) {
            throw new Conflict(`native skills refresh left a missing or non-executable policy hook: ${file}`);
          }
        }
      }
      const nextLock = encode(native);
      this.nativeLockPath();
      if (!unchangedSnapshot(lockFile, lockBefore) || [...trees].some(([name, tree]) =>
        !isDeepStrictEqual(refreshTree(path.join(skills, name), this.home), tree))) {
        throw new Conflict("installed skills or lock changed during refresh; review the changes, then rerun awb update");
      }
      const originalLock = JSON.parse(utf8(lockBefore[1]));
      const plans = isDeepStrictEqual(originalLock, native) ? new Map() : new Map([[lockFile, ["file", nextLock, lockBefore[2]]]]);
      for (const name of changes.keys()) {
        const canonical = path.join(skills, name);
        for (const agent of [".claude", ".codex"]) {
          const placement = path.join(this.home, agent, "skills", name);
          const info = fs.lstatSync(placement, { throwIfNoEntry: false });
          if (!info || sameFile(placement, canonical)) continue;
          // A link can point to a missing canonical directory that this update will restore.
          if (!trees.get(name) && info.isSymbolicLink() &&
              !path.relative(canonical, path.resolve(path.dirname(placement), fs.readlinkSync(placement)))) continue;
          throw new Conflict(`skill placement does not point to the canonical directory: ${placement}; ` +
            `back it up and link it to ${canonical}, or refresh the copies from the locked source with native Skills and run awb install`);
        }
      }
      transaction(plans, () => {
        for (const [name, tree] of changes) {
          const live = path.join(skills, name);
          const saved = trees.get(name) ? path.join(stage, `backup-${name}`) : null;
          if (saved) fs.renameSync(live, saved);
          const change = { live, saved, published: null };
          moved.push(change);
          fs.renameSync(path.join(stagedSkills, name), live);
          change.published = tree;
        }
        // Keep the original preflight after promotion, without loading new code into the old process.
        this.preflight({ config: false });
        if (plans.size) atomic(lockFile, nextLock, lockBefore[2]);
        const installed = spawnSync(process.execPath, [this.script, ...(this.explicitHome ? ["--home", this.home] : []),
          "install", ...(fromSetup ? ["--from-setup"] : [])], {
          stdio: "inherit", env: { ...process.env, AWB_REFRESH_LOCK: this.lockPath },
        });
        if (installed.error) throw installed.error;
        installStatus = installed.status ?? 1;
        if (installStatus) {
          installFailure = new Conflict(`refreshed setup failed (${installed.signal ?? installStatus})`);
          throw installFailure;
        }
      });
      if (stale.length) console.log(`dropped stale skills lock entries: ${stale.join(", ")}`);
      return 0;
    } catch (error) {
      const failures = [];
      for (const { live, saved, published } of moved.reverse()) {
        try {
          if (!isDeepStrictEqual(refreshTree(live, this.home), published)) throw new Conflict("skill changed during publication");
          if (published) fs.renameSync(live, path.join(stagedSkills, path.basename(live)));
          if (saved) fs.renameSync(saved, live);
        } catch {
          failures.push(live);
        }
      }
      retainStage = failures.length > 0;
      if (retainStage) {
        throw new Conflict(`could not restore ${failures.join(", ")}; inspect the retained skill backups at ${stage} before retrying`, { cause: error });
      }
      if (installFailure && error === installFailure) {
        console.error(`awb: ${error.message}; previous skills and lock restored; correct the setup error, then rerun awb update`);
        return installStatus;
      }
      throw error;
    } finally {
      if (!retainStage) fs.rmSync(stage, { recursive: true, force: true });
    }
  }

  update(command, { fromSetup = false } = {}) {
    // The installed config may need the refresh before it can be validated.
    this.preflight({ config: false });
    if (!this.isRealHome && !command) throw new Conflict("alternate --home requires --skills-cmd; real-user npx was not invoked; rerun with --skills-cmd COMMAND");
    const lockFile = this.nativeLockPath();
    if (!present(lockFile)) throw new Conflict("native skills lock is missing; install global skills first, then rerun awb update");
    const args = command ? shellSplit(command) : ["npx", "--yes", NATIVE_SKILLS];
    if (!args.length) throw new Conflict("empty skills command; provide an executable command with --skills-cmd");
    return this.withLock(() => {
      const [state] = this.preflight({ config: false });
      const previousRelease = readRuntimeRelease(this.script, this.home);
      if (state?.hook_runtime_hashes) {
        const current = this.hookRuntimeFiles().map(({ sha256 }) => sha256);
        if (!isDeepStrictEqual(current, state.hook_runtime_hashes)) {
          throw new Conflict("installed hook runtime files changed since setup; review and restore the files or run awb install to apply a verified skills refresh");
        }
      }
      return this.refreshSkills(args, lockFile, { state, previousRelease, fromSetup });
    });
  }
}

function stripTrailingNewlines(data) {
  let end = data.length;
  while (end > 0 && data[end - 1] === 0x0a) {
    end--;
    if (data[end - 1] === 0x0d) end--;
  }
  return data.subarray(0, end);
}

const LEGACY_ANTIGRAVITY_MATCHER = "^(run_command|mcp_t3-code_(delegate_task|t3_thread_send)|invoke_subagent|define_subagent|swarm|run_workflow)$";
const ANTIGRAVITY_MANAGER_TOOLS = "run_command|write_to_file|replace_file_content|multi_replace_file_content|generate_image|" +
  "view_file|list_dir|find_by_name|grep_search|read_url_content|" +
  "mcp_t3-code_(delegate_task|t3_thread_(list|read|send|launch|configure)|create_threads|schedule_task|watch_pull_request|(t3_)?preview_.+)|" +
  "invoke_subagent|define_subagent|swarm|run_workflow";
const LEGACY_ANTIGRAVITY_MANAGER_MATCHER = `^(${ANTIGRAVITY_MANAGER_TOOLS})$`;
const ANTIGRAVITY_WORKSPACE_TOOLS = "write_file|edit_file|create_file|delete_file|file_delete|client_edit_file|" +
  `schedule|manage_task|manage_subagents|${ANTIGRAVITY_MANAGER_TOOLS}`;
const ANTIGRAVITY_ENVIRONMENT_TOOLS = "(?:mcp_t3-code_)?t3_environment_(?:un)?link";
const ANTIGRAVITY_WORKSPACE_AND_T3_TOOLS = `${ANTIGRAVITY_WORKSPACE_TOOLS}|${ANTIGRAVITY_ENVIRONMENT_TOOLS}|t3_thread_send`;
const ANTIGRAVITY_DEFERRED_TOOLS = `${ANTIGRAVITY_WORKSPACE_AND_T3_TOOLS}|ask_question|(?:mcp_t3-code_)?request_secret|mcp_t3-code_tool_call|call_mcp_tool`;
const ANTIGRAVITY_RUN_SCHEDULE_MATCHER = `^(${ANTIGRAVITY_DEFERRED_TOOLS}|mcp_t3-code_run_scheduled_task_now)$`;
const ANTIGRAVITY_MATCHER = `^(${ANTIGRAVITY_DEFERRED_TOOLS}|mcp_t3-code_(?:run_scheduled_task_now|delete_scheduled_task))$`;
const OWNED_ANTIGRAVITY_MATCHERS = new Set([
  "run_command", LEGACY_ANTIGRAVITY_MATCHER, LEGACY_ANTIGRAVITY_MANAGER_MATCHER,
  `^(${ANTIGRAVITY_WORKSPACE_TOOLS})$`,
  `^(${ANTIGRAVITY_WORKSPACE_TOOLS}|${ANTIGRAVITY_ENVIRONMENT_TOOLS})$`,
  `^(${ANTIGRAVITY_WORKSPACE_AND_T3_TOOLS})$`,
  `^(${ANTIGRAVITY_WORKSPACE_AND_T3_TOOLS}|ask_question)$`,
  `^(${ANTIGRAVITY_WORKSPACE_AND_T3_TOOLS}|ask_question|mcp_t3-code_tool_call|call_mcp_tool)$`,
  `^(${ANTIGRAVITY_DEFERRED_TOOLS})$`,
  ANTIGRAVITY_RUN_SCHEDULE_MATCHER,
  ANTIGRAVITY_MATCHER,
]);

function validAntigravityGroup(group) {
  if (!isDict(group) || Object.keys(group).sort().join(",") !== "PreToolUse,enabled" || group.enabled !== true ||
      !Array.isArray(group.PreToolUse) || group.PreToolUse.length !== 1) return false;
  const [entry] = group.PreToolUse;
  if (!isDict(entry) || Object.keys(entry).sort().join(",") !== "hooks,matcher" ||
      !OWNED_ANTIGRAVITY_MATCHERS.has(entry.matcher) ||
      !Array.isArray(entry.hooks) || entry.hooks.length !== 1) return false;
  const [handler] = entry.hooks;
  if (!isDict(handler) || Object.keys(handler).sort().join(",") !== "command,type" || handler.type !== "command" ||
      typeof handler.command !== "string") return false;
  try {
    const parts = shellSplit(handler.command);
    const validArgs = entry.matcher === "run_command" ? parts.length === 4
      : parts.length === 6 && parts[4] === "--workers" && path.isAbsolute(parts[5]);
    return validArgs && path.isAbsolute(parts[0]) && path.isAbsolute(parts[1]) &&
      parts[2] === "--host" && parts[3] === "antigravity" && parts.map(shellQuote).join(" ") === handler.command;
  } catch {
    return false;
  }
}

function antigravityWorkspace(workspace, setup, remove = false, { requireOwned = false } = {}) {
  return setup.withLock(() => {
    const plan = planAntigravityWorkspace(workspace, setup, remove, { requireOwned });
    if (plan) return transaction(plan.plans, plan.apply);
  });
}

function planAntigravityWorkspace(workspace, setup, remove = false, { requireOwned = false } = {}) {
  const root = path.resolve(workspace);
  const hooksFile = path.join(root, ".agents/hooks.json");
  const ownershipDir = path.join(setup.root, "antigravity-workspaces");
  const ownershipFile = path.join(ownershipDir, `${digest(Buffer.from(root))}.json`);
  inspect(hooksFile, root);
  inspect(ownershipFile, setup.home);

  const hooksBefore = snapshot(hooksFile);
  const ownershipBefore = snapshot(ownershipFile);
  if (!["absent", "file"].includes(hooksBefore[0]) || !["absent", "file"].includes(ownershipBefore[0])) {
    throw new Conflict("Antigravity hook or ownership path changed to an unsafe file type; resolve it manually before retrying");
  }
  if (!remove && requireOwned && ownershipBefore[0] !== "file") return;
  let owned;
  if (ownershipBefore[0] === "file") {
    let record;
    try { record = JSON.parse(utf8(ownershipBefore[1])); }
    catch { throw new Conflict(`invalid Antigravity workspace ownership record: ${ownershipFile}; preserve it and resolve it manually`); }
    if (!isDict(record) || Object.keys(record).sort().join(",") !== "group,schema,workspace" ||
        record.schema !== 1 || record.workspace !== root || !validAntigravityGroup(record.group)) {
      throw new Conflict(`invalid Antigravity workspace ownership record: ${ownershipFile}; preserve it and resolve it manually`);
    }
    owned = record.group;
  }

  let config = {};
  if (hooksBefore[0] === "file") {
    try { config = JSON.parse(utf8(hooksBefore[1])); }
    catch { throw new Conflict(`invalid Antigravity hooks configuration: ${hooksFile}; correct hooks.json, then retry`); }
    if (!isDict(config)) throw new Conflict(`invalid Antigravity hooks configuration: ${hooksFile}; correct hooks.json, then retry`);
  }
  const hasGroup = has(config, "agent-workbench");
  const current = config["agent-workbench"];

  if (remove) {
    if (!owned) return;
    if (hasGroup && !isDeepStrictEqual(current, owned)) {
      throw new Conflict(`Agent Workbench Antigravity hook was changed: ${hooksFile}; restore the recorded group or resolve it manually before uninstalling`);
    }
    const { ["agent-workbench"]: ignored, ...remaining } = config;
    const plans = new Map([[ownershipFile, ["absent", null, null]]]);
    if (hasGroup) plans.set(hooksFile, ["file", Buffer.from(JSON.stringify(remaining, null, 2) + "\n"), 0o600]);
    return { plans, apply() {
      if (!unchangedSnapshot(hooksFile, hooksBefore) || !unchangedSnapshot(ownershipFile, ownershipBefore)) {
        throw new Conflict("Antigravity hooks or ownership changed during removal; no further changes were made");
      }
      if (hasGroup) atomic(hooksFile, plans.get(hooksFile)[1], 0o600);
      fs.unlinkSync(ownershipFile);
      syncDir(path.dirname(ownershipFile));
    } };
  }

  if (hasGroup && !owned) {
    throw new Conflict(`hooks.json already contains an unowned agent-workbench group: ${hooksFile}; resolve it manually; the existing hook was not adopted`);
  }
  if (hasGroup && !isDeepStrictEqual(current, owned)) {
    throw new Conflict(`Agent Workbench Antigravity hook conflicts with its ownership record: ${hooksFile}; changed configuration was left untouched`);
  }

  let group = owned;
  if (owned?.PreToolUse[0].matcher !== ANTIGRAVITY_MATCHER) {
    const adapter = path.resolve(setup.policyHook);
    let info;
    try { info = fs.statSync(adapter); } catch {}
    if (!info?.isFile() || (!windows && !(info.mode & 0o111))) {
      throw new Conflict(`Antigravity policy adapter is not installed or executable: ${adapter}; install orchestrate-harnesses, then retry`);
    }
    const command = [path.resolve(process.execPath), adapter, "--host", "antigravity", "--workers", setup.workersPath].map(shellQuote).join(" ");
    group = { enabled: true, PreToolUse: [{ matcher: ANTIGRAVITY_MATCHER, hooks: [{ type: "command", command }] }] };
  } else if (hasGroup) return;

  const record = Buffer.from(JSON.stringify({ schema: 1, workspace: root, group }, null, 2) + "\n");
  const hookBytes = Buffer.from(JSON.stringify({ ...config, "agent-workbench": group }, null, 2) + "\n");
  const plans = new Map([[hooksFile, ["file", hookBytes, 0o600]], [ownershipFile, ["file", record, 0o600]]]);
  return { plans, apply() {
    if (!unchangedSnapshot(hooksFile, hooksBefore) || !unchangedSnapshot(ownershipFile, ownershipBefore)) {
      throw new Conflict("Antigravity hooks or ownership changed during installation; no further changes were made");
    }
    mkdirLeaf(ownershipDir, 0o700);
    atomic(hooksFile, hookBytes, 0o600);
    atomic(ownershipFile, record, 0o600);
  } };
}

function refreshAntigravityWorkspaces(setup, { skipWorkspace } = {}) {
  const ownershipDir = path.join(setup.root, "antigravity-workspaces");
  if (!present(ownershipDir)) return;
  let entries;
  try {
    inspect(ownershipDir, setup.home, { directory: true });
    entries = fs.readdirSync(ownershipDir).filter((name) => name.endsWith(".json")).sort();
  }
  catch (error) {
    console.warn(`warning: could not read Antigravity workspace records in ${ownershipDir}: ${error.message}`);
    return;
  }
  const skipName = skipWorkspace === undefined ? undefined : `${digest(Buffer.from(path.resolve(skipWorkspace)))}.json`;
  for (const name of entries) {
    if (name === skipName) continue;
    const ownershipFile = path.join(ownershipDir, name);
    try {
      inspect(ownershipFile, setup.home);
      const record = JSON.parse(utf8(read(ownershipFile)));
      if (!isDict(record) || Object.keys(record).sort().join(",") !== "group,schema,workspace" ||
          record.schema !== 1 || typeof record.workspace !== "string" || !path.isAbsolute(record.workspace) ||
          record.workspace !== path.resolve(record.workspace) || name !== `${digest(Buffer.from(record.workspace))}.json` ||
          !validAntigravityGroup(record.group)) {
        throw new Conflict(`invalid Antigravity workspace ownership record: ${ownershipFile}; preserve it and resolve it manually`);
      }
      const workspace = fs.lstatSync(record.workspace, { throwIfNoEntry: false });
      if (!workspace) {
        console.warn(`warning: registered Antigravity workspace is missing; skipped: ${record.workspace}`);
        continue;
      }
      if (!workspace.isDirectory() || workspace.isSymbolicLink()) {
        throw new Conflict(`Antigravity workspace is not a real directory: ${record.workspace}; resolve it manually`);
      }
      antigravityWorkspace(record.workspace, setup, false, { requireOwned: true });
    } catch (error) {
      console.warn(`warning: could not refresh Antigravity workspace record ${ownershipFile}: ${error.message}`);
    }
  }
}

const COMMANDS = {
  setup: "Apply distributed setup or refresh an existing installation",
  install: "Apply shared instructions, hooks and settings and regenerate missing or edited workers.json (use --antigravity to include instructions in Antigravity)",
  update: "Update distributed skills, then apply them and regenerate missing or edited workers.json",
  upgrade: "Review and apply a pinned operator upgrade",
  status: "Check setup status (supports --json and --verbose)",
  lanes: "Show open PRs and local worktrees (supports --cwd and --json)",
  trust: "Trust installed Codex policy hooks",
  uninstall: "Remove managed setup while keeping private files",
  workers: "Show effective worker configuration",
  prune: "Remove local worktrees and branches with merged PRs",
  ops: "Run host operations",
  escalate: "Prepare an escalation for the Coordinator or Chief PM",
  share: "Transfer files through a private R2 bucket",
  rules: "List, inspect, or dry-run policy rules",
  decide: "Evaluate a decision from JSON on stdin using the configured System One provider",
  triage: "Report local Claude prompt triage",
  version: "Print the installed Agent Workbench version",
  sync: "Fetch and validate the Ostrom lane roster snapshot",
  mode: "Set lane identity mode (legacy or shadow)",
};
const USAGE = "usage: awb [--home HOME] [--skills-cmd SKILLS_CMD] [--cwd CWD] " +
  `{${Object.keys(COMMANDS).join(",")}}`;

function parseArguments(argv) {
  const options = { home: os.homedir(), skillsCmd: undefined, cwd: process.cwd(), workspace: undefined, command: undefined, json: false, verbose: false, antigravity: false, help: false, helpCommand: undefined };
  const fail = (message) => {
    console.error(`${USAGE}\nawb: error: ${message}`);
    process.exit(2);
  };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--help" || argv[index] === "-h") {
      options.help = true;
      if (options.command) options.helpCommand = options.command;
      continue;
    }
    const booleanOption = WORKBENCH_BOOLEAN_OPTIONS.get(argv[index]);
    if (booleanOption) { options[booleanOption] = true; continue; }
    if (argv[index] === "--from-setup" && options.command === "install") { options.fromSetup = true; continue; }
    if (argv[index] === "--version" && options.command === undefined) { options.command = "version"; continue; }
    const [flag, inline] = argv[index].startsWith("--") && argv[index].includes("=") ?
      [argv[index].slice(0, argv[index].indexOf("=")), argv[index].slice(argv[index].indexOf("=") + 1)] : [argv[index]];
    if (WORKBENCH_VALUE_OPTIONS.has(flag)) {
      const value = inline ?? argv[++index];
      if (value === undefined) fail(`argument ${flag}: expected one argument`);
      options[WORKBENCH_VALUE_OPTIONS.get(flag)] = value;
      if (flag === "--home") options.explicitHome = true;
    } else if (flag.startsWith("-")) {
      fail(`unrecognized arguments: ${argv[index]}`);
    } else if (options.command === undefined) {
      options.command = flag;
      if (["ops", "prune", "escalate", "share", "rules", "decide", "triage", "upgrade"].includes(flag)) {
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
    if (options.helpCommand !== undefined && !has(COMMANDS, options.helpCommand)) fail(`unknown command '${options.helpCommand}'`);
    return options;
  }
  if (!has(COMMANDS, options.command)) {
    fail(`argument command: invalid choice: '${options.command}' (choose from ${Object.keys(COMMANDS).map((item) => `'${item}'`).join(", ")})`);
  }
  return options;
}

function printHelp(command) {
  if (command === "ops") {
    console.log(`${opsHelp}\n       awb ops run-once <job-id>`);
  } else if (command === "prune") {
    runPrune(["--help"]);
  } else if (command === "escalate") {
    console.log(escalateHelp);
  } else if (command === "share") {
    console.log(shareHelp);
  } else if (command === "rules") {
    console.log(rulesInventoryHelp);
  } else if (command === "rules test") {
    console.log(rulesTestHelp);
  } else if (command === "decide") {
    console.log("usage: awb decide [--home HOME]\n\nRead one JSON item or an array from stdin and print advisory choices as JSON.");
  } else if (command === "triage") {
    console.log(triageHelp);
  } else if (command === "sync") {
    console.log("usage: awb sync [--home HOME]\n\nFetch a validated roster snapshot using ostrom roster snapshot.");
  } else if (command === "mode") {
    console.log(modeHelp);
  } else if (command === "upgrade") {
    console.log(operatorUpgradeHelp);
  } else if (!command) {
    console.log(`${USAGE}\n\nCommands:`);
    for (const [name, description] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(10)} ${description}`);
    console.log("\nUse awb help <command> for command options.");
  } else {
    const args = command === "lanes" ? " [--cwd CWD] [--json]" : command === "workers" ? " [--cwd CWD]" : command === "update" ? " [--skills-cmd SKILLS_CMD]" : command === "status" ? " [--json] [--verbose]" : command === "install" ? " [--antigravity] [--workspace PATH]" : command === "uninstall" ? " [--antigravity] [--workspace PATH]" : "";
    console.log(`usage: awb ${command}${args} [--home HOME]\n\n${COMMANDS[command]}`);
  }
}

export function cliErrorMessage(error, command) {
  const message = error.message;
  if (command === "update" && /^unknown keys in policy: stop_classifier(?:;|$)/.test(message)) {
    return `${message}\nThe installed skills may be on mixed versions; run awb install to refresh setup. Your settings do not need to be deleted.`;
  }
  return message;
}

export async function main(argv = process.argv.slice(2)) {
  const operator = interpretWorkbenchCommand(argv);
  if (operator?.kind === "invalid") {
    console.error(invalidWorkbenchCommand(operator));
    return 2;
  }
  if (operator?.kind === "inventory") return runRulesInventory({ ...operator, home: operator.home ?? os.homedir() });
  if (operator?.kind === "help" && argv.length) { printHelp(operator.topic); return 0; }
  const args = parseArguments(argv);
  if (args.help) { printHelp(args.helpCommand ?? (args.command === "help" ? undefined : args.command)); return 0; }
  try {
    if (args.command === "upgrade") {
      return runOperatorUpgrade(args.subcommandArgs, {
        home: path.resolve(args.home), explicitHome: Boolean(args.explicitHome), skillsCmd: args.skillsCmd,
        Setup, release: RELEASE, planConfigMigration,
      });
    }
    if (["setup", "install", "update", "uninstall", "trust"].includes(args.command)) assertUpgradeComplete(path.resolve(args.home));
    if (args.command === "version") { console.log(RELEASE); return 0; }
    if (args.command === "sync") {
      const setup = new Setup(args.home);
      setup.loadRoster({ requireAbsoluteOverride: true });
      setup.prepareRosterRoot();
      const result = setup.withLock(() => setup.syncRoster(), path.join(setup.rosterRoot, "lock.d"));
      console.log(`roster ${result.unchanged ? "unchanged" : "accepted"} at generation ${result.generation}`);
      return 0;
    }
    if (args.command === "mode") {
      const mode = args.subcommandArgs?.[0];
      if (args.subcommandArgs?.length !== 1 || !IDENTITY_MODES.includes(mode)) {
        throw new Conflict("usage: awb mode <legacy|shadow>");
      }
      const setup = new Setup(args.home);
      const roster = setup.loadRoster({ requireAbsoluteOverride: true });
      setup.prepareRosterRoot();
      setup.withLock(() => {
        inspect(path.join(setup.rosterRoot, "identity-mode.json"), setup.rosterRoot);
        roster.setIdentityMode(setup.home, mode);
      }, path.join(setup.rosterRoot, "lock.d"));
      console.log(`lane identity mode: ${mode}`);
      return 0;
    }
    if (args.command === "prune") return runPrune(args.subcommandArgs);
    if (args.command === "escalate") return runEscalate(args.subcommandArgs, { home: args.home });
    if (args.command === "share") return runShare(args.subcommandArgs, args.home);
    if (args.command === "rules") {
      const explicitHome = Boolean(args.explicitHome);
      return runRulesTest(args.subcommandArgs.slice(1), (cwd) => new Setup(args.home, { explicitHome }).workerRuleInputs(cwd),
        { home: explicitHome ? path.resolve(args.home) : undefined, parsed: operator });
    }
    if (args.command === "decide") return await runDecide(args.explicitHome ? path.resolve(args.home) : undefined);
    if (args.command === "triage") return runTriageReport(args.subcommandArgs, args.home);
    if (args.command === "ops") {
      const home = path.resolve(args.home);
      if ([undefined, "help", "--help", "-h"].includes(args.subcommandArgs[0])) {
        printHelp("ops");
        return 0;
      }
      if (args.subcommandArgs[0] === "run-once" && process.platform === "linux") {
        return runOnceCommand(args.subcommandArgs.slice(1), home);
      }
      return runOps(args.subcommandArgs, home);
    }
    if (args.command === "lanes") { showLanes(args); return 0; }
    if (args.workspace !== undefined && args.command === "uninstall") {
      antigravityWorkspace(args.workspace, new Setup(args.home, { explicitHome: Boolean(args.explicitHome), readWorkerConfig: false }), true);
      return 0;
    }
    const setup = new Setup(args.home, { antigravity: args.antigravity, explicitHome: Boolean(args.explicitHome),
      readWorkerConfig: !["trust", "uninstall"].includes(args.command) });
    if (args.command === "setup") {
      const state = setup.load();
      const requestedRelease = process.env.AWB_PACKAGE_VERSION;
      const installedRelease = requestedRelease && readRuntimeRelease(setup.script, setup.home);
      if (state || (requestedRelease && (!installedRelease || compareReleases(installedRelease, requestedRelease) < 0))) {
        return setup.update(args.skillsCmd, { fromSetup: true });
      }
      setup.install({ fromSetup: true, rulesReference: await setup.readRulesReference() });
    } else if (args.command === "workers") setup.workers(args.cwd);
    else if (args.command === "update") return setup.update(args.skillsCmd);
    else if (args.command === "status") setup.status({ json: args.json, verbose: args.verbose });
    else if (args.command === "trust") setup.trust();
    else if (args.command === "install") {
      if (process.env.AWB_REFRESH_LOCK === setup.lockPath) setup.refreshLock = setup.lockPath;
      const rulesReference = args.workspace === undefined ? await setup.readRulesReference() : null;
      setup.install({ workspace: args.workspace, fromSetup: args.fromSetup, rulesReference });
    }
    else setup[args.command]();
    return 0;
  } catch (error) {
    const prefix = args.command === "lanes" ? "awb lanes" : "awb";
    console.error(`${prefix}: ${cliErrorMessage(error, args.command)}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
