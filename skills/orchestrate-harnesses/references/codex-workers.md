# Codex Workers through the CLI

When the CLI route is authorized, use the effective tier’s model and effort and the brief’s timeout:

~~~sh
timeout <s> codex exec -m <model> -c model_reasoning_effort=<effort> -s workspace-write
~~~

Pass the configured effort explicitly when the covered invocation requires it. A hook can report a preference mismatch. The native Codex process supplies the execution metadata.

For `codex exec`, put `-m <model>` or `--model=<model>` before the positional brief or heredoc. Use a literal model ID. Follow the [ladder approval and opt-in rules](worker-ladder.md#choose-a-tier) and include any required approval line in the brief.

For read-only review or research, select `-s read-only`. On Linux, Codex's kernel sandbox gives the Worker's shell processes read-only mounts and disables their network access. The three `--disable` flags below turn off apps and connectors, plugins, and automatic skill MCP installation while preserving provider settings and hook trust in the user config. Give the Worker pre-fetched Git refs or paste the PR diff in the brief.

Configured `[mcp_servers.<name>]` servers can run outside the shell sandbox. Managers disable each enabled server with `-c mcp_servers.<name>.enabled=false` or turn it off in the config. For a name containing a literal dot, turn it off in the config because Codex splits CLI override keys at dots. The Antigravity hook blocks read-only Workers from launching Codex through the shell because it cannot verify that the launch disables MCP. Ask the Manager to dispatch a read-only reviewer.

~~~sh
timeout 60 codex exec -m gpt-6-luna -s read-only --disable apps --disable plugins --disable skill_mcp_dependency_install 'Review the diff between origin/main and HEAD.'

timeout 120 codex exec -m gpt-6.2-sol -s read-only --disable apps --disable plugins --disable skill_mcp_dependency_install -c model_reasoning_effort=medium - <<'EOF'
Compare the error-handling paths in the supplied refs.
Return findings with file and line references.
EOF
~~~

Use a single-quoted positional brief or a terminal heredoc with a single-quoted delimiter and `-` as the prompt argument. The quoted delimiter keeps shell syntax in the brief literal. A covered invocation counts toward the [Manager work-count advisory](manager.md#reduce-manager-calls). It can include a literal leading `cd <dir> &&`, `timeout <duration>`, or `-C <dir>`. Bare `codex` and `timeout` resolve through the Manager's `PATH`. Custom and relative executable paths fall outside the exemption.

The Manager exemption requires `codex exec` with zero flags before `exec` and explicit `-s read-only` plus all three `--disable` flags after it. The exemption accepts `-c` or `--config` for a valid `model_reasoning_effort` or a server's literal `enabled=false` override. Shell expansions, additional commands, output redirects, and `-o <file>` fall outside the exemption.

For authorized write work, `-s workspace-write` accepts `-o <file>` to save the final message. Add `-c sandbox_workspace_write.network_access=true` only when the brief authorizes network work such as `git push` or `gh`.

Ordinary `codex exec` relies on Codex's `-s` flag and its own policy for sandbox configuration. On covered invocations the dispatch hook denies `--dangerously-bypass-approvals-and-sandbox`, `--full-auto`, and sandbox flag values outside `read-only` and `workspace-write`. If the sandbox cannot start, report the gap.

Use the harness's supported process controls to track the invocation and verify its exit and final message. Follow the [configured quota brake](worker-ladder.md#choose-a-tier) and the [Worker lifecycle](manager.md#worker-lifecycle) when continuing work or retrying.
