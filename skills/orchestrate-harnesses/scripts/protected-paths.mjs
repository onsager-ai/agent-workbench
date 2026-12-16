import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const windows = process.platform === "win32";
export function expandHome(file) {
  const prefix = windows ? /^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)/i : /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;
  return file.replace(prefix, () => os.homedir());
}

function containsPath(root, file) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveJobPath(file, cwd = process.cwd()) {
  // POSIX follows links before processing `..`. Windows normalizes the path first.
  let absolute = windows ? path.resolve(cwd, file) : file;
  if (!path.isAbsolute(absolute)) absolute = `${cwd || "."}/${absolute}`;
  if (!path.isAbsolute(absolute)) absolute = `${process.cwd()}/${absolute}`;
  const separator = windows ? /[\\/]/ : "/";
  let resolved = path.parse(absolute).root;
  let remaining = absolute.slice(resolved.length).split(separator);
  let hops = 0;
  try {
    while (remaining.length) {
      const component = remaining.shift();
      if (!component || component === ".") continue;
      if (component === "..") {
        resolved = path.dirname(resolved);
        continue;
      }
      const candidate = path.join(resolved, component);
      // lstat sees a link even when its target has yet to be created.
      if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
        resolved = candidate;
        continue;
      }
      if (++hops > 40) return null;
      let target = fs.readlinkSync(candidate);
      if (windows) target = path.resolve(resolved, target);
      const { root } = path.parse(target);
      if (root) resolved = root;
      remaining = [...target.slice(root.length).split(separator), ...remaining];
    }
    return resolved;
  } catch {
    return null;
  }
}

const statePath = path.join(".local", "state", "agent-workbench");
const operatorPath = (home) => path.join(home, ".config", "agent-workbench", "operator.json");

export const protectedOperatorPath = (home) => matchProtectedPaths([operatorPath(home)]);

export function policyHome(workers, realHome) {
  const installedWorkers = workers && path.resolve(workers);
  const selectedHome = installedWorkers && path.resolve(path.dirname(installedWorkers), "../../..");
  return selectedHome && path.relative(path.join(selectedHome, statePath, "workers.json"), installedWorkers) === ""
    ? selectedHome : realHome;
}

