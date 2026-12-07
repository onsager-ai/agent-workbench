import fs from "node:fs";
import path from "node:path";
import { isAlias, isMap, isScalar, LineCounter, parseDocument } from "../vendor/yaml/index.js";

const inheritanceKeys = new Set(["extends", "include", "includes"]);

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
