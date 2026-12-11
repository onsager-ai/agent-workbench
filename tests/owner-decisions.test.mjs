import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "../skills/workbench-setup/vendor/yaml/index.js";

const workflow = parse(readFileSync(new URL("../.github/workflows/owner-decisions.yml", import.meta.url), "utf8"));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const check = new AsyncFunction("github", "context", "core", workflow.jobs.record.steps[0].with.script);

const files = [
  ["package.json", '  "version": "0.1.0",', '  "version": "0.1.1",'],
  ["skills/workbench-setup/scripts/workbench.mjs", 'export const RELEASE = "0.1.0";', 'export const RELEASE = "0.1.1";'],
].map(([filename, before, after]) => ({
  filename, status: "modified", additions: 1, deletions: 1,
  patch: `@@ -1 +1 @@\n-${before}\n+${after}`,
}));

function releaseDiff(modeChanged = false) {
  return files.map(({ filename, patch }, index) => {
    const header = modeChanged && index === 0
      ? "old mode 100755\nnew mode 100644\nindex abc1234..def5678"
      : "index abc1234..def5678 100644";
    return `diff --git a/${filename} b/${filename}\n${header}\n--- a/${filename}\n+++ b/${filename}\n${patch}\n`;
  }).join("");
}

async function failuresFor(diff, body = "") {
  const pulls = {
    get: async ({ mediaType }) => {
      if (!mediaType) return { data: { body, changed_files: files.length } };
      assert.deepEqual(mediaType, { format: "diff" });
      if (diff instanceof Error) throw diff;
      return { data: diff };
    },
    listFiles: () => {},
  };
  const failures = [];
  await check({ rest: { pulls }, paginate: async () => files },
    { repo: { owner: "example", repo: "example" }, payload: { pull_request: { number: 1 } } },
    { setFailed: (message) => failures.push(message) });
  return failures;
}

test("a release bump with unchanged file modes is exempt from the decision record", async () => {
  assert.deepEqual(await failuresFor(releaseDiff()), []);
});

test("a release bump with a file mode change requires a decision record", async () => {
  const diff = releaseDiff(true);
  assert.match((await failuresFor(diff)).join("\n"), /Owner decisions:/);
  assert.deepEqual(await failuresFor(diff, "Owner decisions: none"), []);
});

test("a release bump requires a decision record when the raw diff cannot be verified", async () => {
  for (const diff of [new Error("diff unavailable"), {}, "", releaseDiff().replace("index ", "unexpected header ")]) {
    assert.match((await failuresFor(diff)).join("\n"), /Owner decisions:/);
  }
});

test("a decision record accepts HTTPS links and valid recording dates", async () => {
  const link = "Owner decisions: change approval process [owner approval](https://example.com/decision)";
  const recorded = "Owner decisions: drop the old process (recorded 2024-02-29)";
  for (const body of [link, recorded, `${link}\n${recorded}`]) {
    assert.deepEqual(await failuresFor(releaseDiff(true), body), []);
  }
});

test("a decision record rejects unsupported references and mixed none lines", async () => {
  const link = "Owner decisions: change approval process [owner approval](https://example.com/decision)";
  for (const body of [
    link.replace("https://", "t3-thread://"),
    link.replace("https://", "http://"),
    "Owner decisions: change approval process",
    "Owner decisions: change [owner approval](https://example.com/decision)",
    "Owner decisions: change (recorded 2026-12-11)",
    "Owner decisions: drop old process (recorded 2026-2-09)",
    "Owner decisions: drop old process (recorded 2026-02-29)",
    "Owner decisions: drop old process (recorded 2026-02-30)",
    "Owner decisions: drop old process (recorded 2026-04-31)",
    "Owner decisions: drop old process (recorded 2026-13-01)",
    `Owner decisions: none\n${link}`,
  ]) {
    const [failure] = await failuresFor(releaseDiff(true), body);
    assert.match(failure, /Owner decisions:/, body);
  }
});

test("a decision record ignores fenced and indented code", async () => {
  for (const body of [
    "```\nOwner decisions: none\n```",
    "~~~markdown\nOwner decisions: none\n~~~",
    "````\n```\nOwner decisions: none\n````",
    "~~~\n```\nOwner decisions: none\n~~~",
    "```\nOwner decisions: none",
    "    Owner decisions: none",
  ]) {
    const [failure] = await failuresFor(releaseDiff(true), body);
    assert.match(failure, /Owner decisions:/, body);
  }
});

test("a decision record can appear alongside a fenced block", async () => {
  const body = "  ~~~markdown\r\nOwner decisions: example\r\n  ~~~~\r\n   Owner decisions: none  ";
  assert.deepEqual(await failuresFor(releaseDiff(true), body), []);
});

test("a decision record ignores lines inside closed and unclosed HTML comments", async () => {
  for (const body of [
    "<!--\nOwner decisions: none\n-->",
    "<!--\nOwner decisions: none",
    "<!-- a --> <!-- b\nOwner decisions: none",
  ]) {
    const [failure] = await failuresFor(releaseDiff(true), body);
    assert.match(failure, /Owner decisions:/, body);
  }
});

test("a decision record accepts visible lines alongside HTML comments", async () => {
  for (const body of [
    "<!--\nOwner decisions: example\n-->\nOwner decisions: none",
    "Owner decisions: none\n<!--\nOwner decisions: example",
  ]) {
    assert.deepEqual(await failuresFor(releaseDiff(true), body), [], body);
  }
});
