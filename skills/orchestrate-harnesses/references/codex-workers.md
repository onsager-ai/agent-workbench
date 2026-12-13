# Codex Workers through the CLI

Run a Codex-harness role with:

~~~sh
timeout <s> codex exec -m <model> -c model_reasoning_effort=<effort> -s workspace-write
~~~

For Sol, pass `-c model_reasoning_effort=medium` for the shipped tier. The hook requires an explicit effort at or above the configured minimum.

For `codex exec`, put `-m <model>` or `--model=<model>` before the positional brief or heredoc. Use a literal model ID. For an off-ladder model, put the approval line in the brief.

For read-only review or research with Luna or Sol, select `-s read-only`. On Linux, Codex's kernel sandbox gives the Worker's shell processes read-only mounts and disables their network access. The three `--disable` flags below turn off apps and connectors, plugins, and automatic skill MCP installation while preserving provider settings and hook trust in the user config. Give the Worker pre-fetched Git refs or paste the PR diff in the brief.

Configured `[mcp_servers.<name>]` servers can run outside the shell sandbox. Disable each enabled server with `-c mcp_servers.<name>.enabled=false` or turn it off in the config. For a name containing a literal dot, turn it off in the config because Codex splits CLI override keys at dots. Antigravity uses `codex mcp list --json` with the effective working directory, Codex home, feature disables and server overrides. A read-only Antigravity Worker can launch the reviewer only when Codex reports every configured server disabled. The built-in `--ignore-user-config` flag skips the user config while project and managed config can still supply servers.

~~~sh
timeout 60 codex exec -m gpt-6-luna -s read-only --disable apps --disable plugins --disable skill_mcp_dependency_install 'Review the diff between origin/main and HEAD.'

timeout 120 codex exec -m gpt-6.2-sol -s read-only --disable apps --disable plugins --disable skill_mcp_dependency_install -c model_reasoning_effort=medium - <<'EOF'
Compare the error-handling paths in the supplied refs.
Return findings with file and line references.
EOF
~~~

Use a single-quoted positional brief or a terminal heredoc with a single-quoted delimiter and `-` as the prompt argument. The quoted delimiter keeps shell syntax in the brief literal. A verified invocation counts toward the per-turn limit of eight calls for Antigravity Managers and five for Claude and Codex Managers. It can include a literal leading `cd <dir> &&`, `timeout <duration>`, or `-C <dir>`. Bare `codex` and `timeout` resolve through the Manager's `PATH`. Custom and relative executable paths fall outside the exemption.

The Manager exemption requires `codex exec` with zero flags before `exec` and explicit `-s read-only` plus all three `--disable` flags after it. The exemption accepts `-c` or `--config` for a valid `model_reasoning_effort` or a server's literal `enabled=false` override. Shell expansions, additional commands, output redirects, and `-o <file>` fall outside the exemption.

For authorized write work, `-s workspace-write` accepts `-o <file>` to save the final message. Add `-c sandbox_workspace_write.network_access=true` only when the brief authorizes network work such as `git push` or `gh`.

Ordinary `codex exec` relies on Codex's `-s` flag and its own policy for sandbox configuration. The dispatch hook denies `--dangerously-bypass-approvals-and-sandbox`, `--full-auto`, and sandbox flag values outside `read-only` and `workspace-write`. If the sandbox cannot start, report the gap.

Launch as a tracked background command so exit signals completion. Verify the process and final message before reporting a Worker as running or finished. Honor the configured tier weekly brake. Fresh usage at or above it blocks that tier; 100 means block once the weekly allowance is used. Use [Magpie quota guidance](magpie.md) when installed; unknown or stale readings need an explicit bounded Manager exception. Never read credentials to obtain usage.

Apply `policy.max_auto_rework` across tiers after the initial attempt. At the limit, follow [design and stuck checkpoints](manager.md#design-and-stuck-checkpoints). Never silently reset the count or run endless cheap retries. These are Manager decisions, not checks enforced by a controller.
