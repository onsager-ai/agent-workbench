import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument } from "../vendor/yaml/index.js";

const MAX_REPOSITORY_CONFIG_BYTES = 64 * 1024;
const repositoryConfigOpenFlags = process.platform === "win32"
  ? fs.constants.O_RDONLY
  : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const inheritanceKeys = new Set(["extends", "include", "includes"]);
const decisions = new Set(["allow", "ask", "deny"]);
const gitWorktreeOverrides = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_WORK_TREE",
]);

export class RepositoryConfigError extends Error {
  constructor(file, message, { position, cause } = {}) {
    const location = position ? `${file}:${position.line}:${position.col}` : file;
    super(`${location}: ${message}`, { cause });
    this.name = "RepositoryConfigError";
    this.file = file;
    if (position) {
      this.line = position.line;
      this.column = position.col;
    }
  }
}

function fail(file, lines, message, node) {
  const position = node?.range ? lines.linePos(node.range[0]) : undefined;
  throw new RepositoryConfigError(file, message, { position });
}

function mapEntries(file, lines, node, label) {
  if (isAlias(node) || !isMap(node) || (node.tag && node.tag !== "tag:yaml.org,2002:map")) {
    fail(file, lines, `${label} must be a mapping`, node);
  }
  const entries = new Map();
  for (const pair of node.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") fail(file, lines, `${label} keys must be strings`, pair.key);
    if (entries.has(pair.key.value)) fail(file, lines, `duplicate ${label} key`, pair.key);
    entries.set(pair.key.value, pair);
  }
  return entries;
}

function ensureKeys(file, lines, entries, allowed, label) {
  for (const [name, pair] of entries) {
    if (name === "extends" || name === "include" || name === "includes") fail(file, lines, `${name} is not supported`, pair.key);
    if (name === "exceptions") fail(file, lines, "exceptions are not supported in repository configuration", pair.key);
    if (!allowed.has(name)) fail(file, lines, `unknown ${label} key`, pair.key);
    if (!pair.value || (isScalar(pair.value) && pair.value.value === null)) fail(file, lines, `${name} must have a value`, pair.key);
  }
}

function value(file, lines, node, label) {
  if (!node || isAlias(node) || !isScalar(node) || node.value === null ||
      (node.tag && !node.tag.startsWith("tag:yaml.org,2002:"))) fail(file, lines, `${label} must be a scalar`, node);
  return node.value;
}

function origin(file, lines, node) {
  const position = lines.linePos(node.range[0]);
  return { file, line: position.line, column: position.col };
}

function validate(file, document, lines) {
  const root = mapEntries(file, lines, document.contents, "configuration");
  ensureKeys(file, lines, root, new Set(["version", "rules", "policy"]), "configuration");
  const version = root.get("version");
  const versionValue = version && value(file, lines, version.value, "version");
  if (!Number.isSafeInteger(versionValue) || versionValue !== 1) fail(file, lines, "version must be 1", version?.value ?? document.contents);

  const rules = [];
  const seen = new Set();
  const rulesPair = root.get("rules");
  if (rulesPair) {
    if (!isSeq(rulesPair.value) || (rulesPair.value.tag && rulesPair.value.tag !== "tag:yaml.org,2002:seq")) {
      fail(file, lines, "rules must be a sequence", rulesPair.value);
    }
    for (const item of rulesPair.value.items) {
      const fields = mapEntries(file, lines, item, "rule");
      ensureKeys(file, lines, fields, new Set(["id", "decide"]), "rule");
      const idPair = fields.get("id");
      const id = idPair && value(file, lines, idPair.value, "rule id");
      if (typeof id !== "string" || !id.trim()) fail(file, lines, "rule id must be a nonempty string", idPair?.value ?? item);
      if (seen.has(id)) fail(file, lines, "duplicate rule id", idPair.value);
      seen.add(id);
      const decidePair = fields.get("decide");
      const decide = decidePair && value(file, lines, decidePair.value, "rule decide");
      if (!decisions.has(decide)) fail(file, lines, "rule decide must be allow, ask, or deny", decidePair?.value ?? item);
      rules.push({ id, decide, origin: origin(file, lines, decidePair.value) });
    }
  }

  let policy;
  const policyPair = root.get("policy");
  if (policyPair) {
    const fields = mapEntries(file, lines, policyPair.value, "policy");
    ensureKeys(file, lines, fields, new Set(["max_auto_rework"]), "policy");
    const limitPair = fields.get("max_auto_rework");
    if (limitPair) {
      const limit = value(file, lines, limitPair.value, "policy.max_auto_rework");
      if (!Number.isSafeInteger(limit) || limit < 0) fail(file, lines, "policy.max_auto_rework must be a nonnegative integer", limitPair.value);
      policy = { max_auto_rework: limit, origin: origin(file, lines, limitPair.value) };
    } else policy = {};
  }
  return { version: 1, rules, ...(policy === undefined ? {} : { policy }) };
}

