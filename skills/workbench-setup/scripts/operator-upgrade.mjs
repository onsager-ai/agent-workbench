import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkNativeHomes, Conflict, inspect, isRelativeTo, LIMIT, NATIVE_SKILLS, npmInvocation, present,
  shellSplit, skillsHomeEnvironment, validNativeRefreshEntry } from "./cli.mjs";
import { planConfigMigration } from "./config-migration.mjs";
import { readUserConfig } from "./config-source.mjs";
import { compareReleases, readRuntimeRelease, workbenchScript } from "./launchers.mjs";
import { RELEASE, Setup } from "./workbench.mjs";
import { activateUpgrade, entryIdentity, lockUpgrade, pendingUpgrade, prepareUpgrade, recoverUpgrade, sha256,
  upgradeDirectory } from "./upgrade-journal.mjs";

const source = "onsager-ai/agent-workbench";
const publicSkills = ["host-ops", "manage-lane", "orchestrate-harnesses", "prompt-for-decisions", "workbench-setup"];
const aliases = ["awb", "agent-workbench"];
const modulePath = "lib/node_modules/@onsager/awb";
const commit = /^[a-f0-9]{40}$/;
const usage = `Usage: awb upgrade --npm-prefix PATH --package ARCHIVE --sha256 SHA256
                   --public COMMIT [--personal COMMIT] [--previous-package ARCHIVE]
       awb upgrade --recover

Run from an operator terminal on Linux. The archive must be the exact release of
this upgrade command. Use full Git commit pins. An existing older npm package
requires its original archive to verify which files the upgrade may replace.`;

function parseOptions(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (!["--npm-prefix", "--package", "--sha256", "--public", "--personal", "--previous-package"].includes(flag) ||
        !args[index + 1] || args[index + 1].startsWith("--") || Object.hasOwn(values, flag)) {
      throw new Conflict(usage);
    }
    values[flag] = args[index + 1];
  }
  if (!values["--npm-prefix"] || !values["--package"] || !/^[a-f0-9]{64}$/.test(values["--sha256"] ?? "") ||
      !commit.test(values["--public"] ?? "") || (values["--personal"] && !commit.test(values["--personal"]))) {
    throw new Conflict(usage);
  }
  return values;
}

function run(command, args, env, cwd) {
  const [program, parameters] = npmInvocation(command, args);
  const result = spawnSync(program, parameters, { env, cwd, stdio: ["ignore", "inherit", "inherit"] });
  if (result.error || result.status !== 0) throw new Conflict(`${command} staging failed (${result.error?.message ?? result.signal ?? result.status})`);
}

function readArchive(file, expected) {
  const info = fs.statSync(file);
  if (!info.isFile() || info.size > LIMIT) throw new Conflict(`expected an npm archive under 10 MiB: ${file}`);
  const bytes = fs.readFileSync(file);
  if (expected && sha256(bytes) !== expected) throw new Conflict(`npm archive SHA-256 does not match: ${file}`);
  return bytes;
}

