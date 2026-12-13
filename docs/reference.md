# Reference

## Requirements and workflow

| Requirement | Needed for |
| --- | --- |
| Node.js 22.20 or newer | Skills CLI, optional setup installer, and Claude policy hook |
| Linux or macOS | Optional setup installer |
| User systemd and a supported package-temperature sensor (optional) | `awb ops thermal` logger |

Engineering work uses the installed and authenticated native harness. T3 Code tools are optional; distributing skills does not install those tools or provide credentials.

The current interactive session is the **Manager**, using the model the user picks. Prefer the harness's strongest model for lanes with hard tradeoffs and a cheaper one for routine lanes. It plans and delegates substantial work, manages amendments, and verifies delivery. Prefer the harness's built-in subagents as Workers for same-harness implementation, investigation, and review. Workers do not create nested agents. Managers in the same harness and machine message each other natively; when available, T3 Code coordinates across harnesses and machines through sourced checkpoints and explicit ownership handover. Otherwise use native session messaging where supported and the user for handover. See [native Worker workflow](../skills/orchestrate-harnesses/SKILL.md#dispatch-and-verify) and [Manager sync](../skills/orchestrate-harnesses/references/manager-sync.md).

Agent Workbench covers user and machine instructions and Manager/Worker scope, distributed globally. Repository-committed conventions (pinned skills, the generated shared section of `AGENTS.md`, `.claude` projections and generated `.githooks`) stay owned by each repository's tooling and sync process. Agent Workbench never writes into managed repos.

`awb status --json` reports the release that last applied the setup in `installed_release` and the release of the running setup code in `available_release`. Older setup records have `installed_release: null` until the next install. The legacy `installed_version` and `available_version` fields report the setup state version (currently the string `"1"`). The state file separately tracks its ownership schema.

## Platform-specific limits

- `awb ops thermal` requires Linux hardware sensor interfaces in sysfs (such as `/sys/class/hwmon`), `flock`, and `setsid`. The optional logger uses user systemd. `awb ops run-once` requires a Linux systemd user manager with an enforced cgroup v2 CPU quota. On other platforms, run the underlying work in CI or on an authorized Linux host.
- `awb prune` can clean up eligible branches without worktrees on any OS. Automatic worktree removal requires Linux `/proc` to check whether a process is using the directory. When the check is unavailable, Workbench skips worktrees. Check that a worktree is unused before removing it with `git worktree remove`.
- `codex exec -s read-only` uses Linux kernel isolation (including Landlock) for read-only filesystem access and no network. Codex uses Seatbelt on macOS and its native Windows sandbox on Windows. Run Codex on Linux or in WSL when you need the Linux kernel guarantees.
- On Windows, Claude Code hooks launch Node directly using exec form. Codex runs the same policy through Windows PowerShell, whether its hook runner is PowerShell or `cmd.exe`. For unapproved Managers and read-only Workers, the hook allows a limited set of literal reads and blocks unrecognized or compound shell commands. Use native read tools for other read operations.

## Profiles and Worker ladder

Workers use a configurable ladder. L1 is for bounded work with a small, fast, low-cost model. Research, spikes, and architecture start at L2, which uses a capable general model. L3 is for the strongest model and needs the user's approval for each task. The base mapping places `haiku` and `haiku-review` at L1, `sonnet` and `sonnet-review` at L2, and `opus` at L3, all at medium effort. The `codex` profile adds Luna medium to L1 and Sol medium to L2. Terra is opt-in outside the ladder. Map models from a gateway or another harness to levels in `workers.yml`. A Claude Manager runs Codex tiers through sandboxed `codex exec` unless a user override supplies a gateway route. Each tier's `timeout_s` (7200 s by default) is a ceiling. The Manager sizes each dispatch timeout to the task. Escalation and movement to the next tier need a recorded reason.

Model IDs, efforts, timeouts, optional monetary caps, rework policy, and context targets live in [workers.yml](../skills/orchestrate-harnesses/workers.yml). There is no fixed amount ceiling; `budget_usd: null` adds no monetary cap. See [local model configuration](../skills/orchestrate-harnesses/references/configuration.md) for partial per-user overrides. When the `magpie` CLI is installed, see [Magpie guidance](../skills/orchestrate-harnesses/references/magpie.md) for quota-aware tier choices, catalog warnings, and usage reporting.

Worker configuration is YAML loaded with the vendored `yaml` package without `npm install` or network access. Put partial overrides in `~/.config/agent-workbench/workers.yml` (or the absolute `$XDG_CONFIG_HOME` equivalent). Mappings merge, lists replace, and null tiers are deleted. Run `awb workers --cwd PATH` to inspect the selected profile and resolved configuration, then `awb install` to apply agent and hook changes.

Use `awb rules test --action <name> --repo <root> [--facts <json-object>] [--show-origin]` to dry-run typed policy rules and inspect their sources. See [typed rule dry run](v0.3-policy-contract.md#typed-rule-dry-run).

A tier with `provider` uses T3 `delegate_task` only. Set `target.providerInstanceId` to the tier's `provider`, `target.model` to its exact `model`, and `target.options` to its `options` map. `harness` is optional for these tiers and does not select their route. No native agent or CLI route is generated. Provider tiers are not valid for top-level thread launch or model configuration. The hook checks the provider and exact model, not whether `target.options` matches the tier. Supply the provider instance ID explicitly; `driverKind` alone does not select a tier. Other providers keep the existing lookup.

`access` defaults to `write`. The `isolation` list defaults to `[shared, worktree]` for write tiers and `[shared]` for read-only tiers. A read-only tier cannot list `worktree`. Shared is the default when a dispatch omits `isolation`. `stamp`, if set, must be nonblank and adds text to the Worker brief; read-only tiers get a default no-changes line if `stamp` is unset.

Optional `routing` maps job kinds to lists of tier names in fallback order. Managers follow the effective order printed by `awb workers`. The hook does not enforce this order, and existing ladder approval and opt-in rules still apply.

For a corporate setup, add a profile and select it for your work directory:

```yaml
profiles:
  corporate:
    tiers:
      glm: {harness: claude, model: glm, effort: medium}
    ladder:
      - {level: L1, tiers: [haiku, glm]}
      - {level: L2, tiers: [sonnet]}
      - {level: L3, tiers: [opus], approval: required}
select:
  - {path: ~/work, profile: corporate}
```

To add Codex Workers, select the shipped profile:

```yaml
profile: codex
```

Managers apply settings through actual native tool capabilities. A configured target does not establish native model/effort, timeout, monetary budget, context, or permission enforcement. Report unsupported or unverified settings, preserve the user's native permissions, and hold dependent work when a missing control is required. Do not substitute prompt limits for native configuration or claim compaction is a hard request-token cap. This also applies to already-running Manager sessions.

To add an opt-in tier on another provider, put a custom tier in your override. It stays outside the automatic ladder:

```yaml
tiers:
  custom:
    harness: codex
    model: <provider-model-id>
    effort: medium
    claude_route: null
    opt_in: true
```

Use it only when explicitly chosen for a bounded task, such as CI log triage, repository exploration, a small edit, or an independent diff review. The Manager retains planning, acceptance, and delivery responsibility. A Codex Manager selects the configured native model; a Claude Manager runs it as a [Codex Worker](../skills/orchestrate-harnesses/references/codex-workers.md) with `codex exec -m <model>`. Keep credentials and provider settings outside this package. Read the provider's current catalog for the exact client-visible model ID, and verify a tool call and response through the intended harness before relying on it. Discovery alone does not prove a working tool loop; report unavailable routes and choose a supported Worker explicitly.

Check the route's model metadata and effective context window: an unknown ID can use a default window or compact early. `policy.context.worker_window` (null by default; otherwise at least `100000`) sets `autoCompactWindow` only in generated Claude subagent frontmatter. Claude Code caps it at the window granted by that model's settings, so it can only lower the window; it does not affect `codex exec` Workers. Apply only effort levels the route exposes and retain effective `policy.context.max_tokens`, host rules, and smaller native limits. Record accepted results, defects, corrective attempts, elapsed time, and actual usage/cost, including reasoning tokens and retries, in the task or PR record. Custom-tier attempts count toward the same `max_auto_rework`. Compare actual charges, including cache and long-context tiers; a model name is not a price guarantee. Provider request fallback does not correct reasoning, so the Manager still verifies results. Workbench does not automatically launch an agent when CI fails; log triage is assigned by a Manager.

Workbench has no custom orchestration runtime, task database, or process supervisor. Native runs use their tool IDs, briefs, and existing task/PR evidence; they do not create another task record.

Codex CLI 0.141 or newer (hooks are on by default) gets the same policy hook through `~/.codex/hooks.json` when `~/.codex` exists. Codex hooks cannot ask, so the interactive L3 and approval-required tier approvals become denials that tell the model to get your approval and retry, and the built-in-agent model inheritance rule is not applied. Setup registers the hooks. Run `awb trust` to approve them without a prompt, including from a noninteractive shell. It records the exact declaration hashes in `~/.codex/config.toml`. A missing or edited AWB hook or a conflicting trust record prevents any trust writes. On failure, the command exits with status `1` and reports the AWB hooks still untrusted and any whose trust it could not verify. `awb status` shows `codex_hooks` and `codex_trust`.

Antigravity CLI can use a workspace `PreToolUse` hook with the installed `policy-hook --host antigravity` adapter. Its [documented hook payload](https://antigravity.google/docs/hooks) uses `toolCall.name` and `toolCall.args`. For every role, the hook checks shell calls for protected branches and GitHub polling, checks T3 delegation against the Worker ladder (including exact provider and model matching for provider tiers), and stamps Worker briefs and WB_MSG footers. It returns changed arguments in `overwrite`. Antigravity's native `invoke_subagent`, `define_subagent`, `swarm`, and `run_workflow` tools are denied because they bypass the Worker ladder.

A corrupt WB_MSG send-counter file causes Antigravity to deny a `t3_thread_send` that needs a stamp rather than send it unstamped.

The common T3 observation policy bounds `t3_thread_list` (`limit` at most 25) and `t3_thread_read` (`limit` at most 20, explicit `runLimit` at most 3), with lower-only `policy.thread_limits` overrides. Lists need a useful settled/status filter and extra project/title scope for broad listing; subagent inclusion requires `projectId`. The shared policy hook checks these calls for Managers and Workers before role-specific allow paths. Hook coverage depends on harness registration: Claude Code matches all PreToolUse tools, Codex requires the installed and trusted hook, and Antigravity requires its opt-in workspace hook and a matching tool name. Without those events, shared instructions provide guidance only. The exact override shape and CI fixture coverage are documented in [configuration](../skills/orchestrate-harnesses/references/configuration.md#worker-configuration-and-native-controls).

Run `awb install --antigravity` to enable shared instructions account-wide. To also register the policy hook for a workspace, add `--workspace PATH` and select the hook in Antigravity before activation. Both plain install and update refresh tracked, unchanged workspace registrations, including the earlier Manager matcher that lacks ACP file tool names. If the registration is missing `--workers` or its `workers.json` cannot be read, T3 delegation is denied. Rerun the workspace install command to repair the registration. Remove the workspace registration with `awb uninstall --antigravity --workspace PATH`.


### Read-only Worker hooks

Claude reviewers use the generated `haiku-review` and `sonnet-review` agents with shared isolation. Their tools are `Read`, `Grep`, `Glob`, and selected read-only T3 MCP tools. The hook rejects native `Agent` or `Task` calls that request worktree isolation for these tiers.

For Codex Luna review or research, use `codex exec -m gpt-6-luna -s read-only --disable apps --disable plugins --disable skill_mcp_dependency_install 'Review the supplied refs.'`. For Sol, select `gpt-6.2-sol` and use `-c model_reasoning_effort=medium` with the shipped ladder. The Linux kernel sandbox restricts Worker shell processes to read-only mounts and disables their network access. The feature flags disable apps, plugins, and automatic skill MCP installation while preserving user provider settings.

User-configured MCP servers can run outside the shell sandbox. Disable each enabled server with `-c mcp_servers.<name>.enabled=false` or in `~/.codex/config.toml`. Bare `codex` and `timeout` resolve through the Manager's `PATH`. The exemption excludes custom and relative executable paths. Pass pre-fetched refs or a PR diff using a single-quoted positional brief or a literal `<<'EOF'` heredoc with `-`. Each invocation counts toward the per-turn limit of eight calls for Antigravity Managers and five for Claude and Codex Managers. [Codex Workers through the CLI](../skills/orchestrate-harnesses/references/codex-workers.md)

The Manager exemption requires zero flags before `exec`, explicit `-s read-only` and all three `--disable` flags after it, and only allowlisted config overrides. Ordinary `codex exec` relies on Codex's `-s` flag and its own policy for sandbox configuration. The hook denies `--dangerously-bypass-approvals-and-sandbox`, `--full-auto`, and sandbox flag values outside `read-only` and `workspace-write`.

Antigravity's read-only tiers continue to use hook-checked `run_command` until T3 adds native read-only sandboxing for `delegate_task`. [pingdotgg/t3code#46442](https://github.com/pingdotgg/t3code/discussions/46442)

The `PreToolUse` hook denies the native edit tools listed below and shell calls recognized by the same write classifier used for unapproved Managers. Ordinary reads such as `git status`, `git show`, `git log`, `cat`, `grep`, and `gh pr view` remain available under the existing shell rules. Manager work approval and the Manager's memory exception do not grant write access to a read-only Worker.

| Harness | Tier identity | Native edits covered |
| --- | --- | --- |
| Claude | The hook's `agent_type` names a configured native tier in the active profile. Workbench-generated agent definitions use that tier name. | `Edit`, `Write`, `NotebookEdit`, `MultiEdit` |
| Codex | The hook's `agent_type` names a configured native tier in the active profile. Use the tier name as the native subagent profile name. | `apply_patch` (also matched by Codex's `Edit` and `Write` aliases) |
| Antigravity | For a Worker, the hook uses `T3CODE_THREAD_ID` to read the delegated thread's provider instance and model from T3. It applies the same tier matching as `delegate_task`. A Worker with unresolved access defaults to read-only. | `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `write_file`, `edit_file`, `create_file`, `delete_file`, `file_delete`, `client_edit_file`, `generate_image` |

On Claude, a marker-free Worker resolves its tier from the T3 thread identified by `T3CODE_THREAD_ID`. On Codex, a T3-delegated thread without native agent fields can resolve its tier from its own T3 row. A resolved mapped tier takes precedence over native markers; if it does not resolve, Codex keeps its native marker checks, and a mapped child does not borrow its parent or ambient thread's tier. An agent ID alone or a generic subagent profile used with a model override does not identify the configured tier. A standalone Worker launched without native tier identity or a T3 delegation record may have only its brief and native permissions.

The Antigravity workspace matcher uses an explicit list, and write tools omitted from it bypass this hook. Antigravity's native `schedule` tool is denied for both Managers and Workers. Read-only Workers are also blocked from mutating `manage_task` and `manage_subagents` calls; explicit task listing, task status, and subagent listing remain available. T3's ACP `edit`, `delete`, and `move` labels describe file-change events. The hook matches the native `toolCall.name` reported by Antigravity.

The shell classifier recognizes patterns such as output redirection, mutating Git commands, and common file operations. It does not analyze arbitrary scripts (such as `python -c`) or recognize every CLI mutation (such as `dd`, `install`, and `ln` without a shell output redirection). Writes through tools outside the hook's coverage remain possible. Use native permissions and isolation for a security boundary.

### Manager models for T3 thread creation

Set `policy.manager_models` in your `workers.yml` override to a list of exact, nonblank model IDs, for example `[example/manager-model]`, then rerun `awb install`. Managers can launch or create threads with those models by including `L3 approval: <link to the approval>` on its own line in the launch text or each applicable thread prompt. The default `[]` grants no exception. Profiles can replace the list. Model changes require an explicit `threadId`. For targets in the optional `policy.manager_threads` list, Managers can select a model from `policy.manager_models` in addition to eligible L1/L2 models. This also works across hosts. This list does not enrol callers as Codex Managers. For this exception, with provider `codex`, model IDs match with or without a single `codex/` prefix.

For an exception limited to one target and model, set `policy.manager_model_pairs`, for example `[{thread: example-t3-thread, model: example/trial-model}]`. Each entry matches the exact `threadId` and `modelSelection.model` of a Manager configure call and grants configure-only scope to that exact pair. Scoped single-thread failover and failback routes belong in `policy.manager_model_pairs`, with an entry for each direction; do not widen `policy.manager_models` for a thread/model that should remain limited to a configure-only pair. Use `policy.manager_threads` with `policy.manager_models` for shared Manager models authorized across the enrolled threads.

The Manager sync reference defines the opt-in gate, enrollment requirements, and switch requests for [hard-outage Manager failover](../skills/orchestrate-harnesses/references/manager-sync.md#hard-outage-manager-failover).

### Chief PM inbox

Set `policy.chief_pm: {environment: example-env, thread: example-thread}` in the base private `workers.yml` and rerun `awb install`. A Manager's `t3_thread_send` to that exact T3 environment and thread requires a single final `WB_MSG` footer with `kind=decision-request`, `kind=blocked`, `kind=alert`, `kind=review`, `kind=decision`, `kind=handover`, or an admitted `kind=result`. When `policy.inbox_intake` is off, a `kind=status` reply also qualifies if `re` uses the Chief PM thread's last eight characters followed by a colon and a positive decimal ordinal, and the reply has a valid ETA. AWB checks the authored ETA or infers it from one explicit UTC `ETA: YYYY-MM-DDTHH:MMZ` in the prose. The hook checks syntax without opening message history. Scheduled turns use the same rule. Send routine lane status and heartbeats to Ostrom.

The [WB_MSG footer contract](../skills/orchestrate-harnesses/references/manager-sync.md#wb-msg-footer) supports `kind=task` with an optional `goal=<opaque-id>`. For the first ETA reply and any revision, copy the exact delivered task ID into `re` so reporting can join the reply to its task.

The hook covers the matched T3 send tools, including the Codex direct alias once its new hook is trusted. It does not cover human messages, attachment sends, or changes to already queued messages.

Starting with an Ostrom release containing [#1115](https://github.com/onsager-ai/ostrom/pull/1115), enrolled Managers with registered caller identity and an existing write-enabled operator MCP should prefer `checkpoint_add`, passing the owner text as the JSON string `ownerLine` (camelCase), which a shipped checkpoint requires. Managers whose MCP is read-only can use the caller-scoped `ostrom checkpoint add|list|show` CLI with literal arguments and default runtime settings. Words use letters, marks, numbers, and `_./:+=-`; single quotes also allow spaces, as in `--owner-line 'Workbench preserves review approvals.'`.

Use flags for checkpoint writes. `--kind` and `--summary` are required, and `--lane` can be omitted to use the caller's lane.

```sh
ostrom checkpoint add --kind status --summary 'Short status update' --owner-line 'Short owner update'
```

With default POSIX shell and login settings, `--summary` and `--owner-line` also accept separate double-quoted values. Quoted summaries may include commas, parentheses, and semicolons. An owner line containing commas must be single-quoted and immediately follow a separate `--owner-line` flag, which must appear exactly once. Windows shells use the original literal character set and quoting rules.

Base `policy.inbox_intake` is off when absent or `false`. Set `policy.inbox_intake: {coordinator: {environment: example-env, thread: example-coordinator}}` in the base private `workers.yml` to enable it alongside a distinct `policy.chief_pm` address. The setting belongs in the base policy.

When intake is enabled, the hook denies `WB_MSG` kinds `status`, `eta`, `progress`, and `ack` at both configured addresses and directs the sender to their Ostrom lane record. This also applies to correlated `status` replies with a valid ETA. The hook uses the same parsed kind it would stamp. Accepted native MCP sends to either inbox use `mode: queue` through the direct tool and the deferred forms supported by Claude Code, Codex, and Antigravity. Workers must explicitly use `mode: queue` at either inbox and at existing Manager targets. A Worker queue send that already qualified for delivery without a footer keeps its original message.

The inbox result rule requires a native enrolled Manager with a verified T3 sender identity and a valid final `WB_MSG` footer. Use `re=none` for a standalone result or the original message ID for a reply.

Set `policy.manager_result_checkpoint: ostrom` in the base private `workers.yml` and rerun `awb install` to direct results for either inbox to `ostrom checkpoint add` when the executable resolves on the native hook's `PATH`. Omit the setting or set it to `false` to use the inbox. On a host without Ostrom, the hook also uses the inbox, stamps the result, and provides a short hint.

`awb install` and `awb status` report advisory warnings when a configured inbox rule references a tool missing from their own `PATH`. The hook checks the native sender's `PATH` at send time.

Use `awb escalate --json` to prepare routine and non-routine requests, owner matters, blockers, and alerts for the configured Coordinator. Without a Coordinator, the command defaults to the configured Chief PM. The command returns an error if the selected address is missing or invalid. Deliver the message with MCP `t3_thread_send`.

Configure the optional Chief routing rule in the same version 2 base `workers.yml` used to install the provider hooks.

```yaml
version: 2
policy:
  chief_pm:
    environment: example-env
    thread: example-chief
  inbox_intake:
    coordinator:
      environment: example-env
      thread: example-coordinator
routing:
  chief:
    allowed_senders:
      - environment: example-env
        thread: example-coordinator
  failover:
    audit: true
```

Copy each sender's canonical environment and thread pair from the reviewed roster. The Coordinator sender should match the registered Coordinator and `policy.inbox_intake.coordinator` exactly. AWB does not read the roster itself. The list allows up to 32 distinct pairs with IDs up to 256 characters. Omit the Chief routing entries to keep the existing inbox behavior. Omit `routing.failover` or set `audit: false` to disable the exception.

For the exact Chief PM recipient, the hook uses the native top-level caller and applies the rule across send modes in supported direct and deferred `t3_thread_send` calls. An enrolled Manager outside the allowlist can use the audited exception only with an explicit first-line `AWB Chief failover: <reason>` marker, an escalation footer kind, and the normal inbox checks. The formatter produces the marker with `--to chief --failover --reason <text>`. Authority still comes from the native caller and installed policy. AWB does not check Coordinator health or trigger failover automatically.

Each accepted exception appends one categorical `exception-used` row with rule `chief-routing-failover` to the local policy event stream before dispatch. The reason stays in the delivered body, and AWB still stamps the final WB_MSG footer. The Coordinator can count distinct delivered messages with the marker from verified non-allowlisted lanes using the delivered message ID. The local event count measures exception uses accepted by the hook, including dispatches that fail later. Direct and deferred forms run through the same pre-dispatch check.

The rule runs only on the provider-hook send paths above. Human UI messages, established native CLI alert jobs, attachment sends, edits to queued messages, and clients without installed and trusted provider hooks fall outside its coverage.

When Chief routing is configured, the hook checks it before applying the inbox result rule. Only allowlisted senders can deliver results directly to the Chief PM. Other Managers can deliver eligible inbox results to the Coordinator.

| Flag | Contract |
| --- | --- |
| `--kind <kind>` | Required. Use `decision`, `blocker`, or `alert`. |
| `--summary <text>` | Required. Use single-line text of 1–300 characters after trimming. Control characters are rejected. |
| `--option <label>` | Repeat two to five times for a decision. Optional for blockers and alerts, with the same limits when supplied. Use unique single-line labels of 1–40 characters after trimming. Control characters are rejected. Comparison is case-insensitive. The first label is recommended. |
| `--deadline <time>` | Optional valid UTC date and time in `YYYY-MM-DDTHH:MM:SSZ` format. |
| `--lane <name>` | Defaults to the current directory's basename or `unknown`. |
| `--source-thread <id>` | Defaults to `T3CODE_THREAD_ID`, then `T3_THREAD_ID`, then null. |
| `--re <id>` | Related WB_MSG ID. Defaults to `none`. |
| `--to chief` | Select `policy.chief_pm`. Recipient selection alone grants no send authority. |
| `--failover` | Mark an intentional failover. Requires `--to chief` and `--reason`. |
| `--reason <text>` | Required for failover. Use 1–300 characters on one line. |
| `--home <path>` | Read `.local/state/agent-workbench/workers.json` under the selected home directory when formatting an escalation. |
| `--json` | Print `{ target, payload, message }`. Pass the target's `environmentId` and `threadId` and the generated `message` to `t3_thread_send`. |

Without `--json`, the command prints the target and message as plain text. The `awb-escalation/v1` payload includes an intentional request ID, the escalation inputs, and the UTC send time. T3 message hooks may stamp the delivered footer with a separate transport ID. Use the payload's `requestId` to identify the escalation payload; for a reply, set `re` to the `id` from the final stamped footer on the exact delivered source message. Never treat the outgoing request ID or a draft footer ID as the delivered WB_MSG ID.

### Registered T3 schedules

For an automation already listed in the private registry, put its `name`, T3 `thread` ID, and exact `schedule` in `policy.schedules` in your `workers.yml` override, then rerun `awb install`. No schedules are allowlisted by default, and the hook does not read the registry. A Claude Manager main loop or an enrolled Antigravity or Codex Manager can create or re-enable schedules only from that T3 thread and within a current Manager turn. Codex uses the T3 thread mapped to its native session and denies the call if there is no unique top-level match. Codex can create `fixed_time` and `once` schedules. Workers cannot create or re-enable schedules.

To create a schedule, use the entry's `name` as `title`, supply a nonblank `prompt`, and set `bindToCurrentThread: true` to run on the thread's current model. Match the configured `schedule` object exactly:

- `interval`: integer `everyMs` of at least 60000.
- `fixed_time`: quoted 24-hour `timeOfDay` (`"09:00"`) and optional `weekdays` (0 for Sunday through 6 for Saturday).
- `once`: quoted ISO 8601 `runAt` timestamp with seconds and a timezone, for example `schedule: {type: once, runAt: "2027-01-15T09:00:00Z"}`. Use the same `runAt` string in the call.

An optional `fresh_session` boolean defaults to `false`. If a create supplies `freshSession`, it must match that value. To let the same Manager re-enable a paused schedule, set the entry’s optional `task_id` to its T3 schedule ID and call with `scheduledTaskId` and `enabled: true`. The update may also include `environmentId` and a matching `freshSession`. Pause-only updates to identified schedules are unchanged.

In a current Manager turn, the bound Manager can update an existing registered `interval` task's prompt with exactly `scheduledTaskId` and a nonblank `prompt`. Use the registered `task_id` and call from the bound thread in the local T3 environment. T3 keeps the stored interval, enabled state, and fresh-session setting.

A bound Manager in a current turn can update an existing registered task's schedule in place by passing exactly `scheduledTaskId` and `schedule`, matching the registered `task_id` and `schedule` in `policy.schedules` from the bound thread in the local T3 environment. Codex Managers can use this only for registered `fixed_time` and `once` schedules.

To let an enrolled Codex Manager re-enable an existing interval, set `allow_interval_enable: true` on its registered entry after approval. Pass only the matching `scheduledTaskId` and `enabled: true` from the bound thread in the local environment. This update keeps the stored prompt and cadence.

### Hook denial log

Each tool denial appends one JSON object to `<state root>/agent-workbench/denials/<YYYY-MM-DD>.jsonl`, using the UTC date. The state root is shared with `manager-turns` and comes from `AGENT_WORKBENCH_STATE_HOME`, then `XDG_STATE_HOME`, then `~/.local/state`. The fields are:

| Field | Value |
| --- | --- |
| `time` | ISO 8601 UTC timestamp |
| `host` | `claude`, `codex`, or `antigravity` |
| `tool` | Tool name |
| `rule` | Stable denial identifier, for example `manager-work-limit`, `manager-shell-write`, or `schedule` |
| `role` | `manager`, `worker`, or `unknown` |
| `model` | Allowlisted model ID or `null` |
| `lane` | Normalized workspace slug or `null` |

Managers can use one-shot shell reads for GitHub status and CI logs within the per-turn limit of eight calls for Antigravity Managers and five for Claude and Codex Managers. Use `watch_pull_request` for waits. Claude Managers can redirect shell output to `/dev/null` and to literal absolute or `~/` paths in the Claude project memory directory.

Denial rows exclude command text, tool arguments, full paths, and message content. A denial log write error leaves the decision intact. A denial on an unenrolled top-level Codex session logs role `worker`; an unenrolled top-level Antigravity thread logs `unknown`. When the hook can identify the top-level thread, it tells the session which ID to enrol. Categorical policy observations and exception records share the same files. An audited Chief failover requires a successful exception log write before dispatch.

### Enrol a native Codex Manager

Set `reasoningEffort: medium` in the T3 thread's Codex model options when setting up a Manager, unless the user picks a different effort. Enrolment grants the Manager role and leaves the thread's model options as configured.

After upgrading, run `awb install` and then explicitly run `awb trust` for the AWB-installed hooks. Keep their registration order because Codex keys trust by position. If trust reports a conflict, resolve the named registration or trust record before retrying.

This opt-in was designed for T3's native Codex provider on Codex 0.172. In a top-level Codex session enrolled by T3 thread ID or native session ID, the first prompt for a new native Codex turn ID resets the work count and sets approval and browser grants for that turn. Additional input with the same turn ID preserves that state. Work approval and browser grants require the tool call to carry the matching native turn ID. A `Role: Worker` brief at the start of a turn marks the session as a Worker. An enrolled Codex Manager can use one-shot `gh pr view`, `gh pr checks`, `gh run view` (including CI logs), `gh run list`, and GET `gh api` shell calls without approval. Put `Manager work approval: <link>` at the start of the turn to enable other shell work. The edit gate still applies to native `apply_patch`, and the sixth counted work call in an unapproved turn is blocked. Delegation lifecycle calls (`orchestrator_capabilities`, `task_status`, `task_cancel`, `t3_thread_wait`, `SendMessage`, and `TaskStop`) do not count toward the Manager work limit on Claude or enrolled Codex, so Managers can inspect and coordinate delegated work after reaching the limit. Only tools matched by the installed hooks count. T3 thread launch, creation and model changes follow the shared allowlist and quoted `L3 approval:` rules. [Browser rules](#t3-bot-browser-profiles) also apply. Other Codex sessions keep the ordinary Codex policy.

1. Install the current Workbench hooks on the host running T3's Codex provider. Run `awb trust` for the AWB-installed `UserPromptSubmit`, `PreToolUse`, and `Stop` entries in the default Codex home. Check `awb status` before starting a new Codex session.
2. Copy the **T3 thread ID** from the top-level thread's T3 link. It stays the same when Codex starts a new native session in that thread.
3. Add it under `threads` in `agent-workbench/codex-managers.json` under the hook's state root (`AGENT_WORKBENCH_STATE_HOME`, then `XDG_STATE_HOME`, then `~/.local/state`). The operator maintains this file; install does not create it. Start a new turn to record that turn's state.

   ```json
   {"threads": ["<T3 thread ID>"], "sessions": ["<native Codex session ID>"]}
   ```

Both keys are optional. A single invalid `threads` entry disables the entire `threads` list, just as an invalid `sessions` entry disables the entire `sessions` list. `sessions` uses the native Codex rollout ID (the hook's `session_id`), not the T3 thread ID. The hook looks up an enrolled native ID in `${T3CODE_HOME:-~/.t3}/userdata/statev2.sqlite` using read-only SQLite. If the ID maps to a T3 thread, it can use either enrollment form only when that unique row has a `lineage` object with `relationshipToParent` explicitly set to JSON `null`. Missing lineage and every non-null relationship (including subagents and forks), as well as ambiguous or unresolved provider mappings, use Worker rules. Legacy `sessions` enrollment applies when there are no provider matches; if the database is missing or unreadable, only `sessions` enrollment is available. Spawned Codex agents with native worker markers are excluded from both lists.

**Upgrade note:** Existing `sessions` entries still work. For T3 Managers, add the stable T3 thread IDs under `threads`, then remove their old native IDs once thread enrolment is confirmed. This avoids re-enrolment after a native session restart. When a denial can identify an unenrolled top-level T3 thread, it tells you which ID to add.

Remove the ID from the file to end Manager enrollment (from both lists if enrolled both ways). The next hook call uses Worker rules, without needing a restart or reinstall.

This is a cooperative guardrail, not a permission boundary. It trusts an operator-maintained file and approval text in prompts, and only sees the tools its hooks match. Indirect calls that Codex does not surface as those tools are outside the gate. The Codex adapter does not register a `PostToolUse` Worker-model check. For a question that blocks progress, the Stop hook points Codex at `request_user_input` or the Chief PM rather than Claude's question tool.

### Enrol an Antigravity Manager

**Upgrade note:** Enrol your existing Antigravity Managers before upgrading the workspace hook. An unenrolled top-level session now gets Worker rules: it cannot launch, configure, or create threads; create or re-enable schedules with `schedule_task`; use T3 browser tools other than status; start `watch_pull_request`; or run recognized local automation shell commands. The [read-only Worker hook](#read-only-worker-hooks) also blocks edits and classified shell writes when the tier is read-only or unavailable. Pausing an identified schedule remains allowed.

1. Copy the **T3 thread ID** from the top-level session's T3 link. Use that ID, not Antigravity's hook `conversationId`. This role lookup was verified with T3 0.1.13 and its Antigravity provider.
2. Add it to `agent-workbench/antigravity-managers.json` under the hook's state root (`AGENT_WORKBENCH_STATE_HOME`, then `XDG_STATE_HOME`, then `~/.local/state`). The operator maintains the file; install does not create it.

   ```json
   {"threads": ["<T3 thread ID>"]}
   ```

3. Install or upgrade and select the workspace hook as described above.

The hook reads the trimmed `T3CODE_THREAD_ID` and checks its lineage in `${T3CODE_HOME:-~/.t3}/userdata/statev2.sqlite` using read-only Node SQLite. Only a listed thread whose row has a `lineage` object with `relationshipToParent` explicitly set to JSON `null` is a Manager. Missing lineage, a missing relationship field, and non-null relationships (including subagents) all mean Worker.

**Troubleshooting:** A missing or invalid enrolment file, absent thread ID or row, database error, or unavailable SQLite support gives the session Worker rules. The same applies when the database cannot be opened or queried read-only, for example if a database in WAL mode needs its `-shm` file and the hook process cannot access it. Node's built-in SQLite is available without a feature flag in Node 22.13+; Workbench's hook launcher requires Node 22.20+. Remove the ID to return the thread to Worker policy on the next hook call.

The first matched tool call with changed `lastUserInput` resets the Manager's count and approval. Antigravity has no `UserPromptSubmit` event, and `PreInvocation` runs before a model invocation, not necessarily once per user prompt. The hook stores a digest rather than the prompt text. Identical consecutive prompts are treated as one turn; change the wording to start a distinct turn. Put `Manager work approval: <link>` on its own line in the user prompt for direct work. Without it, the hook blocks native writes and state changes listed under [Read-only Worker hooks](#read-only-worker-hooks), mutating `run_command` calls, and the ninth counted work call. The Claude memory-path exception applies to `write_to_file`, `replace_file_content`, and `multi_replace_file_content`. Only matched tools count, including the native read tools covered by the installer. Managers can make counted, one-shot GitHub status and CI log reads. Use `watch_pull_request` for waits and a Worker for artifact downloads.

The workspace hook enforces shared T3 thread, watch, scheduling, and [browser rules](#t3-bot-browser-profiles) on the tools it matches under `mcp_t3-code_`. Workers cannot launch, configure, or create T3 threads. The hook does not map Claude's native wakeup tools, `PostToolUse` Worker-model observation, or `Stop` question check. Native Antigravity browser calls, other MCP server names, and any tools outside the workspace matcher are not covered.

This is a cooperative guardrail, not a sandbox. It trusts the provider's thread ID and approval text, not the sender's identity. A process running as the same OS user can change the enrolment, database, turn state or hook, or use an unguarded path. Keep account rights narrow; do not rely on this hook for isolation.

### T3 bot browser profiles

A bot profile keeps a dedicated account's browser sign-in separate from your personal profile. In T3, the owner opens **Settings → Browser profiles → Add profile → Blank profile**, then signs in once in a T3 preview tab using that profile. As a one-time host step, the owner runs `chmod 700 ~/.t3/userdata/server-browser/profiles`.

No bot profiles are enabled by default. List the profile ID and its allowed HTTPS URL prefixes in your `workers.yml` override, then rerun `awb install` to apply it:

```yaml
policy:
  browser:
    profiles:
      bot-github:
        urls: [https://github.com/onsager-ai/peirce/settings]
```

Run bot chores in the Claude Manager main loop or an enrolled Codex or Antigravity Manager. Put `Manager work approval: <link>` and `Browser task: bot-github <https-link>` on separate lines in the first user prompt of the turn. The next user prompt clears the grant but keeps the session tied to the bot profile. Use a separate session for a different bot profile.

A Manager may use the owner's default profile only for browser work the owner asks for directly in that thread. The hook can't tell an owner message from a peer message, so this is a rule Managers follow, not something the gate enforces. Workers, subagents, and unenrolled Codex or Antigravity sessions have no browser access, including incognito; only `preview_status` is allowed where the hook sees browser calls.

Bot opens require `reuseExistingTab: false`, no `tabId`, and no `target`. Open and navigate URLs must match the configured HTTPS origin and path on a segment boundary. Once a session opens a bot profile, every browser call except status needs a current grant, even opens naming `default` or omitting the profile. Script evaluation is blocked. The hook checks tool calls, not redirects or page clicks; keep the bot account's service permissions narrow. The `chmod 700` step restricts filesystem access by other OS users, and denying Worker browser calls protects the browser path. The hook does not block file reads, and mode `0700` does not isolate processes running as the same OS user.

The hook records allowed bot opens and subsequent preview decisions in `agent-workbench/browser-audit.jsonl` under `AGENT_WORKBENCH_STATE_HOME`, `XDG_STATE_HOME`, or `~/.local/state` (in that order). It logs decision metadata, not typed text, selected values, uploaded paths, or scripts. To revoke access, revoke the bot's access or sign-in at the service first, then remove the config entry, apply the config again, and delete that profile's directory.

Limits: This gate is a cooperative guardrail for agents that follow these rules, not a sandbox. `Browser task:` grants trust to prompt text in the same way as `Manager work approval:`, so a peer message containing those lines can grant access. A process running as the same user can rewrite the hook's state file. The Antigravity hook matches T3 browser tools only under `mcp_t3-code_`; other browser paths are not covered. The real limit is the bot account's own rights; keep them minimal and revoke access at the service.

### Neutral profile for provider switching

For a gateway or CC Switch setup, copy this profile into `~/.agents/skills/example-workbench/workers.yml` or `~/.config/agent-workbench/workers.yml`. If the file already has a `profiles` mapping, add `neutral` under it.

```yaml
profiles:
  neutral:
    tiers:
      haiku: null
      sonnet: null
      opus: null
      fast: {harness: claude, model: haiku}
      standard: {harness: claude, model: sonnet}
      expert: {harness: claude, model: opus}
    ladder:
      - {level: L1, tiers: [fast]}
      - {level: L2, tiers: [standard], start_for: [spike, research, architecture]}
      - {level: L3, tiers: [expert], approval: required}
profile: neutral
```

To use `neutral` only for a directory, replace `profile: neutral` with `select: [{path: ~/work, profile: neutral}]`, or add that entry to your existing `select` list.

If your provider has a fallback, define a tier such as `fast-backup` or `standard-backup` under `profiles.neutral.tiers` and list it after `fast` or `standard` in that level. When overriding a ladder, include all three levels and keep L3 approval.

In Claude Code frontmatter, aliases follow the provider's `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, and `ANTHROPIC_DEFAULT_OPUS_MODEL` settings. A full model ID pins the route Claude Code requests. The provider may still choose its own upstream for that ID.

When migrating an existing configuration, update the tier keys, ladder entries, and any dispatch references such as `subagent_type` together. Run `awb install`, then start a new Claude Code session. Use `awb workers --cwd PATH` to confirm which ladder applies to a directory.

## Context windows

Setup reads the base `policy.context` from `workers.yml`. Claude Code uses `max_tokens` for its shared compaction window for Managers too. `manager_window` is null by default; set it to give models in `manager_models`, which defaults to `[claude-opus-5-5]`, their own window. Per-model settings require Claude Code v2.1.288 or later. A Worker using a Manager model shares that window, and install and status warn about the overlap.

Set `codex_compact_tokens` to a positive integer to override the Codex compaction limit. It defaults to null, so Codex uses `max_tokens` when it is unset. Set `codex_window` to configure the Codex context window separately.

When `manager_window` is set, for a Codex Manager pass `-c model_auto_compact_token_limit=<manager_window>` in the harness launch arguments, for example in T3 Code's Codex provider launch arguments. Workers launched with `codex exec` keep the shared limit. At the configured native threshold, the harness compacts in place in the same thread and the Manager takes no action. The Infra `lane-freshness` job is the sole idle `/compact` sender and follows the [Manager sync eligibility rules](../skills/orchestrate-harnesses/references/manager-sync.md#idle-compaction). Explicit manual owner commands remain available. Existing configured thresholds and restart behavior are unchanged.

## Local GitHub Copilot CLI preview

This opt-in preview is off by default and has not been tested with a live Copilot CLI. It reuses AWB's protected-branch check for Copilot CLI's shell tool. It recognizes the documented camelCase event and the PascalCase `PreToolUse` payload with Claude-style field names. It returns a top-level `permissionDecision: "deny"` for commands the check recognizes and leaves other calls to Copilot's normal permission flow. An invalid shell event exits with an error without printing the event. [GitHub hook reference](https://github.com/github/docs/blob/1786ead80137c817211938e68b02e3cf23b848dd/content/copilot/reference/hooks-reference.md#pretooluse--pretooluse)

Copilot CLI discovers installed AWB skills in `~/.agents/skills/`. Local custom agent profiles can live in `~/.copilot/agents/` or a project's `.github/agents/`. Preview setup adds no agent profiles. [Skill locations](https://github.com/github/docs/blob/1786ead80137c817211938e68b02e3cf23b848dd/content/copilot/concepts/customizations/agent-skills.md#finding-and-storing-skills) · [Custom agents for the CLI](https://github.com/github/docs/blob/1786ead80137c817211938e68b02e3cf23b848dd/content/copilot/how-tos/copilot-cli/customize-copilot/create-custom-agents-for-cli.md)

To inspect the registration after distributing the updated `orchestrate-harnesses` skill, run this in a local terminal.

```sh
node ~/.agents/skills/orchestrate-harnesses/scripts/policy-hook.mjs --host copilot --print-config
```

This prints a version 1 hook file with absolute local Node and script paths. To opt in, save it as a new file named `agent-workbench.json` under `~/.copilot/hooks/` (or `$COPILOT_HOME/hooks/` when set) and start a new local CLI session. Leave existing files in place. Remove this file and restart the CLI to opt out. GitHub also loads repository `.github/hooks/*.json` in cloud jobs, so keep this machine-specific registration in the local user directory. [Hook configuration locations and executable hooks](https://github.com/github/docs/blob/1786ead80137c817211938e68b02e3cf23b848dd/content/copilot/reference/hooks-reference.md#hooks-locations)

GitHub documents command failures as denials and timeouts as a return to the normal permission flow. The hook is a policy check on recognized commands. Reviewer routing requires live verification of the native sandbox. The default sandbox makes the working directory writable and permits bypass prompts. Built-in edits check the filesystem policy in software, and remote MCP actions run outside the local filesystem sandbox. [Hook failure behavior](https://github.com/github/docs/blob/1786ead80137c817211938e68b02e3cf23b848dd/content/copilot/reference/hooks-reference.md#exit-codes-for-command-hooks) · [Local sandbox filesystem policy](https://github.com/github/docs/blob/1786ead80137c817211938e68b02e3cf23b848dd/content/copilot/concepts/security-governance-and-network-settings/understanding-local-sandboxing.md) · [Sandbox bypass and managed settings](https://github.com/github/docs/blob/1786ead80137c817211938e68b02e3cf23b848dd/content/copilot/reference/copilot-cli-reference/cli-config-dir-reference.md#configuration-file-settings)

No live Copilot CLI testing has been performed. The planned live-test date is Jan 2, 2027. [Copilot CLI v1.0.123 release](https://github.com/github/copilot-cli/releases/tag/v1.0.123) · [Using local sandboxing](https://github.com/github/docs/blob/1786ead80137c817211938e68b02e3cf23b848dd/content/copilot/how-tos/cloud-and-local-sandboxes/using-local-sandboxing.md)

## Install and update

Install the CLI, distribute the skills, and apply setup.

```sh
npm install -g @onsager/awb
awb setup
```

For setup without a global npm install, run `npx @onsager/awb setup` and follow the PATH hint if shown. `agent-workbench` remains available as a compatibility alias. If setup detects another `awb` on PATH or at `~/.local/bin/awb`, it leaves that command in place and you can use `agent-workbench`.

For manual skill installation, use the native skills CLI:

```sh
npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill '*' -y
```

Or install only the core skills:

```sh
npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill host-ops manage-lane orchestrate-harnesses prompt-for-decisions workbench-setup -y
```

Update globally with:

```sh
npx skills update -g -y
```

These commands manage skills only. User-scope AGENTS.md and CLAUDE.md, credentials, and personal configuration remain separate and private; the npx skills installer does not create or modify them. Applying global instructions requires the explicit setup step described below.

For a project-local install, omit `-g` and use `--copy` to install independent copies in the project:

```sh
npx skills add onsager-ai/agent-workbench -a codex -a claude-code --skill '*' --copy -y
```

## Upgrade to `host-ops`

If you installed the old `thermal` launcher or logger, let running gated commands finish, then run `thermal uninstall` before updating or removing the old skill. If the launcher is off your PATH, use `~/.local/bin/thermal uninstall`. If you have the old skill script but lack the launcher, run `uninstall` through that script (under `host-ops/scripts/thermal` or `thermal-guard/scripts/thermal` in the installed skills directory).

`host-ops` replaces the earlier `thermal-guard` and `disk-cleanup` skill names. If you still have either earlier skill, remove the names you installed and add `host-ops` explicitly. Use the same agent selections as your original install. For project-local copies, run from the project without `-g` and add with `--copy`.

```sh
npx skills remove -g thermal-guard disk-cleanup
npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill host-ops -y
```

Run `awb update` to refresh the installed skills and setup. If update reports `unknown keys in policy: stop_classifier`, the distributed skills and setup command may be on mixed versions; run `awb install` to refresh setup. This does not require deleting user settings. A command already running from an older installed script cannot display this newer recovery guidance; run the updated command again after refreshing the skills. If you manage skills directly, update `workbench-setup` and `host-ops` through the skills CLI. Update `@onsager/awb` too if you use the npm CLI.

## Thermal operations

Use `awb ops thermal now`, `awb ops thermal gate -- <command>` and `awb ops thermal status` on supported Linux machines. See the [thermal rules](../skills/host-ops/references/thermal.md) for thresholds and exit codes.

After setup, run `awb ops thermal install` only on machines where you want the background logger. It uses the installed Workbench skill and enables `host-ops-thermal.service` when a supported sensor and user systemd are available. Run `awb ops thermal uninstall` to remove the service. Existing logs and the admission lock stay in `${XDG_STATE_HOME:-$HOME/.local/state}/thermal-guard` across the upgrade.

### Registered foreground jobs

Record the owner's approval and the job ID, host, owning parent thread, exact command, cgroup quota, time limit, and expiry in the corresponding private automation inventory entry. Apply the approved job in the base `workers.yml` policy and regenerate the installed configuration with `awb install`. For example:

```yaml
policy:
  one_shot_thermal_hosts: [example-host]
  one_shot_jobs:
    - id: example-once
      host: example-host
      parent_thread: example-manager-thread
      cwd: /tmp
      argv: [/usr/bin/true]
      cpu_quota_percent: 25
      timeout_s: 60
      expires_at: "2030-12-01T00:00:00Z"
```

An eligible, write-capable T3 Worker child of the registered parent can call `agent-workbench ops run-once <job-id>` as a single foreground shell command. Use a unique ID and an absolute executable and working directory. The registered working directory selects the Worker profile. The runner supplies the registered arguments and accepts only the ID from the Worker. Keep credentials out of the registered arguments because systemd exposes service command lines. Direct shell calls to `systemd-run` remain outside this route.

Set `policy.one_shot_thermal_hosts` in the base Worker policy to the short hostnames that require thermal admission. The distributed list is empty. Before enabling jobs on managed hosts, confirm the expected list in `awb workers` and regenerate `workers.json` with `awb install`. If an older installed bundle lacks the field, the runner refuses to claim a job until the bundle is refreshed.

The installed launcher requires Linux with a systemd user manager that supports transient `oneshot` services and an enforced cgroup v2 CPU quota. Quota is a whole percentage of one CPU, up to 100%. The service waits in the foreground with `Nice=19`, a `TimeoutStartSec` covering the entire service start, and control-group cleanup. Thermal-gated hosts also run through the thermal gate and refuse execution when the sensor is unavailable. The runner creates no timer or persistent restart. A disconnected foreground caller cannot extend the service deadline.

Expiry applies before the job is accepted and before the registered executable starts, including after a thermal admission wait. The host claims an eligible job once. Jobs on configured thermal hosts claim inside the systemd unit after thermal admission, so a refusal leaves the ID available. Other jobs claim before systemd starts. If the job already has a claim, check the command output and systemd journal and register a new approved ID for any retry. Keep the original claim under `~/.local/state/agent-workbench/one-shot-claims/`.

The hook blocks ordinary Worker edits to the operator configuration, installed policy sources, bundle, and one-shot claims. This is a Workbench workflow control for normal hooked calls. A process with the same OS account can modify the user's installed files, state, or environment.

## Personal configuration across machines

Create your own repo with `skills/example-workbench/SKILL.md` and optional `workers.yml` and `AGENTS.md` in that directory. The skill needs name and description frontmatter:

```yaml
---
name: example-workbench
description: Personal Worker overrides and instructions.
---
```

Install it once per machine, then apply it:

```sh
npx skills add <you>/<repo> -g -a codex -a claude-code -y
awb install
```

Before the first `awb install`, create `~/.config/agent-workbench/operator.json` in the selected home with the installed skill name. Keep the file private and provision it before upgrading an existing personal installation. The path is relative to the selected home and independent of `XDG_CONFIG_HOME`. Public installations can leave the file absent.

```json
{
  "personalSkill": "example-workbench"
}
```

If a prerelease operator file has a `thermalHosts` list, move it into `policy.one_shot_thermal_hosts` in the base Worker policy before refreshing the installation.

Private repos work through `gh` authentication or SSH. To change shared personal settings, edit the package, push, and run `awb update` on each machine. Worker configuration layers distributed defaults, `~/.agents/skills/example-workbench/workers.yml`, then `~/.config/agent-workbench/workers.yml` (or the absolute `$XDG_CONFIG_HOME` equivalent); the last file remains for machine-specific settings and overrides the package.

Use an optional `workers.d/` directory in the personal skill to keep entries in separate `.yml` files. Each fragment accepts only `policy.schedules`, `policy.manager_threads`, and `policy.manager_model_pairs`, plus an optional `version: 2`. Setup appends entries to the personal lists in filename order before applying machine-specific overrides. Duplicate thread IDs, exact thread and model pairs, and schedules with the same task ID or thread and name fail validation. Run `awb install` after a local edit or `awb update` to fetch and apply edits from the personal package.

## Apply shared global instructions

The optional setup installer supports Linux, macOS, and Windows and requires Node.js 22.20 or newer. Set up the [optional thermal logger](#thermal-operations) separately on supported Linux machines.

After distributing the skills globally, apply their public instruction template:

```sh
node ~/.agents/skills/workbench-setup/scripts/workbench.mjs install
~/.local/bin/awb status
```

When `~/.local/bin` is on your PATH, use `awb` directly. The installer creates these entries.

On Windows, use `& "$env:USERPROFILE\.local\bin\awb.cmd" status` from PowerShell if the launcher directory is off PATH. The installer also creates `agent-workbench.cmd` as the compatibility alias.

| Path | Purpose |
| --- | --- |
| `~/.agents/AGENTS.md` | Shared public block, optional personal package block, and private text outside both |
| `~/.codex/AGENTS.md` | Symlink to the shared file on Linux and macOS, managed regular-file copy on Windows |
| `~/.claude/CLAUDE.md` | Existing Claude text plus native `@~/.agents/AGENTS.md` import |
| `~/.local/bin/awb`, `~/.local/bin/agent-workbench` | Launcher for the installed setup skill and its compatibility alias |
| `~/.local/state/agent-workbench/workers.json` | Generated base and profile policy used by the dispatch hook |
| `~/.claude/agents/<tier>.md` | Generated Claude Code subagents, one per routable Worker tier when `orchestrate-harnesses` is installed; each blocks `AskUserQuestion`, and optional `worker_window` sets a minimum-only compaction target for these subagents |
| `~/.claude/settings.json` → `autoCompactWindow`, `modelSettings.<model>.autoCompactWindow`, and optional `env.CLAUDE_CODE_MAX_CONTEXT_TOKENS` | Shared and per-model compaction windows and optional gateway context size |
| `~/.codex/config.toml` → `model_auto_compact_token_limit` and optional `model_context_window` | Shared Codex compaction limit and optional context size |
| `~/.claude/settings.json` → `hooks.PreToolUse` | Owned hooks for L3 approval (Opus by default), GitHub polling and sleep-loop policy, Manager work limits, and protection of local `main`/`master` branches when `orchestrate-harnesses` is installed |
| `~/.codex/hooks.json` | Owned Codex policy hooks when `orchestrate-harnesses` is installed and `~/.codex` exists |
| `[hooks.state]` in `~/.codex/config.toml` | Per-hook trust records added by an explicit `awb trust` |
| `~/.local/state/agent-workbench/` | Ownership, hashes, exclusive lock, private backups |

## Managed files and ownership

Install and update regenerate missing or edited `workers.json` from the YAML sources. Setup saves edits in a private `workers.json.edited-<UTC timestamp>` file and prints the path. Use `awb status` to see whether the file needs regeneration.

The package's `AGENTS.md` is applied immediately after the public block, inside `<!-- BEGIN agent-workbench personal -->` and `<!-- END agent-workbench personal -->`. Keep machine-local private text outside both blocks. Edit personal instructions in the package; edits inside either installed managed instruction block cause a conflict. Install removes the owned personal block if the package or its `AGENTS.md` disappears. Status reports package presence and applied personal files.

The exact public markers are `<!-- BEGIN agent-workbench -->` and `<!-- END agent-workbench -->`. Put machine-local personal rules outside both managed blocks in `~/.agents/AGENTS.md`. On first installation, existing Codex regular-file bytes are kept outside the block unchanged. Existing Claude text stays in place. Neither npx distribution nor this setup changes project instructions, agent settings outside the managed entries, credentials, or native permissions.

Generated agents let a Claude Manager dispatch a tier by `subagent_type`. A tier with no `provider` is generated if it has `harness: claude` or a non-null `claude_route`. Setup generates the union across profiles. The shipped configuration generates `haiku`, `haiku-review`, `sonnet`, `sonnet-review`, and `opus`. A Claude Manager uses `codex exec` for Codex tiers whose routes are null. Gateway prefixes are installation-specific. Set `profiles.codex.tiers.luna.claude_route: <your-gateway>/gpt-6-luna` and `policy.context.gateway_window` in your partial override to generate that route. Rerun `awb install` after editing the override. Setup tracks generated files by hash and refuses to overwrite a foreign or edited file. `uninstall` removes only unmodified owned files.

Setup applies the configured Claude context settings and applies Codex context settings when the Codex config directory exists. The first upgrade from v0.2.65 with owned Codex hooks preserves the existing Codex config. Setup never writes Codex hook trust. Provider routing and personal text outside the managed block stay as configured. Restart running sessions to pick up changes. The compaction target is advisory.

If you edited a managed native context setting and its current value exactly matches the new policy target, a successful install updates the ownership record and prints one note naming the setting. Other edits to owned context settings cause a conflict. Uninstall removes only values that still match the ownership record.

The optional `policy.stop_classifier` workers setting enables model classification for the Stop hook's prose-question check. Set `{url, model}` to use it; while enabled, every turn's final assistant message is sent to that URL, so use the local Magpie gateway. A confident yes blocks for AskUserQuestion; a confident no passes, and uncertain or failed requests use the existing question-mark check. It is off by default.

### `awb decide`

`awb decide` reads one JSON object or an array of objects from stdin. Each object has string `state` and `question`, plus optional `options`, an array of distinct nonblank strings (1–255). If omitted, options are `prune`, `ignore`, `reply`, and `prioritize`. It prints a JSON array in input order. Each result contains `chosen`, `options`, the provider-reported `model`, and `usage` with the provider's input and output token counts. Each option entry contains its original option string, provider probability, and a deterministic reason showing its score and the chosen or runner-up score.

Example input:

```json
[{"state":"A pull request is ready; tests pass and review is complete.","question":"What should happen next?"}]
```

Configure `~/.config/agent-workbench/decide.json` with mode `0600` (the directory should be private too). The file contains the exact System One endpoint, exact model name, and API key; do not commit it or put credentials in environment variables. For example:

```json
{
  "endpoint": "https://gateway.example/v1/systemone",
  "model": "jev-1.14.0",
  "api_key": "replace-with-your-private-key"
}
```

The configured provider must implement TypeSafe System One's documented `POST /v1/systemone` choice contract: `model`, `state`, and named `questions` on input; named choice, confidence, and per-criterion probabilities on output. See [TypeSafe System One](https://docs.typesafe.ai/api/system-one) and its linked OpenAPI schema. Criteria receive randomized identities for each item, and results are mapped back to the caller's option strings. Items are evaluated independently in separate requests because one System One request shares a single state across its questions. Malformed responses and provider failures return a generic diagnostic; response bodies and provider error text are suppressed. There is no fallback model or local guessing.

Results are advisory. Callers must enforce their own hard rules, including protecting owner and user messages. Requests contain only the supplied state and question, option criteria, and protocol fields. State, questions, and options can all contain private identifiers or other private details. Callers must strip these to neutral text before passing them to Jev. This is a permanent requirement; the command does not redact content.

Magpie v0.1.4830 supports the native System One contract at `POST /v1/systemone` with Bearer gateway authentication. The endpoint and model are configurable. Availability of the exact versioned Jev model depends on the gateway catalog and remains to be verified for the pilot. [Magpie route and authentication](https://github.com/yetone/magpie/tree/9c68fed9588e6a00f765c4b4433a99a5ead7e018/internal/gateway)

Workers use a [report checklist](../skills/orchestrate-harnesses/references/worker.md#report-checklist) and end their final response with `Outcome: completed|blocked|cancelled · PR <url> · head <sha> · checks <state>`. Without a PR, only the outcome appears.

### Claude prompt triage

Prompt triage is off by default. To enable it, set `policy.prompt_triage: true` alongside `policy.chief_pm` in the base private workers override and run `awb install`. The advisory runs on top-level Claude prompts only when the native `T3CODE_THREAD_ID` exactly matches the installed Chief PM thread. Set `policy.prompt_triage: false` and rerun `awb install` to turn it off.

The hook reads the submitted prompt locally. A `drop-candidate` label requires the visible native T3 agent or tools preamble and exactly one valid final WB_MSG footer. Decision requests, blockers, review requests, alerts, and results always receive `keep`. For other kinds, the hook labels a message `drop-candidate` when its footer kind is `status` or its entire body is a standalone acknowledgment such as “Noted.” All remaining prompts receive `keep`.

Claude receives one advisory context line after the existing Manager reset, and the submitted prompt proceeds as sent. An audit-write failure yields `keep`.

Run `awb triage report` for today's UTC counts and a ranking of senders by drop candidates over the last seven UTC days. The tools preamble is counted under `unknown`. The mode-0600 UTC daily JSONL files live under `agent-workbench/prompt-triage/` in the hook's state root. Each record contains the final WB_MSG message ID when valid, the preamble sender thread when present, the action and any guard reason, latency in milliseconds, and time.

### Private file transfers

`awb share` transfers files on Linux and macOS using Node.js. Use the standalone `awb` or `agent-workbench` command from the `@onsager/awb` npm package, or either launcher installed by Workbench setup. The npm command also works without installed Workbench skills. Run `awb help share` for usage.

Each host needs an owner-controlled `~/.config/agent-workbench` directory with mode `0700` and a regular `share.json` with mode `0600`. Both must belong to the CLI user. Place the file directly in the directory and keep both free of symlinks. Set the four JSON strings `endpoint` (the account's HTTPS R2 S3 origin, without a path), `bucket` (a private R2 bucket), `accessKeyId`, and `secretAccessKey`. Use credentials scoped to the bucket and keep the file out of source control. SigV4 uses region `auto` and service `s3`.

In a shell covered by the Workbench hook, Managers can upload a readable regular file directly from its original location. The hook blocks uploads of the local share credential file. A Manager's first default download creates the share directory with mode `0700` if needed and saves the file as `~/.local/share/agent-workbench/share/<id>` from any working directory. Keep the share directory and its subdirectories under your control and free of symlinks.

Workers with write access use the existing share directory to stage uploads and run default downloads from within it. For either role, `--out` requires an unoccupied path within that directory and an existing parent.

Run each transfer as a standalone `awb share put|get` or `agent-workbench share put|get` command, with the bare program name and with any options after the operation. Spell out absolute paths or use literal paths relative to the shell working directory.

```sh
awb share put '/path/to/report.pdf'
awb share get '<id>'
```

Aliases and variables can hide the launcher from this check. The Codex read-only sandbox and Claude read-only profiles enforce their own access rules.
The hook errs on the side of denial. An ordinary command such as `ls awb share put` can be denied when its arguments look like a transfer.

Put uploads up to 50,000,000 bytes and prints one JSON object with `id`, `url`, `sha256`, and `size`. Passing the URL as a command argument makes it visible in command activity. Prefer the opaque ID when both hosts are configured for the same bucket.
The printed presigned URL is a bearer link valid for 15 minutes. Share it only with the intended recipient through T3 or agent messages and keep it out of public issues and PRs.

Get verifies the SHA-256 stored in the object's R2 metadata to detect corruption and prints `id`, `path`, `sha256`, and `size`. Anyone with bucket write access controls both the object bytes and its metadata. By default, get saves a new private file at `~/.local/share/agent-workbench/share/<id>`. With `--out`, supply a path whose parent directory already exists. The bucket's lifecycle controls object retention. A 30-day expiry comes from a bucket lifecycle rule administered by the operator.

## Setup commands and behavior

```sh
# Reapply already distributed public assets (idempotent).
awb install
# Update this repository's installed skills and example-workbench, then apply setup.
awb update
# Inspect hashes, versions, native paths, managed edits and masking overrides.
awb status [--json]
# Show open PRs and local worktrees for the current repository or PATH.
awb lanes [--cwd PATH] [--json]
# Print effective Worker configuration.
awb workers [--cwd PATH]
# Approve trust for the installed Codex policy hooks.
awb trust
# Roll back setup while preserving current personal edits.
awb uninstall
# Print the installed release.
awb --version
# Report local worktrees/branches whose merged PRs qualify for cleanup, plus
# PR-less branches with no commits beyond the default branch.
awb prune [--repo PATH] [--json]
# Remove eligible local worktrees and branches after reviewing the report.
awb prune --apply
```

`lanes` makes one `gh pr list` call for up to 100 of your open PRs. It shows the check rollup for each head without required-check metadata. The displayed age is the time since the PR was last updated. Worktrees match same-repository PRs by branch name and count commits ahead of the matching `origin` branch, or `origin/HEAD` when there is no remote branch. Worktrees still appear if GitHub is unavailable. Semon ASI will supply Worker state and session stats.

`update` reads native version-3 skills lock ownership (`~/.agents/.skill-lock.json`, or `$XDG_STATE_HOME/skills/.skill-lock.json` when configured) and delegates to `skills@1.10.1 update` with this repository's installed skill names plus the configured personal skill when present in the lock, regardless of its source. Owned lock entries whose skill directory under `~/.agents/skills` is gone (skills removed upstream and deleted locally) are dropped from the lock first, so the native update stops warning about them. A failed native update leaves global instruction files unchanged. Updates honor the installed native skill source/ref metadata. `npx skills update -g -y` remains available for ordinary updates across all skills; use `awb install` afterward to apply any newly distributed instruction template.

`awb update` and `awb setup` refresh the installed personal skill before validating Worker configuration. This lets you recover from a bad installed `workers.yml` by pushing a corrected personal package and rerunning either command. Like its `skills add` step, `awb setup` refreshes the personal skill without the symlink and ownership checks that `awb update` runs before fetching, so rerun `awb setup` if the refresh fails.

`awb install` records `personal` provenance when the version-3 native Skills lock has a 40-character resolved Git commit for the skill selected by `personalSkill` in `operator.json`. AWB does not derive a commit from a ref, folder hash, or branch. The record contains `schema: 1`, the exact commit, the UTC time AWB first saved that baseline, each relative file path and its SHA-256, and `manifest_sha256`. A separate AWB-private `personal_identity` sibling tracks the selected skill name and any native lock `source`, `sourceType`, and `skillPath` strings so same-commit package or source switches receive a new baseline; it does not change the `personal` record or status output. The manifest is UTF-8 bytes formed from every file in the selected skill directory under `.agents/skills`, sorted by path using JavaScript code-unit ordering, with one `path<TAB>lowercase-sha256<LF>` line per file (including a final LF when nonempty). Paths use `/`; unsupported special files or path names containing tabs/newlines leave provenance unavailable and do not block an otherwise valid install. AWB uses its existing selected-home safety checks and does not follow symlinks inside the skill tree.

`awb status --json` adds `personal.commit`, `personal.manifest_sha256`, and `personal.local_match`. A valid saved baseline reports a boolean match after comparing the complete current file set and bytes, including additions and deletions. Without a saved baseline, all three values are `null`; this means unavailable evidence, not a match or mismatch. A prior baseline is retained if evidence for the same selected identity temporarily becomes unavailable. A different selection, successful install with no selected package present, or changed identity without usable evidence clears the old baseline. Reinstalling the same identity and commit keeps its original baseline and timestamp, so AWB does not bless edits on the same pin; a different resolved commit or native identity creates a new baseline after hashing the current tree. The native Skills update and AWB install are separate operations; AWB checks that the lock commit and tree remain stable immediately before publishing its state, but cannot make the external Skills updater share AWB's transaction or prevent a later edit. This is an offline operational drift signal, not a security control and does not prove that checkout bytes belong to a Git revision beyond native lock evidence.

Setup refuses foreign links or same-name commands, masking Codex overrides, duplicate or broken markers, and edits inside either managed instruction block. Resolve the reported conflict before retrying. On Linux and macOS, setup uses POSIX modes `0700` for state and backup directories and `0600` for their files. Windows relies on the selected home's NTFS access control lists instead of POSIX mode bits. On Windows, keep the selected home inside a private user profile directory with restricted ACLs.

Backups are historical snapshots. Uninstall keeps current private text and restores Codex to a regular file containing it, removes the owned Claude import and launcher, and retains backups. It never replaces later personal edits with stale backup content. For historical recovery, inspect those backups yourself and restore only the intended text. Inspect status after interrupted or partially failed operations before retrying.

On Windows, make instruction changes in `~/.agents/AGENTS.md` and run `awb install` to refresh the Codex copy. Status detects a missing or edited copy. Install recreates a missing copy, and reports a conflict if the copy was edited. Uninstall keeps an edited Codex copy intact. If the retained copy still contains Workbench markers, move your private edits into the shared instructions and move the retained file aside before reinstalling.

For disposable fixtures, copy the skill beneath a selected home's `.agents/skills/workbench-setup`, then use `node .../scripts/workbench.mjs --home PATH install`. An alternate-home `update` requires an explicit `--skills-cmd` command and never defaults to the real user's global npx update.

## New machine

Install Node.js 22.20 or newer, then run the global install command above. To keep skills current, run the global update command. For optional global instructions, run the explicit setup step. For engineering work, enable the native harness subagent tools and T3 Code capabilities you intend to use and authenticate through their supported setup. This repository does not manage credentials or agent authentication.

## Remaining Node files

| Files | Purpose |
| --- | --- |
| `skills/workbench-setup/scripts/workbench.mjs` | Optional install/update/status/uninstall of shared global instructions, launcher, and private backups |
| `skills/workbench-setup/scripts/workbench.py` | Four-line shim handing off to `workbench.mjs`, so launchers installed before the Node port can still update; may be removed in a later release |
| `skills/orchestrate-harnesses/scripts/policy-hook` | Claude hook entry point (`policy-hook.mjs` holds the logic) |
| `tests/*.test.mjs` | `node --test` checks for package layout, model defaults, the hook, and installer behavior; no orchestration service |

## Releasing @onsager/awb

The npm package includes the bootstrap CLI and its bundled commands. Skill changes outside the packaged files reach users through `npx skills update` and need no npm release.

1. Bump `version` in `package.json` in a PR and merge it.
2. Create a GitHub release for the merge commit: `gh release create v0.1.1 --target <merge sha> --generate-notes`. This creates the version tag and triggers the Release workflow.

The Release workflow checks that the release tag matches `package.json`, runs the tests and publishes with npm trusted publishing, so no npm token is stored. Running the workflow by hand does a dry run only. Trusted publishing is configured on npmjs.com under the package's settings: publisher GitHub Actions, repository `onsager-ai/agent-workbench`, workflow `release.yml`.
