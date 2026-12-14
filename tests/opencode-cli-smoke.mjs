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
const probe = path.join(cwd, "write-probe.txt");
const readProbe = path.join(cwd, "read-probe.txt");
const readContent = "awb-offline-read-probe";
const writeContent = "awb-offline-write-probe";
let writeRequests = 0;

// The CLI streams a real tool turn against a local OpenAI-compatible fixture. No account or model is contacted.
const server = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    response.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const part of request) body += part;
  const { tools, messages } = JSON.parse(body);
  const offered = new Set(tools?.map((tool) => tool.function?.name));
  const produceTools = offered.has("write") && offered.has("read") && !messages.some((item) => item.role === "tool");
  const chunk = (delta, finish_reason, usage) => ({
    id: "chatcmpl-awb", object: "chat.completion.chunk", created: 1, model: "fixture",
    choices: [{ index: 0, delta, finish_reason }], usage,
  });
  const toolCall = (index, name, args) => ({
    index, id: `call_awb_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) },
  });
  const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
  const chunks = produceTools ? [
    chunk({ role: "assistant", tool_calls: [
      toolCall(0, "write", { path: probe, content: writeContent }),
      toolCall(1, "read", { path: readProbe }),
    ] }, null),
    chunk({}, "tool_calls", usage),
  ] : [chunk({ role: "assistant", content: "Fixture finished." }, null), chunk({}, "stop", usage)];
  if (produceTools) writeRequests++;
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const item of chunks) response.write(`data: ${JSON.stringify(item)}\n\n`);
  response.end("data: [DONE]\n\n");
});

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  fs.mkdirSync(cwd);
  fs.mkdirSync(configDir);
  fs.writeFileSync(readProbe, readContent);
  const configFile = path.join(configDir, "opencode.jsonc");
  const config = {
    experimental: { full_codemode: false },
    permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "execute", resource: "*", effect: "deny" }],
    providers: {
      fixture: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture" },
        models: { fixture: { capabilities: { tools: true }, limit: { context: 32000, output: 1024 } } },
      },
    },
  };
  const contents = `// OpenCode CLI fixture\n${JSON.stringify(config, null, 2)}\n`;
  fs.writeFileSync(configFile, contents);
  // Start a private server with an empty config, data, and credential environment.
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: path.join(root, "xdg"),
    XDG_DATA_HOME: path.join(root, "data"), XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: state,
    OPENCODE_CONFIG_DIR: configDir, AGENT_WORKBENCH_STATE_HOME: state,
  };
  const options = { cwd, env, timeout: 90000, killSignal: "SIGKILL" };
  const manage = (...args) => execFileSync(process.execPath, [installer, ...args], options);
  const version = await run(cli, ["--version"], options);
  assert.equal(version.stdout.trim(), "opencode v2.5.1");

  const pluginFile = path.join(configDir, "plugins", "agent-workbench-policy.ts");
  async function verifyTurn(policyInstalled) {
    const privateEnv = { ...env, OPENCODE_PASSWORD: randomBytes(32).toString("hex") };
    // Use the same stdio lease as --standalone, keeping this private server alive for both commands.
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
      const command = (args) => run(cli, args, { ...options, env: privateEnv })
        .catch(() => assert.fail(`OpenCode ${args[0]} command failed`));
      const { stdout } = await command(["run", "--server", address[1], "--auto", "--model", "fixture/fixture",
        "--title", "AWB fixture", "--format", "json", "Run the fixture tools."]);
      assert.equal(writeRequests, policyInstalled ? 1 : 2, "Expected the fixture to request the write once per turn");
      if (policyInstalled) {
        assert.ok(stdout.includes("Read-only Workers cannot edit"), "OpenCode did not report the AWB write denial");
        assert.equal(fs.existsSync(probe), false, "The denied write created the probe");
        assert.ok(stdout.includes(readContent), "OpenCode did not return the read probe");
      } else {
        assert.ok(fs.existsSync(probe) && fs.readFileSync(probe, "utf8").trimEnd() === writeContent,
          "The same write did not produce the expected probe after uninstall");
      }

      // The completed tool turn exercises the hooks. A cold inventory can precede plugin activation.
      const { stdout: listing } = await command(["plugin", "list", "--server", address[1], "--builtin"]);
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
  await verifyTurn(true);

  const invocations = path.join(state, "agent-workbench", "invocations");
  const log = fs.readdirSync(invocations).map((name) => fs.readFileSync(path.join(invocations, name), "utf8")).join("");
  assert.ok(log.length > 0);
  const rows = log.trim().split("\n").map(JSON.parse);
  const denied = rows.find((row) => row.tool === "write" && row.hook_event === "PreToolUse");
  const observed = rows.find((row) => row.tool === "read" && row.hook_event === "PostToolUse");
  assert.equal(denied?.outcome, "block");
  assert.equal(denied.harness, "opencode");
  assert.match(denied.harness_session_id, /^ses_/);
  assert.equal(observed?.harness_session_id, denied.harness_session_id);
  assert.equal(denied.call_id, "call_awb_write");
  assert.equal(observed.call_id, "call_awb_read");
  assert.ok(!log.includes(readContent) && !log.includes(writeContent));

  manage("uninstall");
  assert.equal(fs.existsSync(pluginFile), false, "AWB left the OpenCode policy file installed");
  assert.equal(fs.readFileSync(configFile, "utf8"), contents);
  await verifyTurn(false);
  console.log("OpenCode 2.5.1 loaded AWB, denied the write without side effects, returned the read and allowed the probe after opt-out.");
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
}
