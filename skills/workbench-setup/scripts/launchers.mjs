import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Conflict, inspect, LIMIT, npmBatchShimTarget, present, whichAll, workbenchStateDir } from "./cli.mjs";

const windows = process.platform === "win32";
export const launcherNames = ["awb", "agent-workbench"];
export const managedLauncher = (home, name) => path.join(home, ".local", "bin", name + (windows ? ".cmd" : ""));
export const workbenchScript = (home) => path.join(home, ".agents", "skills", "workbench-setup", "scripts", "workbench.mjs");
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function semverParts(value) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
  return match && [Number(match[1]), Number(match[2]), Number(match[3]), match[4]?.split(".") ?? null];
}

export function compareReleases(left, right) {
  const a = semverParts(left);
  const b = semverParts(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  if (a[3] === null || b[3] === null) return a[3] === b[3] ? 0 : a[3] === null ? 1 : -1;
  for (let index = 0; index < Math.max(a[3].length, b[3].length); index += 1) {
    if (a[3][index] === undefined || b[3][index] === undefined) return a[3][index] === b[3][index] ? 0 : a[3][index] === undefined ? -1 : 1;
    const leftNumeric = /^\d+$/.test(a[3][index]);
    const rightNumeric = /^\d+$/.test(b[3][index]);
    if (leftNumeric && rightNumeric) {
      const diff = Number(a[3][index]) - Number(b[3][index]);
      if (diff) return diff > 0 ? 1 : -1;
    } else if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    else if (a[3][index] !== b[3][index]) return a[3][index] > b[3][index] ? 1 : -1;
  }
  return 0;
}

export function sameFile(a, b) {
  try {
    const first = fs.statSync(a, { bigint: true });
    const second = fs.statSync(b, { bigint: true });
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return path.relative(a, b) === "";
  }
}

function awbPackage(script) {
  try {
    if (path.basename(script) !== "awb.mjs" || path.basename(path.dirname(script)) !== "bin" || !fs.statSync(script).isFile()) return null;
    const manifest = path.resolve(path.dirname(script), "../package.json");
    const info = fs.statSync(manifest);
    if (!info.isFile() || info.size > LIMIT) return null;
    const { name, version } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    return name === "@onsager/awb" && typeof version === "string" && semverParts(version) ? { script, version } : null;
  } catch {
    return null;
  }
}

// Recognize the shell statements emitted by cmd-shim without running the file.
const shimBoilerplate = new Set([
  'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
  'link="$0"', 'case "$link" in', '*/*|*\\\\*) ;;',
  '*) link="./$link" ;;', 'hops=0', 'while [ -L "$link" ] && [ "$hops" -lt 40 ]; do',
  'hops=$((hops+1))', 'target=$(command -p readlink "$link")', 'case "$target" in',
  '/*) link="$target" ;;', '*)  link="${link%/*}/$target" ;;', 'done',
  'basedir=$(echo "$link" | command -p sed -e \'s,\\\\,/,g\')', 'basedir="${basedir%/*}"',
  'basedir_win="$basedir"', 'exe=""', 'msys=""',
  'case `command -p uname -a` in', 'case `uname -a` in', 'case `uname` in', 'case $(uname) in',
  '*CYGWIN*|*MINGW*|*MSYS*)', '*CYGWIN*) basedir=`cygpath -w "$basedir"`;;',
  'if command -v cygpath > /dev/null 2>&1; then', 'basedir_win=`cygpath -w "$basedir"`',
  'basedir=`cygpath -w "$basedir"`',
  'exe=".exe"', 'msys="true"', '*WSL2*)',
  'if command -v wslpath > /dev/null 2>&1; then',
  'basedir_win="$(wslpath -w "$basedir" 2> /dev/null)"',
  'if [ $? -ne 0 ] || [ -z "$basedir_win" ]; then',
  'if [ -z "$NODE_PATH" ]; then', 'if [ -x "$basedir/node" ]; then',
  'if [ -x "$basedir/node.exe" ]; then', 'if [ -n "$exe" ] && [ -x "$basedir/node.exe" ]; then',
  'elif [ -x "$basedir/node" ]; then', 'elif command -v node >/dev/null 2>&1; then',
  'elif [ -n "$exe" ] && command -v node.exe >/dev/null 2>&1; then',
  ';;', 'esac', 'else', 'fi', 'ret=$?',
]);

export function launcherPackage(commandPath) {
  try {
    const file = fs.realpathSync(commandPath);
    const direct = awbPackage(file);
    if (direct) return direct;
    const info = fs.statSync(file);
    if (!info.isFile() || info.size > 4096) return null;
    const shim = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    if (windows && path.extname(file).toLowerCase() === ".cmd") {
      const target = npmBatchShimTarget(shim, file);
      return target === undefined ? null : awbPackage(fs.realpathSync(target));
    }
    if (!shim.startsWith("#!/bin/sh\n")) return null;
    const followsLinks = shim.includes('\nbasedir=$(echo "$link" | command -p sed -e \'s,\\\\,/,g\')\nbasedir="${basedir%/*}"\n');
    const legacy = shim.includes('\nbasedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\n');
    if (!followsLinks && !legacy) return null;
    const directory = followsLinks ? path.dirname(file) : fs.realpathSync(path.dirname(commandPath));
    // Check every exec branch, including the Windows branches in newer pnpm shims.
    let foundPackage = null;
    const statements = shim.split("\n").map((rawLine) => rawLine.trim()).filter((line) => line && !line.startsWith("#"));
    for (let index = 0; index < statements.length; index += 1) {
      const line = statements[index];
      if (/^exit (?:\$\?|\$ret)$/.test(line)) {
        if (!foundPackage || index !== statements.length - 1) return null;
        continue;
      }
      if (shimBoilerplate.has(line)) continue;
      if (/^export NODE_PATH="(?:\$NODE_PATH:)?[^"$`\\]+(?::\$NODE_PATH)?"$/.test(line)) continue;
      const target = line.match(/^exec[ \t]+(?:node(?:\.exe)?|"\$basedir\/node(?:\.exe)?")[ \t]+"\$basedir(?:_win)?\/((?:[^"$`\\]+\/)?@onsager\/awb\/bin\/awb\.mjs)" "\$@"$/)?.[1];
      const candidate = target === undefined ? null : awbPackage(fs.realpathSync(path.resolve(directory, target)));
      if (!candidate || (foundPackage && candidate.script !== foundPackage.script)) return null;
      foundPackage = candidate;
    }
    return foundPackage;
  } catch {
    return null;
  }
}

