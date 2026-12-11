import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig, readConfig, userConfigDirectory, validateUserSettings } from "./config-source.mjs";
export { readDecisionKey } from "./config-source.mjs";
import { readRepositoryConfigSource, RepositoryConfigError, resolveRepositoryRoot } from "./repository-config.mjs";
import { composeRules, validateRules } from "./typed-rules.mjs";
import {
  effectiveWorkers, FRAGMENT_POLICY_KEYS, mergePersonalWorkerFragments, mergeWorkers,
  resolveWorkerBundle, validateWorkerProfiles, validateWorkerShape,
} from "./workbench.mjs";

// These ceilings also apply when the Worker policy omits a configured cap.
const THREAD_LIMITS = { list_limit: 25, read_limit: 20, run_limit: 3 };
const RULE_FIELDS = ["id", "action", "when", "decide", "reason"];
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonblank = (value) => typeof value === "string" && value.trim() !== "";

export function validateLayer(layer, scope) {
  const { file, data, fail, keys } = layer;
  const user = scope === "user";
  const shipped = scope === "shipped";
  const fragment = scope === "fragment";
  const workerKeys = ["version", "defaults", "tiers", "ladder", "policy", "routing", "profiles", "profile", "select"];
  keys(data, [], fragment ? ["version", "policy"] : user ? [...workerKeys, "personal_skill", "decide"] : workerKeys);
  const { personal_skill, decide, ...config } = data;
  if (user) validateUserSettings(layer);
  if ((shipped || Object.hasOwn(data, "version")) && data.version !== 3) fail(["version"], "must be 3");
  if (fragment) keys(config.policy, ["policy"], FRAGMENT_POLICY_KEYS);
  if (!shipped && !user && Object.hasOwn(config.policy ?? {}, "rules")) {
    fail(["policy", "rules"], "is allowed only in the shipped and user layers");
  }
  if (Object.hasOwn(config, "profile") && config.profile !== null && !nonblank(config.profile)) {
    fail(["profile"], "must be null or a nonblank profile name");
  }
  if (Object.hasOwn(config, "select")) {
    if (!Array.isArray(config.select)) fail(["select"], "must be a list");
    for (const [index, entry] of config.select.entries()) {
      keys(entry, ["select", index], ["path", "profile"]);
      for (const key of ["path", "profile"]) {
        if (!nonblank(entry[key])) fail(["select", index, key], "must be a nonblank string");
      }
    }
  }
  if (user && Object.hasOwn(config.policy ?? {}, "rules")) {
    try { validateRules(config.policy.rules); }
    catch { fail(["policy", "rules"], "is invalid"); }
  }
  try {
    validateWorkerShape(config, { allowRules: shipped || user });
    validateWorkerProfiles(config);
  } catch (error) {
    throw new Error(`${file}: ${error.message.replaceAll("workers.yml", "config.yml")}`);
  }
  return config;
}

export function sourceRules(layer) {
  const rules = layer?.data.policy?.rules ?? [];
  return { rules, locations: rules.map((_, index) => layer.location(["policy", "rules", index])) };
}

function teamConfig(home, skill) {
  if (!skill) return {};
  const directory = path.join(home, ".agents", "skills", skill);
  const file = path.join(directory, "config.yml");
  const team = readConfig(file, { optional: true });
  const fragmentsPath = path.join(directory, "config.d");
  let fragments;
  try {
    fragments = fs.readdirSync(fragmentsPath, { withFileTypes: true })
      .filter((entry) => entry.name.endsWith(".yml") && !entry.isDirectory())
      .map((entry) => path.join(fragmentsPath, entry.name)).sort();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    fragments = [];
  }
  return mergePersonalWorkerFragments(team ? validateLayer(team, "team") : {}, file, fragments,
    (fragment) => validateLayer(readConfig(fragment), "fragment"));
}

