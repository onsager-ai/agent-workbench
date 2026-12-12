import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseConfig, readConfig, userConfigDirectory, validateUserSettings } from "./config-source.mjs";
export { readDecisionKey } from "./config-source.mjs";
import { parseV04Config, readRepositoryConfigSource, RepositoryConfigConflict, RepositoryConfigError, resolveRepositoryRoot } from "./repository-config.mjs";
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

function readModernRepositoryConfig(file) {
  let entry;
  try {
    entry = fs.lstatSync(path.dirname(file), { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new RepositoryConfigError(file, "could not inspect .awb directory");
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new RepositoryConfigError(file, ".awb must be a directory without symlinks");
  }
  const source = readRepositoryConfigSource(file, entry);
  return source === null ? null : parseConfig(file, source, { repository: true });
}

function normalizeRepositoryConfig(layer) {
  const { data, fail, keys, location } = layer;
  keys(data, [], ["version", "policy"]);
  if (data.version !== 3) fail(["version"], "must be 3");
  if (!Object.hasOwn(data, "policy")) return { rules: [], policy: {} };
  const { policy } = data;
  keys(policy, ["policy"], ["rules", "max_auto_rework", "thread_limits", "manager_turn_cap_mode"]);
  const prefix = ["policy", "rules"];
  const sourceRules = Object.hasOwn(policy, "rules") ? policy.rules : [];
  if (!Array.isArray(sourceRules)) fail(prefix, "must be a list");
  const seen = new Set();
  const rules = sourceRules.map((rule, index) => {
    const parts = [...prefix, index];
    if (!record(rule)) fail(parts, "must be a mapping");
    keys(rule, parts, RULE_FIELDS);
    if (!nonblank(rule.id)) fail([...parts, "id"], "must be a nonblank rule ID");
    if (seen.has(rule.id)) fail([...parts, "id"], "is a duplicate rule ID");
    seen.add(rule.id);
    if (!["allow", "ask", "deny"].includes(rule.decide)) fail([...parts, "decide"], "must be allow, ask, or deny");
    return { rule, idOrigin: location([...parts, "id"]), origin: location([...parts, "decide"]), parts };
  });
  if (Object.hasOwn(policy, "thread_limits")) {
    keys(policy.thread_limits, ["policy", "thread_limits"], Object.keys(THREAD_LIMITS));
  }
  if (Object.hasOwn(policy, "manager_turn_cap_mode") && !["block", "advisory"].includes(policy.manager_turn_cap_mode)) {
    fail(["policy", "manager_turn_cap_mode"], "must be block or advisory");
  }
  const policyOrigin = location(["policy", "max_auto_rework"]);
  const threadOrigins = Object.fromEntries(Object.keys(policy.thread_limits ?? {})
    .map((key) => [key, location(["policy", "thread_limits", key])]));
  const { rules: _rules, ...limits } = policy;
  return { rules, policy: limits, policyOrigin, threadOrigins };
}

function comparableRepositoryConfig({ rules, policy }) {
  return {
    rules: new Map(rules.map(({ rule }) => [rule.id, rule])),
    max_auto_rework: policy.max_auto_rework,
    thread_limits: policy.thread_limits ?? {},
  };
}

const decisionRank = new Map([["allow", 0], ["ask", 1], ["deny", 2]]);
function failAt({ file, line, column }, message) {
  throw new RepositoryConfigError(file, message, { position: { line, col: column } });
}

function checkCap(origin, key, limit, cap, minimum) {
  if (!Number.isSafeInteger(limit) || limit < minimum) {
    failAt(origin, `${key} must be a ${minimum === 0 ? "nonnegative" : "positive"} safe integer`);
  }
  if (cap === undefined) failAt(origin, "repository retry override requires an explicit user retry limit");
  if (limit > cap) failAt(origin, `${key} exceeds the effective cap of ${cap}`);
}

function threadLimits(policy) {
  return Object.fromEntries(Object.entries(THREAD_LIMITS)
    .map(([key, ceiling]) => [key, Math.min(policy.thread_limits?.[key] ?? ceiling, ceiling)]));
}

function sameConfigFile(first, second) {
  try {
    const firstPath = fs.realpathSync.native(first);
    const secondPath = fs.realpathSync.native(second);
    if (firstPath === secondPath) return true;
    const firstEntry = fs.statSync(firstPath, { bigint: true });
    const secondEntry = fs.statSync(secondPath, { bigint: true });
    return firstEntry.dev === secondEntry.dev && firstEntry.ino === secondEntry.ino;
  } catch {
    return false;
  }
}

export function warnRepositoryDiscoveryTimeout(warn) {
  warn("warning: Git discovery timed out. The repository layer was skipped.", { code: "timeout" });
}

/** Load and validate the worktree layer against the caller's resolved upstream policy. */
export function loadRepositoryLayer(repositoryRoot, upstream, {
  warn = (message) => console.warn(message), allowSubdirectory = false, home,
} = {}) {
  const root = resolveRepositoryRoot(repositoryRoot, { allowSubdirectory });
  if (root === null) {
    warnRepositoryDiscoveryTimeout(warn);
    return null;
  }
  const file = path.join(root, ".awb", "config.yml");
  const legacyFile = path.join(root, ".awb.yml");
  const userFile = path.join(userConfigDirectory(home), "config.yml");
  const layer = sameConfigFile(userFile, file) ? null : readModernRepositoryConfig(file);
  const modern = layer && normalizeRepositoryConfig(layer);
  const legacySource = sameConfigFile(userFile, legacyFile) ? null : readRepositoryConfigSource(legacyFile);
  const legacyConfig = legacySource === null ? null : parseV04Config(legacySource, legacyFile);
  const legacy = legacyConfig && {
    rules: legacyConfig.rules.map(({ id, decide, idOrigin, origin }) => ({ rule: { id, decide }, idOrigin, origin })),
    policy: legacyConfig.policy?.max_auto_rework === undefined ? {} : { max_auto_rework: legacyConfig.policy.max_auto_rework },
    policyOrigin: legacyConfig.policy?.origin,
  };
  if (modern && legacy && !isDeepStrictEqual(comparableRepositoryConfig(modern), comparableRepositoryConfig(legacy))) {
    throw new RepositoryConfigConflict(file, `conflicting repository configuration with ${legacyFile}`);
  }
  const selected = modern ?? legacy;
  if (!selected) return null;

  const inherited = new Map((upstream.rules ?? []).map(({ id, decide }) => [id, decide]));
  const overrides = [];
  const additions = [];
  for (const row of selected.rules) {
    const { rule, idOrigin, origin, parts } = row;
    if (inherited.has(rule.id)) {
      if (layer) layer.keys(rule, parts, ["id", "decide"]);
      const previous = inherited.get(rule.id);
      if (decisionRank.get(rule.decide) < decisionRank.get(previous)) {
        failAt(origin, layer ? `repository rule cannot weaken ${previous} to ${rule.decide}`
          : "decision weaker than the upstream rule");
      }
      overrides.push(row);
    } else {
      if (!layer) failAt(idOrigin, "unknown rule id");
      if (rule.decide !== "deny") layer.fail([...parts, "decide"], "must be deny for a new repository rule");
      try { validateRules([rule]); }
      catch (error) { layer.fail(parts, error.message.replace(/^invalid rule at index 0: /, "")); }
      additions.push(row);
    }
  }
  const { policy, policyOrigin, threadOrigins } = selected;
  if (Object.hasOwn(policy, "max_auto_rework")) {
    checkCap(policyOrigin, "policy.max_auto_rework", policy.max_auto_rework, upstream.max_auto_rework, 0);
  }
  const limits = threadLimits(upstream);
  for (const [key, limit] of Object.entries(policy.thread_limits ?? {})) {
    checkCap(threadOrigins[key], `policy.thread_limits.${key}`, limit, limits[key], 1);
  }
  if (legacy) warn(modern
    ? `warning: using ${file}; equivalent legacy repository configuration at ${legacyFile}`
    : `warning: reading legacy repository configuration at ${legacyFile}; move it to ${file}`,
  { code: modern ? "equivalent" : "legacy-only", file: path.basename(legacyFile) });
  return { overrides, additions, policy, policyOrigin };
}

/** Compose typed rule sources and include new repository rules with their origins. */
export function composeRepositoryRules(layers, repository) {
  const overrides = repository?.overrides ?? [];
  const composed = composeRules({ ...layers, repository: {
    rules: overrides.map(({ rule }) => rule),
    locations: overrides.map(({ origin }) => origin),
  } });
  const additions = repository?.additions ?? [];
  return {
    rules: [...composed.rules, ...additions.map(({ rule }) => rule)],
    provenance: { ...composed.provenance, ...Object.fromEntries(additions.map(({ rule, idOrigin }) =>
      [rule.id, { origin: { layer: "repository", ...idOrigin }, shadowed: [] }])) },
  };
}

/** Resolve an authored v3 base and optional team, user and Git worktree layers. */
export function loadSharedConfig({ shippedFile, home, cwd = process.cwd(), repositoryRoot } = {}) {
  const user = readConfig(path.join(userConfigDirectory(home), "config.yml"), { optional: true });
  const userConfig = user ? validateLayer(user, "user") : {};
  const shipped = readConfig(shippedFile);
  const base = validateLayer(shipped, "shipped");
  const personal_skill = user?.data.personal_skill;
  const effectiveHome = home ?? os.homedir();
  const config = mergeWorkers(mergeWorkers(base, teamConfig(effectiveHome, personal_skill)), userConfig);
  const ruleLayers = { distributed: sourceRules(shipped), personal: sourceRules(user) };
  if (Object.hasOwn(base.policy ?? {}, "rules") || Object.hasOwn(userConfig.policy ?? {}, "rules")) {
    try {
      config.policy.rules = composeRules(ruleLayers).rules;
    } catch (error) {
      if (error.cause?.layer !== "personal") throw error;
      user.fail(["policy", "rules", error.cause.index, "decide"], error.message);
    }
  }
  const bundle = resolveWorkerBundle(config, effectiveHome);
  const effective = effectiveWorkers(bundle, cwd);
  const policy = effective.policy;
  const repository = repositoryRoot === undefined ? null : loadRepositoryLayer(repositoryRoot, policy, { home });
  effective.policy = {
    ...policy, ...repository?.policy,
    thread_limits: { ...threadLimits(policy), ...repository?.policy.thread_limits },
    ...(repository && (repository.overrides.length > 0 || repository.additions.length > 0) &&
      { rules: composeRepositoryRules(ruleLayers, repository).rules }),
  };
  return { bundle, effective, ...(personal_skill && { personal_skill }), ...(user?.data.decide && { decide: user.data.decide }) };
}
