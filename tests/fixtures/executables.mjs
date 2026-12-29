import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const windows = process.platform === "win32";
export const launcherName = (name) => name + (windows ? ".cmd" : "");

export function npmInvocation(command, args) {
  if (!windows) return [command, args];
  // The Windows Node distribution ships npm and npx batch shims beside node.exe.
  const entry = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", command + "-cli.js");
  return [process.execPath, [entry, ...args]];
}

export function prependPath(env, directory) {
  // A copy of process.env is case-sensitive even when Windows supplies "Path".
  const key = windows ? Object.keys(env).find((name) => name.toUpperCase() === "PATH") : "PATH";
  if (!key || !env[key]) throw new Error("The test environment must contain PATH");
  env[key] = directory + path.delimiter + env[key];
}

export function runLauncher(file, args, options = {}) {
  if (!windows) return spawnSync(file, args, options);
  const quote = (value) => '"' + value + '"';
  const command = quote(['"%AWB_TEST_LAUNCHER%"', ...args.map(quote)].join(" "));
  return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/v:off", "/s", "/c", command], {
    ...options, windowsVerbatimArguments: true, env: { ...(options.env ?? process.env), AWB_TEST_LAUNCHER: file },
  });
}

export function writeNodeTool(directory, name, body) {
  const command = path.join(directory, launcherName(name));
  if (windows) {
    const script = path.join(directory, name + ".mjs");
    fs.writeFileSync(script, body);
    fs.writeFileSync(command, '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"' + process.execPath.replaceAll("%", "%%") +
      '" "%~dp0' + name + '.mjs" %*\r\n');
  } else fs.writeFileSync(command, "#!/usr/bin/env node\n" + body, { mode: 0o755 });
  return command;
}
