import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPair, isScalar, isSeq, LineCounter, parseDocument, visit } from "../vendor/yaml/index.js";
import { inspect, isRelativeTo, operatorConfigPath, present, readOperatorConfig, workbenchStateDir } from "./cli.mjs";
import { RepositoryConfigError } from "./repository-config.mjs";

const INTEGER_KEYS = new Set([
  "version", "timeout_s", "max_auto_rework", "everyMs", "cpu_quota_percent",
  "max_tokens", "gateway_window", "codex_window", "codex_compact_tokens", "manager_window", "worker_window",
  "list_limit", "read_limit", "run_limit",
]);
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonblank = (value) => typeof value === "string" && value.trim() !== "";
const label = (parts) => parts.reduce((name, part) =>
  typeof part === "number" ? `${name}[${part}]` : name ? `${name}.${part}` : part, "");

export function userConfigDirectory(home) {
  if (home !== undefined) return path.join(home, ".awb");
  const awbHome = process.env.AWB_HOME;
  if (awbHome === undefined) return path.join(os.homedir(), ".awb");
  if (!path.isAbsolute(awbHome)) throw new Error("AWB_HOME must be an absolute path");
  return awbHome;
}

function nodePath(parents, key) {
  return parents.flatMap((parent, index) => {
    if (isPair(parent)) return [parent.key.value];
    if (isSeq(parent)) return [index === parents.length - 1 ? key : parent.items.indexOf(parents[index + 1])];
    return [];
  });
}

export function parseConfig(file, source, { repository = false } = {}) {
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
  return { file, source, data, document, fail, keys, location };
}

export function readConfig(file, { optional = false } = {}) {
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (optional && error.code === "ENOENT") return null;
    throw new Error(`${file}: could not read config.yml`);
  }
  return parseConfig(file, source);
}

export const migrationMarker = (home) => path.join(workbenchStateDir(home), "config-v3-migrated");

export function legacyConfigAvailable(home, file) {
  const marker = migrationMarker(home);
  inspect(marker, home);
  return !present(marker) && present(file);
}

export function selectedPersonalSkill(home, user) {
  if (user?.data.personal_skill) return user.data.personal_skill;
  return legacyConfigAvailable(home, operatorConfigPath(home)) ? readOperatorConfig(home).personalSkill : undefined;
}

export function inspectConfigFile(file, home) {
  if (isRelativeTo(file, home)) inspect(file, home);
  else if (present(path.dirname(file))) inspect(file, path.dirname(file));
}

export function readUserConfig(directory, home) {
  const file = path.join(directory, "config.yml");
  inspectConfigFile(file, home);
  const layer = readConfig(file, { optional: true });
  if (layer) validateUserSettings(layer);
  return layer;
}

export function validateUserSettings({ data, fail, keys }) {
  if (!record(data)) fail([], "must be a mapping");
  const { personal_skill, decide } = data;
  if (Object.hasOwn(data, "version") && data.version !== 3) fail(["version"], "must be 3");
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
}

export function validateDecisionEndpoint(value) {
  let endpoint;
  try { endpoint = new URL(value); } catch { throw new Error("decision config endpoint must be an absolute URL"); }
  if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("decision config endpoint must be an HTTP(S) URL without credentials, query, or fragment");
  }
  return endpoint.toString();
}

export const decisionKeyPath = (directory, decide) => path.resolve(directory, decide?.api_key_file ?? "decide.key");

export function normalizeDecisionKey(key, file) {
  key = key.replace(/\r?\n$/, "");
  if (!key.trim()) throw new Error(`${file}: decision key is empty; provide a nonempty key`);
  if (/[\r\n\0]/.test(key)) throw new Error(`${file}: decision key must be on one line without NUL bytes`);
  return key;
}

export function checkDecisionKey(file, { read = false } = {}) {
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
    if (!read) return;
    let key;
    try { key = fs.readFileSync(descriptor, "utf8"); }
    catch { throw new Error(`${file}: could not read decision key; provide a readable regular file`); }
    return normalizeDecisionKey(key, file);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Read the credential only for a caller that needs to make a decision request. */
export function readDecisionKey({ home, decide } = {}) {
  return checkDecisionKey(decisionKeyPath(userConfigDirectory(home), decide), { read: true });
}
