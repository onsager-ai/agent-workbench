import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validLiteralBranchName } from "../skills/workbench-setup/scripts/prune.mjs";
import { launcherName, runLauncher, windows, writeNodeTool } from "./fixtures/executables.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "bin", "awb.mjs");
const quote = (word) => "'" + word.replaceAll("'", "'\"'\"'") + "'";
const scriptCommand = (script) => [process.execPath, script].map(quote).join(" ");

function fixture({ orchestration = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-test-")));
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const skillsCmd = path.join(dir, "fake-skills.mjs");
  fs.writeFileSync(skillsCmd, `#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const home = os.homedir();
const live = path.join(process.env.AWB_TEST_HOME, '.agents', 'skills');
const skills = path.join(home, '.agents', 'skills');
if (home !== process.env.HOME || (home !== process.env.AWB_TEST_HOME && path.dirname(home) !== live)) process.exit(3);
fs.mkdirSync(skills, { recursive: true });
const args = process.argv.slice(2);
if (args[0] === 'add') fs.writeFileSync(path.join(live, 'skills-home'), home);
fs.appendFileSync(path.join(live, 'skills-calls'), JSON.stringify(args) + '\\n');
if (args[0] === 'update' && args.includes('example-workbench')) {
  if (process.env.XDG_STATE_HOME) process.exit(2);
  const personal = path.join(skills, 'example-workbench');
  fs.mkdirSync(personal, { recursive: true });
  fs.writeFileSync(path.join(personal, 'SKILL.md'), '---\\nname: example-workbench\\ndescription: fixture\\n---\\n');
  fs.writeFileSync(path.join(personal, 'workers.yml'), 'defaults: {timeout_s: 800}\\n');
}
if (args[0] === 'add' || args.includes('workbench-setup')) {
  fs.cpSync(process.env.AWB_TEST_SOURCE, path.join(skills, 'workbench-setup'), { recursive: true });
  const entry = path.join(skills, 'workbench-setup', 'scripts', 'workbench.mjs');
  if (process.env.AWB_TEST_RUNTIME_RELEASE) {
    fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8').replace(/export const RELEASE = "[^"]+"/, 'export const RELEASE = "' + process.env.AWB_TEST_RUNTIME_RELEASE + '"'));
  }
  if (process.env.AWB_TEST_ORCHESTRATION === '1') {
    fs.cpSync(process.env.AWB_TEST_ORCHESTRATION_SOURCE, path.join(skills, 'orchestrate-harnesses'), { recursive: true });
  }
  if (args[0] === 'add') {
    const file = path.join(skills, '..', '.skill-lock.json');
    const native = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 3, skills: {} };
    for (const name of ['workbench-setup', ...(process.env.AWB_TEST_ORCHESTRATION === '1' ? ['orchestrate-harnesses'] : [])]) {
      native.skills[name] = { source: 'onsager-ai/agent-workbench', sourceType: 'github', skillPath: 'skills/' + name + '/SKILL.md' };
    }
    fs.writeFileSync(file, JSON.stringify(native));
  }
}
`, { mode: 0o755 });
  return { dir, home, skillsScript: skillsCmd, skillsCmd: scriptCommand(skillsCmd), env: { ...process.env, AWB_TEST_HOME: home,
    AWB_TEST_SOURCE: path.join(root, "skills", "workbench-setup"),
    ...(orchestration ? { AWB_TEST_ORCHESTRATION: "1", AWB_TEST_ORCHESTRATION_SOURCE: path.join(root, "skills", "orchestrate-harnesses") } : {}) } };
}

function writePersonalWorkers(home) {
  const config = path.join(home, ".config/agent-workbench");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, "operator.json"), JSON.stringify({ personalSkill: "example-workbench" }));
  const skills = path.join(home, ".agents", "skills");
  const personal = path.join(skills, "example-workbench");
  fs.mkdirSync(personal, { recursive: true });
  fs.writeFileSync(path.join(personal, "workers.yml"), "defaults: {unknown: true}\n");
  fs.cpSync(path.join(root, "skills", "orchestrate-harnesses"), path.join(skills, "orchestrate-harnesses"), { recursive: true });
}

function skillsCalls(home) {
  return fs.readFileSync(path.join(home, ".agents", "skills", "skills-calls"), "utf8").trim().split("\n").map(JSON.parse);
}

function run(home, args, env = process.env) {
  return spawnSync(process.execPath, [cli, "--home", home, ...args], { encoding: "utf8", env });
}

function assertCodexTrustHint(output, command = "awb") {
  const hints = output.split(/\r?\n/).filter((line) => line.startsWith("Run ") && line.endsWith("trust awb's Codex hooks."));
  assert.equal(hints.length, 1);
  assert.ok(hints[0].includes(command));
  assert.doesNotMatch(output, /\/hooks/);
}

function localBin(home, command) {
  return path.join(home, ".local", "bin", launcherName(command));
}

function fixtureGitSettings(f) {
  return {
    HOME: f.home,
    USERPROFILE: f.home,
    GH_CONFIG_DIR: path.join(f.home, ".config", "gh"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(f.home, ".gitconfig"),
    // Keep discovery inside the fixture even if the temp directory is inside a checkout.
    GIT_CEILING_DIRECTORIES: path.dirname(f.dir),
  };
}

function gitFixtureEnv(f, platform = process.platform) {
  // Node uses the first lexicographic spelling when Windows child env keys differ only by case.
  const isPath = (name) => name === "PATH" || (platform === "win32" && name.toUpperCase() === "PATH");
  const pathKey = Object.keys(f.env).filter(isPath).sort()[0] ?? "PATH";
  // Keep the fixture repositories and GitHub stubs free of inherited overrides and credentials.
  const inherited = Object.fromEntries(Object.entries(f.env).filter(([name]) =>
    !isPath(name) && !/^(GIT|GH|GITHUB)_/i.test(name) &&
    !(platform === "win32" && name.toUpperCase() === "PATHEXT")));
  return {
    ...inherited,
    ...fixtureGitSettings(f),
    PATH: f.env[pathKey],
    ...(platform === "win32" ? { PATHEXT: ".COM;.EXE;.BAT;.CMD" } : {}),
  };
}

function ghFixtureEnvironments(f, env, stubBin) {
  const options = { encoding: "utf8", cwd: f.dir, env };
  const gitExecutable = windows
    ? spawnSync("where.exe", ["git.exe"], options)
    : spawnSync("sh", ["-c", "command -v git"], options);
  assert.equal(gitExecutable.status, 0, gitExecutable.error?.code ?? gitExecutable.stderr);
  const gitPath = gitExecutable.stdout.trim().split(/\r?\n/)[0];
  assert.ok(path.isAbsolute(gitPath), "expected an absolute Git executable path");

  // Keep the working Git shim next to the fake gh to exercise co-located tools.
  const shim = writeNodeTool(stubBin, "git", `
import { spawnSync } from "node:child_process";
const result = spawnSync(${JSON.stringify(gitPath)}, process.argv.slice(2), { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
`);
  if (!windows) fs.symlinkSync(process.execPath, path.join(stubBin, "node"));
  const emptyBin = path.join(f.dir, "empty-bin");
  fs.mkdirSync(emptyBin);
  const isolated = {
    ...fixtureGitSettings(f),
    ...(windows ? {
      NoDefaultCurrentDirectoryInExePath: "1",
      ComSpec: path.join(process.env.SystemRoot, "System32", "cmd.exe"),
      TEMP: f.dir,
    } : {}),
    // Lanes starts a second Node process, which also needs the Git preload.
    NODE_OPTIONS: `--import=${new URL("./fixtures/git-preload.mjs", import.meta.url).href}`,
    AWB_TEST_GIT_SCRIPT: windows ? path.join(stubBin, "git.mjs") : shim,
  };
  return { withGh: { ...isolated, PATH: stubBin }, withoutGh: { ...isolated, PATH: emptyBin } };
}

function installNpmBins(bin, { recentShim = false, version, runnable = false } = {}) {
  const packageBin = path.join(path.dirname(bin), "lib", "node_modules", "@onsager", "awb", "bin");
  fs.mkdirSync(packageBin, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  if (version) manifest.version = version;
  fs.writeFileSync(path.join(packageBin, "..", "package.json"), JSON.stringify(manifest));
  if (runnable) {
    for (const file of manifest.files) {
      const destination = path.join(packageBin, "..", file);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.cpSync(path.join(root, file), destination, { recursive: true });
    }
  }
  const script = path.join(packageBin, "awb.mjs");
  fs.copyFileSync(cli, script);
  fs.chmodSync(script, 0o755);
  fs.mkdirSync(bin, { recursive: true });
  for (const command of ["awb", "agent-workbench"]) {
    const file = path.join(bin, launcherName(command));
    if (!windows) fs.symlinkSync(script, file);
    else {
      const target = path.relative(bin, script);
      const extensions = "PATHEXT=%PATHEXT:;.JS;=;%";
      fs.writeFileSync(file, [
        "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
        'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"',
        ...(recentShim ? [] : ["  SET " + extensions]), ")", "",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ' + (recentShim ? "set " + extensions + " & " : "") +
          '"%_prog%"  "%dp0%\\' + target + '" %*',
        "",
      ].join("\r\n"));
    }
  }
}

test("setup and version help exit without running setup or printing the version", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const setup = run(f.home, ["--skills-cmd", "/bin/false", "setup", "--help"], f.env);
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(setup.stdout, /Usage: awb setup/);
  assert.equal(fs.existsSync(path.join(f.home, ".agents", "skills")), false);

  const version = run(f.home, ["version", "--help"], f.env);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /Usage: awb version/);
  const packageVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  assert.doesNotMatch(version.stdout, new RegExp(packageVersion.replaceAll(".", "\\.")));
});

