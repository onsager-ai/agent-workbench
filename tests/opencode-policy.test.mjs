import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const scripts = new URL("../skills/orchestrate-harnesses/scripts/", import.meta.url);
const installer = "opencode-policy-install.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "awb opencode "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "settings");
  const target = path.join(config, "plugins", "agent-workbench-policy.ts");
  const run = (args, source = fileURLToPath(scripts), extra = {}) => spawnSync(process.execPath,
    [path.join(source, installer), ...args], {
      encoding: "utf8", env: { ...process.env, OPENCODE_CONFIG_DIR: config, ...extra },
    });
  return { root, config, target, run };
}

async function pluginAt(file, directory) {
  const loader = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@opencode/plugin") {
        return { url: "data:text/javascript,export const Plugin = { define: (plugin) => plugin };", shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    const { default: plugin } = await import(pathToFileURL(file));
    assert.equal(plugin.id, "agent-workbench.policy");
    const hooks = {};
    await plugin.setup({ location: { directory }, tool: { hook: (name, callback) => { hooks[name] = callback; } } });
    return hooks;
  } finally {
    loader.deregister();
  }
}

function installFixture(f, ...args) {
  const result = f.run(["install", ...args]);
  assert.equal(result.status, 0, result.stderr);
}

function stateFor(t, root) {
  const previous = process.env.AGENT_WORKBENCH_STATE_HOME;
  process.env.AGENT_WORKBENCH_STATE_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_WORKBENCH_STATE_HOME;
    else process.env.AGENT_WORKBENCH_STATE_HOME = previous;
  });
}

function readRows(root, stream) {
  const directory = path.join(root, "agent-workbench", stream);
  return fs.readdirSync(directory).sort().flatMap((file) =>
    fs.readFileSync(path.join(directory, file), "utf8").trim().split("\n").map(JSON.parse));
}

test("OpenCode installation preserves other config and edited or foreign plugin files", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.target), { recursive: true });
  const config = path.join(f.config, "opencode.jsonc");
  const configText = '{\n  // keep formatting and comments\n  "plugins": [],\n}\n';
  const peer = path.join(path.dirname(f.target), "another-plugin.ts");
  fs.writeFileSync(config, configText);
  fs.writeFileSync(peer, "other plugin\n");
  assert.equal(f.run(["uninstall"]).status, 0);
  fs.writeFileSync(f.target, "foreign\n");
  assert.equal(f.run(["install"]).status, 1);
  assert.equal(f.run(["uninstall"]).status, 1);
  assert.equal(fs.readFileSync(f.target, "utf8"), "foreign\n");
  fs.unlinkSync(f.target);

  installFixture(f, "--reviewer");
  const installed = fs.readFileSync(f.target, "utf8");
  installFixture(f, "--reviewer");
  assert.equal(f.run(["install"]).status, 1);
  assert.equal(fs.readFileSync(f.target, "utf8"), installed);
  fs.appendFileSync(f.target, "// local edits\n");
  assert.equal(f.run(["uninstall"]).status, 1);
  assert.match(fs.readFileSync(f.target, "utf8"), /local edits/);

  fs.writeFileSync(f.target, installed);
  assert.equal(f.run(["uninstall"]).status, 0);
  assert.equal(f.run(["uninstall"]).status, 0);
  assert.equal(fs.existsSync(f.target), false);
  assert.equal(fs.readFileSync(config, "utf8"), configText);
  assert.equal(fs.readFileSync(peer, "utf8"), "other plugin\n");

  const xdg = path.join(f.root, "xdg");
  assert.equal(f.run(["install"], undefined, { OPENCODE_CONFIG_DIR: "", XDG_CONFIG_HOME: xdg }).status, 0);
  assert.equal(fs.existsSync(path.join(xdg, "opencode", "plugins", path.basename(f.target))), true);
});

