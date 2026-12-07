import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const windows = process.platform === "win32";

export const NOT_INSTALLED = "not installed; run awb setup (or npx @onsager/awb setup)";

export const workbenchStateDir = (home) => path.resolve(home, ".local/state/agent-workbench");

export const operatorConfigPath = (home) => path.join(home, ".config/agent-workbench/operator.json");

export function readOperatorConfig(home) {
  const file = operatorConfigPath(home);
  let config;
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return {};
    if (!info.isFile() || (process.getuid && info.uid !== process.getuid())) {
      throw new Conflict("operator.json must be a regular file owned by the current user");
    }
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof Conflict) throw error;
    throw new Conflict("cannot read operator.json as JSON");
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Conflict("operator.json must contain a JSON object");
  }
  if (config.personalSkill !== undefined &&
      (typeof config.personalSkill !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(config.personalSkill))) {
    throw new Conflict("operator.json personalSkill must be a lowercase skill name");
  }
  if (config.thermalHosts !== undefined && (!Array.isArray(config.thermalHosts) ||
      config.thermalHosts.some((host) => typeof host !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(host)))) {
    throw new Conflict("operator.json thermalHosts must be a list of short hostnames");
  }
  return config;
}

export function npmInvocation(command, args) {
  if (!windows || (command !== "npm" && command !== "npx")) return [command, args];
  // Node's Windows distribution ships npm and npx beside node.exe as batch shims.
  const entry = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", command + "-cli.js");
  return [process.execPath, [entry, ...args]];
}

export const homeEnvironment = (home) => ({ ...process.env, HOME: home, USERPROFILE: home });

export function isExecutable(candidate) {
  try {
    if (!windows) fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function whichAll(name) {
  const candidates = [];
  const extensions = windows ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(path.delimiter).filter(Boolean) : [""];
  for (const raw of (process.env.PATH ?? "").split(path.delimiter)) {
    const directory = windows ? raw.replace(/^"(.*)"$/, "$1") : raw;
    for (const extension of extensions) {
      const candidate = path.resolve(directory || ".", name + extension.toLowerCase());
      if (isExecutable(candidate)) candidates.push(candidate);
    }
  }
  return candidates;
}

// Callers use fixed arguments for gh and magpie, which can have Windows batch shims.
export function runFixedCommand(command, args, options) {
  if (windows && /\.(?:cmd|bat)$/i.test(command)) {
    return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/v:off", "/s", "/c",
      '""%AWB_COMMAND_EXECUTABLE%" ' + args.join(" ") + '"'], {
      ...options, windowsVerbatimArguments: true, env: { ...process.env, AWB_COMMAND_EXECUTABLE: command },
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