function canonicalWorktreeRoot(root) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !gitWorktreeOverrides.has(name.toUpperCase())));
  const result = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], {
    encoding: "utf8", windowsHide: true, env,
  });
  const reportedRoot = result.stdout?.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
  if (result.error || result.status !== 0 || !reportedRoot) {
    throw new RepositoryConfigError(root, "repositoryRoot must name a Git worktree", { cause: result.error });
  }
  let actual;
  try {
    actual = fs.realpathSync.native(reportedRoot);
  } catch (cause) {
    throw new RepositoryConfigError(root, "could not resolve the canonical Git worktree root", { cause });
  }
  const samePath = process.platform === "win32" ? actual.toLowerCase() === root.toLowerCase() : actual === root;
  if (!samePath) throw new RepositoryConfigError(root, "repositoryRoot must be the canonical Git worktree root");
}

function parseV04ConfigDocument(source, file) {
  const lines = new LineCounter();
  let document;
  try {
    document = parseDocument(source, { lineCounter: lines, prettyErrors: false, uniqueKeys: true });
  } catch {
    throw new RepositoryConfigError(file, "invalid YAML");
  }
  const syntaxError = document.errors[0];
  if (syntaxError) {
    const message = syntaxError.code === "DUPLICATE_KEY" ? "duplicate mapping key" : "invalid YAML";
    fail(file, lines, message, { range: [syntaxError.pos[0]] });
  }
  const config = validate(file, document, lines);
  return { config, document, lines };
}

function readV04ConfigSource(file, descriptor) {
  const entry = fs.fstatSync(descriptor);
  if (!entry.isFile()) throw new RepositoryConfigError(file, "repository config must be a regular file");
  const tooLarge = "repository config exceeds 64 KiB";
  if (entry.size > MAX_REPOSITORY_CONFIG_BYTES) throw new RepositoryConfigError(file, tooLarge);

  const bytes = Buffer.allocUnsafe(MAX_REPOSITORY_CONFIG_BYTES);
  let offset = 0;
  while (offset < bytes.length) {
    const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, null);
    if (count === 0) break;
    offset += count;
  }
  // Check for growth at the limit without reading an extra byte.
  if (offset === bytes.length && fs.fstatSync(descriptor).size > bytes.length) {
    throw new RepositoryConfigError(file, tooLarge);
  }
  return bytes.toString("utf8", 0, offset);
}

/** Load normalized v0.4 repository entries from an explicitly supplied canonical Git worktree root. */
export function loadRepositoryConfigV04(repositoryRoot) {
  const loaded = loadRepositoryConfigV04WithDocument(repositoryRoot);
  if (!loaded) return null;
  return { file: loaded.file, config: loaded.config };
}

