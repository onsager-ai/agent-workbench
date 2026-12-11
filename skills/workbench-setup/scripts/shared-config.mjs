import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPair, isScalar, isSeq, LineCounter, parseDocument, visit } from "../vendor/yaml/index.js";
import { validateDecisionEndpoint } from "./decide.mjs";
import { readRepositoryConfigSource, RepositoryConfigError, resolveRepositoryRoot } from "./repository-config.mjs";
import { composeRules, validateRules } from "./typed-rules.mjs";
import {
  effectiveWorkers, FRAGMENT_POLICY_KEYS, mergePersonalWorkerFragments, mergeWorkers,
  resolveWorkerBundle, validateWorkerProfiles, validateWorkerShape,
} from "./workbench.mjs";

// These ceilings also apply when the Worker policy omits a configured cap.
const THREAD_LIMITS = { list_limit: 25, read_limit: 20, run_limit: 3 };
const INTEGER_KEYS = new Set([
  "version", "timeout_s", "max_auto_rework", "everyMs", "cpu_quota_percent",
  "max_tokens", "gateway_window", "codex_window", "manager_window", "worker_window",
  ...Object.keys(THREAD_LIMITS),
]);
const RULE_FIELDS = ["id", "action", "when", "decide", "reason"];
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonblank = (value) => typeof value === "string" && value.trim() !== "";
const label = (parts) => parts.reduce((name, part) =>
  typeof part === "number" ? `${name}[${part}]` : name ? `${name}.${part}` : part, "");

function userConfigPath(home, xdgConfigHome) {
  const directory = xdgConfigHome && path.isAbsolute(xdgConfigHome) ? xdgConfigHome : path.join(home, ".config");
  return path.join(directory, "awb", "config.yml");
}

function nodePath(parents, key) {
  return parents.flatMap((parent, index) => {
    if (isPair(parent)) return [parent.key.value];
    if (isSeq(parent)) return [index === parents.length - 1 ? key : parent.items.indexOf(parents[index + 1])];
    return [];
  });
}

function parseConfig(file, source, { repository = false } = {}) {
  const lines = new LineCounter();
  const document = parseDocument(source, {
    version: "1.2", schema: "core", resolveKnownTags: false, intAsBigInt: true,
    uniqueKeys: false, prettyErrors: false, lineCounter: lines,
  });
  const position = (node) => {
    const result = lines.linePos(node?.range?.[0] ?? 0);
    return result.line > 0 ? result : { line: 1, col: 1 };
  };
  const fail = (parts, reason, node = document.getIn(parts, true)) => {
    throw new RepositoryConfigError(file, `${label(parts) || "configuration"} ${reason}`, {
      position: position(node ?? document.contents),
    });
  };
  const syntaxError = document.errors[0] ?? document.warnings[0];
  if (syntaxError) fail([], "contains invalid YAML", { range: syntaxError.pos });

  visit(document, {
    Alias(key, node, parents) {
      fail(nodePath(parents, key), "must not be a YAML alias", node);
    },
    Map(index, node, parents) {
      const parts = nodePath(parents, index);
      if (node.tag) fail(parts, "must not use a YAML collection tag", node);
      const names = new Set();
      for (const pair of node.items) {
        const key = pair.key?.value;
        if (!isScalar(pair.key) || typeof key !== "string") fail(parts, "mapping keys must be strings", pair.key);
        // The Worker merge uses ordinary JavaScript objects.
        if (key === "__proto__" || key === "<<") fail([...parts, key], "is not supported", pair.key);
        if (names.has(key)) fail([...parts, key], "is a duplicate mapping key", pair.key);
        names.add(key);
        if (repository && (pair.value == null || pair.value.value === null)) {
          fail([...parts, key], "must not be null", pair.value ?? pair.key);
        }
        if (INTEGER_KEYS.has(key) && isScalar(pair.value) && typeof pair.value.value === "number") {
          fail([...parts, key], "must be an integer", pair.value);
        }
      }
    },
    Seq(key, node, parents) {
      if (node.tag) fail(nodePath(parents, key), "must not use a YAML collection tag", node);
    },
    Scalar(key, node, parents) {
      if (repository && node.value === null) fail(nodePath(parents, key), "must not be null", node);
      if (typeof node.value === "bigint") node.value = Number(node.value);
    },
  });
  const data = document.toJS();
  const keys = (value, parts, allowed) => {
    if (!record(value)) fail(parts, "must be a mapping");
    const mapping = document.getIn(parts, true) ?? document.contents;
    for (const pair of mapping.items) {
      const name = pair.key.value;
      if (!allowed.includes(name)) fail([...parts, name], "is not allowed in this scope", pair.key);
    }
  };
  const location = (parts) => {
    const { line, col } = position(document.getIn(parts, true));
    return { file, line, column: col };
  };
  return { file, data, fail, keys, location };
}