export function protectedPolicyPaths(workers, realHome, cwd, readWorkers) {
  const home = policyHome(workers, realHome);
  const xdg = process.env.XDG_CONFIG_HOME;
  const defaultConfig = path.join(home, ".config", "agent-workbench");
  const customConfig = xdg && path.isAbsolute(xdg) ? path.join(xdg, "agent-workbench") : null;
  const installed = path.join(home, statePath);
  const skills = path.join(home, ".agents/skills");
  const personalNames = ["config.yml", "config.d", "workers.yml", "workers.d", "automations.yml", "automations.d"];
  let personalPaths;
  try {
    personalPaths = readWorkers()?.personalPolicyPaths;
  } catch {}
  let personalRoots;
  if (Array.isArray(personalPaths) && personalPaths.every((file) => typeof file === "string" && path.isAbsolute(file))) {
    // Installed bundles record the selected layout. Its sibling can become active on reinstall.
    personalRoots = personalPaths.filter((file) => personalNames.includes(path.basename(file)))
      .map((file) => path.dirname(file));
  } else {
    // Older installed bundles do not record the personal skill. Keep protecting
    // the policy files in installed skills until the bundle is regenerated.
    let entries = [];
    try { entries = fs.readdirSync(skills, { withFileTypes: true }); } catch {}
    personalRoots = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map(({ name }) => path.join(skills, name));
    personalPaths = [];
  }
  const personalPolicy = new Set(personalPaths);
  for (const root of new Set(personalRoots)) {
    for (const name of personalNames) personalPolicy.add(path.join(root, name));
  }
  const codex = process.env.CODEX_HOME || path.join(home, ".codex");
  const claude = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const stateRoot = process.env.AGENT_WORKBENCH_STATE_HOME || process.env.XDG_STATE_HOME;
  const runtimeState = stateRoot ? path.join(stateRoot, "agent-workbench") : installed;
  const t3Home = process.env.T3CODE_HOME || path.join(home, ".t3");
  const awbHome = process.env.AWB_HOME || path.join(home, ".awb");
  const trustInputs = ["codex-managers.json", "antigravity-managers.json", "manager-turns",
    "workers.json", "one-shot-claims"];
  const secretPaths = [
    path.join(defaultConfig, "share.json"), customConfig && path.join(customConfig, "share.json"),
    path.join(process.env.GH_CONFIG_DIR || path.join(home, ".config", "gh"), "hosts.yml"),
    path.join(codex, "auth.json"), path.join(claude, ".credentials.json"),
    path.join(home, ".ssh"), path.join(home, ".aws", "credentials"),
  ];
  const matchSecrets = matchProtectedPaths(secretPaths);
  return {
    config: matchProtectedPaths([
      ...secretPaths, path.join(codex, "hooks.json"), path.join(codex, "config.toml"),
      path.join(claude, "settings.json"), path.join(claude, "agents"),
      path.join(t3Home, "userdata", "statev2.sqlite"), path.join(t3Home, "userdata", "environment-id"),
      path.join(cwd, ".agents", "hooks.json"), path.join(cwd, ".claude", "settings.json"),
      path.join(cwd, ".claude", "settings.local.json"), path.join(cwd, ".claude", "agents"),
      path.join(skills, "orchestrate-harnesses", "scripts"), path.join(skills, "workbench-setup", "scripts"),
      path.join(awbHome, "config.yml"), ...trustInputs.flatMap((name) => [path.join(installed, name), path.join(runtimeState, name)]),
    ]),
    secret(file, directory, stat) {
      if (matchSecrets(file, directory)) return true;
      return stat && secretPaths.filter(Boolean).some((candidate) => {
        try {
          const credential = fs.statSync(candidate);
          return stat.dev === credential.dev && stat.ino === credential.ino;
        } catch {
          return false;
        }
      });
    },
    jobs: matchProtectedPaths([workers, path.join(installed, "workers.json"), path.join(installed, "one-shot-claims"),
      path.join(skills, "orchestrate-harnesses", "config.yml"),
      path.join(skills, "orchestrate-harnesses", "workers.yml"), ...personalPolicy,
      operatorPath(home), path.join(defaultConfig, "workers.yml"),
      path.relative(home, realHome) === "" && customConfig && path.join(customConfig, "workers.yml")]),
    exceptions: matchProtectedPaths([
      path.join(defaultConfig, "exceptions.yml"),
      customConfig && path.join(customConfig, "exceptions.yml"),
      path.join(installed, "exception-claims"),
      ...[process.env.XDG_STATE_HOME, process.env.AGENT_WORKBENCH_STATE_HOME]
        .filter((root) => root && path.isAbsolute(root))
        .map((root) => path.join(root, "agent-workbench", "exception-claims")),
    ]),
  };
}

function protectedPathKey(file) {
  return windows || process.platform === "darwin" ? file.normalize("NFC").toLowerCase() : file;
}

function matchProtectedPaths(files) {
  const paths = files.filter(Boolean).flatMap((file) => [path.resolve(file), resolveJobPath(file)])
    .filter(Boolean).map(protectedPathKey);
  return (file, cwd, includeAncestor = false) => {
    if (typeof file !== "string" || !file || file.includes("\0")) return false;
    const expanded = expandHome(file);
    const targets = [path.resolve(cwd, expanded), resolveJobPath(expanded, cwd)].filter(Boolean).map(protectedPathKey);
    return targets.some((target) => paths.some((entry) => {
      if (containsPath(entry, target) || (includeAncestor && containsPath(target, entry))) return true;
      if (!/[*?\[{]/.test(target)) return false;
      // Check a literal glob against protected names without expanding directories.
      for (let candidate = entry; ; candidate = path.dirname(candidate)) {
        if (path.matchesGlob(candidate, target)) return true;
        if (!includeAncestor || candidate === path.dirname(candidate)) return false;
      }
    }));
  };
}