test("npm CLI exposes share and handles a missing configuration without installed skills", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  for (const args of [["help", "share"], ["share", "--help"]]) {
    const result = run(f.home, args, f.env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: awb share put/);
  }
  const result = run(f.home, ["share", "put", "file"], f.env);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /awb share: .*share\.json|awb share: share requires POSIX/);
  assert.equal(fs.existsSync(path.join(f.home, ".agents")), false);
});

test("prune validates literal Git branch names", () => {
  for (const name of ["task", "feature/合并/🚀", "release./-candidate", "task@review", "task]branch", "@", "team/HEAD"]) {
    assert.equal(validLiteralBranchName(name), true, JSON.stringify(name));
  }
  for (const name of [
    null, 42, "", "HEAD", "-task", "/task", "task/", "task//review", ".task", "task/.review",
    "task.lock", "task.lock/review", "task.", "task..review", "@{-1}", "task@{upstream}",
    ...Array.from("\0\t\n\r\x1b\x7f ~^:?*[\\\ud800", (character) => `task${character}branch`),
  ]) {
    assert.equal(validLiteralBranchName(name), false, JSON.stringify(name));
  }
});

test("Git fixture preserves the inherited Windows path under one PATH key", () => {
  for (const env of [{ Path: "runner-path" }, { pAtH: "runner-path" }, { Path: "shadowed", PATH: "runner-path" }]) {
    const fixtureEnv = gitFixtureEnv({ env, dir: "fixture", home: "fixture/home" }, "win32");
    assert.deepEqual(Object.entries(fixtureEnv).filter(([name]) => /^PATH$/i.test(name)), [["PATH", "runner-path"]]);
  }
});

test("prune cleans merged branches and removes worktrees only when process use can be checked", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const repo = path.join(f.dir, "repo");
  const tree = path.join(f.dir, "merged worktree 合并");
  const fakeBin = path.join(f.dir, "bin");
  fs.mkdirSync(repo);
  fs.mkdirSync(fakeBin);
  // All supplied paths stay inside the disposable fixture even if filtering regresses.
  const outside = path.join(f.dir, "redirected");
  Object.assign(f.env, {
    GIT_DIR: path.join(outside, ".git"),
    GIT_COMMON_DIR: path.join(outside, "common"),
    GIT_WORK_TREE: outside,
    GIT_INDEX_FILE: path.join(outside, "index"),
    GIT_OBJECT_DIRECTORY: path.join(outside, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(outside, "alternates"),
    GIT_EXEC_PATH: path.join(outside, "exec"),
    GIT_CONFIG_GLOBAL: path.join(outside, "gitconfig"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.bare",
    GIT_CONFIG_VALUE_0: "true",
    gIt_Future_Override: outside,
  });
  const env = gitFixtureEnv(f);
  assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([name]) => /^GIT_/i.test(name))), {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(f.home, ".gitconfig"),
    GIT_CEILING_DIRECTORIES: path.dirname(f.dir),
  });
  env.PATH = [fakeBin, env.PATH].join(path.delimiter);
  const gitIn = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
    assert.equal(result.status, 0, `git ${args[0]}: ${result.error?.code ?? result.stderr}`);
    return result.stdout.trim();
  };
  const git = (...args) => gitIn(repo, ...args);
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(repo, "base"), "base\n");
  git("add", "base"); git("commit", "-m", "base");
  git("remote", "add", "origin", "https://github.com/example/prune-fixture.git");
  git("worktree", "add", "-b", "merged-task-tree", tree);
  fs.writeFileSync(path.join(tree, "work"), "work\n");
  gitIn(tree, "add", "work");
  gitIn(tree, "commit", "-m", "work");
  const mergedTip = gitIn(tree, "rev-parse", "HEAD");
  git("branch", "empty-leftover");
  git("update-ref", "refs/remotes/origin/main", "main");
  writeNodeTool(fakeBin, "gh", 'console.log("[]");\n');
  const empty = spawnSync(process.execPath, [cli, "prune", "--repo", repo, "--json"], { encoding: "utf8", env, cwd: repo });
  assert.equal(empty.status, 0, empty.stderr);
  const emptyRows = JSON.parse(empty.stdout);
  assert.equal(emptyRows.find((row) => row.branch === "empty-leftover").action, "branch");
  assert.equal(emptyRows.find((row) => row.branch === "merged-task-tree").reason, "no PR");

  const prs = [
    { headRefName: "merged-task-tree", headRefOid: mergedTip, state: "MERGED" },
    { headRefName: "feature/合并", headRefOid: mergedTip, state: "OPEN" },
  ];
  writeNodeTool(fakeBin, "gh", 'console.log(' + JSON.stringify(JSON.stringify(prs)) + ');\n');
  const dry = spawnSync(process.execPath, [cli, "prune", "--repo", repo, "--json"], { encoding: "utf8", env, cwd: repo });
  assert.equal(dry.status, 0, dry.stderr);
  const setup = spawnSync(process.execPath, [cli, "--home", f.home, "--skills-cmd", f.skillsCmd, "setup"], {
    cwd: f.dir, encoding: "utf8", env,
  });
  assert.equal(setup.status, 0, setup.stderr);
  const localDry = runLauncher(localBin(f.home, "awb"), ["prune", "--repo", repo, "--json"], { encoding: "utf8", env, cwd: repo });
  assert.equal(localDry.status, 0, localDry.stderr);
  assert.equal(localDry.stdout, dry.stdout);
  assert.ok(fs.existsSync(tree));
  const worktree = JSON.parse(dry.stdout).find((row) => row.branch === "merged-task-tree");
  const canCheckCwd = process.platform === "linux";
  assert.equal(worktree.worktree, fs.realpathSync.native(tree));
  assert.equal(worktree.action, canCheckCwd ? "worktree" : "skip");
  if (!canCheckCwd) assert.equal(worktree.reason, "in use unknown");
  assert.ok(JSON.parse(dry.stdout).some((row) => row.branch === "empty-leftover" && row.action === "branch"));
  const preview = spawnSync(process.execPath, [cli, "prune", "--repo", repo], { encoding: "utf8", env, cwd: repo });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /^Dry run\. --apply recalculates targets\. Review ignored files before cleanup\./);
  const apply = spawnSync(process.execPath, [cli, "prune", "--repo", repo, "--apply"], { encoding: "utf8", env, cwd: repo });
  assert.equal(apply.status, 0, apply.stderr);
  assert.match(apply.stdout, /^Applied\n/);
  assert.equal(fs.existsSync(tree), !canCheckCwd);
  const refs = git("for-each-ref", "--format=%(refname:short)", "refs/heads").split(/\r?\n/);
  assert.equal(refs.includes("empty-leftover"), false);
  assert.equal(refs.includes("merged-task-tree"), !canCheckCwd);
});

