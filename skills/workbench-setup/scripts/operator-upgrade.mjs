import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { checkNativeHomes, Conflict, inspect, isRelativeTo, LIMIT, NATIVE_SKILLS, npmInvocation, present, PUBLIC_SKILLS,
  shellSplit, skillsHomeEnvironment, validNativeRefreshEntry, whichAll } from "./cli.mjs";
import { compareReleases, launcherNames as aliases, managedLauncher, readRuntimeRelease, sha256, workbenchScript } from "./launchers.mjs";
import { activateUpgrade, assertUpgradeComplete, entryIdentity, lockUpgrade, pendingUpgrade, prepareUpgrade, recoverUpgrade,
  upgradeDirectory } from "./upgrade-journal.mjs";

const source = "onsager-ai/agent-workbench";
const modulePath = "lib/node_modules/@onsager/awb";
const runningPackage = fileURLToPath(new URL("../../../", import.meta.url));
const commit = /^[a-f0-9]{40}$/;
const pins = ["--public", "--personal", "--previous-public", "--previous-personal"];
export const operatorUpgradeHelp = `Usage: awb upgrade [--plan] --npm-prefix PATH --package ARCHIVE --sha256 SHA256
                   --public COMMIT [--personal COMMIT] [--previous-package ARCHIVE]
                   [--previous-public COMMIT] [--previous-personal COMMIT]
       awb upgrade --recover

Run the verified target package from a separate prefix in an operator terminal
on Linux. Supply the original npm archive when the installed package differs
from the target. Use full Git commit pins, including the previous pin for each
installed Skills source whose lock lacks an immutable commit.
Put --plan first to show the proposed changes without applying them.`;