/** Internal v0.4 companion for consumers that need YAML nodes and exact source positions. */
export function loadRepositoryConfigV04WithDocument(repositoryRoot) {
  if (typeof repositoryRoot !== "string" || repositoryRoot.length === 0) throw new TypeError("repositoryRoot must be an explicit path");
  let root;
  try {
    root = fs.realpathSync.native(path.resolve(repositoryRoot));
  } catch (cause) {
    throw new RepositoryConfigError(path.resolve(repositoryRoot), "repositoryRoot must name an existing Git worktree directory", { cause });
  }
  if (!fs.statSync(root).isDirectory()) throw new RepositoryConfigError(root, "repositoryRoot must name an existing Git worktree directory");
  canonicalWorktreeRoot(root);

  const file = path.join(root, ".awb.yml");
  let entry;
  try {
    entry = fs.lstatSync(file);
  } catch (cause) {
    if (cause.code === "ENOENT") return null;
    throw new RepositoryConfigError(file, "could not inspect repository config");
  }
  if (entry.isSymbolicLink()) throw new RepositoryConfigError(file, "repository config must not be a symbolic link");
  if (!entry.isFile()) throw new RepositoryConfigError(file, "repository config must be a regular file");
  let descriptor;
  try {
    descriptor = fs.openSync(file, repositoryConfigOpenFlags);
  } catch (cause) {
    if (cause.code === "ENOENT") return null;
    if (cause.code === "ELOOP") throw new RepositoryConfigError(file, "repository config must not be a symbolic link");
    throw new RepositoryConfigError(file, "could not open repository config");
  }
  let source;
  try {
    try {
      source = readV04ConfigSource(file, descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (cause) {
    if (cause instanceof RepositoryConfigError) throw cause;
    throw new RepositoryConfigError(file, "could not read repository config");
  }
  return { file, ...parseV04ConfigDocument(source, file) };
}

function parseConfigDocument(source, file) {
  const lines = new LineCounter();
  let document;
  try {
    document = parseDocument(source, { lineCounter: lines, prettyErrors: false });
  } catch (cause) {
    throw new RepositoryConfigError(file, `could not parse YAML: ${cause.message}`, { cause });
  }

  const syntaxError = document.errors[0];
  if (syntaxError) {
    throw new RepositoryConfigError(file, syntaxError.message, {
      position: lines.linePos(syntaxError.pos[0]),
      cause: syntaxError,
    });
  }

  const mapping = document.contents;
  const position = lines.linePos(mapping?.range[0] ?? 0);
  if (!isMap(mapping)) {
    throw new RepositoryConfigError(file, "configuration must be a mapping", { position });
  }

  for (const { key } of mapping.items) {
    const resolvedKey = isAlias(key) ? key.resolve(document) : key;
    if (isScalar(resolvedKey) && inheritanceKeys.has(resolvedKey.value)) {
      throw new RepositoryConfigError(file, `${resolvedKey.value} is not supported in repository configuration`, {
        position: lines.linePos(key.range[0]),
      });
    }
  }

  let config;
  try {
    config = document.toJS();
  } catch (cause) {
    throw new RepositoryConfigError(file, `could not convert YAML: ${cause.message}`, { position, cause });
  }
  if (config === null || typeof config !== "object" || Object.getPrototypeOf(config) !== Object.prototype) {
    throw new RepositoryConfigError(file, "configuration must be a mapping", { position });
  }

  // YAML merges can add keys without a corresponding key node in this mapping.
  for (const key of inheritanceKeys) {
    if (Object.hasOwn(config, key)) {
      throw new RepositoryConfigError(file, `${key} is not supported in repository configuration`, { position });
    }
  }
  return { config, document, lines };
}

/** Load the explicit repository root's optional .awb.yml. */
export function loadRepositoryConfig(repositoryRoot) {
  const loaded = loadRepositoryConfigWithDocument(repositoryRoot);
  if (!loaded) return null;
  return { file: loaded.file, config: loaded.config };
}

/** Internal companion for consumers that need exact YAML source positions. */
export function loadRepositoryConfigWithDocument(repositoryRoot) {
  if (typeof repositoryRoot !== "string" || repositoryRoot.length === 0) {
    throw new TypeError("repositoryRoot must be an explicit path");
  }
  const root = path.resolve(repositoryRoot);
  let rootStat;
  try {
    rootStat = fs.statSync(root);
  } catch (cause) {
    const message = cause.code === "ENOENT" || cause.code === "ENOTDIR"
      ? "repositoryRoot must name an existing directory"
      : `could not stat repository root: ${cause.message}`;
    throw new RepositoryConfigError(root, message, { cause });
  }
  if (!rootStat.isDirectory()) {
    throw new RepositoryConfigError(root, "repositoryRoot must name an existing directory");
  }

  const file = path.join(root, ".awb.yml");
  let entry;
  try {
    entry = fs.lstatSync(file);
  } catch (cause) {
    if (cause.code === "ENOENT") return null;
    throw new RepositoryConfigError(file, `could not inspect repository config: ${cause.message}`, { cause });
  }
  if (entry.isSymbolicLink()) {
    throw new RepositoryConfigError(file, "repository config must not be a symbolic link");
  }
  if (!entry.isFile()) {
    throw new RepositoryConfigError(file, "repository config must be a regular file");
  }

  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (cause) {
    throw new RepositoryConfigError(file, `could not read repository config: ${cause.message}`, { cause });
  }
  return { file, ...parseConfigDocument(source, file) };
}
