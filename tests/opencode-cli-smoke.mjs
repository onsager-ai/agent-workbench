import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const cli = path.resolve(process.argv[2]);
const installer = fileURLToPath(new URL("../skills/orchestrate-harnesses/scripts/opencode-policy-install.mjs", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "awb-opencode-cli-"));
const cwd = path.join(root, "project");
const configDir = path.join(root, "config");
const state = path.join(root, "state");
const gitDirectory = path.join(cwd, "local-git");
const probe = path.join(cwd, "write-probe.txt");
const readProbe = path.join(cwd, "read-probe.txt");
const shellProbe = path.join(cwd, "shell-probe.txt");
const missingProbe = "missing-file.txt";
const readContent = "awb-offline-read-probe";
const writeContent = "awb-offline-write-probe";
const shellContent = "awb-offline-shell-probe";
const editContent = "awb-offline-edit-probe";
const patchContent = "awb-offline-patch-probe";
const allowedOutput = "awb-offline-shell-result";
const editDenial = "Read-only Workers cannot edit";
const reviewerRule = "read-only-worker";
const write = { name: "write", args: { path: probe, content: writeContent } };
const reads = {
  read: { name: "read", args: { path: readProbe }, output: readContent, post: true },
  missing_read: { name: "read", args: { path: missingProbe }, error: `File not found: ${missingProbe}`, post: true },
};
const turns = {
  fixture: {
    ...reads,
    write: { ...write, error: editDenial, rule: reviewerRule },
    edit: {
      name: "edit", args: { path: readProbe, oldString: readContent, newString: editContent },
      error: editDenial, rule: reviewerRule,
    },
    shell_write: {
      name: "shell", args: { command: `printf '%s' ${shellContent} > shell-probe.txt`, workdir: cwd },
      error: "AWB OpenCode reviewers cannot run shell commands", rule: reviewerRule,
    },
  },
  // OpenCode exposes patch instead of edit and write on its GPT-5 model route.
  "gpt-5-fixture": {
    patch: {
      name: "patch",
      args: { patchText: [
        "*** Begin Patch", "*** Update File: read-probe.txt", "@@", `-${readContent}`, `+${patchContent}`,
        "*** End Patch", "",
      ].join("\n") },
      error: editDenial, rule: reviewerRule,
    },
  },
  "fixture-default": {
    protected_reset: {
      name: "shell", args: { command: "git reset --mixed HEAD", workdir: gitDirectory },
      error: "This Git operation could discard work or rewrite protected history", rule: "protected-branch-reset",
    },
    allowed_shell: {
      name: "shell", args: { command: `printf '%s' ${allowedOutput}`, workdir: cwd },
      output: allowedOutput, pre: true, post: true,
    },
  },
  "fixture-opt-out": { ...reads, write },
};
const requests = new Map();
const callID = (key) => `call_awb_${key}`;

// The CLI streams a real tool turn against a local OpenAI-compatible fixture. No account or model is contacted.
const server = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    response.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const part of request) body += part;
  const { model, tools, messages } = JSON.parse(body);
  const offered = new Map(tools?.filter((tool) => tool.type === "function").map((tool) =>
    [tool.function.name, tool.function.parameters]));
  const calls = Object.entries(turns[model] ?? {});
  const firstRequest = calls.length > 0 && tools?.length > 0 && !messages.some((item) => item.role === "tool");
  let produceTools = false;
  if (firstRequest) {
    const missing = calls.filter(([, { name }]) => !offered.has(name)).map(([key]) => key);
    const invalid = calls.filter(([, { name, args }]) => {
      if (!offered.has(name)) return false;
      const schema = offered.get(name);
      return (schema?.required ?? []).some((key) => !Object.hasOwn(args, key)) ||
        Object.entries(args).some(([key, value]) => schema?.properties?.[key]?.type !== typeof value);
    }).map(([key]) => key);
    requests.set(model, { count: (requests.get(model)?.count ?? 0) + 1, missing, invalid });
    produceTools = missing.length === 0 && invalid.length === 0;
  }
  const chunk = (delta, finish_reason, usage) => ({
    id: "chatcmpl-awb", object: "chat.completion.chunk", created: 1, model,
    choices: [{ index: 0, delta, finish_reason }], usage,
  });
  const toolCall = ([key, { name, args }], index) => ({
    index, id: callID(key), type: "function", function: { name, arguments: JSON.stringify(args) },
  });
  const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
  const chunks = produceTools ? [
    chunk({ role: "assistant", tool_calls: calls.map(toolCall) }, null),
    chunk({}, "tool_calls", usage),
  ] : [chunk({ role: "assistant", content: "Fixture finished." }, null), chunk({}, "stop", usage)];
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const item of chunks) response.write(`data: ${JSON.stringify(item)}\n\n`);
  response.end("data: [DONE]\n\n");
});

function readAudit(stream) {
  const directory = path.join(state, "agent-workbench", stream);
  return fs.readdirSync(directory).flatMap((name) =>
    fs.readFileSync(path.join(directory, name), "utf8").trim().split("\n").map(JSON.parse));
}