const lookupFailure = "gh pr list failed. Check the GitHub remote and run gh auth status.";
for (const [failure, diagnostic, invalidRows] of [
  ["no remote", "No Git remote configured. Add a GitHub remote and retry."],
  ["missing gh", "Install the GitHub CLI (gh), then run gh auth login and retry."],
  ["failed PR lookup", lookupFailure],
  ["malformed PR lookup stdout", lookupFailure],
  ["non-list PR lookup stdout", lookupFailure],
  ["an empty PR record", lookupFailure, () => [{}]],
  ["a null PR record", lookupFailure, () => [null]],
  ["an array PR record", lookupFailure, () => [[]]],
  ["mixed valid and malformed PR records", lookupFailure, (pr) => [pr, { headRefName: "synthetic-sensitive-stdout" }]],
  ["an empty PR branch", lookupFailure, (pr) => [{ ...pr, headRefName: "" }]],
  ["mixed valid and invalid Git branches", lookupFailure, (pr) => [pr, { ...pr, headRefName: "task..branch" }]],
  ["a NUL in the PR branch", lookupFailure, (pr) => [{ ...pr, headRefName: "task\0branch" }]],
  ["an unknown PR state", lookupFailure, (pr) => [{ ...pr, state: "UNKNOWN" }]],
  ["a lowercase PR state", lookupFailure, (pr) => [{ ...pr, state: "merged" }]],
  ["an abbreviated PR head OID", lookupFailure, (pr) => [{ ...pr, headRefOid: pr.headRefOid.slice(0, 7) }]],
  ["a non-hex PR head OID", lookupFailure, (pr) => [{ ...pr, headRefOid: "z".repeat(40) }]],
  ["a PR head OID with trailing whitespace", lookupFailure, (pr) => [{ ...pr, headRefOid: `${pr.headRefOid}\n` }]],
]) {
  test(`prune stops before cleanup with ${failure}`, (t) => {
    const f = fixture();
    t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
    const repo = path.join(f.dir, "repo");
    const tree = path.join(f.dir, "task tree");
    const fakeBin = path.join(f.dir, "bin");
    fs.mkdirSync(repo);
    fs.mkdirSync(fakeBin);
    const env = gitFixtureEnv(f);
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env });
      assert.equal(result.status, 0, `git ${args[0]}: ${result.error?.code ?? result.stderr}`);
      return result.stdout.trim();
    };
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, ".gitignore"), "cache.local\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "tracked content\n");
    git("add", ".gitignore", "tracked.txt");
    git("commit", "-m", "base");
    git("remote", "add", "origin", "https://github.com/example/prune-fixture.git");
    git("branch", "empty-leftover");
    git("worktree", "add", "-b", "task", tree);
    const tracked = path.join(tree, "tracked.txt");
    const ignored = path.join(tree, "cache.local");
    const untracked = path.join(repo, "notes.txt");
    fs.writeFileSync(ignored, "ignored content\n");
    fs.writeFileSync(untracked, "user content\n");
    const branches = git("show-ref", "--heads");
    const worktrees = git("worktree", "list", "--porcelain");

    const merged = [{ headRefName: "task", headRefOid: git("rev-parse", "refs/heads/task"), state: "MERGED" }];
    const mergedLookup = `console.log(${JSON.stringify(JSON.stringify(merged))});\n`;
    const ghFixture = failure === "missing gh" ? ghFixtureEnvironments(f, env, fakeBin) : null;
    const ghLog = path.join(f.dir, "gh-calls");
    let pruneEnv = ghFixture?.withGh ?? { ...env, PATH: [fakeBin, env.PATH].join(path.delimiter) };
    const runPrune = (...args) => spawnSync(process.execPath, [cli, "prune", "--repo", repo, ...args], {
      encoding: "utf8", env: pruneEnv, cwd: f.dir,
    });
    const logGhCall = ghFixture ? `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(ghLog)}, "called\\n");\n` : "";
    writeNodeTool(fakeBin, "gh", logGhCall + mergedLookup);
    const eligible = runPrune("--json");
    assert.equal(eligible.status, 0, eligible.error?.code ?? eligible.stderr);
    const task = JSON.parse(eligible.stdout).find((row) => row.branch === "task");
    assert.ok(task, "prune preview omitted the task branch");
    const canCheckCwd = process.platform === "linux";
    assert.equal(task.action, canCheckCwd ? "worktree" : "skip");
    assert.equal(task.reason, canCheckCwd ? "merged PR and unchanged tip" : "in use unknown");

    if (failure === "no remote") git("remote", "remove", "origin");
    if (ghFixture) pruneEnv = ghFixture.withoutGh;
    if (failure === "failed PR lookup") {
      writeNodeTool(fakeBin, "gh", mergedLookup +
        'console.error("https://example:fixture-token@github.com/example/prune-fixture.git"); process.exitCode = 1;\n');
    }
    if (failure === "malformed PR lookup stdout") {
      writeNodeTool(fakeBin, "gh", 'console.log("synthetic-sensitive-stdout");\n');
    }
    if (failure === "non-list PR lookup stdout") writeNodeTool(fakeBin, "gh", 'console.log("{}");\n');
    if (invalidRows) {
      const stdout = JSON.stringify(invalidRows(merged[0]));
      writeNodeTool(fakeBin, "gh", `console.log(${JSON.stringify(stdout)});\n`);
    }
    // A stale tracking ref makes the leftover branch eligible if lookup failure is treated as an empty list.
    git("update-ref", "refs/remotes/origin/main", "main");
    for (const mode of [[], ["--apply"]]) {
      const result = runPrune(...mode);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, `awb prune: ${diagnostic}\n`);
      assert.equal(git("show-ref", "--heads"), branches);
      assert.equal(git("worktree", "list", "--porcelain"), worktrees);
      assert.equal(fs.readFileSync(tracked, "utf8"), "tracked content\n");
      assert.equal(fs.readFileSync(ignored, "utf8"), "ignored content\n");
      assert.equal(fs.readFileSync(untracked, "utf8"), "user content\n");
    }
    if (ghFixture) assert.equal(fs.readFileSync(ghLog, "utf8"), "called\n");
  });
}