function readConfig(file, { optional = false } = {}) {
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (optional && error.code === "ENOENT") return null;
    throw new Error(`${file}: could not read config.yml`);
  }
  return parseConfig(file, source);
}

function validateLayer(layer, scope) {
  const { file, data, fail, keys } = layer;
  const user = scope === "user";
  const shipped = scope === "shipped";
  const fragment = scope === "fragment";
  const workerKeys = ["version", "defaults", "tiers", "ladder", "policy", "routing", "profiles", "profile", "select"];
  keys(data, [], fragment ? ["version", "policy"] : user ? [...workerKeys, "personal_skill", "decide"] : workerKeys);
  const { personal_skill, decide, ...config } = data;
  if ((shipped || Object.hasOwn(data, "version")) && data.version !== 3) fail(["version"], "must be 3");
  if (fragment) keys(config.policy, ["policy"], FRAGMENT_POLICY_KEYS);
  if (!shipped && !user && Object.hasOwn(config.policy ?? {}, "rules")) {
    fail(["policy", "rules"], "is allowed only in the shipped and user layers");
  }
  if (Object.hasOwn(data, "personal_skill") &&
      (typeof personal_skill !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(personal_skill))) {
    fail(["personal_skill"], "must be a lowercase skill name");
  }
  if (Object.hasOwn(data, "decide")) {
    keys(decide, ["decide"], ["endpoint", "model", "api_key_file"]);
    for (const key of ["endpoint", "model", "api_key_file"]) {
      if (Object.hasOwn(decide, key) && (!nonblank(decide[key]) || decide[key].includes("\0"))) {
        fail(["decide", key], "must be a nonblank string");
      }
    }
    if (Object.hasOwn(decide, "endpoint")) {
      try { decide.endpoint = validateDecisionEndpoint(decide.endpoint); }
      catch (error) { fail(["decide", "endpoint"], error.message.replace(/^decision config endpoint /, "")); }
    }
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
  try {
    validateWorkerShape(config, { allowRules: shipped || user });
    validateWorkerProfiles(config);
  } catch (error) {
    throw new Error(`${file}: ${error.message.replaceAll("workers.yml", "config.yml")}`);
  }
  return config;
}

function sourceRules(layer) {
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
export function loadSharedConfig({ shippedFile, home = os.homedir(), xdgConfigHome = process.env.XDG_CONFIG_HOME,
  cwd = process.cwd(), repositoryRoot } = {}) {
  const user = readConfig(userConfigPath(home, xdgConfigHome), { optional: true });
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

/** Read the credential only for a caller that needs to make a decision request. */
export function readDecisionKey({ home = os.homedir(), xdgConfigHome = process.env.XDG_CONFIG_HOME, decide } = {}) {
  const file = path.resolve(path.dirname(userConfigPath(home, xdgConfigHome)), decide?.api_key_file ?? "decide.key");
  const windows = process.platform === "win32";
  const flags = fs.constants.O_RDONLY | (windows ? 0 : fs.constants.O_NONBLOCK);
  let descriptor;
  try { descriptor = fs.openSync(file, flags); }
  catch { throw new Error(`${file}: could not open decision key; provide a readable regular file`); }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`${file}: decision key must be a regular file`);
    if (!windows && (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600)) {
      throw new Error(`${file}: decision key must be owned by the current user with mode 0600`);
    }
    let key;
    try { key = fs.readFileSync(descriptor, "utf8").replace(/\r?\n$/, ""); }
    catch { throw new Error(`${file}: could not read decision key; provide a readable regular file`); }
    if (!key.trim()) throw new Error(`${file}: decision key is empty; provide a nonempty key`);
    if (/[\r\n]/.test(key)) throw new Error(`${file}: decision key must be on one line`);
    return key;
  } finally {
    fs.closeSync(descriptor);
  }
}