function npmStage(work, label, archive, env) {
  const prefix = path.join(work, label);
  const input = path.join(work, `${label}.tgz`);
  fs.mkdirSync(prefix, { mode: 0o700 });
  fs.writeFileSync(input, archive, { mode: 0o600 });
  run("npm", ["install", "--global", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", input], env, work);
  packageManifest(prefix);
  for (const name of aliases) {
    const file = path.join(prefix, "bin", name);
    const actual = entryIdentity(file, prefix);
    if (actual[0] !== "link" || path.resolve(path.dirname(file), actual[1]) !== path.join(prefix, modulePath, "bin/awb.mjs")) {
      throw new Conflict(`unexpected staged npm launcher: ${file}`);
    }
  }
  return prefix;
}

function packageManifest(prefix) {
  const file = path.join(prefix, modulePath, "package.json");
  inspect(file, prefix);
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  if (manifest.name !== "@onsager/awb" || typeof manifest.version !== "string" ||
      aliases.some((name) => manifest.bin?.[name] !== "bin/awb.mjs") ||
      ["dependencies", "optionalDependencies", "bundledDependencies", "peerDependencies"].some((key) =>
        Object.keys(manifest[key] ?? {}).length)) throw new Conflict(`unsupported AWB npm package: ${file}`);
  return manifest;
}

function nativeLock(file, home) {
  inspect(file, home);
  const lock = JSON.parse(fs.readFileSync(file, "utf8"));
  if (lock.version !== 3 || !lock.skills || typeof lock.skills !== "object" || Array.isArray(lock.skills)) {
    throw new Conflict(`expected a version 3 Native Skills lock: ${file}`);
  }
  return lock;
}

const skillDirectory = (home, name) => path.join(home, ".agents", "skills", name);
const stageLock = (home) => path.join(home, ".agents", ".skill-lock.json");

function sourceEntry(entry, name, repository) {
  if (!validNativeRefreshEntry(entry) || entry.sourceType !== "github" ||
      !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(entry.source) || (repository && entry.source !== repository)) {
    throw new Conflict(`unsupported or foreign Skills ownership for ${name}`);
  }
  return entry;
}

function stageSkills(home, liveHome, command, requests) {
  fs.mkdirSync(home, { mode: 0o700 });
  for (const directory of [".codex", ".claude"]) fs.mkdirSync(path.join(home, directory), { mode: 0o700 });
  const env = skillsHomeEnvironment(home);
  for (const key of ["AUTOHAND_HOME", "FLATPAK_XDG_CONFIG_HOME", "GROK_HOME", "HERMES_HOME", "REASONIX_HOME",
    "SARVAM_HOME", "VIBE_HOME", "XDG_DATA_HOME"]) delete env[key];
  const config = process.env.XDG_CONFIG_HOME || path.join(liveHome, ".config");
  env.GH_CONFIG_DIR ??= path.join(config, "gh");
  env.GIT_CONFIG_GLOBAL ??= present(path.join(liveHome, ".gitconfig")) ? path.join(liveHome, ".gitconfig") : path.join(config, "git/config");
  env.npm_config_userconfig ??= path.join(liveHome, ".npmrc");
  const grouped = new Map();
  for (const [name, { repository, pin }] of requests) {
    const url = `https://github.com/${repository}#${pin}`;
    if (!grouped.has(url)) grouped.set(url, []);
    grouped.get(url).push(name);
  }
  const [executable, ...prefix] = command ? shellSplit(command) : ["npx", "--yes", NATIVE_SKILLS];
  if (!executable) throw new Conflict("empty Skills command");
  for (const [url, names] of grouped) run(executable, [...prefix, "add", url, "-g", "-a", "codex", "-a", "claude-code",
    "--skill", ...names, "-y"], env, home);
  if (!requests.size) return {};
  const { skills } = nativeLock(stageLock(home), home);
  for (const [name, { repository, pin, skillPath }] of requests) {
    const entry = sourceEntry(skills[name], name, repository);
    if (entry.commit !== pin || entry.ref !== pin || (skillPath && entry.skillPath !== skillPath) ||
        entryIdentity(path.join(skillDirectory(home, name), "SKILL.md"), home)[0] !== "file") {
      throw new Conflict(`Skills did not stage ${name} from its exact pinned commit`);
    }
  }
  return skills;
}

// Ownership comes from the pinned distribution. Unknown files inside a managed
// tree are a conflict. This also keeps unreviewed imports out of staged Workers.
function treeFiles(root, home) {
  const files = new Map();
  function walk(directory) {
    inspect(directory, home, { directory: true });
    if (!present(directory)) return;
    for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) walk(file);
      else {
        inspect(file, home);
        const mode = fs.statSync(file).mode & 0o7777;
        const data = fs.readFileSync(file);
        files.set(path.relative(root, file), { data, mode });
      }
    }
  }
  walk(root);
  return files;
}

function sameFile(a, b) {
  return a && b && a.data.equals(b.data) && ((a.mode ^ b.mode) & 0o111) === 0;
}

function stageFiles(plans, liveRoot, home, old, next) {
  const live = treeFiles(liveRoot, home);
  for (const [name, current] of live) {
    if (!sameFile(old.get(name), current)) throw new Conflict(`local or foreign file retained: ${path.join(liveRoot, name)}`);
  }
  for (const name of new Set([...live.keys(), ...next.keys()])) {
    const after = next.get(name);
    const before = live.get(name);
    if (sameFile(before, after)) continue;
    plans.set(path.join(liveRoot, name), after ? ["file", after.data, after.mode] : ["absent"]);
  }
}

