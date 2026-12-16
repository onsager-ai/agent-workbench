import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const windows = process.platform === "win32";

export const notInstalled = (home) =>
  `not installed in ${home}; run awb setup (or npx @onsager/awb setup) with the selected home`;

export const LIMIT = 10 * 1024 * 1024;
export const NATIVE_SKILLS = "skills@1.10.1";

export const workbenchStateDir = (home) => path.resolve(home, ".local/state/agent-workbench");

export const operatorConfigPath = (home) => path.resolve(home, ".config/agent-workbench/operator.json");

export const present = (target) => {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
};
export const isSymlink = (target) => {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
};

export function isRelativeTo(child, parent) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

// Never traverse symlink parents or read a foreign-owned entry.
export function inspect(target, home, { link = false, directory = false } = {}) {
  if (!isRelativeTo(target, home)) throw new Conflict(`path escapes selected home: ${target}; choose a path within the selected home`);
  let homeInfo = null;
  try {
    homeInfo = fs.lstatSync(home);
  } catch {}
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (!homeInfo || homeInfo.isSymbolicLink() || !homeInfo.isDirectory() || (uid !== undefined && homeInfo.uid !== uid)) {
    throw new Conflict(`home must be an owned directory: ${home}; select an existing directory owned by the current user`);
  }
  const root = path.parse(home).root;
  for (let parent = path.dirname(home); ; parent = path.dirname(parent)) {
    if (isSymlink(parent)) throw new Conflict(`selected home has a symlink ancestor: ${home}; choose a path without symlinked parents`);
    if (parent === root) break;
  }
  let current = home;
  const parts = path.relative(home, target).split(path.sep);
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    if (present(current)) {
      const info = fs.lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory() || (uid !== undefined && info.uid !== uid)) throw new Conflict(`unsafe parent directory: ${current}; replace it with a directory owned by the current user`);
    }
  }
  if (!present(target)) return;
  const info = fs.lstatSync(target);
  if (uid !== undefined && info.uid !== uid) throw new Conflict(`entry owned by another user: ${target}; have its owner resolve it or choose another home`);
  let allowed = directory ? info.isDirectory() : info.isFile();
  if (link && info.isSymbolicLink()) allowed = true;
  if (!allowed) throw new Conflict(`unexpected file type or symlink: ${target}; replace it with a regular ${directory ? "directory" : "file"} and retry`);
  if (!directory && info.isFile() && info.size > LIMIT) throw new Conflict(`file too large for bounded inspection: ${target}; reduce its size below 10 MiB and retry`);
}

export const warnLegacyConfig = (file) => console.warn(`warning: reading legacy configuration at ${file}`);

export function readOperatorConfig(home, { warnLegacy = true } = {}) {
  home = path.resolve(home);
  const file = operatorConfigPath(home);
  inspect(file, home);
  if (!present(file)) return {};
  if (warnLegacy) warnLegacyConfig(file);
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Conflict(`cannot read operator.json as JSON: ${file}`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Conflict(`${file}: operator.json must contain a JSON object`);
  }
  if (config.personalSkill !== undefined &&
      (typeof config.personalSkill !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(config.personalSkill))) {
    throw new Conflict(`${file}: operator.json personalSkill must be a lowercase skill name`);
  }
  if (Object.hasOwn(config, "thermalHosts")) {
    throw new Conflict(`move thermalHosts from ${file} to policy.one_shot_thermal_hosts in workers.yml, then refresh with awb install`);
  }
  return config;
}

export function readRuleControls(home, validateRuleModes) {
  const config = readOperatorConfig(home, { warnLegacy: false });
  if (!Object.hasOwn(config, "ruleModes")) return { config, state: "missing" };
  if (!windows && (fs.statSync(operatorConfigPath(home)).mode & 0o022)) {
    throw new Conflict("operator.json with ruleModes must be writable only by its owner");
  }
  return { config, state: "valid", modes: validateRuleModes(config.ruleModes) };
}

export function npmInvocation(command, args) {
  if (!windows || (command !== "npm" && command !== "npx")) return [command, args];
  // Node's Windows distribution ships npm and npx beside node.exe as batch shims.
  const entry = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", command + "-cli.js");
  return [process.execPath, [entry, ...args]];
}

// Recognize npm's cmd-shim template without executing the batch file.
export function npmBatchShimTarget(shim, file) {
  shim = shim.replace(/\r\n/g, "\n");
  const target = / "%dp0%\\([^"%!^]+)" %\*\n?$/.exec(shim)?.[1];
  if (target === undefined || path.isAbsolute(target)) return undefined;
  const prefix = [
    "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"',
  ].join("\n");
  const dispatch = 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ';
  const args = '"%_prog%"  "%dp0%\\' + target + '" %*';
  const ext = "PATHEXT=%PATHEXT:;.JS;=;%";
  const expected = [
    prefix + "\n)\n\n" + dispatch + "set " + ext + " & " + args,
    prefix + "\n  SET " + ext + "\n)\n\n" + dispatch + args,
  ];
  return expected.includes(shim.trimEnd()) ? path.resolve(path.dirname(file), target) : undefined;
}