function applyRepositoryPolicy(repositoryRoot, policy, ruleLayers) {
  const thread_limits = Object.fromEntries(Object.entries(THREAD_LIMITS)
    .map(([key, ceiling]) => [key, Math.min(policy.thread_limits?.[key] ?? ceiling, ceiling)]));
  const effective = { ...policy, thread_limits };
  if (repositoryRoot === undefined) return effective;

  const dir = path.join(resolveRepositoryRoot(repositoryRoot), ".awb");
  const file = path.join(dir, "config.yml");
  let entry;
  try {
    entry = fs.lstatSync(dir, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return effective;
    throw new RepositoryConfigError(file, "could not inspect .awb directory");
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new RepositoryConfigError(file, ".awb must be a directory without symlinks");
  }
  const source = readRepositoryConfigSource(file, entry);
  if (source === null) return effective;

  const layer = parseConfig(file, source, { repository: true });
  const { data, fail, keys } = layer;
  keys(data, [], ["version", "policy"]);
  if (data.version !== 3) fail(["version"], "must be 3");
  if (!Object.hasOwn(data, "policy")) return effective;
  const overlay = data.policy;
  keys(overlay, ["policy"], ["rules", "max_auto_rework", "thread_limits"]);
  const checkCap = (parts, limit, cap, minimum) => {
    if (!Number.isSafeInteger(limit) || limit < minimum) {
      fail(parts, `must be a ${minimum === 0 ? "nonnegative" : "positive"} safe integer`);
    }
    if (limit > cap) fail(parts, `exceeds the effective cap of ${cap}`);
  };
  if (Object.hasOwn(overlay, "max_auto_rework")) {
    checkCap(["policy", "max_auto_rework"], overlay.max_auto_rework, policy.max_auto_rework, 0);
    effective.max_auto_rework = overlay.max_auto_rework;
  }
  if (Object.hasOwn(overlay, "thread_limits")) {
    keys(overlay.thread_limits, ["policy", "thread_limits"], Object.keys(THREAD_LIMITS));
    for (const [key, limit] of Object.entries(overlay.thread_limits)) {
      checkCap(["policy", "thread_limits", key], limit, thread_limits[key], 1);
      thread_limits[key] = limit;
    }
  }
  if (Object.hasOwn(overlay, "rules")) effective.rules = repositoryRules(layer, policy.rules ?? [], ruleLayers);
  return effective;
}

function repositoryRules(layer, inherited, ruleLayers) {
  const { data, fail, keys, location } = layer;
  const rules = data.policy.rules;
  const prefix = ["policy", "rules"];
  if (!Array.isArray(rules)) fail(prefix, "must be a list");
  const inheritedIds = new Set(inherited.map(({ id }) => id));
  const seen = new Set();
  const additions = [];
  const overrides = { rules: [], locations: [] };
  const overrideIndexes = [];
  for (const [index, rule] of rules.entries()) {
    const parts = [...prefix, index];
    if (!record(rule)) fail(parts, "must be a mapping");
    if (!nonblank(rule.id)) fail([...parts, "id"], "must be a nonblank rule ID");
    if (seen.has(rule.id)) fail([...parts, "id"], "is a duplicate rule ID");
    seen.add(rule.id);
    if (inheritedIds.has(rule.id)) {
      keys(rule, parts, ["id", "decide"]);
      if (!["allow", "ask", "deny"].includes(rule.decide)) {
        fail([...parts, "decide"], "must be allow, ask, or deny");
      }
      overrides.rules.push(rule);
      overrides.locations.push(location([...parts, "decide"]));
      overrideIndexes.push(index);
    } else {
      keys(rule, parts, RULE_FIELDS);
      if (rule.decide !== "deny") fail([...parts, "decide"], "must be deny for a new repository rule");
      try { validateRules([rule]); }
      catch (error) { fail(parts, error.message.replace(/^invalid rule at index 0: /, "")); }
      additions.push(rule);
    }
  }
  let composed;
  try {
    composed = composeRules({ ...ruleLayers, repository: overrides });
  } catch (error) {
    if (error.cause?.layer !== "repository") throw error;
    fail([...prefix, overrideIndexes[error.cause.index], "decide"], error.message);
  }
  return [...composed.rules, ...additions];
}

/** Resolve an authored v3 base and optional team, user and Git worktree layers. */
export function loadSharedConfig({ shippedFile, home, cwd = process.cwd(), repositoryRoot } = {}) {
  const user = readConfig(path.join(userConfigDirectory(home), "config.yml"), { optional: true });
  home ??= os.homedir();
  const userConfig = user ? validateLayer(user, "user") : {};
  const shipped = readConfig(shippedFile);
  const base = validateLayer(shipped, "shipped");
  const personal_skill = user?.data.personal_skill;
  const config = mergeWorkers(mergeWorkers(base, teamConfig(home, personal_skill)), userConfig);
  const ruleLayers = { distributed: sourceRules(shipped), personal: sourceRules(user) };
  if (Object.hasOwn(base.policy ?? {}, "rules") || Object.hasOwn(userConfig.policy ?? {}, "rules")) {
    try {
      config.policy.rules = composeRules(ruleLayers).rules;
    } catch (error) {
      if (error.cause?.layer !== "personal") throw error;
      user.fail(["policy", "rules", error.cause.index, "decide"], error.message);
    }
  }
  const bundle = resolveWorkerBundle(config, home);
  const effective = effectiveWorkers(bundle, cwd);
  effective.policy = applyRepositoryPolicy(repositoryRoot, effective.policy, ruleLayers);
  return { bundle, effective, ...(personal_skill && { personal_skill }), ...(user?.data.decide && { decide: user.data.decide }) };
}