function stagePlacement(plans, observe, home, staged, agent, name) {
  const file = path.join(home, agent, "skills", name);
  const canonical = skillDirectory(home, name);
  const link = (entry, placement) => entry[0] === "link" && path.resolve(path.dirname(placement), entry[1]);
  const parent = path.dirname(file);
  inspect(parent, home, { link: true, directory: true });
  if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink() &&
      path.resolve(path.dirname(parent), fs.readlinkSync(parent)) === path.dirname(canonical)) {
    observe(parent);
    return;
  }
  observe(file);
  const current = entryIdentity(file, home);
  if (link(current, file) === canonical) return;
  if (current[0] !== "absent") throw new Conflict(`foreign skill placement retained: ${file}`);
  const other = path.join(staged, agent, "skills", name);
  const candidate = entryIdentity(other, staged);
  if (candidate[0] === "absent") return;
  if (link(candidate, other) !== skillDirectory(staged, name)) throw new Conflict(`unsupported staged skill placement: ${other}`);
  plans.set(file, ["link", path.relative(parent, canonical)]);
}

function readApproval(summary, digest) {
  for (const line of summary) console.log(line);
  console.log(`Type apply ${digest} to approve this plan.`);
  const fd = fs.openSync("/dev/tty", "r");
  try {
    const data = Buffer.alloc(256);
    const count = fs.readSync(fd, data, 0, data.length, null);
    if (data.subarray(0, count).toString("utf8").trim() !== `apply ${digest}`) throw new Conflict("operator upgrade declined");
  } finally { fs.closeSync(fd); }
}

