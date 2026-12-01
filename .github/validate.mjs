import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const skills = ["host-ops", "manage-lane", "orchestrate-harnesses", "prompt-for-decisions", "review-storybook", "workbench-setup"];

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, [command, ...args, result.stdout, result.stderr].join("\n"));
  return result.stdout;
}

function npm(command, args, options) {
  if (process.platform === "win32") {
    // setup-node puts the npm and npx entry points beside node.exe.
    const entry = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", command + "-cli.js");
    return run(process.execPath, [entry, ...args], options);
  }
  return run(command, args, options);
}

function globalSnapshot(home) {
  const snapshot = {};
  function record(relative, depth) {
    const target = path.join(home, relative);
    const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      snapshot[relative] = null;
      return;
    }
    snapshot[relative] = [stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.ino];
    if (stat.isDirectory() && depth > 0) {
      for (const name of fs.readdirSync(target).sort()) record(path.join(relative, name), depth - 1);
    }
  }
  for (const root of [".agents", ".codex", ".claude"]) record(root, 4);
  for (const file of ["AGENTS.md", "CLAUDE.md", ".codex/AGENTS.md", ".claude/CLAUDE.md"]) record(file, 0);
  return snapshot;
}

function copiedSkills(directory, found = new Set()) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) copiedSkills(target, found);
    else if (entry.name === "SKILL.md" && entry.isFile()) found.add(path.basename(directory));
  }
  return found;
}

const check = process.argv[2];
if (check === "tests") {
  const tests = fs.readdirSync("tests", { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => path.join("tests", entry.name)).sort();
  assert.ok(tests.length, "No tests found");
  run(process.execPath, ["--test", ...tests], { stdio: "inherit" });
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awb-ci-"));
  try {
    const env = { ...process.env, npm_config_cache: path.join(tmp, "npm-cache") };
    if (check === "package") {
      const output = npm("npm", ["pack", "--dry-run", "--json"], { env });
      const files = JSON.parse(output)[0].files.map((item) => item.path).sort();
      const expected = [
        "LICENSE", "README.md", "README.zh-CN.md", "bin/awb.mjs", "bin/prune.mjs", "package.json",
        "skills/workbench-setup/scripts/cli.mjs",
        "skills/workbench-setup/scripts/escalate.mjs",
        "skills/workbench-setup/scripts/prune.mjs",
        "skills/workbench-setup/scripts/ops.mjs",
        "skills/workbench-setup/scripts/thermal",
      ];
      assert.deepEqual(files, expected.sort());
    } else {
      const home = path.join(tmp, "home");
      fs.mkdirSync(home);
      env.HOME = home;
      if (process.platform === "win32") env.USERPROFILE = home;
      const args = ["--yes", "skills@1.7.4", "add", process.env.GITHUB_WORKSPACE];
      if (check === "discovery") {
        const output = npm("npx", [...args, "--list"], { env });
        process.stdout.write(output);
        for (const skill of skills) assert.ok(output.includes(skill), `skills CLI did not discover ${skill}`);
      } else if (check === "copy") {
        const project = path.join(tmp, "project");
        fs.mkdirSync(project);
        const before = globalSnapshot(home);
        npm("npx", [...args, "-a", "codex", "-a", "claude-code", "--skill", "*", "--copy", "-y"],
          { cwd: project, env, stdio: "inherit" });
        const installed = copiedSkills(project);
        for (const skill of skills) assert.ok(installed.has(skill), `project install did not copy ${skill}/SKILL.md`);
        assert.deepEqual(globalSnapshot(home), before);
      } else {
        assert.fail(`Unknown validation step: ${check}`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
