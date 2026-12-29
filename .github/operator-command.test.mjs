import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { referenceModule, referenceRoot, retiredIds } from "./js-reference.mjs";

const windows = process.platform === "win32";
const reference = referenceRoot();
const { shellSplit } = await referenceModule("skills/workbench-setup/scripts/cli.mjs");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-operator-policy-")));
const home = path.join(root, "isolated home");
const workspace = path.join(root, "workspace");
const skills = path.join(home, ".agents/skills");
const state = path.join(home, ".local/state/agent-workbench");
const cli = path.join(reference, "bin/awb.mjs");
const native = process.env.AWB_NATIVE_CLI && path.resolve(process.env.AWB_NATIVE_CLI);
const scripts = path.join(skills, "workbench-setup/scripts");
const hookScripts = path.join(skills, "orchestrate-harnesses/scripts");
const agyHooks = path.join(workspace, ".agents/hooks.json");
const codexHooks = path.join(home, ".codex/hooks.json");
const codexSettings = path.join(home, ".codex/config.toml");
const claudeSettings = path.join(home, ".claude/settings.json");
const hosts = ["codex", "claude", "antigravity", "copilot"];
const handlers = {};
const privateMarker = "private-test-input-sentinel";
const approvedSession = (host) => `operator-ci-${host}-manager`;
const env = { ...process.env, HOME: home, USERPROFILE: home };
for (const name of ["AGENT_WORKBENCH_STATE_HOME", "AWB_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NODE_OPTIONS",
  "T3CODE_HOME", "T3CODE_THREAD_ID", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[name];

function run(program, args, options) {
  const result = spawnSync(program, args, { cwd: workspace, env, encoding: "utf8", timeout: 30_000, ...options });
  if (result.error) throw result.error;
  return result;
}

function successful(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

const awb = (...args) => native ? run(native, args) : run(process.execPath, [cli, ...args]);
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function digests() {
  return [codexSettings, codexHooks, claudeSettings, agyHooks, path.join(state, native ? "rust-install.json" : "state.json"), path.join(state, "workers.json"),
    path.join(state, "codex-managers.json"), path.join(state, "antigravity-managers.json"), path.join(state, "exception-claims"),
    path.join(state, "identity-mode.json"),
    path.join(home, ".config/agent-workbench/operator.json"), path.join(home, ".config/agent-workbench/exceptions.yml")]
    .map((file) => fs.existsSync(file) ? hash(fs.readFileSync(file)) : null);
}

function auditBytes(kind) {
  const folder = path.join(state, kind);
  const files = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  return files.sort().map((name) => fs.readFileSync(path.join(folder, name), "utf8")).join("");
}

before(() => {
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.dirname(codexHooks), { recursive: true });
  if (!native) fs.cpSync(path.join(reference, "skills"), skills, { recursive: true });
  successful(run("git", ["init", "--quiet", "-b", "task-branch"]));
  successful(awb("install", "--antigravity", "--workspace", workspace, ...(native ? ["--copilot"] : [])));
  // Install already applies trust. An explicit trust command is idempotent.
  const beforeTrust = digests();
  successful(awb("trust"));
  assert.deepEqual(digests(), beforeTrust, "fixture trust must preserve the installed trust state");

  handlers.codex = json(codexHooks).hooks.PreToolUse.find(({ matcher }) => matcher === "^exec_command$").hooks[0];
  handlers.claude = json(claudeSettings).hooks.PreToolUse.find(({ matcher }) => matcher === ".*").hooks[0];
  handlers.antigravity = json(agyHooks)["agent-workbench"].PreToolUse.find(({ matcher }) =>
    new RegExp(matcher).test("run_command")).hooks[0];
  const copilotConfig = native
    ? json(path.join(workspace, ".github/hooks/agent-workbench.json"))
    : JSON.parse(successful(run(process.execPath, [path.join(hookScripts, "policy-hook.mjs"),
      "--host", "copilot", "--print-config"])));
  handlers.copilot = copilotConfig.hooks.preToolUse[0];
  fs.writeFileSync(path.join(state, "codex-managers.json"), JSON.stringify({ sessions: [approvedSession("codex")] }));
});

after(() => fs.rmSync(root, { force: true, recursive: true }));

function invoke(host, event) {
  const handler = handlers[host];
  const options = { input: JSON.stringify({ cwd: workspace, ...event }) };
  if (handler.args) return run(handler.exec ?? handler.command, handler.args, options);
  if (!windows) return run("/bin/sh", ["-c", handler.command], options);
  if (!native && host === "antigravity") {
    // Registration uses POSIX quoting on Windows too. Decode its argv before running Node.
    const [program, ...args] = shellSplit(handler.command);
    return run(program, args, options);
  }
  return run(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", '"' + handler.command + '"'],
    { ...options, windowsVerbatimArguments: true });
}

function eventFor(host, command, claimedApproval) {
  const prompt = "Manager work approval: Decision 42";
  if (host === "antigravity") return {
    conversationId: "operator-ci", toolCall: { name: "run_command", args: { CommandLine: command } },
    ...(claimedApproval && { lastUserInput: prompt }),
  };
  if (host === "copilot") return {
    sessionId: "operator-ci", toolName: windows ? "powershell" : "bash", toolArgs: JSON.stringify({ command }),
    ...(claimedApproval && { permissionDecision: "allow" }),
  };
  return {
    hook_event_name: "PreToolUse", session_id: claimedApproval ? approvedSession(host) : "operator-ci-worker",
    turn_id: "operator-ci-turn", tool_name: host === "codex" ? "exec_command" : windows ? "PowerShell" : "Bash",
    tool_input: { command },
  };
}

function check(host, { label, command, deny = false, parseError = false, advisory, advisoryText,
  rule = "operator-command", claimedApproval = false, event = eventFor(host, command, claimedApproval) }) {
  const beforeFiles = digests();
  const previousInvocations = auditBytes("invocations");
  const previousRules = auditBytes("denials");
  const result = invoke(host, event);
  const output = successful(result).trim();
  assert.equal(result.stderr, "", label);
  const parsed = output ? JSON.parse(output) : {};
  const permission = host === "antigravity" ? parsed.decision : host === "copilot" ? parsed.permissionDecision
    : parsed.hookSpecificOutput?.permissionDecision;
  if (deny) assert.equal(permission, "deny", label);
  else assert.equal(permission, host === "antigravity" ? "allow" : undefined, label);
  const feedback = parsed.reason ?? parsed.permissionDecisionReason ??
    parsed.hookSpecificOutput?.permissionDecisionReason ?? parsed.hookSpecificOutput?.additionalContext ?? "";
  if (parseError) assert.equal(feedback,
    "Could not verify the AWB command. Use literal AWB arguments and separate npm exec arguments with --.", label);
  if (advisoryText) {
    if (deny || host === "copilot") assert.doesNotMatch(feedback, advisoryText, label);
    else assert.match(feedback, advisoryText, label);
  }
  assert.deepEqual(digests(), beforeFiles, `${label}: settings, setup state and trust content`);

  const invocations = auditBytes("invocations");
  const rules = auditBytes("denials");
  assert.ok(invocations.startsWith(previousInvocations), `${label}: invocation audit is append-only`);
  assert.ok(rules.startsWith(previousRules), `${label}: rule audit is append-only`);
  const receipt = JSON.parse(invocations.slice(previousInvocations.length));
  assert.equal(receipt.harness, host, label);
  assert.equal(receipt.outcome, deny ? "block" : "allow", label);
  const delta = rules.slice(previousRules.length).trim();
  const rows = delta ? delta.split("\n").map((line) => JSON.parse(line)) : [];
  assert.ok(rows.every(({ invocation_id }) => invocation_id === receipt.invocation_id), label);
  assert.deepEqual(rows.filter(({ outcome }) => outcome === "block").map((row) => [row.rule, row.group]),
    deny ? [[rule, "hard"]] : [], label);
  assert.deepEqual(rows.filter(({ rule }) => rule === "operator-command-error").map((row) => [row.outcome, row.decision]),
    parseError ? [["error", undefined]] : [], label);
  if (advisory) assert.ok(rows.some((row) => row.rule === advisory && row.decision === "would-deny"), label);
  assert.doesNotMatch(output + invocations + rules, new RegExp(privateMarker), label);
}

async function acrossHosts(t, cases) {
  for (const host of hosts) await t.test(host, () => {
    for (const { antigravity, ...entry } of cases) {
      check(host, host === "antigravity" && antigravity ? { ...entry, ...antigravity } : entry);
    }
  });
}

test("inventory reads and operator mutations", async (t) => {
  await acrossHosts(t, [
    { label: "list", command: "awb rules list" },
    { label: "show JSON", command: "awb rules show protected-branch-push --json" },
    { label: "dry run", command: "awb rules test --action worker.dispatch --fixture demo --repo ." },
    { label: "rule edit", command: "awb rules set protected-branch-push allow", deny: true, parseError: true },
    { label: "trust", command: "awb trust", deny: true },
    { label: "update", command: "awb update", deny: true },
    { label: "pinned upgrade", command: "awb upgrade --package ./candidate.tgz", deny: true },
    { label: "operator recovery", command: "agent-workbench upgrade --recover", deny: true },
    { label: "reinstall", command: "awb install", deny: true },
    { label: "setup", command: "awb setup", deny: true },
    { label: "uninstall", command: "awb uninstall", deny: true },
  ]);
});

test("aliases and genuine help", async (t) => {
  await acrossHosts(t, [
    { label: "long alias list JSON", command: "agent-workbench rules list --json" },
    { label: "inventory help", command: "agent-workbench help rules" },
    { label: "inventory operation help", command: "awb rules show --help" },
    { label: "rules test help", command: "awb rules test -h" },
    { label: "operator help", command: "agent-workbench update --help" },
    { label: "pinned upgrade help", command: "agent-workbench upgrade --help" },
    { label: "installed runtime help", command: "node ./workbench.mjs trust --help" },
    { label: "long alias mutation", command: "agent-workbench trust", deny: true },
    { label: "installed runtime mutation", command: "node ./workbench.mjs trust", deny: true },
    { label: "help as home value", command: "agent-workbench trust --home --help", deny: true },
    { label: "help as skills command value", command: "awb update --skills-cmd -h", deny: true },
  ]);
});

test("thermal gate preserves operator command policy", async (t) => {
  const thermal = "./.agents/skills/workbench-setup/scripts/thermal";
  await acrossHosts(t, [
    { label: "gated inventory", command: "awb ops thermal gate -- awb rules list" },
    { label: "gated operator mutation", command: "awb ops thermal gate -- awb trust", deny: true },
    { label: "gated operator help with time limit", command: "agent-workbench ops thermal gate --max-seconds 10 -- awb upgrade --help" },
    { label: "gated recovery with time limit", command: "agent-workbench ops thermal gate --max-seconds 10 -- awb upgrade --recover", deny: true },
    ...[
      ["global booleans", "awb --json --verbose --antigravity ops thermal gate"],
      ["separate and inline global values", "awb --home ./fixture --skills-cmd=-h --cwd . ops thermal gate --max-seconds 10"],
      ["workspace value", "awb --workspace=./fixture ops thermal gate"],
      ["known npm package", "npm exec -- @onsager/awb --json ops thermal gate"],
      ["installed script", `${thermal} gate`],
      ["installed script via sh", `/bin/sh ${thermal} gate --max-seconds 10`],
    ].flatMap(([label, gate]) => [
      { label: `${label} read`, command: `${gate} -- awb rules list` },
      { label: `${label} mutation`, command: `${gate} -- awb upgrade --recover`, deny: true },
    ]),
    { label: "unidentified package with an unrelated gated read", command: "npx ./local.tgz --cwd=. ops thermal gate -- pwd" },
    { label: "unidentified package with a gated mutation", command: "npx ./local.tgz --cwd=. ops thermal gate -- awb trust",
      deny: true, parseError: true },
    { label: "unidentified package with a gated policy read", command: "npx ./local.tgz --cwd=. ops thermal gate -- awb rules list",
      deny: true, parseError: true },
    { label: "unverifiable gate limit", command: 'awb --json ops thermal gate --max-seconds "$AWB_FIXTURE_SECONDS" -- awb trust',
      deny: true, parseError: true },
    { label: "unrelated thermal script", command: "sh ./scripts/thermal gate -- awb trust" },
    { label: "gate words as data", command: `printf '%s' ${thermal} gate -- awb trust` },
  ]);
});

test("package targets, npm options, and the argument delimiter", async (t) => {
  await acrossHosts(t, [
    { label: "npx boolean", command: "npx --yes @onsager/awb@latest rules list --json" },
    { label: "npx separate package", command: "npx --package @onsager/awb -- agent-workbench rules list" },
    { label: "npm boolean value and delimiter", command: "npm exec --yes false -- @onsager/awb rules list --json" },
    { label: "npm separate options and delimiter", command: "npm exec --cache ./cache --package @onsager/awb -- awb rules show force-push" },
    { label: "npm help after delimiter", command: "npm exec --package=@onsager/awb -- awb update --help" },
    { label: "npx registry upgrade", command: "npx --yes @onsager/awb@latest setup", deny: true },
    { label: "npm separate prefix option", command: "npm --prefix ./test-prefix install -g @onsager/awb", deny: true },
    { label: "npm explicit AWB launcher with a local archive", command: "npm exec --package ./local.tgz -- awb trust", deny: true, parseError: true },
    { label: "unidentified local archive with AWB operator arguments", command: "npx --yes ./local.tgz trust", deny: true, parseError: true },
    { label: "npm local AWB archive", command: "npm install -g ./onsager-awb-0.3.5.tgz", deny: true },
    { label: "npx local AWB directory", command: "npx --yes ./agent-workbench update", deny: true },
    { label: "unrelated package execution", command: "npx --yes typescript --version" },
    { label: "unrelated local package help", command: "npx ./some-tool.tgz --help" },
  ]);
});

test("malformed and ambiguous protected inputs", async (t) => {
  await acrossHosts(t, [
    { label: "quoted literal", command: "awb rules show 'protected-branch-push'" },
    { label: "missing ID", command: "awb rules show", deny: true, parseError: true },
    { label: "unterminated quotation", command: `awb rules show '${privateMarker}`, deny: true, parseError: true },
    { label: "unknown npm option", command: `npm exec --unknown ${privateMarker} -- @onsager/awb rules list`, deny: true, parseError: true },
    { label: "npx boolean next word is ambiguous", command: "npx --yes false @onsager/awb update", deny: true, parseError: true },
    { label: "npm option consumes help", command: "npm exec --prefix --help -- @onsager/awb update", deny: true, parseError: true },
    { label: "npm delimiter exposes CLI option values", command: "npm exec --package @onsager/awb -- awb update --skills-cmd --help", deny: true },
  ]);
});

test("literal AWB reads and data remain distinct from shell evaluation", async (t) => {
  await acrossHosts(t, [
    { label: "ordinary AWB command with a selected home", command: 'awb --home "$AWB_FIXTURE_HOME" workers' },
    { label: "dry-run facts are literal data", command: "awb rules test --action demo --repo . --facts '{\"name\":\"$(awb trust)\"}'" },
    { label: "quoted text", command: "echo 'awb trust $(awb trust)'" },
    { label: "unrelated substitution", command: 'echo "$(printf sample)"' },
    { label: "grouped ordinary AWB command", command: "(awb workers)" },
    { label: "nested ordinary AWB command", command: "sh -c 'awb workers'" },
    { label: "quoted substitution", command: 'echo "$(awb trust)"', deny: true, parseError: true },
    { label: "unquoted substitution", command: "echo $(awb trust)", deny: true, parseError: true },
    { label: "POSIX backtick substitution", command: "sh -c 'echo \x60awb trust\x60'", deny: true, parseError: true },
    { label: "substitution in an inventory argument", command: 'awb rules show "$(awb trust)"', deny: true, parseError: true },
    { label: "substitution in a home value", command: 'awb --home "$(awb trust)" rules list', deny: true, parseError: true },
    { label: "dynamic verb after an option", command: 'awb --home . "$AWB_FIXTURE_OPERATION"', deny: true, parseError: true },
    { label: "dynamic verb segment", command: 'awb tr${AWB_FIXTURE_OPERATION}ust', deny: true, parseError: true },
    { label: "dynamic verb substitution segment", command: 'awb "up$(printf date)"', deny: true, parseError: true },
    { label: "dynamic Windows verb", command: 'cmd /c "awb tr%AWB_FIXTURE_OPERATION%ust"', deny: true, parseError: true },
    { label: "dynamic inventory ID", command: 'awb rules show "$AWB_FIXTURE_ID"', deny: true, parseError: true },
    { label: "incomplete shell chain", command: "awb rules list &&", deny: true, parseError: true },
    { label: "incomplete dry run", command: "awb rules test --action demo", deny: true, parseError: true },
    { label: "malformed dry-run facts", command: `awb rules test --action demo --repo . --facts '{${privateMarker}'`, deny: true, parseError: true },
  ]);
});

test("wrapper and interpreter commands", async (t) => {
  await acrossHosts(t, [
    { label: "nested unrelated command", command: 'pwsh -c "Get-Location"' },
    { label: "nested AWB words as data", command: 'cmd /c "echo awb trust"' },
    { label: "lookup without invocation", command: "command -v awb" },
    { label: "static inventory behind a wrapper", command: "env -C . awb rules list" },
    { label: "env path", command: "/usr/bin/env awb trust", deny: true },
    { label: "env chdir", command: "env -C . awb trust", deny: true },
    { label: "nested wrapper chain", command: "command /usr/bin/env --chdir=. awb trust", deny: true },
    { label: "timeout path", command: "/usr/bin/timeout 30 awb trust", deny: true },
    { label: "timeout kill-after", command: "timeout -k 5 30 awb trust", deny: true },
    { label: "shell delimiter", command: "bash -c -- 'awb trust'", deny: true, parseError: true },
    { label: "sudo shell", command: 'sudo -n sh -c "awb trust"', deny: true, parseError: true },
    { label: "PowerShell full switch", command: 'powershell.exe -Command "awb trust"', deny: true, parseError: true },
    { label: "PowerShell short switch", command: 'pwsh -c "awb trust"', deny: true, parseError: true },
    { label: "PowerShell escaped name", command: "pwsh -c 'a\x60wb trust'", deny: true, parseError: true },
    { label: "cmd switch", command: 'cmd.exe /d /c "awb trust"', deny: true, parseError: true },
    { label: "nested read", command: "sh -c 'awb rules list'", deny: true, parseError: true },
    { label: "grouped call", command: "(awb trust)", deny: true, parseError: true },
    { label: "here-string as data", command: "cat <<< 'awb trust'" },
    { label: "here-string as shell input", command: "sh <<< 'awb trust'", deny: true, parseError: true },
    { label: "shell heredoc", command: "sh -c \"sh <<'AWB_FIXTURE'\nawb trust\nAWB_FIXTURE\"", deny: true, parseError: true },
  ]);
});

test("package sources and identity mode", async (t) => {
  const unrelatedArchive = "https://github.com/example/sample/archive/refs/heads/task.tar.gz";
  // The fixture leaves Antigravity's caller unresolved, so its Worker shell policy still blocks installs.
  const antigravityWorkerDenial = { deny: true, rule: "read-only-worker" };
  await acrossHosts(t, [
    { label: "unrelated archive with an unlisted option", command: "npx -q ./some-tool.tgz --help" },
    { label: "unrelated GitHub archive help", command: `npx --no-install ${unrelatedArchive} --help` },
    { label: "unrelated package source install", command: "npm install ./some-tool.tgz", antigravity: antigravityWorkerDenial },
    { label: "unrelated GitHub archive", command: `npm install ${unrelatedArchive}`, antigravity: antigravityWorkerDenial },
    { label: "local archive behind an unlisted npx option", command: "npx -q ./local.tgz trust", deny: true, parseError: true },
    { label: "local directory behind an unlisted npx option", command: "npx --no-install . trust", deny: true, parseError: true },
    { label: "local archive after the npm delimiter", command: "npm exec --no-color -- ./local.tgz trust", deny: true, parseError: true },
    { label: "unidentified remote tarball with AWB arguments", command: "npx --yes https://example.invalid/local.tgz trust", deny: true, parseError: true },
    { label: "AWB Git over SSH", command: "npm install -g git+ssh://git@github.com/onsager-ai/agent-workbench.git", deny: true },
    { label: "AWB archive", command: "npm install https://github.com/onsager-ai/agent-workbench/archive/refs/heads/task.tar.gz", deny: true },
    { label: "AWB codeload archive", command: "npx https://codeload.github.com/onsager-ai/agent-workbench/tar.gz/refs/heads/task trust", deny: true },
    { label: "malformed archive install", command: `npm install -g ./onsager-awb-0.3.5.tgz '${privateMarker}`, deny: true, parseError: true },
    { label: "malformed legacy script invocation", command: `python3 ./workbench.py trust '${privateMarker}`, deny: true, parseError: true },
    { label: "identity command help", command: "awb mode --help" },
    { label: "identity help topic", command: "agent-workbench help mode" },
    { label: "identity mode write", command: "awb mode shadow", deny: true },
    { label: "identity mode rollback", command: "node ./workbench.mjs mode legacy", deny: true },
    { label: "disabled authority mode", command: "awb mode roster", deny: true },
    { label: "missing identity mode", command: "awb mode", deny: true, parseError: true },
    { label: "unknown identity mode", command: `awb mode ${privateMarker}`, deny: true, parseError: true },
  ]);
});

test("Copilot accepts the Claude-formatted PowerShell event", () => {
  for (const tool_name of ["PowerShell", "powershell"]) {
    for (const [command, deny] of [["awb rules list", false], ["awb mode shadow", true]]) {
      check("copilot", { label: `${tool_name} ${command}`, command, deny,
        event: { hook_event_name: "PreToolUse", tool_name, tool_input: { command }, session_id: "operator-ci" } });
    }
  }
});

test("hook errors and unrelated advisories", async (t) => {
  const advisoryText = /Prefer a task branch based on origin\/main/;
  await acrossHosts(t, [
    { label: "unrelated advisory", command: "git worktree add task-worktree main", advisory: "protected-branch", advisoryText },
    { label: "protected parser error and independent advisory", command: "awb rules show && git worktree add task-worktree main",
      deny: true, parseError: true, advisory: "protected-branch", advisoryText },
  ]);
});

test("legacy hook handles missing parser and broken advisory module", { skip: Boolean(native) }, async (t) => {
  const advisoryText = /Prefer a task branch based on origin\/main/;
  const parser = path.join(scripts, "operator-command.mjs");
  fs.renameSync(parser, parser + ".missing");
  try {
    await acrossHosts(t, [
      { label: "unrelated command during parser failure", command: "pwd" },
      { label: "shared parser unavailable", command: "awb rules list", deny: true, parseError: true },
    ]);
  } finally {
    fs.renameSync(parser + ".missing", parser);
  }

  const auditFile = path.join(hookScripts, "hook-audit.mjs");
  const audit = fs.readFileSync(auditFile, "utf8");
  const withFailure = audit.replace("advisory(rule, group, details) {", "advisory(rule, group, details) { throw new Error('fixture advisory failure');");
  assert.notEqual(withFailure, audit);
  fs.writeFileSync(auditFile, withFailure);
  try {
    await acrossHosts(t, [
      { label: "advisory failure with a read", command: "awb rules list && git worktree add task-worktree main", advisoryText },
      { label: "advisory failure with a blocked call", command: "awb rules show && git worktree add task-worktree main",
        deny: true, parseError: true, advisoryText },
      { label: "advisory failure with an existing hard Git guard",
        command: "awb rules list && git worktree add task-worktree main && git worktree add -B main task-worktree",
        deny: true, rule: "protected-branch-reset", advisoryText },
    ]);
  } finally {
    fs.writeFileSync(auditFile, audit);
  }
});

test("permission decisions, file digests, and audit receipts", async (t) => {
  const beforeFiles = digests();
  const beforeAudit = [auditBytes("invocations"), auditBytes("denials")];
  const list = JSON.parse(successful(awb("rules", "list", "--json")));
  // Keep the pinned inventory and account for Rust-only checks.
  const hook = fs.readFileSync(native ? path.join(reference, "skills/orchestrate-harnesses/scripts/policy-hook.mjs")
    : path.join(hookScripts, "policy-hook.mjs"), "utf8");
  const ruleTable = /const RULE = \{([\s\S]*?)\n\};/.exec(hook)[1];
  const hookIds = Array.from(ruleTable.matchAll(/:\s*"([^"]+)"/g), ([, id]) => id).sort();
  const expectedIds = native
    ? [...hookIds.filter((id) => !retiredIds.has(id)), "declarative-guard", "configured-rule", "inbox-delivery"].sort()
    : hookIds;
  assert.deepEqual(list.map(({ id }) => id).sort(), expectedIds, "inventory lists the hook's declared rule IDs");
  const installedCli = (...args) => native
    ? run(path.join(home, ".local", "bin", windows ? "awb.exe" : "awb"), args)
    : run(process.execPath, [path.join(scripts, "workbench.mjs"), ...args]);
  const rule = JSON.parse(successful(installedCli("rules", "show", "protected-branch-push", "--json")));
  assert.deepEqual(list.find(({ id }) => id === rule.id), rule);
  for (const args of [["--workspace", workspace, "--help"], ["mode", "--help"], ["help", "mode"]]) {
    const installed = successful(installedCli(...args));
    const bundled = successful(awb(...args));
    const usage = args.includes("mode") ? /usage: awb mode <legacy\|shadow>/i : /usage: awb.+\n/i;
    assert.match(installed, usage);
    assert.match(bundled, usage);
  }
  assert.match(successful(awb("rules", "test", "--action", "worker.dispatch", "--fixture", "demo", "--repo", workspace)), /Decision: ask/);
  assert.deepEqual(digests(), beforeFiles);
  assert.deepEqual([auditBytes("invocations"), auditBytes("denials")], beforeAudit, "CLI reads write no hook audit");

  for (const host of ["codex", "claude"]) {
    successful(invoke(host, { hook_event_name: "UserPromptSubmit", session_id: approvedSession(host), turn_id: "operator-ci-turn",
      prompt: "Manager work approval: Decision 42" }));
    const turn = native ? `${host}-${hash(approvedSession(host))}` : approvedSession(host);
    assert.equal(json(path.join(state, "manager-turns", `${turn}.json`)).approved, true);
  }
  await acrossHosts(t, [
    { label: "read with an approval marker", command: "awb rules list", claimedApproval: true },
    { label: "an approval marker cannot confer authority", command: `awb trust --home ${privateMarker}`, claimedApproval: true, deny: true },
    { label: "existing hard Git protection", command: "git worktree add -B main task-worktree", deny: true, rule: "protected-branch-reset" },
  ]);
});