function setupPlan(home, work, live, options, command, explicitHome) {
  const plans = new Map();
  const inputs = new Map();
  const observe = (file, root = home) => {
    if (!inputs.has(file)) inputs.set(file, { root, identity: entryIdentity(file, root) });
  };
  const verifyInputs = () => {
    for (const [file, { root, identity }] of inputs) {
      if (!isDeepStrictEqual(entryIdentity(file, root), identity)) throw new Conflict(`upgrade review invalidated by a change at ${file}`);
    }
  };
  const lockFile = live.nativeLockPath();
  const prefix = path.resolve(options["--npm-prefix"]);
  if (!isRelativeTo(prefix, home) || !isRelativeTo(lockFile, home) || !isRelativeTo(live.configDirectory, home) ||
      !isRelativeTo(live.override, home) || [live.awbLauncher, live.launcher].some((file) => path.dirname(file) === path.join(prefix, "bin"))) {
    throw new Conflict("upgrade requires a distinct, user-owned npm prefix and configuration paths within the selected home");
  }
  inspect(prefix, home, { directory: true });
  for (const file of [live.statePath, live.shared, live.codex, live.claude, live.codexHooks, live.codexSettings,
    live.claudeSettings, live.gemini, live.launcher, live.awbLauncher, live.workersPath, path.join(live.configDirectory, "config.yml")]) observe(file);
  const user = readUserConfig(live.configDirectory, home);
  const migration = planConfigMigration({ home, directory: live.configDirectory, override: live.override, user,
    observe: (file) => observe(file, isRelativeTo(file, home) ? home : path.dirname(file)) });
  const personal = migration.user?.data.personal_skill;
  // Keep the live bootstrap check based on the existing YAML and the selected skill.
  live.userConfig = user;
  live.selectPersonal(personal);
  const [state] = live.preflight({ config: false });
  if (!state?.release) throw new Conflict("operator upgrade requires an existing applied installation");
  observe(lockFile);
  const native = nativeLock(lockFile, home);
  if (Boolean(personal) !== Boolean(options["--personal"]) || (personal && publicSkills.includes(personal))) {
    throw new Conflict("supply a separate --personal commit exactly when a personal skill is configured");
  }
  const previous = new Map();
  const requested = new Map();
  for (const name of [...publicSkills, ...(personal ? [personal] : [])]) {
    const directory = skillDirectory(home, name);
    observe(directory);
    const entry = Object.hasOwn(native.skills, name) ? sourceEntry(native.skills[name], name, name === personal ? null : source) : null;
    if (!entry && (name === personal || present(directory))) throw new Conflict(`no native Skills ownership for ${name}`);
    const pin = entry?.commit ?? entry?.ref;
    const repository = name === personal ? entry.source : source;
    const skillPath = name === personal ? entry.skillPath : `skills/${name}/SKILL.md`;
    const target = options[name === personal ? "--personal" : "--public"];
    if (entry && present(directory)) {
      if (!commit.test(pin ?? "")) throw new Conflict(`cannot verify the previously installed commit for ${name}`);
      previous.set(name, { repository, skillPath, pin });
    }
    requested.set(name, { repository, skillPath, pin: target });
  }
  const staged = path.join(work, "target-skills");
  const oldHome = path.join(work, "prior-skills");
  const stagedEntries = stageSkills(staged, home, command, requested);
  const missingBaselines = new Map([...previous].filter(([name, entry]) => entry.pin !== requested.get(name).pin));
  if (missingBaselines.size) stageSkills(oldHome, home, command, missingBaselines);
  const nextLock = { ...native, skills: { ...native.skills } };
  for (const [name] of requested) {
    const next = treeFiles(skillDirectory(staged, name), staged);
    const old = !previous.has(name) ? new Map() : missingBaselines.has(name) ? treeFiles(skillDirectory(oldHome, name), oldHome) : next;
    stageFiles(plans, skillDirectory(home, name), home, old, next);
    if (native.skills[name]?.commit !== stagedEntries[name].commit || native.skills[name]?.ref !== stagedEntries[name].ref || !present(skillDirectory(home, name))) {
      nextLock.skills[name] = stagedEntries[name];
    }
    for (const agent of [".claude", ".codex"]) stagePlacement(plans, observe, home, staged, agent, name);
  }
  if (!isDeepStrictEqual(native, nextLock)) {
    plans.set(lockFile, ["file", Buffer.from(JSON.stringify(nextLock, null, 2) + "\n"), fs.statSync(lockFile).mode & 0o7777]);
  }
  const archive = path.resolve(options["--package"]);
  const oldArchive = options["--previous-package"] && path.resolve(options["--previous-package"]);
  const archiveBytes = readArchive(archive, options["--sha256"]);
  const priorBytes = oldArchive ? readArchive(oldArchive) : null;
  const env = { ...process.env, npm_config_cache: path.join(work, "npm-cache"), npm_config_update_notifier: "false" };
  const npmHome = npmStage(work, "target-npm", archiveBytes, env);
  const selected = packageManifest(npmHome);
  if (selected.version !== RELEASE || readRuntimeRelease(workbenchScript(staged), staged) !== selected.version ||
      compareReleases(selected.version, state.release) < 0) {
    throw new Conflict("the pinned npm package, public Skills, and upgrade command must be from the same compatible release");
  }
  const npmRoot = path.join(prefix, modulePath);
  observe(npmRoot);
  const nextNpm = treeFiles(path.join(npmHome, modulePath), npmHome);
  const runtimeFiles = [...nextNpm.keys()].filter((file) => file.startsWith("skills/workbench-setup/"));
  const runtimeEntry = "skills/workbench-setup/scripts/workbench.mjs";
  const plannerFiles = ["operator-upgrade.mjs", "upgrade-journal.mjs", "workbench.mjs"];
  if (!runtimeFiles.includes(runtimeEntry) || plannerFiles.some((file) =>
    !nextNpm.get(`skills/workbench-setup/scripts/${file}`)?.data.equals(fs.readFileSync(new URL(file, import.meta.url))))) {
    throw new Conflict("selected npm package does not match the operator upgrade runtime");
  }
  for (const file of runtimeFiles) {
    const asset = path.join(staged, ".agents", file);
    if (!present(asset) || !nextNpm.get(file).data.equals(fs.readFileSync(asset))) {
      throw new Conflict(`npm and the pinned public Skills disagree on ${file}`);
    }
  }
  const previousNpm = present(npmRoot) ? packageManifest(prefix) : null;
  if (previousNpm && compareReleases(selected.version, previousNpm.version) < 0) throw new Conflict("operator upgrade cannot downgrade the npm package");
  const oldVersion = previousNpm && previousNpm.version !== selected.version;
  if (oldVersion && !priorBytes) throw new Conflict("supply --previous-package for the currently installed npm package");
  const oldNpm = oldVersion ? npmStage(work, "prior-npm", priorBytes, env) : null;
  if (oldNpm && packageManifest(oldNpm).version !== previousNpm.version) throw new Conflict("--previous-package version does not match the installed npm package");
  stageFiles(plans, npmRoot, home, oldNpm ? treeFiles(path.join(oldNpm, modulePath), oldNpm) : previousNpm ? nextNpm : new Map(), nextNpm);
  for (const name of aliases) {
    const file = path.join(prefix, "bin", name);
    observe(file);
    const installed = entryIdentity(file, home);
    const from = path.join(npmHome, "bin", name);
    const [, link] = entryIdentity(from, npmHome);
    if (installed[0] === "link" && path.resolve(path.dirname(file), installed[1]) === path.join(npmRoot, "bin/awb.mjs") && previousNpm) continue;
    if (installed[0] !== "absent") throw new Conflict(`foreign npm launcher retained: ${file}`);
    plans.set(file, ["link", link]);
  }
  // Compile against the staged inputs while retaining all live paths in registrations, launchers, and state.
  const planner = new Setup(home, { explicitHome, stagedSkills: staged, readWorkerConfig: false });
  planner.stagedLock = stageLock(staged);
  const setup = planner.install({ operatorMigration: migration });
  for (const [file, plan] of setup.plans) {
    observe(file);
    // Setup's atomic writer retains an existing mode when its bytes are unchanged.
    const identity = inputs.get(file).identity;
    if (plan[0] === "file" && identity[0] === "file" && identity[1] === sha256(plan[1])) continue;
    plans.set(file, plan);
  }
  const entries = prepareUpgrade(home, work, plans);
  verifyInputs();
  const review = {
    version: selected.version, archiveSha256: options["--sha256"], prefix, public: options["--public"],
    personal: options["--personal"] ?? null, hooks: setup.hookRuntime, trust: setup.trustChanges, entries,
    inputs: [...inputs].map(([file, { identity }]) => [file, identity]),
  };
  return { entries, review, verify() {
    verifyInputs();
    readArchive(archive, options["--sha256"]);
    if (oldArchive) readArchive(oldArchive, sha256(priorBytes));
  } };
}