test("lanes reports authored PR checks and local worktree status", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], f.env);
  assert.equal(setup.status, 0, setup.stderr);
  const gitEnv = gitFixtureEnv(f);
  const outside = run(f.home, ["lanes", "--cwd", f.dir], gitEnv);
  assert.equal(outside.status, 1);
  assert.equal(outside.stderr, "awb lanes: not inside a Git repository; cd into a repo or pass --cwd <path>\n");

  const repo = path.join(f.dir, "repo");
  const tree = path.join(f.dir, "task tree");
  const local = path.join(f.dir, "local-only");
  const detached = path.join(f.dir, "detached");
  const remote = path.join(f.dir, "origin.git");
  fs.mkdirSync(repo);
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(repo, "original"), "base\n");
  git(repo, "add", "original");
  git(repo, "commit", "-m", "base");
  git(repo, "init", "--bare", "-b", "main", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  git(repo, "worktree", "add", "-b", "task", tree);
  git(tree, "commit", "--allow-empty", "-m", "published change");
  git(tree, "push", "origin", "task");
  const head = git(tree, "rev-parse", "HEAD");
  git(tree, "branch", "--set-upstream-to=main");
  git(tree, "commit", "--allow-empty", "-m", "local change");
  git(repo, "worktree", "add", "-b", "local-only", local, "main");
  git(local, "branch", "--set-upstream-to=task");
  git(local, "commit", "--allow-empty", "-m", "other local change");
  git(repo, "worktree", "add", "--detach", detached, "main");
  fs.appendFileSync(path.join(detached, "original"), "dirty\n");
  git(tree, "mv", "original", "renamed");
  fs.mkdirSync(path.join(tree, "untracked"));
  fs.writeFileSync(path.join(tree, "untracked", "one"), "one\n");
  fs.writeFileSync(path.join(tree, "untracked", "two"), "two\n");

  const fakeBin = path.join(f.dir, "bin");
  fs.mkdirSync(fakeBin);
  const updatedAt = "2026-01-01T00:00:00Z";
  const unknownHead = "b".repeat(40);
  const prs = [
    {
      number: 17, isDraft: true, headRefName: "task", headRefOid: head, updatedAt, isCrossRepository: false,
      statusCheckRollup: [
        { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
        { name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE" },
        { name: "build", workflowName: "CI", status: "IN_PROGRESS", conclusion: "" },
        { context: "external", state: "PENDING" },
      ],
    },
    {
      number: 18, isDraft: false, headRefName: "local-only", headRefOid: unknownHead, updatedAt,
      isCrossRepository: true, statusCheckRollup: [],
    },
  ];
  const ghLog = path.join(f.dir, "gh-calls");
  const ghArgs = "pr list --author @me --state open --limit 100 --json number,isDraft,headRefName,headRefOid,updatedAt,statusCheckRollup,isCrossRepository";
  writeNodeTool(fakeBin, "gh", `
import fs from "node:fs";
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(ghLog)}, process.cwd() + " " + args + "\\n");
if (args !== ${JSON.stringify(ghArgs)}) process.exit(2);
if (process.env.AWB_TEST_GH_FAIL) process.exit(1);
console.log(${JSON.stringify(JSON.stringify(prs))});
`);
  const { withGh: env, withoutGh } = ghFixtureEnvironments(f, gitEnv, fakeBin);
  const ghCall = `${fs.realpathSync(repo)} ${ghArgs}\n`;

  const minimumAge = Math.max(0, Math.floor((Date.now() - Date.parse(updatedAt)) / 1000));
  const result = run(f.home, ["lanes", "--cwd", repo, "--json"], env);
  const maximumAge = Math.max(0, Math.floor((Date.now() - Date.parse(updatedAt)) / 1000));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(ghLog, "utf8"), ghCall);
  const lanes = JSON.parse(result.stdout);
  assert.equal(lanes.note, null);
  const [draft, ready] = lanes.pullRequests;
  const { updateAgeSeconds } = draft;
  assert.ok(updateAgeSeconds >= minimumAge && updateAgeSeconds <= maximumAge);
  assert.deepEqual(draft, {
    number: 17, draft: true, branch: "task", crossRepository: false, head, updatedAt, updateAgeSeconds,
    checks: [
      { name: "CI / lint", state: "pass" },
      { name: "CI / test", state: "fail" },
      { name: "CI / build", state: "running" },
      { name: "external", state: "running" },
    ],
  });
  assert.deepEqual(ready, {
    number: 18, draft: false, branch: "local-only", crossRepository: true,
    head: unknownHead, updatedAt, updateAgeSeconds, checks: [],
  });
  assert.equal(lanes.worktrees.length, 4);
  // Git for Windows can expand the temporary directory's short name.
  const realpath = fs.realpathSync.native;
  assert.deepEqual(Object.fromEntries(lanes.worktrees.map(({ path: directory, ...row }) =>
    [realpath(directory), row])), {
    [realpath(repo)]: { branch: "main", hasRemoteBranch: true, openPr: null, ahead: 0, dirtyFiles: 0 },
    [realpath(tree)]: { branch: "task", hasRemoteBranch: true, openPr: 17, ahead: 1, dirtyFiles: 3 },
    [realpath(local)]: { branch: "local-only", hasRemoteBranch: false, openPr: null, ahead: 1, dirtyFiles: 0 },
    [realpath(detached)]: { branch: null, hasRemoteBranch: false, openPr: null, ahead: 0, dirtyFiles: 1 },
  });

  const launcher = localBin(f.home, "agent-workbench");
  const text = runLauncher(launcher, ["lanes"], { cwd: repo, encoding: "utf8", env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^PR #17  draft  [\da-f]{8}  updated \d+[smhd] ago  .*CI \/ lint pass/m);
  assert.match(text.stdout, /^PR #18  ready  bbbbbbbb  updated \d+[smhd] ago  no checks reported$/m);
  assert.match(text.stdout, /^worktree  task  PR #17  1 ahead  3 dirty /m);
  assert.match(text.stdout, /^worktree  local-only  no matching PR  1 ahead \(no remote branch\)  0 dirty /m);
  assert.match(text.stdout, /^worktree  \(no branch\)  no matching PR  0 ahead \(no remote branch\)  1 dirty /m);

  const unavailable = run(f.home, ["lanes", "--cwd", repo, "--json"], { ...env, AWB_TEST_GH_FAIL: "1" });
  assert.equal(unavailable.status, 0, unavailable.stderr);
  const offline = JSON.parse(unavailable.stdout);
  assert.match(offline.note, /Check GitHub authentication/);
  assert.deepEqual(offline.pullRequests, []);
  assert.deepEqual(offline.worktrees, lanes.worktrees.map((row) => ({ ...row, openPr: null })));
  const missing = run(f.home, ["lanes", "--cwd", repo, "--json"], withoutGh);
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout), { ...offline, note: "PRs unavailable: gh is not installed." });
  assert.equal(fs.readFileSync(ghLog, "utf8"), ghCall.repeat(3));
});

test("setup skips personal refresh when the skill is absent, then applies and reports setup", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(f.home, ".agents"));
  fs.writeFileSync(path.join(f.home, ".agents", ".skill-lock.json"), JSON.stringify({
    version: 3, skills: { "example-workbench": { source: "private/personal", sourceType: "git",
      sourceUrl: "https://example.invalid/private/personal.git", skillPath: "SKILL.md" } },
  }));
  const result = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], f.env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(skillsCalls(f.home).map(([command]) => command), ["add"]);
  assert.match(result.stdout, /^\d+ ok$/m);
  assert.equal(fs.existsSync(path.join(f.home, ".agents", "skills", "orchestrate-harnesses")), false);
  assert.equal(fs.readFileSync(path.join(f.home, ".agents", "skills", "skills-home"), "utf8"), f.home);
  for (const command of ["awb", "agent-workbench"]) fs.accessSync(localBin(f.home, command), fs.constants.X_OK);
  const localSetup = runLauncher(localBin(f.home, "awb"), ["setup", "--skills-cmd", f.skillsCmd], { encoding: "utf8", env: f.env });
  assert.equal(localSetup.status, 0, localSetup.stderr);
  assert.match(localSetup.stdout, /no-op: already installed/);
  const uninstall = run(f.home, ["uninstall"], f.env);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.ok(uninstall.stdout.includes(`uninstalled from ${f.home}`));
  assert.doesNotMatch(uninstall.stdout, /npx skills remove -g/);
  assert.doesNotMatch(uninstall.stdout, /npm uninstall -g/);
  for (const command of ["awb", "agent-workbench"]) assert.equal(fs.existsSync(localBin(f.home, command)), false);
});

