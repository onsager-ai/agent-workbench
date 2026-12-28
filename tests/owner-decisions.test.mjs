import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "../skills/workbench-setup/vendor/yaml/index.js";

const workflow = parse(readFileSync(new URL("../.github/workflows/owner-decisions.yml", import.meta.url), "utf8"));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const check = new AsyncFunction("github", "context", "core", workflow.jobs.record.steps[0].with.script);

async function failuresFor(body = "", files = [{ filename: "crates/policy/src/engine.rs" }]) {
  const pulls = {
    get: async () => ({ data: { body, changed_files: files.length } }),
    listFiles: () => {},
  };
  const failures = [];
  await check({ rest: { pulls }, paginate: async () => files },
    { repo: { owner: "example", repo: "example" }, payload: { pull_request: { number: 1 } } },
    { setFailed: (message) => failures.push(message) });
  return failures;
}

test("native policies, schemas and renamed policy files need a decision record", async () => {
  for (const file of [
    { filename: "crates/policy/src/engine.rs" },
    { filename: "crates/hooks/src/identity/message.rs" },
    { filename: "crates/schema/awb.schema.json" },
    { filename: "crates/resources/catalog.json" },
    { filename: "agents.yml" },
    { filename: "archive.txt", previous_filename: "skills/workbench-setup/scripts/workbench.mjs" },
  ]) {
    assert.match((await failuresFor("", [file])).join("\n"), /Owner decisions:/);
    assert.deepEqual(await failuresFor("Owner decisions: none", [file]), []);
  }
});

test("repository policy config requires a decision on either side of a rename", async () => {
  for (const path of [".awb/config.yml", ".awb.yml"]) {
    for (const file of [
      { filename: path },
      { filename: path, previous_filename: "settings.yml" },
      { filename: "settings.yml", previous_filename: path },
    ]) {
      assert.match((await failuresFor("", [file])).join("\n"), /Owner decisions:/);
      assert.deepEqual(await failuresFor("Owner decisions: none", [file]), []);
    }
  }
  assert.deepEqual(await failuresFor("", [{ filename: "config.yml" }]), []);
});

test("an npm version bump alone does not change policy", async () => {
  assert.deepEqual(await failuresFor("", [{ filename: "package.json" }]), []);
});

test("a decision record accepts HTTPS links and valid recording dates", async () => {
  const link = "Owner decisions: change approval process [owner approval](https://example.com/decision)";
  const recorded = "Owner decisions: drop the old process (recorded 2024-02-29)";
  for (const body of [link, recorded, `${link}\n${recorded}`]) {
    assert.deepEqual(await failuresFor(body), []);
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
    const [failure] = await failuresFor(body);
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
    const [failure] = await failuresFor(body);
    assert.match(failure, /Owner decisions:/, body);
  }
});

test("a decision record can appear alongside a fenced block", async () => {
  const body = "  ~~~markdown\r\nOwner decisions: example\r\n  ~~~~\r\n   Owner decisions: none  ";
  assert.deepEqual(await failuresFor(body), []);
});

test("a decision record ignores lines inside closed and unclosed HTML comments", async () => {
  for (const body of [
    "<!--\nOwner decisions: none\n-->",
    "<!--\nOwner decisions: none",
    "<!-- a --> <!-- b\nOwner decisions: none",
  ]) {
    const [failure] = await failuresFor(body);
    assert.match(failure, /Owner decisions:/, body);
  }
});

test("a decision record accepts visible lines alongside HTML comments", async () => {
  for (const body of [
    "<!--\nOwner decisions: example\n-->\nOwner decisions: none",
    "Owner decisions: none\n<!--\nOwner decisions: example",
  ]) {
    assert.deepEqual(await failuresFor(body), [], body);
  }
});