export function isOwnAwbBin(file) {
  return launcherPackage(file) !== null;
}

export function launcherKind(file, home, hash) {
  try {
    inspect(file, home, { link: true });
    if (!present(file)) return "missing";
    if (isOwnAwbBin(file)) return "npm";
    const info = fs.lstatSync(file);
    return hash && info.isFile() && (windows || (info.mode & 0o100)) &&
      sha256(fs.readFileSync(file)) === hash ? "managed" : "foreign";
  } catch {
    return "foreign";
  }
}

export function readRuntimeRelease(script, home) {
  inspect(script, home);
  if (!present(script)) return null;
  // Releases before launcher diagnostics also declare this literal in the canonical entry point.
  const release = /^export const RELEASE = "([^"]+)";$/m.exec(fs.readFileSync(script, "utf8"))?.[1];
  return release && semverParts(release) ? release : null;
}

export function checkRefreshedRuntime(script, home, ...minimums) {
  const release = readRuntimeRelease(script, home);
  const required = minimums.find((minimum) => minimum && (!release || compareReleases(release, minimum) < 0));
  if (required) {
    throw new Conflict(`native Skills refresh left an older or unidentified setup runtime (found ${release ?? "unknown"}, need ${required} or newer); restore matching or newer skills before applying setup`);
  }
}

export function setupRecord(home) {
  const file = path.join(workbenchStateDir(home), "state.json");
  inspect(file, home);
  if (!present(file)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (state && typeof state === "object" && !Array.isArray(state)) return state;
  } catch {}
  throw new Error(`invalid setup state at ${file}; restore it before retrying setup`);
}

export function launcherReport(home, state, { script, release, executable, packageVersion, launcherHash }) {
  const launchers = Object.fromEntries(launcherNames.map((name) => {
    const file = managedLauncher(home, name);
    const hash = name === "awb" ? state?.awb_launcher_hash : state?.launcher_hash;
    const found = launcherKind(file, home, hash);
    const kind = found === "managed" && launcherHash && hash !== launcherHash ? "stale" : found;
    const seen = new Set();
    const candidates = whichAll(name).filter((candidate) => {
      if (seen.has(candidate)) return false;
      seen.add(candidate);
      return true;
    }).map((candidate, index) => {
      const pkg = launcherPackage(candidate);
      const local = sameFile(file, candidate);
      const entry = { path: candidate, kind: pkg ? "npm" : local ? kind : "foreign", shadowed: index > 0 };
      if (pkg) {
        entry.package_version = pkg.version;
        const difference = release && compareReleases(pkg.version, release);
        entry.package_state = difference > 0 ? "newer" : difference < 0 ? "older" : difference === 0 ? "matching" : "unknown";
      }
      return entry;
    });
    return [name, { managed_path: file, managed_state: kind, path_candidates: candidates }];
  }));
  return { executable, path: script, version: release, package_version: packageVersion ?? null, launchers };
}

export function printIncompleteStatus(report, { json, verbose } = {}) {
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    if (report.available_release) console.log(`AWB version: ${report.available_release}`);
    printLauncherReport(report.runtime, verbose);
    console.log(`action needed  Setup: ${report.setup_state}. ${report.setup_error}`);
  }
}

export function printLauncherReport(runtime, verbose = false) {
  console.log(`AWB executable: ${runtime.executable}`);
  if (runtime.path) console.log(`AWB runtime: ${runtime.path} (${runtime.version ?? "unknown version"})`);
  if (runtime.package_version) console.log(`npm package: v${runtime.package_version}`);
  for (const [name, launcher] of Object.entries(runtime.launchers)) {
    if (launcher.path_candidates.length === 0) console.log(`${name} on PATH: missing`);
    for (const [index, entry] of launcher.path_candidates.entries()) {
      if (index > 0 && !verbose && entry.kind === "foreign") continue;
      const version = entry.package_version ? `, npm v${entry.package_version} (package ${entry.package_state})` : "";
      console.log(`${name} on PATH: ${entry.path} (${entry.shadowed ? "shadowed, " : ""}${entry.kind}${version})`);
    }
    if (verbose || ["foreign", "missing", "stale"].includes(launcher.managed_state)) {
      console.log(`${name} home launcher: ${launcher.managed_state} at ${launcher.managed_path}`);
    }
  }
}