test("setup leaves foreign awb commands intact and installs the compatibility launcher", (t) => {
  for (const kind of ["on PATH", "on disk"]) {
    const f = fixture();
    t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
    const local = localBin(f.home, "awb");
    const foreign = kind === "on PATH" ? path.join(f.dir, "foreign-bin", launcherName("awb")) : local;
    fs.mkdirSync(path.dirname(foreign), { recursive: true });
    fs.writeFileSync(foreign, "#!/bin/sh\necho foreign\n", { mode: kind === "on PATH" ? 0o755 : 0o600 });
    const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [path.dirname(local), path.dirname(foreign), path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
    const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
    assert.equal(setup.status, 0, setup.stderr);
    assert.equal(setup.stderr, `warning: foreign awb found at ${foreign}; use agent-workbench instead.\n`);
    assert.doesNotMatch(setup.stdout, /Add awb to PATH/);
    assert.equal(fs.existsSync(local), kind === "on disk");
    fs.accessSync(localBin(f.home, "agent-workbench"), fs.constants.X_OK);
    const state = JSON.parse(fs.readFileSync(path.join(f.home, ".local/state/agent-workbench/state.json"), "utf8"));
    assert.equal(state.awb_launcher_hash, null);
    const uninstall = run(f.home, ["uninstall"], env);
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.equal(fs.readFileSync(foreign, "utf8"), "#!/bin/sh\necho foreign\n");
  }
});

test("setup recognizes both npm bins on PATH and leaves npm-owned links intact", (t) => {
  for (const samePrefix of [false, true]) {
    const f = fixture();
    t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
    const bin = samePrefix ? path.dirname(localBin(f.home, "awb")) : path.join(f.dir, "npm", "bin");
    installNpmBins(bin, { recentShim: samePrefix });
    const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
    const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
    assert.equal(setup.status, 0, setup.stderr);
    assert.doesNotMatch(setup.stdout, /Add awb to PATH/);
    assert.doesNotMatch(setup.stderr, /collision|foreign awb/);
    const uninstall = run(f.home, ["uninstall"], env);
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.match(uninstall.stdout, /npm uninstall -g @onsager\/awb/);
    for (const command of ["awb", "agent-workbench"]) assert.ok(fs.lstatSync(path.join(bin, launcherName(command))).isSymbolicLink() === !windows);
  }
});

test("both launcher names converge across installation order, PATH order and npm prefixes", (t) => {
  const release = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  const names = ["awb", "agent-workbench"];
  for (const npmFirst of [false, true]) {
    const f = fixture({ orchestration: true });
    t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
    const homeBin = path.dirname(localBin(f.home, "awb"));
    const npmBin = path.join(f.dir, "npm-prefix", "bin");
    const otherBin = path.join(f.dir, "other-prefix", "bin");
    const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, XDG_STATE_HOME: "", XDG_CONFIG_HOME: "",
      CODEX_HOME: "", CLAUDE_CONFIG_DIR: "" };
    const withPath = (...bins) => ({ ...env, PATH: [...bins, path.dirname(process.execPath), process.env.PATH].join(path.delimiter) });
    const invoke = (bin, name, args, environment = withPath(bin)) =>
      runLauncher(path.join(bin, launcherName(name)), args, { env: environment, encoding: "utf8" });
    const success = (result) => {
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return result.stdout;
    };
    const setupArgs = ["setup", "--skills-cmd", f.skillsCmd];
    if (npmFirst) {
      installNpmBins(npmBin, { version: release, runnable: true });
      for (const name of names) {
        assert.equal(success(invoke(npmBin, name, ["--version"])).trim(), release);
      }
    }

    fs.mkdirSync(path.join(f.home, ".codex"));
    fs.mkdirSync(path.join(f.home, ".claude"));
    const initialEnv = { ...withPath(homeBin, npmBin), AWB_TEST_RUNTIME_RELEASE: "0.3.1" };
    success(spawnSync(process.execPath, [f.skillsScript, "add"], { env: initialEnv, encoding: "utf8" }));
    const script = path.join(f.home, ".agents/skills/workbench-setup/scripts/workbench.mjs");
    success(spawnSync(process.execPath, [script, "install"], { env: initialEnv, encoding: "utf8" }));
    if (!npmFirst) installNpmBins(npmBin, { version: release, runnable: true });
    installNpmBins(otherBin, { version: "0.3.0", runnable: true });

    const stateFile = path.join(f.home, ".local/state/agent-workbench/state.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    for (const name of names) {
      const file = localBin(f.home, name);
      // Recreate the pre-diagnostics wrapper with its original ownership hash.
      const current = fs.readFileSync(file, "utf8");
      let old = current.replace(/^.*AWB_(?:INVOKED_AS|PACKAGE_VERSION)=.*\r?\n/gm, "");
      if (windows) {
        old = old.replace(/^rem *\r$/m, "rem Managed by agent-workbench; ownership is recorded in state.json.\r");
        assert.equal(Buffer.byteLength(old), Buffer.byteLength(current));
      }
      fs.writeFileSync(file, old);
      state[name === "awb" ? "awb_launcher_hash" : "launcher_hash"] = createHash("sha256").update(old).digest("hex");
    }
    fs.writeFileSync(stateFile, JSON.stringify(state));
    let report = JSON.parse(success(invoke(npmBin, "agent-workbench", ["status", "--json"], withPath(homeBin, npmBin, otherBin))));
    assert.equal(report.runtime.package_version, release);
    assert.equal(report.runtime.version, "0.3.1");
    assert.equal(report.runtime.launchers.awb.managed_state, "stale");
    assert.equal(report.runtime.launchers.awb.path_candidates[1].shadowed, true);
    assert.equal(report.installed_release, "0.3.1");
    assert.ok(report.codex_hook_identity.length > 0);
    assert.ok(Object.values(report.codex_trust).every((entry) => entry === "untrusted"));
    assert.equal(report.hook_runtime.state, "current");

    success(invoke(homeBin, "agent-workbench", ["trust"]));
    const config = path.join(f.home, ".codex/config.toml");
    const trusted = fs.readFileSync(config);
    const pathOrder = npmFirst ? [npmBin, homeBin, otherBin] : [homeBin, otherBin, npmBin];
    if (npmFirst) {
      const before = fs.readFileSync(stateFile);
      const stale = invoke(npmBin, "agent-workbench", setupArgs, { ...withPath(...pathOrder), AWB_TEST_RUNTIME_RELEASE: "0.3.2" });
      assert.equal(stale.status, 1, stale.stderr);
      assert.match(stale.stderr, /older or unidentified setup runtime \(found 0\.3\.2, need /);
      assert.deepEqual(fs.readFileSync(stateFile), before);
      assert.deepEqual(fs.readFileSync(config), trusted);
    }
    success(invoke(pathOrder[0], "agent-workbench", setupArgs, withPath(...pathOrder)));
    assert.deepEqual(fs.readFileSync(config), trusted);
    for (const order of [[homeBin, otherBin, npmBin], [otherBin, npmBin, homeBin]]) {
      for (const name of names) {
        assert.equal(success(invoke(order[0], name, ["--version"], withPath(...order))).trim(), release);
        report = JSON.parse(success(invoke(order[0], name, ["status", "--json"], withPath(...order))));
        assert.equal(report.runtime.version, release);
        assert.equal(report.installed_release, release);
        assert.equal(report.setup_state, order[0] === homeBin ? "current" : "stale");
        assert.equal(report.runtime.launchers[name].path_candidates[0].path, path.join(order[0], launcherName(name)));
        assert.equal(report.runtime.launchers[name].path_release_mismatches?.[0].package_version,
          order[0] === homeBin ? undefined : "0.3.0");
        assert.ok(Object.values(report.codex_trust).every((entry) => entry === "trusted"));
      }
    }
    const current = fs.readFileSync(stateFile);
    assert.match(success(invoke(pathOrder[0], "awb", ["update", "--skills-cmd", f.skillsCmd])), /no-op: already installed/);
    assert.deepEqual(fs.readFileSync(stateFile), current);
    assert.deepEqual(skillsCalls(f.home).map(([operation]) => operation),
      npmFirst ? ["add", "update", "update", "update"] : ["add", "update", "update"]);
  }
});

test("upgrade preserves an edited launcher and recovers a missing owned launcher", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const setup = ["setup", "--skills-cmd", f.skillsCmd];
  assert.equal(run(f.home, setup, f.env).status, 0);
  const launcher = localBin(f.home, "agent-workbench");
  const edited = "user-edited launcher\n";
  fs.writeFileSync(launcher, edited);
  const blocked = run(f.home, setup, f.env);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /foreign or edited agent-workbench command/);
  assert.equal(fs.readFileSync(launcher, "utf8"), edited);
  assert.deepEqual(skillsCalls(f.home).map(([operation]) => operation), ["add"]);
  assert.equal(JSON.parse(run(f.home, ["status", "--json"], f.env).stdout).setup_state, "partial");

  fs.renameSync(launcher, launcher + ".saved");
  assert.equal(run(f.home, ["install"], f.env).status, 0);
  assert.equal(fs.readFileSync(launcher + ".saved", "utf8"), edited);
  assert.equal(JSON.parse(run(f.home, ["status", "--json"], f.env).stdout).setup_state, "current");

  const runtime = path.join(f.home, ".agents/skills/workbench-setup/scripts/workbench.mjs");
  fs.renameSync(runtime, runtime + ".saved");
  const status = run(f.home, ["status", "--json"], f.env);
  assert.equal(status.status, 1);
  assert.equal(JSON.parse(status.stdout).setup_state, "partial");
  assert.match(run(f.home, setup, f.env).stderr, /canonical runtime is missing/);
  assert.deepEqual(skillsCalls(f.home).map(([operation]) => operation), ["add"]);
});

