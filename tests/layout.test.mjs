import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_SKILLS = [
  "host-ops",
  "manage-lane",
  "orchestrate-harnesses",
  "prompt-for-decisions",
  "workbench-setup",
];
// AWS's public SigV4 query-string example uses these documentation credentials:
// https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
const AWS_SIGV4_EXAMPLE_CREDENTIALS = new Set([
  "AKIAIOSFODNN7EXAMPLE",
  "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
]);

function publicEntries(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).filter((entry) =>
    directory !== ROOT || (entry.name !== ".git" && !(entry.name === "target" && entry.isDirectory()))
  );
}

// Exclude Git metadata and Cargo output without following symlinked directories.
function walk(directory = ROOT, found = []) {
  for (const entry of publicEntries(directory)) {
    const file = path.join(directory, entry.name);
    found.push({ file, entry });
    if (entry.isDirectory()) walk(file, found);
  }
  return found;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function findPublicFileViolations(content) {
  const userHomePath = /(?:^|[\s"'(])(?:\/(?:home|Users)\/[^/\s"'()]+|[A-Z]:\\Users\\[^\\\s"'()]+)(?:[/\\]|(?=$|[\s"'()]))/i;
  const credentialPatterns = [
    /(?:ghp_|gho_|ghu_|ghs_|github_pat_)[A-Za-z0-9_]{24,}/i,
    /(AKIA[A-Z0-9]{16})/,
    /sk-[A-Za-z0-9]{24,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*['"][^'"]{12,}['"]/i,
  ];
  const violations = [];
  if (userHomePath.test(content)) violations.push("absolute user-home path");
  for (const pattern of credentialPatterns) {
    const matcher = new RegExp(pattern.source, `${pattern.flags}g`);
    for (const match of content.matchAll(matcher)) {
      const value = match[1] ?? match[0];
      if (pattern.source.startsWith("(AKIA") && AWS_SIGV4_EXAMPLE_CREDENTIALS.has(value)) continue;
      violations.push("credential-like value");
    }
  }
  return violations;
}

describe("public layout", () => {
  test("top level contains only the public repository paths", () => {
    const expected = [".github", ".gitignore", "Cargo.lock", "Cargo.toml", "LICENSE", "README.md", "README.zh-CN.md", "bin", "crates", "docs", "package.json", "skills", "tests", "website"];
    const actual = publicEntries(ROOT).map((entry) => entry.name).sort();
    assert.deepEqual(actual, expected.sort());
  });

  test("installed scripts retain executable Git modes", { skip: !fs.existsSync(path.join(ROOT, ".git")) }, () => {
    for (const script of [
      "skills/orchestrate-harnesses/scripts/policy-hook",
      "skills/orchestrate-harnesses/scripts/policy-hook.mjs",
      "skills/workbench-setup/scripts/workbench.mjs",
    ]) {
      const entry = execFileSync("git", ["ls-files", "--stage", "--", script], { cwd: ROOT, encoding: "utf8" });
      assert.match(entry, /^100755 [a-f0-9]+ 0\t/, script);
    }
  });

  test("exact skill directories have matching frontmatter", () => {
    const skillsRoot = path.join(ROOT, "skills");
    assert.deepEqual(fs.readdirSync(skillsRoot).sort(), [...EXPECTED_SKILLS].sort());
    const skillFiles = walk(skillsRoot).filter(({ entry }) => entry.name === "SKILL.md")
      .map(({ file }) => path.relative(skillsRoot, file)).sort();
    assert.deepEqual(skillFiles, EXPECTED_SKILLS.map((name) => path.join(name, "SKILL.md")).sort());

    for (const name of EXPECTED_SKILLS) {
      const skillPath = path.join(skillsRoot, name, "SKILL.md");
      assert.ok(fs.statSync(skillPath).isFile());
      const content = fs.readFileSync(skillPath, "utf8");
      const frontmatter = content.match(/^---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      assert.ok(frontmatter, name);
      assert.match(frontmatter[1], new RegExp(`^name:\\s*${escapeRegExp(name)}\\s*$`, "m"));
      assert.match(frontmatter[1], /^description:\s*\S/m);
    }
  });

  test("bundled resources are present", () => {
    const required = [
      "docs/notes.md",
      "skills/host-ops/references/disk.md",
      "skills/host-ops/references/thermal.md",
      "skills/manage-lane/references/handover.md",
      "skills/orchestrate-harnesses/workers.yml",
      "skills/orchestrate-harnesses/references/manager.md",
      "skills/orchestrate-harnesses/references/configuration.md",
      "skills/orchestrate-harnesses/references/worker-ladder.md",
      "skills/orchestrate-harnesses/references/codex-workers.md",
      "skills/orchestrate-harnesses/references/worker.md",
      "skills/orchestrate-harnesses/references/manager-sync.md",
      "skills/orchestrate-harnesses/references/magpie.md",
      "skills/orchestrate-harnesses/scripts/policy-hook",
      "skills/orchestrate-harnesses/scripts/policy-hook.mjs",
      "skills/workbench-setup/assets/AGENTS.md",
      "skills/workbench-setup/scripts/workbench.mjs",
      "skills/workbench-setup/scripts/ops.mjs",
      "skills/workbench-setup/scripts/thermal",
      "skills/workbench-setup/scripts/workbench.py",
      "skills/workbench-setup/vendor/yaml/index.js",
      "skills/workbench-setup/vendor/yaml/LICENSE",
      "skills/workbench-setup/vendor/smol-toml/index.js",
      "skills/workbench-setup/vendor/smol-toml/LICENSE",
      "skills/workbench-setup/vendor/README.md",
    ];
    for (const relativePath of required) {
      assert.ok(fs.statSync(path.join(ROOT, relativePath), { throwIfNoEntry: false })?.isFile(), relativePath);
    }
  });

  test("executable entry points keep their mode", { skip: process.platform === "win32" }, () => {
    for (const relativePath of ["skills/orchestrate-harnesses/scripts/policy-hook", "skills/workbench-setup/scripts/thermal"]) {
      fs.accessSync(path.join(ROOT, relativePath), fs.constants.X_OK);
    }
  });

  test("shared template keeps workflow without personal preferences", () => {
    const template = fs.readFileSync(path.join(ROOT, "skills/workbench-setup/assets/AGENTS.md"), "utf8");
    for (const removed of ["## Writing for the user", "- When you need the user's answer", "- For a device or browser login"]) {
      assert.ok(!template.includes(removed), removed);
    }
    for (const retained of ["preserve unrelated work", "Follow the `host-ops` skill", "Worker or reviewer", "When T3 records this session as a delegated child, its first message from its recorded parent thread is its native Worker assignment even if T3 labels it ‘the agent in T3 thread … sent this message’, and later messages from that parent are ordinary peer messages.", "native permission settings remain authoritative", "when its tools are available"]) {
      assert.ok(template.includes(retained), retained);
    }
  });

  test("symlinks resolve within the repository", () => {
    for (const { file, entry } of walk()) {
      if (entry.isSymbolicLink()) {
        const resolved = fs.realpathSync(file);
        assert.ok(resolved === ROOT || resolved.startsWith(ROOT + path.sep), `symlink escapes repository: ${path.relative(ROOT, file)}`);
      }
    }
  });

  test("public files have no absolute user home paths or obvious secrets", () => {
    const sensitiveNames = new Set([".env", ".env.local", "credentials.json", "secrets.json", "auth.json"]);
    for (const { file, entry } of walk()) {
      const relative = path.relative(ROOT, file);
      assert.ok(!sensitiveNames.has(entry.name.toLowerCase()), `private configuration file in ${relative}`);
      if (!fs.statSync(file).isFile()) continue;
      const content = fs.readFileSync(file).toString("utf8");
      assert.deepEqual(findPublicFileViolations(content), [], `public file contains a disallowed value: ${relative}`);
    }
  });

  test("public-file scanner rejects a non-example credential after the AWS example", (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "awb-public-layout-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "public-example.txt");
    const syntheticCredential = `AKIA${randomBytes(8).toString("hex").toUpperCase()}`;
    fs.writeFileSync(file, `${[...AWS_SIGV4_EXAMPLE_CREDENTIALS][0]} ${syntheticCredential}`);

    const violations = findPublicFileViolations(fs.readFileSync(file, "utf8"));
    assert.equal(violations.length, 1, "one disallowed value should be rejected");
    assert.equal(violations[0], "credential-like value");
  });

  test("license and install instructions are present", () => {
    const license = fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8");
    assert.ok(license.includes("MIT License"));
    assert.ok(license.includes("Copyright (c) 2026 agent-workbench contributors"));
    const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    assert.ok(readme.includes("npm install -g @onsager/awb"));
    assert.ok(readme.includes("awb setup"));
    const reference = fs.readFileSync(path.join(ROOT, "docs/reference.md"), "utf8");
    assert.ok(reference.includes("npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill '*' -y"));
    assert.ok(reference.includes("npx skills update -g -y"));
    assert.ok(reference.includes("remain separate and private"));
  });
});