function parseOptions(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (!["--npm-prefix", "--package", "--sha256", "--previous-package", ...pins].includes(flag) ||
        !args[index + 1] || args[index + 1].startsWith("--") || Object.hasOwn(values, flag)) {
      throw new Conflict(operatorUpgradeHelp);
    }
    values[flag] = args[index + 1];
  }
  if (!values["--npm-prefix"] || !values["--package"] || !/^[a-f0-9]{64}$/.test(values["--sha256"] ?? "") ||
      !values["--public"] || pins.some((flag) => values[flag] && !commit.test(values[flag])) ||
      (values["--previous-personal"] && !values["--personal"])) {
    throw new Conflict(operatorUpgradeHelp);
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
  run("npm", ["install", "--global", "--prefix", prefix, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", input], env, work);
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
  if (manifest.name !== "@onsager/awb" || compareReleases(manifest.version, manifest.version) !== 0 ||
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
    "SARVAM_HOME", "VIBE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"]) delete env[key];
  env.DISABLE_TELEMETRY = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  const config = process.env.XDG_CONFIG_HOME || path.join(liveHome, ".config");
  // Reference the operator's existing authentication configuration by path.
  env.GH_CONFIG_DIR ??= path.join(config, "gh");
  env.GIT_CONFIG_GLOBAL ??= present(path.join(liveHome, ".gitconfig")) ? path.join(liveHome, ".gitconfig") : path.join(config, "git/config");
  env.npm_config_userconfig ??= path.join(liveHome, ".npmrc");
  const grouped = new Map();
  for (const [name, { repository, pin }] of requests) {
    const revision = `${repository}/tree/${pin}`;
    if (!grouped.has(revision)) grouped.set(revision, { repository, names: [] });
    grouped.get(revision).names.push(name);
  }
  const [executable, ...prefix] = command ? shellSplit(command) : ["npx", "--yes", NATIVE_SKILLS];
  if (!executable) throw new Conflict("empty Skills command");
  for (const [revision, { repository, names }] of grouped) {
    try {
      run(executable, [...prefix, "add", `https://github.com/${revision}`, "-g", "-a", "codex", "-a", "claude-code",
        "--skill", ...names, "-y"], env, home);
    } catch (error) {
      const guidance = repository === source ? "" :
        " Verify repository read access and the commit using your existing Git credential helper. For GitHub CLI credentials, check gh auth status -h github.com and configure Git to use that helper.";
      throw new Conflict(`could not stage ${revision}: ${error.message}.${guidance}`);
    }
  }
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

function sameTree(a, b) {
  return a.size === b.size && [...a].every(([name, file]) => sameFile(file, b.get(name)));
}

function stageFiles(plans, liveRoot, live, old, next, { requireComplete = false } = {}) {
  for (const [name, current] of live) {
    if (!sameFile(old.get(name), current)) throw new Conflict(`local or foreign file retained: ${path.join(liveRoot, name)}`);
  }
  if (requireComplete) {
    for (const name of old.keys()) {
      if (!live.has(name)) throw new Conflict(`previous distribution file is missing: ${path.join(liveRoot, name)}`);
    }
  }
  for (const name of new Set([...live.keys(), ...next.keys()])) {
    const after = next.get(name);
    const before = live.get(name);
    if (sameFile(before, after)) continue;
    const mode = before && after ? (before.mode & 0o666) | (after.mode & 0o111) : after?.mode;
    plans.set(path.join(liveRoot, name), after ? ["file", after.data, mode] : ["absent"]);
  }
}

function placementInput(home, agent, name) {
  const file = path.join(home, agent, "skills", name);
  const parent = path.dirname(file);
  inspect(parent, home, { link: true, directory: true });
  if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink() &&
      path.resolve(path.dirname(parent), fs.readlinkSync(parent)) === path.dirname(skillDirectory(home, name))) {
    return parent;
  }
  return file;
}

function stagePlacement(plans, home, staged, { agent, name, file, current }) {
  const canonical = skillDirectory(home, name);
  const link = (entry, placement) => entry[0] === "link" && path.resolve(path.dirname(placement), entry[1]);
  if (link(current, file) === canonical) return;
  if (current[0] !== "absent") throw new Conflict(`foreign skill placement retained: ${file}`);
  const other = path.join(staged, agent, "skills", name);
  const candidate = entryIdentity(other, staged);
  if (candidate[0] === "absent") return;
  if (link(candidate, other) !== skillDirectory(staged, name)) throw new Conflict(`unsupported staged skill placement: ${other}`);
  plans.set(file, ["link", path.relative(path.dirname(file), canonical)]);
}

function readApproval(digest) {
  console.log(`Type apply ${digest} to approve this plan.`);
  const fd = fs.openSync("/dev/tty", "r");
  try {
    const data = Buffer.alloc(256);
    const count = fs.readSync(fd, data, 0, data.length, null);
    if (data.subarray(0, count).toString("utf8").trim() !== `apply ${digest}`) throw new Conflict("operator upgrade declined");
  } finally { fs.closeSync(fd); }
}

function setupPlan(home, work, live, options, { Setup, release, planConfigMigration, skillsCmd, explicitHome }) {
  const plans = new Map();
  const inputs = new Map();
  const inputRoot = (file) => isRelativeTo(file, home) ? home : path.dirname(file);
  const identify = (file, followLink) => {
    const identity = entryIdentity(file, inputRoot(file));
    if (!followLink || identity[0] !== "link") return identity;
    const target = fs.realpathSync(file);
    return [...identity, target, entryIdentity(target, inputRoot(target))];
  };
  const observe = (file, { followLink = false } = {}) => {
    if (!inputs.has(file)) inputs.set(file, { followLink, identity: identify(file, followLink) });
    return inputs.get(file).identity;
  };
  const verifyInputs = () => {
    for (const [file, { followLink, identity }] of inputs) {
      if (!isDeepStrictEqual(identify(file, followLink), identity)) throw new Conflict(`upgrade review invalidated by a change at ${file}`);
    }
  };
  const lockFile = live.nativeLockPath();
  const prefix = path.resolve(options["--npm-prefix"]);
  const npmRoot = path.join(prefix, modulePath);
  if (!isRelativeTo(prefix, home) || !isRelativeTo(lockFile, home) || !isRelativeTo(live.configDirectory, home) ||
      !isRelativeTo(live.override, home) || [live.awbLauncher, live.launcher].some((file) => path.dirname(file) === path.join(prefix, "bin"))) {
    throw new Conflict("upgrade requires a distinct, user-owned npm prefix and configuration paths within the selected home");
  }
  if (isRelativeTo(runningPackage, npmRoot) || isRelativeTo(runningPackage, path.join(home, ".agents/skills"))) {
    throw new Conflict("run the verified target package from a separate bootstrap prefix");
  }
  for (const name of aliases) {
    const other = whichAll(name).find((file) => ![managedLauncher(home, name), path.join(prefix, "bin", name)].includes(file));
    if (other) throw new Conflict(`unexpected launcher on PATH: ${other}; select the intended AWB paths before upgrading`);
  }
  inspect(prefix, home, { directory: true });
  for (const file of [live.statePath, live.shared, live.codex, live.claude, live.codexHooks, live.codexSettings,
    live.claudeSettings, live.gemini, live.launcher, live.awbLauncher, live.workersPath, lockFile, npmRoot,
    path.join(home, ".codex/AGENTS.override.md"), ...aliases.map((name) => path.join(prefix, "bin", name)),
    ...PUBLIC_SKILLS.map((name) => skillDirectory(home, name))]) observe(file);
  const state = live.load();
  if (!state?.release || compareReleases(state.release, release) === null) {
    throw new Conflict("operator upgrade requires an existing applied installation with a known release");
  }
  for (const name of Object.keys(state.agents)) observe(live.agentPath(name));
  const migration = planConfigMigration({ home, directory: live.configDirectory, override: live.override, observe });
  const personal = migration.user?.data.personal_skill;
  if (Boolean(personal) !== Boolean(options["--personal"]) || PUBLIC_SKILLS.includes(personal)) {
    throw new Conflict("supply a separate --personal commit exactly when a personal skill is configured");
  }
  const native = nativeLock(lockFile, home);
  const previous = new Map();
  const requested = new Map();
  const placements = [];
  for (const name of [...PUBLIC_SKILLS, ...(personal ? [personal] : [])]) {
    const directory = skillDirectory(home, name);
    const [kind] = observe(directory);
    const isPersonal = name === personal;
    const entry = Object.hasOwn(native.skills, name) ? sourceEntry(native.skills[name], name, isPersonal ? null : source) : null;
    if (!entry && (isPersonal || kind !== "absent")) throw new Conflict(`no native Skills ownership for ${name}`);
    const repository = isPersonal ? entry.source : source;
    const skillPath = isPersonal ? entry.skillPath : `skills/${name}/SKILL.md`;
    if (entry && entry.skillPath !== skillPath) throw new Conflict(`unexpected installed Skills path for ${name}: ${entry.skillPath}`);
    const target = options[isPersonal ? "--personal" : "--public"];
    if (entry && kind !== "absent") {
      const lockedPin = [entry.commit, entry.ref].find((value) => commit.test(value ?? ""));
      const flag = isPersonal ? "--previous-personal" : "--previous-public";
      const pin = lockedPin ?? options[flag];
      if (!pin) throw new Conflict(`the installed Skills lock has no commit for ${name}; supply ${flag} with its original full Git commit`);
      previous.set(name, { repository, skillPath, pin });
    }
    requested.set(name, { repository, skillPath, pin: target });
    for (const agent of [".claude", ".codex"]) {
      const file = placementInput(home, agent, name);
      const current = observe(file);
      if (file !== path.join(home, agent, "skills")) placements.push({ agent, name, file, current });
    }
  }
  // Check the existing bootstrap with the original user config and selected skill.
  live.userConfig = migration.previousUser;
  live.selectPersonal(personal);
  live.preflight({ config: false });
  const [, claudeHooks] = live.hookPlans(state, new Map(), { status: true });
  if (Object.values(claudeHooks).includes("missing")) throw new Conflict("restore the owned Claude hooks before upgrading");
  const [, , codexHooks, handler] = live.codexHookPlans(state, new Map(), { status: true, trust: true });
  if (state.codex_hooks?.length) live.codexTrustItems(state.codex_hooks, codexHooks, handler ?? live.codexPolicyHandler());
  if (state.hook_runtime_hashes && !isDeepStrictEqual(state.hook_runtime_hashes, live.hookRuntimeFiles().map((file) => file.sha256))) {
    throw new Conflict("restore the installed policy hook files before upgrading");
  }
  const staged = path.join(work, "target-skills");
  const oldHome = path.join(work, "prior-skills");
  const stagedEntries = stageSkills(staged, home, skillsCmd, requested);
  const priorStages = new Map([...previous].filter(([name, entry]) => entry.pin !== requested.get(name).pin));
  if (priorStages.size) stageSkills(oldHome, home, skillsCmd, priorStages);
  const nextLock = { ...native, skills: { ...native.skills } };
  for (const [name] of requested) {
    const next = treeFiles(skillDirectory(staged, name), staged);
    const prior = previous.get(name);
    const old = !prior ? new Map() : priorStages.has(name) ? treeFiles(skillDirectory(oldHome, name), oldHome) : next;
    const directory = skillDirectory(home, name);
    stageFiles(plans, directory, treeFiles(directory, home), old, next, { requireComplete: Boolean(prior) });
    if (native.skills[name]?.commit !== stagedEntries[name].commit || native.skills[name]?.ref !== stagedEntries[name].ref || !prior) {
      nextLock.skills[name] = stagedEntries[name];
    }
  }
  for (const placement of placements) stagePlacement(plans, home, staged, placement);
  if (!isDeepStrictEqual(native, nextLock)) {
    plans.set(lockFile, ["file", Buffer.from(JSON.stringify(nextLock, null, 2) + "\n"), fs.statSync(lockFile).mode & 0o7777]);
  }
  const archive = path.resolve(options["--package"]);
  const oldArchive = options["--previous-package"] && path.resolve(options["--previous-package"]);
  const archiveBytes = readArchive(archive, options["--sha256"]);
  const env = { ...process.env, npm_config_cache: path.join(work, "npm-cache"), npm_config_update_notifier: "false" };
  const npmHome = npmStage(work, "target-npm", archiveBytes, env);
  const selected = packageManifest(npmHome);
  if (selected.version !== release || readRuntimeRelease(workbenchScript(staged), staged) !== selected.version ||
      compareReleases(selected.version, state.release) < 0) {
    throw new Conflict("the pinned npm package, public Skills, and upgrade command must be from the same compatible release");
  }
  const nextNpm = treeFiles(path.join(npmHome, modulePath), npmHome);
  const runtimeFiles = [...nextNpm.keys()].filter((file) => file.startsWith("skills/workbench-setup/"));
  if (!sameTree(treeFiles(runningPackage, runningPackage), nextNpm)) {
    throw new Conflict("the running bootstrap package does not match the pinned npm archive");
  }
  for (const file of runtimeFiles) {
    const asset = path.join(staged, ".agents", file);
    if (!present(asset) || !nextNpm.get(file).data.equals(fs.readFileSync(asset))) {
      throw new Conflict(`npm and the pinned public Skills disagree on ${file}`);
    }
  }
  const previousNpm = present(npmRoot) ? packageManifest(prefix) : null;
  if (previousNpm && compareReleases(selected.version, previousNpm.version) < 0) throw new Conflict("operator upgrade cannot downgrade the npm package");
  const liveNpm = treeFiles(npmRoot, home);
  const exactTarget = sameTree(liveNpm, nextNpm);
  let priorBytes;
  if (previousNpm && !exactTarget) {
    if (!oldArchive) throw new Conflict("the installed npm package differs from the target; supply --previous-package with its original archive");
    priorBytes = readArchive(oldArchive);
    const oldNpm = npmStage(work, "prior-npm", priorBytes, env);
    if (packageManifest(oldNpm).version !== previousNpm.version) throw new Conflict("--previous-package version does not match the installed npm package");
    stageFiles(plans, npmRoot, liveNpm, treeFiles(path.join(oldNpm, modulePath), oldNpm), nextNpm, { requireComplete: true });
  } else if (!previousNpm) {
    stageFiles(plans, npmRoot, liveNpm, new Map(), nextNpm);
  }
  for (const name of aliases) {
    const file = path.join(prefix, "bin", name);
    const installed = observe(file);
    const from = path.join(npmHome, "bin", name);
    const [, link] = entryIdentity(from, npmHome);
    if (installed[0] === "link" && path.resolve(path.dirname(file), installed[1]) === path.join(npmRoot, "bin/awb.mjs") && previousNpm) continue;
    if (installed[0] !== "absent") throw new Conflict(`foreign npm launcher retained: ${file}`);
    plans.set(file, ["link", link]);
  }
  // Compile against the staged inputs while retaining all live paths in registrations, launchers, and state.
  const planner = new Setup(home, { explicitHome, stagedSkills: staged, readWorkerConfig: false });
  planner.stagedLock = stageLock(staged);
  const setup = planner.install({ operatorMigration: migration, observeAgent: observe });
  for (const [file, plan] of setup.plans) {
    // Setup's atomic writer retains an existing mode when its bytes are unchanged.
    const identity = inputs.get(file).identity;
    if (plan[0] === "file" && identity[0] === "file" && identity[1] === sha256(plan[1])) continue;
    plans.set(file, plan);
  }
  const entries = prepareUpgrade(home, work, plans);
  verifyInputs();
  const review = {
    version: selected.version, installedRelease: state.release, archiveSha256: options["--sha256"], prefix,
    public: { repository: source, pin: options["--public"] },
    priorArchiveSha256: priorBytes ? sha256(priorBytes) : null,
    priorSkills: [...new Set([...previous.values()].map(({ repository, pin }) => `${repository}@${pin}`))],
    personal: personal ? requested.get(personal) : null, hooks: setup.hookRuntime, trust: setup.trustChanges, entries,
    inputs: [...inputs].map(([file, { identity }]) => [file, identity]),
  };
  return { entries, review, verify() {
    verifyInputs();
    readArchive(archive, options["--sha256"]);
    if (priorBytes) readArchive(oldArchive, review.priorArchiveSha256);
  } };
}

export function runOperatorUpgrade(args, context) {
  const { home, explicitHome, Setup } = context;
  if (process.platform !== "linux") throw new Conflict("operator upgrade currently requires Linux");
  const { CODEX_THREAD_ID, CLAUDECODE, T3CODE_THREAD_ID, COPILOT_AGENT_SESSION_ID, COPILOT_CLI } = process.env;
  if (!process.stdin.isTTY || !process.stdout.isTTY || CODEX_THREAD_ID || CLAUDECODE || T3CODE_THREAD_ID ||
      COPILOT_AGENT_SESSION_ID || COPILOT_CLI === "1") {
    throw new Conflict("run the upgrade in a separate interactive operator terminal");
  }
  checkNativeHomes(home);
  const recoverOnly = args.length === 1 && args[0] === "--recover";
  const planOnly = args[0] === "--plan";
  const options = recoverOnly ? null : parseOptions(planOnly ? args.slice(1) : args);
  const unlock = lockUpgrade(home);
  try {
    const live = new Setup(home, { explicitHome, readWorkerConfig: false });
    return live.withLock(() => {
      if (planOnly) assertUpgradeComplete(home);
      else if (recoverUpgrade(home)) console.log("Restored the previous installation.");
      if (recoverOnly) return 0;
      const work = fs.mkdtempSync(path.join(upgradeDirectory(home), "work-"));
      try {
        const { entries, review, verify } = setupPlan(home, work, live, options, context);
        if (planOnly) verify();
        if (!entries.length) { console.log("no-op: pinned upgrade already applied"); return 0; }
        const summary = [
          `Upgrade AWB from v${review.installedRelease} to v${review.version} in ${home}`,
          `npm prefix ${review.prefix} (SHA-256 ${review.archiveSha256})`,
          ...(review.priorArchiveSha256 ? [`Previous npm archive SHA-256 ${review.priorArchiveSha256}`] : []),
          `Public Skills ${review.public.repository}@${review.public.pin}`,
          ...(review.personal ? [`Personal Skills ${review.personal.repository}@${review.personal.pin} ${review.personal.skillPath}`] : []),
          ...review.priorSkills.map((skill) => `Previous Skills ${skill}`),
          ...review.hooks.map(({ path: file, sha256: hash }) => `Policy hook ${file} SHA-256 ${hash}`),
          ...review.trust.flatMap(({ key, hash, label, command, timeout }) => [
            `Approve Codex registration ${key} ${hash}`,
            `  ${label}: ${command} (timeout ${timeout}s)`,
          ]),
          ...entries.map(({ target, before, after }) =>
            `${after[0] === "absent" ? "Remove" : "Apply"} ${JSON.stringify(target)} ${JSON.stringify(before)} -> ${JSON.stringify(after)}`),
        ];
        const digest = sha256(Buffer.from(JSON.stringify(review)));
        for (const line of summary) console.log(line);
        if (planOnly) {
          console.log(`Plan SHA-256 ${digest}`);
          console.log("Preflight complete. Run the upgrade in the operator terminal to review and approve a fresh plan.");
          return 0;
        }
        readApproval(digest);
        activateUpgrade(home, work, entries, verify);
        console.log(`Upgraded AWB to v${review.version}.`);
        return 0;
      } catch (error) {
        if (present(pendingUpgrade(home))) {
          throw new Conflict(`${error.message}\nUpgrade incomplete. Run the bootstrap package's awb upgrade --recover.`, { cause: error });
        }
        throw error;
      } finally {
        if (!present(pendingUpgrade(home))) fs.rmSync(work, { recursive: true, force: true });
      }
    }, live.lockPath, { operatorUpgrade: true });
  } finally { unlock(); }
}