test("the npm entry reports a legacy runtime and delegates bundled commands to it", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const script = path.join(f.home, ".agents/skills/workbench-setup/scripts/workbench.mjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `
export const RELEASE = "0.3.1";
const args = process.argv.slice(2);
if (args.includes("--version")) console.log(RELEASE);
else if (args.includes("triage")) console.log("from installed triage");
else if (args.includes("status") && args.includes("--json")) {
  console.log(JSON.stringify({ installed_release: RELEASE, available_release: RELEASE, codex_trust: {} }));
} else process.exitCode = 41;
`);
  const state = path.join(f.home, ".local/state/agent-workbench/state.json");
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(state, JSON.stringify({ release: "0.3.1" }));
  const version = run(f.home, ["--version"], f.env);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), "0.3.1");
  const triage = run(f.home, ["triage", "report"], f.env);
  assert.equal(triage.status, 0, triage.stderr);
  assert.equal(triage.stdout.trim(), "from installed triage");
  const legacyStatus = run(f.home, ["status", "--json"], f.env);
  assert.equal(legacyStatus.status, 0, legacyStatus.stderr);
  const report = JSON.parse(legacyStatus.stdout);
  assert.equal(report.installed_release, "0.3.1");
  assert.equal(report.runtime.version, "0.3.1");
  assert.equal(report.runtime.path, script);
  assert.notEqual(report.runtime.package_version, report.runtime.version);
});

test("upgrade rejects foreign setup ownership and an older refreshed runtime", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const setup = ["setup", "--skills-cmd", f.skillsCmd];
  assert.equal(run(f.home, setup, f.env).status, 0);
  const lock = path.join(f.home, ".agents/.skill-lock.json");
  const lockBytes = fs.readFileSync(lock);
  const foreign = JSON.parse(lockBytes);
  foreign.skills["workbench-setup"].source = "other/project";
  fs.writeFileSync(lock, JSON.stringify(foreign));
  assert.match(run(f.home, setup, f.env).stderr, /missing repository ownership/);
  assert.deepEqual(skillsCalls(f.home).map(([operation]) => operation), ["add"]);

  fs.writeFileSync(lock, lockBytes);
  const state = path.join(f.home, ".local/state/agent-workbench/state.json");
  const runtime = path.join(f.home, ".agents/skills/workbench-setup/scripts/workbench.mjs");
  const before = fs.readFileSync(state);
  const runtimeBefore = fs.readFileSync(runtime);
  const downgrade = run(f.home, setup, { ...f.env, AWB_TEST_RUNTIME_RELEASE: "0.3.1" });
  assert.equal(downgrade.status, 1);
  assert.match(downgrade.stderr, /older or unidentified setup runtime/);
  assert.deepEqual(fs.readFileSync(state), before);
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
  assert.match(run(f.home, setup, f.env).stdout, /no-op: already installed/);
});

test("npm setup rejects a same-version legacy runtime retained by a pinned refresh", (t) => {
  const f = fixture({ orchestration: true });
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(f.home, ".codex"));
  fs.mkdirSync(path.join(f.home, ".claude"));
  const setup = ["setup", "--skills-cmd", f.skillsCmd];
  const applied = run(f.home, setup, f.env);
  assert.equal(applied.status, 0, applied.stderr);
  const trusted = run(f.home, ["trust"], f.env);
  assert.equal(trusted.status, 0, trusted.stderr);

  const skill = path.join(f.home, ".agents/skills/workbench-setup");
  const runtime = path.join(skill, "scripts/workbench.mjs");
  const state = path.join(f.home, ".local/state/agent-workbench/state.json");
  const { release } = JSON.parse(fs.readFileSync(state, "utf8"));
  fs.rmSync(path.join(skill, "scripts/launchers.mjs"));
  fs.writeFileSync(runtime, `export const RELEASE = "${release}";
console.error("another awb operation holds the lock");
process.exitCode = 1;
`);
  const lock = path.join(f.home, ".agents/.skill-lock.json");
  const native = JSON.parse(fs.readFileSync(lock, "utf8"));
  const ref = "a".repeat(40);
  Object.assign(native.skills["workbench-setup"], { ref, commit: ref, skillFolderHash: "b".repeat(40) });
  fs.writeFileSync(lock, JSON.stringify(native));
  fs.appendFileSync(f.skillsScript, `
if (args[0] === 'update') {
  const lockFile = path.join(skills, '..', '.skill-lock.json');
  const native = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  native.skills['orchestrate-harnesses'].commit = 'c'.repeat(40);
  fs.writeFileSync(lockFile, JSON.stringify(native));
  fs.appendFileSync(path.join(skills, 'orchestrate-harnesses', 'scripts', 'policy-hook.mjs'), '\\n');
}
`);

  const files = [lock, state, runtime, ...[".codex/config.toml", ".codex/hooks.json",
    ".agents/skills/orchestrate-harnesses/scripts/policy-hook.mjs"].map((file) => path.join(f.home, file))];
  const before = files.map((file) => fs.readFileSync(file));
  const lockInode = fs.statSync(lock, { bigint: true }).ino;
  const failed = run(f.home, setup, { ...f.env, AWB_TEST_SOURCE: skill });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /legacy setup runtime; use native Skills to point workbench-setup/);
  assert.match(failed.stderr, /supports staged setup, then rerun awb setup/);
  assert.doesNotMatch(failed.stderr, /another awb operation holds the lock/);
  assert.deepEqual(files.map((file) => fs.readFileSync(file)), before);
  assert.equal(fs.statSync(lock, { bigint: true }).ino, lockInode);
  assert.deepEqual(skillsCalls(f.home).map(([operation]) => operation), ["add", "update"]);
  assert.equal(fs.existsSync(path.join(path.dirname(state), "lock.d")), false);
});

test("npm setup refreshes stale skills with no applied setup and refuses a refresh below the npm release", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const setup = ["--skills-cmd", f.skillsCmd, "setup"];
  const state = path.join(f.home, ".local/state/agent-workbench/state.json");
  const initial = run(f.home, setup, { ...f.env, AWB_TEST_RUNTIME_RELEASE: "0.3.1" });
  assert.equal(initial.status, 1, initial.stderr);
  assert.match(initial.stderr, /older or unidentified setup runtime \(found 0\.3\.1, need /);
  assert.equal(fs.existsSync(state), false);

  // Legacy skills did not have a setup subcommand or the launcher diagnostics module.
  const scripts = path.join(f.home, ".agents/skills/workbench-setup/scripts");
  fs.rmSync(path.join(scripts, "launchers.mjs"));
  const stillStale = run(f.home, setup, { ...f.env, AWB_TEST_RUNTIME_RELEASE: "0.3.2" });
  assert.equal(stillStale.status, 1, stillStale.stderr);
  assert.match(stillStale.stderr, /older or unidentified setup runtime \(found 0\.3\.2, need /);
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.existsSync(path.join(f.home, ".agents/AGENTS.md")), false);

  const refreshed = run(f.home, setup, f.env);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(JSON.parse(fs.readFileSync(state, "utf8")).release, version);
  assert.deepEqual(skillsCalls(f.home).slice(1), [
    ["update", "workbench-setup", "-g", "-y"],
    ["update", "workbench-setup", "-g", "-y"],
  ]);
});

test("canonical install applies separately staged public and personal commits without refreshing skills", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const skills = path.join(f.home, ".agents/skills");
  const personal = "example-workbench";
  const publicCommit = "a".repeat(40);
  const personalCommit = "b".repeat(40);
  const native = { version: 3, skills: {} };
  const pinned = (source, name, commit) => ({
    source, sourceType: "github", sourceUrl: `https://github.com/${source}.git`,
    ref: commit, commit, skillPath: `skills/${name}/SKILL.md`,
  });
  fs.mkdirSync(skills, { recursive: true });
  for (const name of ["host-ops", "manage-lane", "orchestrate-harnesses", "prompt-for-decisions", "workbench-setup"]) {
    fs.cpSync(path.join(root, "skills", name), path.join(skills, name), { recursive: true });
    native.skills[name] = pinned("onsager-ai/agent-workbench", name, publicCommit);
  }
  fs.appendFileSync(path.join(skills, "workbench-setup/assets/AGENTS.md"), "\nPinned public instructions.\n");
  fs.mkdirSync(path.join(skills, personal));
  fs.writeFileSync(path.join(skills, personal, "SKILL.md"), "---\nname: example-workbench\ndescription: Personal fixture\n---\n");
  fs.writeFileSync(path.join(skills, personal, "AGENTS.md"), "Pinned personal instructions.\n");
  native.skills[personal] = pinned("example/private-workbench", personal, personalCommit);
  const lock = path.join(f.home, ".agents/.skill-lock.json");
  const lockBytes = JSON.stringify(native);
  fs.writeFileSync(lock, lockBytes);
  fs.mkdirSync(path.join(f.home, ".awb"));
  fs.writeFileSync(path.join(f.home, ".awb/config.yml"), "version: 3\npersonal_skill: example-workbench\n");

  const script = path.join(skills, "workbench-setup/scripts/workbench.mjs");
  const install = spawnSync(process.execPath, [script, "--home", f.home, "--skills-cmd", f.skillsCmd, "install"], {
    env: f.env, encoding: "utf8",
  });
  assert.equal(install.status, 0, install.stderr);
  assert.equal(fs.existsSync(path.join(skills, "skills-calls")), false);
  assert.equal(fs.readFileSync(lock, "utf8"), lockBytes);
  const shared = fs.readFileSync(path.join(f.home, ".agents/AGENTS.md"), "utf8");
  assert.match(shared, /Pinned public instructions\./);
  assert.match(shared, /Pinned personal instructions\./);
  const status = run(f.home, ["status", "--json"], f.env);
  assert.equal(status.status, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.equal(report.personal.commit, personalCommit);
  assert.equal(report.personal.local_match, true);
});

test("setup finds a later foreign awb and points to the compatibility launcher", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const npmBin = path.join(f.dir, "npm", "bin");
  installNpmBins(npmBin);
  fs.unlinkSync(path.join(npmBin, launcherName("agent-workbench")));
  const foreignBin = path.join(f.dir, "foreign-bin");
  fs.mkdirSync(foreignBin);
  const foreign = path.join(foreignBin, launcherName("awb"));
  fs.writeFileSync(foreign, "#!/bin/sh\nexit 42\n", { mode: 0o755 });
  fs.cpSync(path.join(root, "skills", "orchestrate-harnesses"), path.join(f.home, ".agents/skills/orchestrate-harnesses"), { recursive: true });
  fs.mkdirSync(path.join(f.home, ".codex"));
  const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [npmBin, foreignBin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(setup.stderr, `warning: foreign awb found at ${foreign}; use agent-workbench instead.\n`);
  assert.equal(fs.existsSync(localBin(f.home, "awb")), false);
  fs.accessSync(localBin(f.home, "agent-workbench"), fs.constants.X_OK);
  assert.match(setup.stdout, /Add agent-workbench to PATH/);
  assertCodexTrustHint(setup.stdout, "agent-workbench");
  const status = run(f.home, ["status"], env);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /untrusted; run .*agent-workbench.* trust/);
});