async function verifyTurn(command, model, installed = true) {
  const { stdout } = await command(["run"], "--auto", "--model", `fixture/${model}`,
    "--title", "AWB fixture", "--format", "json", "Run the fixture tools.");
  const request = requests.get(model);
  assert.ok(request?.count === 1, `Expected one tool request for ${model}`);
  assert.ok(!request.missing.length, `${model} did not offer these fixture calls: ${request.missing.join(", ")}`);
  assert.ok(!request.invalid.length, `${model} advertised different arguments for: ${request.invalid.join(", ")}`);
  const results = stdout.trim().split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.type === "tool_use");
  const session = results[0]?.sessionID;
  assert.ok(/^ses_/.test(session), `No native session ID in the ${model} tool results`);
  const invocations = readAudit("invocations").filter((row) => row.harness === "opencode" && row.harness_session_id === session);
  const denials = readAudit("denials");
  if (!installed) assert.equal(invocations.length, 0, "The uninstalled bridge still recorded invocations");
  const parts = new Map();
  for (const [key, expected] of Object.entries(turns[model])) {
    const id = callID(key);
    const event = results.find(({ part }) => part.id === id);
    assert.ok(event?.sessionID === session && event?.part.tool === expected.name,
      `OpenCode did not return the ${model} ${key} result with its fixture call ID`);
    const result = event.part.state;
    parts.set(key, result);
    if (expected.error) {
      assert.ok(result.status === "error" && result.error?.includes(expected.error), `Unexpected ${model} ${key} error`);
    } else {
      assert.ok(result.status === "completed", `OpenCode did not complete the ${model} ${key} call`);
      if (expected.output) {
        assert.ok(result.output?.includes(expected.output), `Unexpected ${model} ${key} output`);
      }
    }
    if (!installed) continue;
    const audit = (phase, outcome) => {
      const row = invocations.find((row) =>
        row.call_id === id && row.tool === expected.name && row.hook_event === phase && row.outcome === outcome);
      assert.ok(row, `Missing ${phase} ${outcome} audit for ${model} ${key}`);
      return row;
    };
    if (expected.rule) {
      const block = audit("PreToolUse", "block");
      const denied = denials.some((row) =>
        row.invocation_id === block.invocation_id && row.harness === "opencode" && row.harness_session_id === session &&
        row.call_id === id && row.tool === expected.name && row.hook_event === "PreToolUse" &&
        row.group === "hard" && row.outcome === "block" && row.rule === expected.rule);
      assert.ok(denied, `Missing ${expected.rule} denial for ${model} ${key}`);
    }
    if (expected.pre) audit("PreToolUse", "allow");
    if (expected.post) audit("PostToolUse", "observed");
  }
  return parts;
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  fs.mkdirSync(cwd);
  fs.mkdirSync(configDir);
  fs.writeFileSync(readProbe, readContent + "\n");
  const configFile = path.join(configDir, "opencode.jsonc");
  const config = {
    experimental: { full_codemode: false },
    permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "execute", resource: "*", effect: "deny" }],
    providers: {
      fixture: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture" },
        models: Object.fromEntries(Object.keys(turns).map((name) =>
          [name, { capabilities: { tools: true }, limit: { context: 32000, output: 1024 } }])),
      },
    },
  };
  const contents = `// OpenCode CLI fixture\n${JSON.stringify(config, null, 2)}\n`;
  fs.writeFileSync(configFile, contents);
  // Start a private server with an empty config, data, and credential environment.
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: path.join(root, "xdg"),
    XDG_DATA_HOME: path.join(root, "data"), XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: state,
    OPENCODE_CONFIG_DIR: configDir, AGENT_WORKBENCH_STATE_HOME: state, GIT_CONFIG_NOSYSTEM: "1",
  };
  const options = { cwd, env, timeout: 90000, killSignal: "SIGKILL" };
  const manage = (...args) => execFileSync(process.execPath, [installer, ...args], options);
  const version = await run(cli, ["--version"], options);
  assert.equal(version.stdout.trim(), "opencode v2.5.1");

  const pluginFile = path.join(configDir, "plugins", "agent-workbench-policy.ts");
  async function withServer(policyInstalled, verify) {
    const privateEnv = { ...env, OPENCODE_PASSWORD: randomBytes(32).toString("hex") };
    // Use the same stdio lease as --standalone, keeping one private server alive through the inventory check.
    const serving = run(cli, ["serve", "--stdio", "--port", "0"], {
      ...options,
      env: { ...privateEnv, OPENCODE_PRINT_LOGS: "1", OPENCODE_LOG_LEVEL: "DEBUG" },
      timeout: 3 * options.timeout,
    });
    const { child } = serving;
    const stopped = serving.catch(({ stderr = "" }) => ({ stderr }));
    const output = createInterface({ input: child.stdout });
    try {
      const ready = await Promise.race([
        once(output, "line", { signal: AbortSignal.timeout(options.timeout) }).then(([line]) => line),
        stopped.then(() => ""),
      ]);
      const address = /^\{"url":"(http:\/\/127\.0\.0\.1:\d+)"\}$/.exec(ready);
      assert.ok(address, "OpenCode did not report its private loopback server URL");
      const command = (verb, ...args) =>
        run(cli, [...verb, "--server", address[1], ...args], { ...options, env: privateEnv })
          .catch(() => assert.fail(`OpenCode ${verb.join(" ")} command failed`));
      await verify(command);

      // The completed tool turn exercises the hooks. A cold inventory can precede plugin activation.
      const { stdout: listing } = await command(["plugin", "list"], "--builtin");
      assert.equal(/^agent-workbench\.policy\s/m.test(listing), policyInstalled, [
        "Unexpected AWB policy plugin inventory after the tool turn",
        `built-in plugins listed=${/^opencode\./m.test(listing)}`,
        `fixture source listed=${listing.includes(pluginFile)}`,
      ].join(", "));
    } catch (error) {
      child.stdin.destroy();
      const { stderr } = await stopped;
      const lines = stderr.split("\n");
      const logged = (event, target) => lines.some((line) => line.includes(event) && line.includes(target));
      // Report fixed labels and booleans. OpenCode can include paths and causes in its logs.
      assert.fail([
        error.name === "AssertionError" ? error.message : "OpenCode smoke command did not complete",
        `plugin file exists=${fs.existsSync(pluginFile)}`,
        `module load started=${logged('msg="loading plugin"', pluginFile)}`,
        `module load failed=${logged('message="failed to load plugin"', pluginFile)}`,
        `plugin setup failed=${logged('message="failed to load plugin"', "plugin.id=agent-workbench.policy")}`,
        `fixture config diagnostics=${logged('message="configuration normalization diagnostic"', configFile)}`,
      ].join(", "));
    } finally {
      output.close();
      child.stdin.destroy();
      await stopped;
    }
  }

  manage("install", "--reviewer");
  assert.ok(fs.existsSync(pluginFile), "AWB did not install the OpenCode policy file");
  assert.ok(/^\/\/ Agent Workbench managed OpenCode plugin sha256=[a-f0-9]{64}\n/.test(fs.readFileSync(pluginFile, "utf8")),
    "The installed OpenCode policy file is missing the AWB managed marker");
  const checkSentinel = () => assert.ok(fs.readFileSync(readProbe, "utf8") === readContent + "\n",
    "The reviewer sentinel changed");
  let reviewerReadError;
  await withServer(true, async (command) => {
    const results = await verifyTurn(command, "fixture");
    reviewerReadError = results.get("missing_read").error;
    assert.equal(fs.existsSync(probe), false, "The denied write created the probe");
    assert.equal(fs.existsSync(shellProbe), false, "The denied shell call created the probe");
    checkSentinel();
    await verifyTurn(command, "gpt-5-fixture");
    checkSentinel();
  });

  manage("uninstall");
  manage("install");
  fs.mkdirSync(gitDirectory);
  const git = (...args) => execFileSync("git", args, { ...options, cwd: gitDirectory, encoding: "utf8", stdio: "pipe" });
  // A reset can only unstage this disposable local file, even if the policy regresses.
  git("init", "--quiet", "--initial-branch=main", "--template=");
  git("-c", "user.name=AWB Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture");
  const gitProbe = path.join(gitDirectory, "staged-probe.txt");
  fs.writeFileSync(gitProbe, "local fixture\n");
  git("add", "staged-probe.txt");
  assert.ok(git("status", "--porcelain") === "A  staged-probe.txt\n", "Expected a staged Git probe");
  await withServer(true, async (command) => {
    await verifyTurn(command, "fixture-default");
    assert.ok(git("status", "--porcelain") === "A  staged-probe.txt\n", "The denied Git reset changed the index");
    assert.ok(fs.readFileSync(gitProbe, "utf8") === "local fixture\n", "The Git sentinel changed");
  });

  const audit = JSON.stringify([readAudit("invocations"), readAudit("denials")]);
  for (const privateValue of [readContent, writeContent, shellContent, editContent, patchContent, allowedOutput,
    missingProbe, "git reset --mixed HEAD"]) {
    assert.ok(!audit.includes(privateValue), "The audit contains fixture input, output, or error text");
  }

  manage("uninstall");
  assert.equal(fs.existsSync(pluginFile), false, "AWB left the OpenCode policy file installed");
  assert.equal(fs.readFileSync(configFile, "utf8"), contents);
  await withServer(false, async (command) => {
    const results = await verifyTurn(command, "fixture-opt-out", false);
    assert.ok(results.get("missing_read").error === reviewerReadError, "The bridge changed the native read error");
    assert.ok(fs.existsSync(probe) && fs.readFileSync(probe, "utf8").trimEnd() === writeContent,
      "The same write did not produce the expected probe after uninstall");
  });
  console.log("OpenCode 2.5.1 verified reviewer denials, default shell decisions, native read results and errors, and opt-out.");
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
}