export function runOperatorUpgrade(args, { home, explicitHome, skillsCmd }) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) { console.log(usage); return 0; }
  if (process.platform !== "linux") throw new Conflict("operator upgrade currently requires Linux");
  if (!process.stdin.isTTY || !process.stdout.isTTY || ["CODEX_THREAD_ID", "CLAUDECODE", "T3CODE_THREAD_ID"].some((key) => process.env[key])) {
    throw new Conflict("run the upgrade in a separate interactive operator terminal");
  }
  checkNativeHomes(home);
  const recoverOnly = args.length === 1 && args[0] === "--recover";
  const options = recoverOnly ? null : parseOptions(args);
  const unlock = lockUpgrade(home);
  try {
    const live = new Setup(home, { explicitHome, readWorkerConfig: false });
    return live.withLock(() => {
      if (recoverUpgrade(home)) console.log("Restored the previous installation.");
      if (recoverOnly) return 0;
      const work = fs.mkdtempSync(path.join(upgradeDirectory(home), "work-"));
      try {
        const { entries, review, verify } = setupPlan(home, work, live, options, skillsCmd, explicitHome);
        if (!entries.length) { console.log("no-op: pinned upgrade already applied"); return 0; }
        const summary = [
          `Upgrade AWB to v${review.version} in ${home}`,
          `npm prefix ${review.prefix} (SHA-256 ${review.archiveSha256})`,
          `Public Skills ${review.public}`,
          ...(review.personal ? [`Personal Skills ${review.personal}`] : []),
          ...review.hooks.map(({ path: file, sha256: hash }) => `Policy hook ${file} SHA-256 ${hash}`),
          ...review.trust.flatMap(({ key, hash, label, command, timeout }) => [
            `Approve Codex registration ${key} ${hash}`,
            `  ${label}: ${command} (timeout ${timeout}s)`,
          ]),
          ...entries.map(({ target, after }) => `${after[0] === "absent" ? "Remove" : "Apply"} ${target}`),
        ];
        readApproval(summary, sha256(Buffer.from(JSON.stringify(review))));
        verify();
        activateUpgrade(home, work, entries);
        console.log(`Upgraded AWB to v${review.version}.`);
        return 0;
      } catch (error) {
        if (present(pendingUpgrade(home))) recoverUpgrade(home);
        throw error;
      } finally {
        if (!present(pendingUpgrade(home))) fs.rmSync(work, { recursive: true, force: true });
      }
    }, live.lockPath, { operatorUpgrade: true });
  } finally { unlock(); }
}