test("setup rejects a foreign compatibility command after the npm alias on PATH", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const npmBin = path.join(f.dir, "npm", "bin");
  installNpmBins(npmBin);
  const foreignBin = path.join(f.dir, "foreign-bin");
  fs.mkdirSync(foreignBin);
  fs.writeFileSync(path.join(foreignBin, launcherName("agent-workbench")), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
  const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [npmBin, foreignBin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
  assert.equal(setup.status, 1);
  assert.match(setup.stderr, /another agent-workbench command is on PATH/);
  assert.equal(fs.existsSync(localBin(f.home, "agent-workbench")), false);
});

test("setup recognizes managed launchers through a symlinked PATH directory", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const linkedBin = path.join(f.dir, "linked-bin");
  fs.symlinkSync(path.dirname(localBin(f.home, "awb")), linkedBin, windows ? "junction" : "dir");
  const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [linkedBin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
  const args = ["--skills-cmd", f.skillsCmd, "setup"];
  const setup = run(f.home, args, env);
  assert.equal(setup.status, 0, setup.stderr);
  const rerun = run(f.home, args, env);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /^no-op: already installed$/m);
  assert.doesNotMatch(rerun.stdout, /Add awb to PATH/);
  assert.doesNotMatch(rerun.stderr, /foreign awb/);
  fs.accessSync(localBin(f.home, "awb"), fs.constants.X_OK);
});

test("setup recognizes pnpm shell shims at the local installation path", { skip: windows }, (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const bin = path.dirname(localBin(f.home, "awb"));
  installNpmBins(bin);
  const target = path.relative(bin, fs.realpathSync(localBin(f.home, "awb")));
  const shim = String.raw`#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\,/,g')")

case $(uname) in
  *CYGWIN*|*MINGW*|*MSYS*)
    if command -v cygpath > /dev/null 2>&1; then
      basedir=${'`cygpath -w "$basedir"`'}
    fi
  ;;
esac

if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/${target}" "$@"
else
  exec node  "$basedir/${target}" "$@"
fi
`;
  for (const name of ["awb", "agent-workbench"]) {
    const command = localBin(f.home, name);
    fs.unlinkSync(command);
    fs.writeFileSync(command, shim, { mode: 0o755 });
  }
  const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
  assert.equal(setup.status, 0, setup.stderr);
  assert.doesNotMatch(setup.stderr, /foreign awb/);
  assert.doesNotMatch(setup.stdout, /Add awb to PATH/);
  const uninstall = run(f.home, ["uninstall"], env);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  for (const name of ["awb", "agent-workbench"]) assert.equal(fs.readFileSync(localBin(f.home, name), "utf8"), shim);
});

test("setup classifies a pnpm shim with an early exit before AWB exec as foreign", { skip: windows }, (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const bin = path.dirname(localBin(f.home, "awb"));
  installNpmBins(bin);
  const command = localBin(f.home, "awb");
  const target = path.relative(bin, fs.realpathSync(command));
  const shim = `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nret=$?\nexit $ret\nexec node "$basedir/${target}" "$@"\n`;
  fs.unlinkSync(command);
  fs.writeFileSync(command, shim, { mode: 0o755 });
  const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(setup.stderr, `warning: foreign awb found at ${command}; use agent-workbench instead.\n`);
  assert.equal(fs.readFileSync(command, "utf8"), shim);
});

test("setup classifies a pnpm shim with an earlier exit after AWB exec and a final exit as foreign", { skip: windows }, (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const bin = path.dirname(localBin(f.home, "awb"));
  installNpmBins(bin);
  const command = localBin(f.home, "awb");
  const target = path.relative(bin, fs.realpathSync(command));
  const shim = `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node "$basedir/${target}" "$@"\nexit $ret\nexit $ret\n`;
  fs.unlinkSync(command);
  fs.writeFileSync(command, shim, { mode: 0o755 });
  const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(setup.stderr, `warning: foreign awb found at ${command}; use agent-workbench instead.\n`);
  assert.equal(fs.readFileSync(command, "utf8"), shim);
});

test("setup treats an awb wrapper with custom commands as foreign", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const bin = path.join(f.dir, "bin");
  installNpmBins(bin);
  const command = path.join(bin, launcherName("awb"));
  const target = windows ? null : path.relative(bin, fs.realpathSync(command));
  const wrapper = windows
    ? fs.readFileSync(command, "utf8").replace(":start\r\n", ':start\r\nIF "%~1"=="custom" (echo custom command & exit /b 0)\r\n')
    : String.raw`#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\,/,g')")
case "$1" in
  custom) echo "custom command"; exit 0 ;;
esac
exec node "$basedir/${target}" "$@"
`;
  fs.unlinkSync(command);
  fs.writeFileSync(command, wrapper, { mode: 0o755 });
  const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(setup.stderr, `warning: foreign awb found at ${command}; use agent-workbench instead.\n`);
  assert.equal(fs.readFileSync(command, "utf8"), wrapper);
});

test("setup prints one PATH hint when needed and gives non-terminal Codex trust guidance", (t) => {
  const cases = windows ? [["powershell", /user Path in Environment Variables/], ["powershell", null]] : [
    ["zsh", />> ~\/\.zshrc/],
    ["fish", /fish_add_path ~\/\.local\/bin/],
    ["bash", />> ~\/\.bashrc/],
    ["zsh", null],
  ];
  for (const [shell, hint] of cases) {
    const f = fixture();
    t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
    fs.cpSync(path.join(root, "skills", "orchestrate-harnesses"), path.join(f.home, ".agents/skills/orchestrate-harnesses"), { recursive: true });
    fs.mkdirSync(path.join(f.home, ".codex"));
    const bin = hint ? path.join(f.dir, "_npx", "test", "node_modules", ".bin") : path.dirname(localBin(f.home, "awb"));
    if (hint) installNpmBins(bin);
    const env = { ...f.env, HOME: f.home, USERPROFILE: f.home, SHELL: `/bin/${shell}`, PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
    const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], env);
    assert.equal(setup.status, 0, setup.stderr);
    if (hint) {
      assert.match(setup.stdout, hint);
      assert.equal(setup.stdout.match(/Add awb to PATH/g)?.length, 1);
    } else {
      assert.doesNotMatch(setup.stdout, /Add awb to PATH/);
    }
    assertCodexTrustHint(setup.stdout);
    const config = fs.readFileSync(path.join(f.home, ".codex", "config.toml"), "utf8");
    assert.match(config, /^model_auto_compact_token_limit = 300000$/m);
    assert.doesNotMatch(config, /^\[hooks\.state\./m);
    if (!hint) {
      const first = run(f.home, ["trust"], env);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout.trim(), "Codex hooks trusted");
      const trusted = fs.readFileSync(path.join(f.home, ".codex", "config.toml"), "utf8");
      assert.match(trusted, /^\[hooks\.state\./m);
      const second = run(f.home, ["trust"], env);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout.trim(), "Codex hooks already trusted");
      assert.equal(fs.readFileSync(path.join(f.home, ".codex", "config.toml"), "utf8"), trusted);
    }
  }
});

test("both CLI entry points reserve Codex trust and upgrade for the operator", (t) => {
  const f = fixture({ orchestration: true });
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(f.home, ".codex"));
  const signals = {
    CODEX_THREAD_ID: "test-session", CLAUDECODE: "1", T3CODE_THREAD_ID: "test-thread",
    COPILOT_AGENT_SESSION_ID: "test-session", COPILOT_CLI: "1",
  };
  const operatorEnv = { ...f.env };
  for (const key of Object.keys(signals)) delete operatorEnv[key];
  const uninstalled = run(f.home, ["trust"], { ...operatorEnv, CODEX_THREAD_ID: signals.CODEX_THREAD_ID });
  assert.equal(uninstalled.status, 1, uninstalled.stdout + uninstalled.stderr);
  assert.match(uninstalled.stderr, /separate operator terminal/);
  const installed = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], operatorEnv);
  assert.equal(installed.status, 0, installed.stderr);
  const config = path.join(f.home, ".codex", "config.toml");
  const state = path.join(f.home, ".local", "state", "agent-workbench", "state.json");
  const before = [config, state].map((file) => fs.readFileSync(file));
  const runtime = path.join(f.home, ".agents", "skills", "workbench-setup", "scripts", "workbench.mjs");

  for (const entry of [cli, runtime]) {
    const call = (args, env) => spawnSync(process.execPath, [entry, "--home", f.home, ...args], { encoding: "utf8", env });
    for (const [key, value] of Object.entries(signals)) {
      const env = { ...operatorEnv, [key]: value };
      for (const args of [["trust"], ["upgrade", "--recover"]]) {
        const result = call(args, env);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /separate operator terminal/, `${entry} ${key} ${args[0]}`);
      }
    }
    for (const [command, pattern] of [["trust", /usage: awb trust/i], ["upgrade", /usage: awb upgrade/i]]) {
      const help = call([command, "--help"], { ...operatorEnv, CODEX_THREAD_ID: signals.CODEX_THREAD_ID });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, pattern);
    }
  }

  if (process.platform === "linux" && spawnSync("python3", ["--version"]).status === 0) {
    const tty = path.join(root, ".github", "operator-upgrade-tty.py");
    const recovery = spawnSync("python3", [tty, localBin(f.home, "awb"), "upgrade", "--recover"], {
      encoding: "utf8", cwd: f.home,
      env: { HOME: f.home, PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) },
    });
    assert.equal(recovery.status, 0, recovery.error?.message ?? recovery.stdout + recovery.stderr);
    assert.ok(fs.existsSync(path.join(path.dirname(state), "upgrade", "lock")));
  }

  assert.deepEqual([config, state].map((file) => fs.readFileSync(file)), before);
  const trusted = run(f.home, ["trust"], operatorEnv);
  assert.equal(trusted.status, 0, trusted.stderr);
  assert.equal(trusted.stdout.trim(), "Codex hooks trusted");
});