export const homeEnvironment = (home) => ({ ...process.env, HOME: home, USERPROFILE: home });

export function skillsHomeEnvironment(home) {
  const env = homeEnvironment(home);
  if (path.relative(os.homedir(), home) !== "") {
    for (const key of ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) delete env[key];
  }
  return env;
}

export function validNativeRefreshEntry(entry) {
  if (typeof entry?.source !== "string" || !entry.source.trim()) return false;
  if (["sourceUrl", "ref", "skillName", "skillFolderHash"].some((key) =>
    entry[key] !== undefined && typeof entry[key] !== "string")) return false;
  const hasUrl = typeof entry.sourceUrl === "string" && entry.sourceUrl.trim();
  if (entry.sourceType === "download") return Boolean(hasUrl);
  if (entry.sourceType === "well-known") {
    return Boolean(entry.sourceBaseUrl && entry.wellKnownDigest &&
      typeof entry.sourceBaseUrl === "string" && typeof entry.wellKnownDigest === "string");
  }
  if (!["github", "git", "gitlab"].includes(entry.sourceType) || typeof entry.skillPath !== "string") return false;
  const parts = entry.skillPath.split(/[\\/]/);
  if (parts.at(-1) !== "SKILL.md" || parts.some((part) => !part || part === "." || part === ".." || /[:\x00-\x1f]/.test(part))) {
    return false;
  }
  // Other Git sources need a clone location because Skills cannot expand bare shorthand there.
  return entry.sourceType === "github" || Boolean(hasUrl || entry.source.includes(":") ||
    /^[./]/.test(entry.source));
}

export function checkNativeHomes(home) {
  for (const [variable, expected] of [["CODEX_HOME", path.join(home, ".codex")],
    ["CLAUDE_CONFIG_DIR", path.join(home, ".claude")]]) {
    let configured = process.env[variable];
    if (!configured) continue;
    if (configured === "~" || configured.startsWith("~/") || (windows && configured.startsWith("~\\"))) {
      configured = home + configured.slice(1);
    }
    if (path.relative(configured, expected) !== "") {
      throw new Conflict(`${variable} selects another instruction location; unset it or select the intended home, then rerun the command`);
    }
  }
}

export function isExecutable(candidate) {
  try {
    if (!windows) fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function whichAll(name, cwd = process.cwd(), { powershell = false } = {}) {
  const candidates = [];
  const extensions = windows
    ? (process.env.PATHEXT ?? (powershell ? "" : ".COM;.EXE;.BAT;.CMD")).toLowerCase().split(path.delimiter).filter(Boolean)
    : [""];
  if (windows && powershell) {
    extensions.unshift(".ps1");
    extensions.push("");
  }
  for (const raw of (process.env.PATH ?? "").split(path.delimiter)) {
    const directory = windows ? raw.replace(/^"(.*)"$/, "$1") : raw;
    if (windows && powershell && !directory) continue;
    for (const extension of extensions) {
      const candidate = path.resolve(cwd, directory || ".", name + extension);
      if (isExecutable(candidate)) candidates.push(candidate);
    }
  }
  return candidates;
}

// Callers use fixed arguments for programs that can have Windows batch shims.
export function runFixedCommand(command, args, options) {
  if (windows && /\.(?:cmd|bat)$/i.test(command)) {
    return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/v:off", "/s", "/c",
      '""%AWB_COMMAND_EXECUTABLE%" ' + args.join(" ") + '"'], {
      ...options, windowsVerbatimArguments: true, env: { ...(options?.env ?? process.env), AWB_COMMAND_EXECUTABLE: command },
    });
  }
  return spawnSync(command, args, options);
}

export function listPullRequests(args, cwd) {
  const command = windows ? whichAll("gh")[0] ?? "gh" : "gh";
  return runFixedCommand(command, ["pr", "list", ...args], { cwd, encoding: "utf8" });
}

export class Conflict extends Error {}

// Equivalent of Python shlex.split (POSIX, no comments).
export function shellSplit(text) {
  const words = [];
  let word = null;
  let quote = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\") {
        if (index + 1 >= text.length) throw new Conflict("No escaped character; close the quoted value and retry");
        const next = text[++index];
        word += next === '"' || next === "\\" ? next : "\\" + next;
      } else word += char;
    } else if (" \t\r\n".includes(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\") {
      if (index + 1 >= text.length) throw new Conflict("No escaped character; add the escaped character and retry");
      word = (word ?? "") + text[++index];
    } else word = (word ?? "") + char;
  }
  if (quote) throw new Conflict("No closing quotation; close the quoted value and retry");
  if (word !== null) words.push(word);
  return words;
}