test("reviewer bridge denies native mutations and preserves result, error and native audit IDs", async (t) => {
  const f = fixture(t);
  stateFor(t, f.root);
  installFixture(f, "--reviewer");
  const { "execute.before": before, "execute.after": after } = await pluginAt(f.target, f.root);
  const kept = path.join(f.root, "existing.txt");
  const absent = path.join(f.root, "absent.txt");
  fs.writeFileSync(kept, "original");
  const sessionID = "ses_reviewer";
  for (const tool of ["write", "edit", "patch", "shell"]) {
    const input = { path: kept, content: "private-input", patchText: "private-patch", command: "private-command" };
    const execute = async () => {
      await before({ tool, sessionID, id: `call_${tool}`, input });
      fs.writeFileSync(kept, "changed");
      fs.writeFileSync(absent, "created");
    };
    await assert.rejects(execute, /Read-only Workers cannot edit|reviewers cannot run shell/);
  }
  assert.equal(fs.readFileSync(kept, "utf8"), "original");
  assert.equal(fs.existsSync(absent), false);

  const read = { tool: "read", sessionID, id: "call_read", input: { path: "private-path" } };
  await before(read);
  const result = Object.freeze({ content: "private-result" });
  const error = new Error("private-error");
  const completed = Object.freeze({ ...read, status: "completed", result });
  const failed = Object.freeze({ ...read, id: "call_failed_read", status: "error", error });
  await after(completed);
  await after(failed);
  assert.strictEqual(completed.result, result);
  assert.strictEqual(failed.error, error);

  const invocations = readRows(f.root, "invocations");
  assert.deepEqual(invocations.map(({ harness, harness_session_id, call_id, hook_event, outcome }) =>
    [harness, harness_session_id, call_id, hook_event, outcome]), [
    ...["write", "edit", "patch", "shell"].map((name) => ["opencode", sessionID, `call_${name}`, "PreToolUse", "block"]),
    ["opencode", sessionID, "call_read", "PostToolUse", "observed"],
    ["opencode", sessionID, "call_failed_read", "PostToolUse", "observed"],
  ]);
  const denials = readRows(f.root, "denials");
  assert.deepEqual(denials.map(({ rule }) => rule), Array(4).fill("read-only-worker"));
  assert.doesNotMatch(JSON.stringify([invocations, denials]), /private-|existing\.txt/);
});

test("local shell bridge delegates Git checks and fails closed on invalid arguments", async (t) => {
  const f = fixture(t);
  stateFor(t, f.root);
  installFixture(f);
  const { "execute.before": before } = await pluginAt(f.target, f.root);
  const shell = { tool: "shell", sessionID: "ses_local", id: "call_shell" };
  await before({ ...shell, input: { command: "git status" } });
  await assert.rejects(before({ ...shell, input: { command: "git push origin HEAD:main" } }), /task branch/);
  await assert.rejects(before({ ...shell, input: { command: "git status", workdir: {} } }), /could not verify/);
  await assert.rejects(before({ ...shell, input: { command: "x".repeat(256 * 1024 + 1) } }), /could not verify/);
  await before({ ...shell, tool: "write", input: { content: "ordinary-mode-content" } });
});

test("covered calls fail closed and completed calls survive child errors, bad output and timeout", async (t) => {
  const f = fixture(t);
  for (const file of [installer, "opencode-policy.ts"]) fs.copyFileSync(new URL(file, scripts), path.join(f.root, file));
  const hook = path.join(f.root, "policy-hook.mjs");
  fs.writeFileSync(hook, "");
  assert.equal(f.run(["install"], f.root).status, 0);
  const { "execute.before": before, "execute.after": after } = await pluginAt(f.target, f.root);
  const event = { tool: "shell", sessionID: "ses_failure", id: "call_failure", input: { command: "pwd" } };
  for (const source of [
    'process.stderr.write("private-stderr"); process.exitCode = 1;',
    'process.stdout.write("private-malformed-output");',
    'process.stdout.write("x".repeat(32 * 1024));',
    'setInterval(() => {}, 1000);',
  ]) {
    fs.writeFileSync(hook, source);
    await assert.rejects(before(event), { message: "Agent Workbench could not verify this OpenCode tool call." });
  }
  fs.unlinkSync(hook);
  await assert.rejects(before(event), /could not verify/);
  await after(Object.freeze({ ...event, status: "error", error: new Error("original error") }));
});