test("setup applies Codex context settings and preserves hook trust bytes even with a TTY", { skip: windows || spawnSync("python3", ["--version"]).status !== 0 && "Python PTY unavailable" }, (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(f.home, ".agents", "skills"), { recursive: true });
  fs.cpSync(path.join(root, "skills", "orchestrate-harnesses"), path.join(f.home, ".agents", "skills", "orchestrate-harnesses"), { recursive: true });
  const config = path.join(f.home, ".codex", "config.toml");
  const foreignKey = `${path.join(f.home, ".codex", "hooks.json")}:pre_tool_use:0:0`;
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const before = Buffer.from(`[hooks.state.${JSON.stringify(foreignKey)}]\ntrusted_hash = "sha256:foreign"\n`);
  fs.writeFileSync(config, before);
  const command = [process.execPath, cli, "--home", f.home, "--skills-cmd", f.skillsCmd, "setup"];
  const runner = [
    "import os, pty, re, select, sys",
    "pid, fd = pty.fork()",
    "if pid == 0: os.execvpe(sys.argv[1], sys.argv[1:], os.environ)",
    "output, answered, status = bytearray(), False, None",
    "prompt = re.compile(rb\"Trust awb's Codex hooks now\\? \\[y/N\\]\")",
    "while True:",
    "    ready, _, _ = select.select([fd], [], [], 0.1)",
    "    if ready:",
    "        try: chunk = os.read(fd, 4096)",
    "        except OSError: break",
    "        if not chunk: break",
    "        output.extend(chunk)",
    "        if not answered and prompt.search(output): os.write(fd, b'y\\n'); answered = True",
    "    if not ready:",
    "        finished, child_status = os.waitpid(pid, os.WNOHANG)",
    "        if finished: status = child_status; break",
    "sys.stdout.buffer.write(output)",
    "if status is None: _, status = os.waitpid(pid, 0)",
    "sys.exit(os.waitstatus_to_exitcode(status))",
  ].join("\n");
  const result = spawnSync("python3", ["-c", runner, ...command], { encoding: "utf8", timeout: 15_000, env: f.env });
  const stdout = result.stdout ?? "";
  assert.equal(result.status, 0, stdout + (result.stderr ?? ""));
  assertCodexTrustHint(stdout);
  assert.doesNotMatch(stdout, /Trust awb's Codex hooks now|Codex hooks trusted/);
  const after = fs.readFileSync(config, "latin1");
  assert.match(after, /^model_auto_compact_token_limit = 300000$/m);
  assert.equal(after.match(/^\[hooks\.state\.[\s\S]*/m)?.[0], before.toString("latin1"));
  const state = JSON.parse(fs.readFileSync(path.join(f.home, ".local", "state", "agent-workbench", "state.json"), "utf8"));
  assert.deepEqual(state.codex_trust, []);
});

test("setup refreshes a locked personal skill before validating its workers", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  writePersonalWorkers(f.home);
  fs.writeFileSync(path.join(f.home, ".agents", ".skill-lock.json"), JSON.stringify({
    version: 3, skills: { "example-workbench": { source: "private/personal", sourceType: "git",
      sourceUrl: "https://example.invalid/private/personal.git", skillPath: "SKILL.md" } },
  }));

  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], { ...f.env, XDG_STATE_HOME: path.join(f.dir, "other-state") });
  assert.equal(setup.status, 0, setup.stderr);
  const calls = skillsCalls(f.home);
  assert.deepEqual(calls.map(([command]) => command), ["add", "update"]);
  assert.deepEqual(calls[1], ["update", "example-workbench", "-g", "-y"]);
  const workers = run(f.home, ["workers"], f.env);
  assert.equal(workers.status, 0, workers.stderr);
  assert.equal(JSON.parse(workers.stdout).defaults.timeout_s, 800);
});

test("setup stops before distributing skills when the native lock is invalid", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  writePersonalWorkers(f.home);
  fs.writeFileSync(path.join(f.home, ".agents", ".skill-lock.json"), "{");

  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], f.env);
  assert.equal(setup.status, 1, setup.stderr);
  assert.equal(fs.existsSync(path.join(f.home, ".agents", "skills", "skills-calls")), false);
  assert.match(setup.stderr, /^awb: invalid native Skills lock:/m);
});

test("skills failure stops setup and preserves its exit code", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const failing = path.join(f.dir, "fail.mjs");
  fs.writeFileSync(failing, "#!/usr/bin/env node\nprocess.exit(37);\n", { mode: 0o755 });
  const result = run(f.home, ["--skills-cmd", scriptCommand(failing), "setup"], f.env);
  assert.equal(result.status, 37);
  assert.equal(fs.existsSync(path.join(f.home, ".agents")), false);
});

test("status forwards to the installed workbench command", (t) => {
  const f = fixture({ orchestration: true });
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const result = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], f.env);
  assert.equal(result.status, 0, result.stderr);
  const status = run(f.home, ["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /^AWB version: /m);
  assert.match(status.stdout, /^\d+ ok$/m);
  const json = run(f.home, ["status", "--json"], {
    ...f.env, AGENT_WORKBENCH_STATE_HOME: "", XDG_STATE_HOME: "",
  });
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).identity_mode, "legacy");
});

test("setup rejects a linked operator config parent before invoking the skills CLI", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const source = path.join(f.dir, "operator-config");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "operator.json"), JSON.stringify({ personalSkill: "example-workbench" }));
  const parent = path.join(f.home, ".config");
  fs.mkdirSync(parent);
  fs.symlinkSync(source, path.join(parent, "agent-workbench"), windows ? "junction" : "dir");
  const result = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], f.env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unsafe parent directory/);
  assert.equal(fs.existsSync(path.join(f.home, ".agents", "skills", "skills-calls")), false);
});

test("uninstalled commands explain how to bootstrap", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  for (const args of [["status", "--json"], ["workers"]]) {
    const result = run(f.home, args);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, `awb: not installed in ${f.home}; run awb setup (or npx @onsager/awb setup) with the selected home\n`);
    if (args[0] === "status") assert.equal(JSON.parse(result.stdout).setup_state, "missing");
  }
  assert.equal(run(f.home, ["status", "--help"]).status, 0);
});

test("awb subcommand help matches the installed launcher", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const bootstrapHelp = run(f.home, ["help", "prune"], f.env);
  assert.equal(bootstrapHelp.status, 0, bootstrapHelp.stderr);
  assert.match(bootstrapHelp.stdout, /awb prune/);
  const bootstrapOpsHelp = run(f.home, ["help", "ops"], f.env);
  assert.equal(bootstrapOpsHelp.status, 0, bootstrapOpsHelp.stderr);
  assert.equal(bootstrapOpsHelp.stdout, run(f.home, ["ops", "--help"], f.env).stdout);
  assert.match(run(f.home, ["help", "status"], f.env).stdout, /^Usage: awb <command>/);
  const setup = run(f.home, ["--skills-cmd", f.skillsCmd, "setup"], f.env);
  assert.equal(setup.status, 0, setup.stderr);
  const launcherHelp = runLauncher(localBin(f.home, "awb"), ["help", "prune"], { env: f.env, encoding: "utf8" });
  assert.equal(launcherHelp.status, 0, launcherHelp.stderr);
  assert.equal(bootstrapHelp.stdout, launcherHelp.stdout);
  for (const command of ["ops", "status", "escalate"]) {
    const help = run(f.home, ["help", command], f.env);
    const direct = run(f.home, [command, "--help"], f.env);
    const installed = runLauncher(localBin(f.home, "awb"), [command, "--help"], { env: f.env, encoding: "utf8" });
    for (const result of [help, direct, installed]) assert.equal(result.status, 0, result.stderr);
    assert.equal(help.stdout, direct.stdout);
    assert.equal(help.stdout, installed.stdout);
    if (command === "ops") assert.match(help.stdout, /awb ops run-once <job-id>/);
  }
});

test("--version prints the package version", () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  for (const flag of ["--version", "version"]) {
    const result = run(os.tmpdir(), [flag]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), version);
  }
});
